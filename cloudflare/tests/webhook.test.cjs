const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { hash } = require("../../.test-dist/cloudflare-tests/cloudflare/src/storage.js");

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

test("health endpoint returns 200", async () => {
  const response = await worker.fetch(
    new Request("https://worker.test/health"),
    { ...platform.env, ...baseEnv, REVIEW_QUEUE: queueMock() }
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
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
