const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { hash } = require("../../.test-dist/cloudflare-tests/cloudflare/src/storage.js");
const {
  D1JobLeaseStore,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/job-lease.js");

const worker = require("../../.test-dist/cloudflare-tests/cloudflare/src/index.js").default;
const secret = "integration-test-secret-not-a-real-credential";
const baseEnv = {
  GITHUB_APP_ID: "123",
  GITHUB_WEBHOOK_SECRET: secret,
};

let platform;

before(async () => {
  const { getPlatformProxy } = await import("wrangler");

  platform = await getPlatformProxy({
    configPath: resolve(__dirname, "../wrangler.jsonc"),
    persist: false,
    remoteBindings: false,
  });

  for (const file of [
    "0001_initial.sql",
    "0002_rate_limits.sql",
    "0003_job_outbox.sql",
    "0004_processing_leases.sql",
    "0005_processing_retries.sql",
  ]) {
    const sql = readFileSync(resolve(__dirname, "../migrations", file), "utf8");

    for (const statement of sql.trim().split(/;\s*(?=(?:CREATE|ALTER)\b|$)/i)) {
      if (statement.trim()) {
        await platform.env.DB.prepare(statement).run();
      }
    }
  }
});

after(async () => {
  await platform?.dispose();
});

function signed(body) {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function queueMock({ failNext = false, failAt } = {}) {
  const jobs = [];
  let attempts = 0;

  return {
    jobs,
    get attempts() {
      return attempts;
    },
    async send(job) {
      attempts += 1;
      if (failNext || attempts === failAt) {
        failNext = false;
        throw new Error("simulated queue failure");
      }
      jobs.push(job);
    },
  };
}

function pullRequestPayload() {
  return JSON.stringify({
    action: "opened",
    installation: { id: 456 },
    repository: {
      id: 789,
      full_name: "example/repo",
      owner: { login: "example" },
      name: "repo",
    },
    pull_request: { number: 12 },
    sender: { login: "contributor", type: "User" },
  });
}

function checkSuitePayload() {
  return JSON.stringify({
    action: "completed",
    installation: { id: 456 },
    repository: {
      id: 789,
      full_name: "example/repo",
      owner: { login: "example" },
      name: "repo",
    },
    check_suite: {
      pull_requests: [{ number: 12 }, { number: 13 }],
    },
    sender: { login: "contributor", type: "User" },
  });
}

async function sendWebhook({
  body,
  deliveryId = "delivery-1",
  event = "pull_request",
  signature,
  env = {},
  queue = queueMock(),
}) {
  const headers = {
    "x-github-delivery": deliveryId,
    "x-github-event": event,
  };
  if (signature !== undefined) headers["x-hub-signature-256"] = signature;

  const response = await worker.fetch(
    new Request("https://worker.test/webhook", {
      method: "POST",
      headers,
      body,
    }),
    {
      ...platform.env,
      ...baseEnv,
      ...env,
      REVIEW_QUEUE: queue,
    }
  );

  return { response, queue };
}

async function createAuthorizedJob(deliveryId) {
  const payload = JSON.parse(pullRequestPayload());
  payload.repository.owner.login = `owner-${deliveryId}`;
  payload.repository.name = `repo-${deliveryId}`;
  payload.repository.full_name =
    `${payload.repository.owner.login}/${payload.repository.name}`;
  const body = JSON.stringify(payload);
  const { response, queue } = await sendWebhook({
    body,
    deliveryId,
    signature: signed(body),
  });
  assert.equal(response.status, 202);
  assert.equal(queue.jobs.length, 1);
  const jobId = queue.jobs[0];
  const claim = await new D1JobLeaseStore(platform.env.DB).claim(jobId);
  assert.equal(claim.status, "acquired");
  if (claim.status !== "acquired") throw new Error("Could not claim test job.");
  return { jobId, leaseToken: claim.token, job: claim.job };
}

async function authorizeJob(
  ownership,
  { secret, env = {}, headers = {} } = {}
) {
  const requestHeaders = {
    "content-type": "application/json",
    ...headers,
  };
  if (secret !== undefined) {
    requestHeaders.authorization = `Bearer ${secret}`;
  }
  return worker.fetch(
    new Request("https://worker.test/internal/jobs/authorize", {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify(ownership),
    }),
    {
      ...platform.env,
      ...baseEnv,
      ...env,
      REVIEW_QUEUE: queueMock(),
    }
  );
}

test("health endpoint returns 200", async () => {
  const response = await worker.fetch(
    new Request("https://worker.test/health"),
    { ...platform.env, ...baseEnv, REVIEW_QUEUE: queueMock() }
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("internal authorization requires its dedicated state secret", async () => {
  const created = await createAuthorizedJob("internal-authentication");
  const ownership = { jobId: created.jobId, leaseToken: created.leaseToken };
  const missingSecret = await authorizeJob(ownership, {});
  assert.equal(missingSecret.status, 503);

  const wrongSecret = await authorizeJob(ownership, {
    secret: "not-the-state-secret",
    env: { REVIEWER_STATE_SECRET: "state-secret" },
  });
  assert.equal(wrongSecret.status, 401);

  const reviewerSecretIsNotAccepted = await authorizeJob(ownership, {
    secret: "reviewer-secret",
    env: {
      REVIEWER_SHARED_SECRET: "reviewer-secret",
      REVIEWER_STATE_SECRET: "state-secret",
    },
  });
  assert.equal(reviewerSecretIsNotAccepted.status, 401);
});

test("internal authorization rejects invalid ownership tokens with 409", async () => {
  const created = await createAuthorizedJob("internal-invalid-token");
  const response = await authorizeJob({
    jobId: created.jobId,
    leaseToken: "00000000-0000-4000-8000-000000000099",
  }, {
    secret: "state-secret",
    env: { REVIEWER_STATE_SECRET: "state-secret" },
  });
  assert.equal(response.status, 409);
});

test("internal authorization rejects expired leases with 409", async () => {
  const created = await createAuthorizedJob("internal-expired-lease");
  await platform.env.DB.prepare(`
    UPDATE review_jobs SET processing_lease_until = ? WHERE job_id = ?
  `).bind(Date.now() - 1, created.jobId).run();
  const response = await authorizeJob({
    jobId: created.jobId,
    leaseToken: created.leaseToken,
  }, {
    secret: "state-secret",
    env: { REVIEWER_STATE_SECRET: "state-secret" },
  });
  assert.equal(response.status, 409);
});

test("internal authorization rejects completed jobs with 409", async () => {
  const created = await createAuthorizedJob("internal-completed-job");
  assert.equal(
    await new D1JobLeaseStore(platform.env.DB).complete(
      created.jobId,
      created.leaseToken
    ),
    true
  );
  const response = await authorizeJob({
    jobId: created.jobId,
    leaseToken: created.leaseToken,
  }, {
    secret: "state-secret",
    env: { REVIEWER_STATE_SECRET: "state-secret" },
  });
  assert.equal(response.status, 409);
});

test("internal authorization rejects terminally failed jobs with 409", async () => {
  const created = await createAuthorizedJob("internal-terminal-job");
  await platform.env.DB.prepare(`
    UPDATE review_jobs SET terminal_failed_at = ? WHERE job_id = ?
  `).bind(Date.now(), created.jobId).run();
  const response = await authorizeJob({
    jobId: created.jobId,
    leaseToken: created.leaseToken,
  }, {
    secret: "state-secret",
    env: { REVIEWER_STATE_SECRET: "state-secret" },
  });
  assert.equal(response.status, 409);
});

test("internal authorization returns the validated authoritative job payload", async () => {
  const created = await createAuthorizedJob("internal-authorized-job");
  const response = await authorizeJob({
    jobId: created.jobId,
    leaseToken: created.leaseToken,
  }, {
    secret: "state-secret",
    env: { REVIEWER_STATE_SECRET: "state-secret" },
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result, { job: created.job });
  assert.equal(JSON.stringify(result).includes(created.leaseToken), false);
});

test("internal authorization fails closed when D1 is unavailable", async () => {
  const response = await worker.fetch(
    new Request("https://worker.test/internal/jobs/authorize", {
      method: "POST",
      headers: {
        authorization: "Bearer state-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jobId: "a".repeat(64),
        leaseToken: "00000000-0000-4000-8000-000000000001",
      }),
    }),
    {
      DB: {
        prepare() {
          throw new Error("private database failure");
        },
      },
      REVIEWER_STATE_SECRET: "state-secret",
    }
  );
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /private database failure/);
});

test("internal authorization enforces a request body limit and exact fields", async () => {
  const created = await createAuthorizedJob("internal-body-limit");
  const tooLarge = await worker.fetch(
    new Request("https://worker.test/internal/jobs/authorize", {
      method: "POST",
      headers: {
        authorization: "Bearer state-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...created,
        padding: "x".repeat(17 * 1024),
      }),
    }),
    {
      ...platform.env,
      ...baseEnv,
      REVIEWER_STATE_SECRET: "state-secret",
      REVIEW_QUEUE: queueMock(),
    }
  );
  assert.equal(tooLarge.status, 413);

  const extraField = await authorizeJob({
    jobId: created.jobId,
    leaseToken: created.leaseToken,
    payload: "not-allowed",
  }, {
    secret: "state-secret",
    env: { REVIEWER_STATE_SECRET: "state-secret" },
  });
  assert.equal(extraField.status, 400);
});

test("missing signature returns 401", async () => {
  const { response } = await sendWebhook({ body: "{}" });
  assert.equal(response.status, 401);
});

test("invalid signature returns 401", async () => {
  const { response } = await sendWebhook({
    body: "{}",
    signature: "not-a-signature",
  });
  assert.equal(response.status, 401);
});

test("tampered webhook body returns 401", async () => {
  const originalBody = "{}";
  const { response } = await sendWebhook({
    body: `${originalBody} `,
    signature: signed(originalBody),
  });
  assert.equal(response.status, 401);
});

test("correctly signed GitHub ping returns 202", async () => {
  const body = JSON.stringify({ zen: "Keep it logically awesome." });
  const { response, queue } = await sendWebhook({
    body,
    deliveryId: "ping-delivery",
    event: "ping",
    signature: signed(body),
  });

  assert.equal(response.status, 202);
  assert.equal(queue.jobs.length, 0);
});

test("valid pull request webhook queues one job", async () => {
  const body = pullRequestPayload();
  const { response, queue } = await sendWebhook({
    body,
    deliveryId: "pull-request-delivery",
    signature: signed(body),
  });

  assert.equal(response.status, 202);
  assert.equal(queue.jobs.length, 1);
  assert.match(queue.jobs[0], /^[a-f0-9]{64}$/);
  const stored = await platform.env.DB.prepare(`
    SELECT job_id, payload_json FROM review_jobs WHERE job_id = ?
  `).bind(queue.jobs[0]).first();
  assert.deepEqual(JSON.parse(stored.payload_json), {
    kind: "review",
    deliveryId: "pull-request-delivery",
    installationId: 456,
    owner: "example",
    repo: "repo",
    repositoryId: 789,
    pullNumber: 12,
    trigger: "pull_request",
    generation: 1,
  });
  assert.ok(stored.job_id);
});

test("duplicate delivery does not queue another job", async () => {
  const body = pullRequestPayload();
  const queue = queueMock();
  const request = {
    body,
    deliveryId: "duplicate-delivery",
    signature: signed(body),
    queue,
  };

  const first = await sendWebhook(request);
  const duplicate = await sendWebhook(request);

  assert.equal(first.response.status, 202);
  assert.equal(duplicate.response.status, 202);
  assert.equal(queue.jobs.length, 1);
});

test("concurrent duplicate webhooks schedule and dispatch once", async () => {
  const body = pullRequestPayload();
  const queue = queueMock();
  const request = {
    body,
    deliveryId: "concurrent-webhook",
    signature: signed(body),
    queue,
  };

  const results = await Promise.all([
    sendWebhook(request),
    sendWebhook(request),
  ]);

  assert.deepEqual(results.map(({ response }) => response.status), [202, 202]);
  assert.equal(queue.jobs.length, 1);
  const deliveryHash = await hash(request.deliveryId);
  assert.equal(
    await platform.env.DB.prepare(`
      SELECT count(*) AS count FROM review_jobs WHERE delivery_hash = ?
    `).bind(deliveryHash).first("count"),
    1
  );
});

test("oversized webhook returns 413", async () => {
  const body = pullRequestPayload();
  const { response, queue } = await sendWebhook({
    body,
    signature: signed(body),
    env: { MAX_WEBHOOK_BODY_BYTES: "32" },
  });

  assert.equal(response.status, 413);
  assert.equal(queue.jobs.length, 0);
});

test("kill switch prevents queueing", async () => {
  const body = pullRequestPayload();
  const { response, queue } = await sendWebhook({
    body,
    signature: signed(body),
    env: { DISABLED: "true" },
  });

  assert.equal(response.status, 202);
  assert.equal(queue.jobs.length, 0);
});

test("queue failure returns 503 and allows the delivery to be retried", async () => {
  const body = pullRequestPayload();
  const queue = queueMock({ failNext: true });
  const request = {
    body,
    deliveryId: "retry-delivery",
    signature: signed(body),
    queue,
  };

  const failed = await sendWebhook(request);
  const retried = await sendWebhook(request);

  assert.equal(failed.response.status, 503);
  assert.equal(retried.response.status, 202);
  assert.equal(queue.attempts, 2);
  assert.equal(queue.jobs.length, 1);
});

test("partial dispatch failure retains pending jobs for scheduled recovery", async () => {
  const body = checkSuitePayload();
  const queue = queueMock({ failAt: 2 });
  const deliveryId = "partial-dispatch";
  const failed = await sendWebhook({
    body,
    deliveryId,
    event: "check_suite",
    signature: signed(body),
    queue,
  });

  assert.equal(failed.response.status, 503);
  assert.equal(queue.jobs.length, 1);

  const deliveryHash = await hash(deliveryId);
  assert.equal(
    await platform.env.DB.prepare(`
      SELECT count(*) AS count
      FROM webhook_deliveries
      WHERE delivery_hash = ?
    `).bind(deliveryHash).first("count"),
    1
  );
  const rowsBeforeRecovery = await platform.env.DB.prepare(`
    SELECT job_id, dispatched_at
    FROM review_jobs
    WHERE delivery_hash = ?
    ORDER BY job_id
  `).bind(deliveryHash).all();
  assert.equal(rowsBeforeRecovery.results.length, 2);
  assert.equal(
    rowsBeforeRecovery.results.filter((row) => row.dispatched_at !== null).length,
    1
  );

  await worker.scheduled({}, {
    ...platform.env,
    ...baseEnv,
    REVIEW_QUEUE: queue,
  });

  assert.equal(queue.jobs.length, 2);
  assert.notEqual(queue.jobs[0], queue.jobs[1]);
  const rowsAfterRecovery = await platform.env.DB.prepare(`
    SELECT dispatched_at
    FROM review_jobs
    WHERE delivery_hash = ?
  `).bind(deliveryHash).all();
  assert.equal(
    rowsAfterRecovery.results.filter((row) => row.dispatched_at !== null).length,
    2
  );
});
