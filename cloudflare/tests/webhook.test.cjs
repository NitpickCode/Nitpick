const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { resolve } = require("node:path");
const { hash } = require("../../.test-dist/cloudflare-tests/cloudflare/src/storage.js");
const {
  D1JobLeaseStore,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/job-lease.js");
const {
  repositoryHash,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/storage.js");
const {
  D1StorageAdapter,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/storage.js");
const {
  D1RateLimiter,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/rate-limit.js");

const worker = require("../../.test-dist/cloudflare-tests/cloudflare/src/index.js").default;
const secret = "integration-test-secret-not-a-real-credential";
const baseEnv = {
  GITHUB_APP_ID: "123",
  GITHUB_WEBHOOK_SECRET: secret,
  REVIEWER_SHARED_SECRET: "integration-reviewer-secret",
};

let platform;
let reviewerServer;
let nextInstallationId = 912000;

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
    "0006_idempotent_rate_limit_reservations.sql",
  ]) {
    const sql = readFileSync(resolve(__dirname, "../migrations", file), "utf8");

    for (const statement of sql.trim().split(/;\s*(?=(?:CREATE|ALTER)\b|$)/i)) {
      if (statement.trim()) {
        await platform.env.DB.prepare(statement).run();
      }
    }
  }

  reviewerServer = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok" }));
  });
  reviewerServer.listen(0, "127.0.0.1");
  await once(reviewerServer, "listening");
  baseEnv.REVIEWER_URL = `http://127.0.0.1:${reviewerServer.address().port}`;
});

after(async () => {
  if (reviewerServer) {
    reviewerServer.close();
    await once(reviewerServer, "close");
  }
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

async function createAuthorizedJob(
  deliveryId,
  trigger = "pull_request",
  repositoryIdentity = {}
) {
  const payload = JSON.parse(
    trigger === "check_suite" ? checkSuitePayload() : pullRequestPayload()
  );
  if (repositoryIdentity.installationId !== undefined) {
    payload.installation.id = repositoryIdentity.installationId;
  }
  payload.repository.owner.login =
    repositoryIdentity.owner ?? `owner-${deliveryId}`;
  payload.repository.name =
    repositoryIdentity.repo ?? `repo-${deliveryId}`;
  payload.repository.full_name =
    `${payload.repository.owner.login}/${payload.repository.name}`;
  const body = JSON.stringify(payload);
  const { response, queue } = await sendWebhook({
    body,
    deliveryId,
    event: trigger,
    signature: signed(body),
  });
  assert.equal(response.status, 202);
  assert.ok(queue.jobs.length >= 1);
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

async function callState(ownership, operation, { secret = "state-secret", env = {} } = {}) {
  const body = { ...ownership, ...operation };
  return worker.fetch(
    new Request("https://worker.test/internal/jobs/state", {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    {
      ...platform.env,
      ...baseEnv,
      REVIEWER_STATE_SECRET: "state-secret",
      ...env,
      REVIEW_QUEUE: queueMock(),
    }
  );
}

async function createAuthorizedInstallationJob(deliveryId, action = "created") {
  const body = JSON.stringify({
    action,
    installation: { id: nextInstallationId++ },
    sender: { login: "test-user", type: "User" },
  });
  const { response, queue } = await sendWebhook({
    body,
    deliveryId,
    event: "installation",
    signature: signed(body),
  });
  assert.equal(response.status, 202);
  assert.equal(queue.jobs.length, 1);
  const jobId = queue.jobs[0];
  const claim = await new D1JobLeaseStore(platform.env.DB).claim(jobId);
  assert.equal(claim.status, "acquired");
  if (claim.status !== "acquired") throw new Error("Could not claim test installation job.");
  return { jobId, leaseToken: claim.token, job: claim.job };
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

test("state API checks current generation and installation state from the stored review job", async () => {
  const created = await createAuthorizedJob("state-review-access");
  const ownership = { jobId: created.jobId, leaseToken: created.leaseToken };

  const current = await callState(ownership, { operation: "is_current" });
  assert.equal(current.status, 200);
  assert.equal(current.headers.get("cache-control"), "no-store");
  assert.deepEqual(await current.json(), { current: true });

  const installationEnabled = await callState(ownership, {
    operation: "is_installation_enabled",
  });
  assert.deepEqual(await installationEnabled.json(), { enabled: true });

  const repoHash = await repositoryHash(created.job.owner, created.job.repo);
  await platform.env.DB.prepare(`
    UPDATE review_generations
    SET generation = ?
    WHERE repository_hash = ? AND pull_number = ?
  `).bind(created.job.generation + 1, repoHash, created.job.pullNumber).run();
  const stale = await callState(ownership, { operation: "is_current" });
  assert.deepEqual(await stale.json(), { current: false });

  const forbiddenMutation = await callState(ownership, {
    operation: "set_installation_enabled",
    enabled: false,
  });
  assert.equal(forbiddenMutation.status, 409);
});

test("state API requires the dedicated reviewer state secret", async () => {
  const body = JSON.stringify({
    jobId: "a".repeat(64),
    leaseToken: "00000000-0000-4000-8000-000000000001",
    operation: "get_job",
  });
  const missingSecret = await worker.fetch(
    new Request("https://worker.test/internal/jobs/state", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
    { ...platform.env, REVIEW_QUEUE: queueMock() }
  );
  assert.equal(missingSecret.status, 503);
  assert.equal(missingSecret.headers.get("cache-control"), "no-store");

  const wrongSecret = await worker.fetch(
    new Request("https://worker.test/internal/jobs/state", {
      method: "POST",
      headers: {
        authorization: "Bearer reviewer-shared-secret",
        "content-type": "application/json",
      },
      body,
    }),
    {
      ...platform.env,
      REVIEWER_SHARED_SECRET: "reviewer-shared-secret",
      REVIEWER_STATE_SECRET: "different-state-secret",
      REVIEW_QUEUE: queueMock(),
    }
  );
  assert.equal(wrongSecret.status, 401);
});

test("state API updates installation state only for an owned installation job", async () => {
  const created = await createAuthorizedInstallationJob("state-installation-access");
  const ownership = { jobId: created.jobId, leaseToken: created.leaseToken };
  const update = await callState(ownership, {
    operation: "set_installation_enabled",
    enabled: true,
  });
  assert.equal(update.status, 200);
  assert.equal(update.headers.get("cache-control"), "no-store");
  assert.deepEqual(await update.json(), { updated: true });
  const status = await platform.env.DB.prepare(`
    SELECT enabled FROM installation_status WHERE installation_id = ?
  `).bind(created.job.installationId).first("enabled");
  assert.equal(status, 1);

  const forbiddenRateLimit = await callState(ownership, {
    operation: "check_and_record_rate_limit",
  });
  assert.equal(forbiddenRateLimit.status, 409);
});

test("installation action determines state and contradictory updates are rejected", async () => {
  const created = await createAuthorizedInstallationJob("state-installation-mismatch");
  const ownership = { jobId: created.jobId, leaseToken: created.leaseToken };

  const contradictory = await callState(ownership, {
    operation: "set_installation_enabled",
    enabled: false,
  });
  assert.equal(contradictory.status, 409);

  const directContradiction = await new D1StorageAdapter(platform.env.DB)
    .setInstallationEnabledForOwnedJob(created.jobId, created.leaseToken, false);
  assert.equal(directContradiction, false);
  const noMutation = await platform.env.DB.prepare(`
    SELECT enabled FROM installation_status WHERE installation_id = ?
  `).bind(created.job.installationId).first();
  assert.equal(noMutation, null);

  const deleted = await createAuthorizedInstallationJob(
    "state-installation-deleted",
    "deleted"
  );
  const deletedResult = await callState({
    jobId: deleted.jobId,
    leaseToken: deleted.leaseToken,
  }, {
    operation: "set_installation_enabled",
    enabled: false,
  });
  assert.equal(deletedResult.status, 200);
  const disabled = await platform.env.DB.prepare(`
    SELECT enabled FROM installation_status WHERE installation_id = ?
  `).bind(deleted.job.installationId).first("enabled");
  assert.equal(disabled, 0);
});

test("state API atomically rejects expired mutation ownership", async () => {
  const created = await createAuthorizedInstallationJob("state-expired-mutation");
  await platform.env.DB.prepare(`
    INSERT INTO installation_status (installation_id, enabled)
    VALUES (?, 1)
    ON CONFLICT(installation_id) DO UPDATE SET enabled = 1
  `).bind(created.job.installationId).run();
  await platform.env.DB.prepare(`
    UPDATE review_jobs SET processing_lease_until = ? WHERE job_id = ?
  `).bind(Date.now() - 1, created.jobId).run();

  const response = await callState(
    { jobId: created.jobId, leaseToken: created.leaseToken },
    { operation: "set_installation_enabled", enabled: false }
  );
  assert.equal(response.status, 409);
  const row = await platform.env.DB.prepare(`
    SELECT enabled FROM installation_status WHERE installation_id = ?
  `).bind(created.job.installationId).first();
  assert.equal(row.enabled, 1);
});

test("state API preserves review cooldown and records limits atomically", async () => {
  const created = await createAuthorizedJob("state-rate-limit");
  const ownership = { jobId: created.jobId, leaseToken: created.leaseToken };
  const first = await callState(ownership, {
    operation: "check_and_record_rate_limit",
  });
  assert.deepEqual(await first.json(), { decision: { allowed: true } });
  const firstReservation = await platform.env.DB.prepare(`
    SELECT requested_at FROM rate_limit_reservations
    WHERE repository_hash = ? AND pull_number = ?
  `).bind(
    await repositoryHash(created.job.owner, created.job.repo),
    created.job.pullNumber
  ).first();
  assert.ok(Math.abs(firstReservation.requested_at - Date.now()) < 5000);

  const manipulatedRequest = await callState(ownership, {
    operation: "check_and_record_rate_limit",
    now: "2000-01-01T00:00:00.000Z",
    bypassCooldown: true,
  });
  assert.equal(manipulatedRequest.status, 400);
  assert.equal(
    await platform.env.DB.prepare(`
      SELECT count(*) AS count FROM rate_limit_reservations
      WHERE repository_hash = ? AND pull_number = ?
    `).bind(
      await repositoryHash(created.job.owner, created.job.repo),
      created.job.pullNumber
    ).first("count"),
    1
  );

  const repeated = await callState(ownership, {
    operation: "check_and_record_rate_limit",
  });
  assert.deepEqual(await repeated.json(), {
    decision: { allowed: true },
  });

  await platform.env.DB.prepare(`
    UPDATE review_jobs SET processing_lease_until = ? WHERE job_id = ?
  `).bind(Date.now() - 1, created.jobId).run();
  const rejected = await callState(ownership, {
    operation: "check_and_record_rate_limit",
  });
  assert.equal(rejected.status, 409);
});

test("failed durable reviews reuse their rate reservation on retry within cooldown", async () => {
  const identity = { installationId: nextInstallationId++ };
  const created = await createAuthorizedJob(
    "state-rate-limit-retry",
    "pull_request",
    identity
  );
  const limiter = new D1RateLimiter(platform.env.DB, {
    installationDailyReviewCap: 1,
    repositoryDailyReviewCap: 1,
    pullRequestCooldownMs: 60 * 60 * 1000,
  });
  const initial = await limiter.checkAndRecordForOwnedJob(
    created.jobId,
    created.leaseToken,
    created.job
  );
  assert.deepEqual(initial, {
    authorized: true,
    decision: { allowed: true },
  });

  const failed = await new D1JobLeaseStore(platform.env.DB).recordFailure(
    created.jobId,
    created.leaseToken,
    1,
    "review_failed"
  );
  assert.equal(failed.status, "retry");

  const staleReuse = await limiter.checkAndRecordForOwnedJob(
    created.jobId,
    created.leaseToken,
    created.job
  );
  assert.equal(staleReuse.authorized, false);

  await platform.env.DB.prepare(`
    UPDATE review_jobs SET retry_after = 0 WHERE job_id = ?
  `).bind(created.jobId).run();
  const retry = await new D1JobLeaseStore(platform.env.DB).claim(created.jobId);
  assert.equal(retry.status, "acquired");
  if (retry.status !== "acquired") throw new Error("Could not claim review retry.");
  assert.equal(retry.attempts, 2);

  const repeated = await limiter.checkAndRecordForOwnedJob(
    created.jobId,
    retry.token,
    retry.job
  );
  assert.deepEqual(repeated, {
    authorized: true,
    decision: { allowed: true },
  });
  const retryResponse = await callState(
    { jobId: created.jobId, leaseToken: retry.token },
    { operation: "check_and_record_rate_limit" }
  );
  assert.deepEqual(await retryResponse.json(), {
    decision: { allowed: true },
  });
  assert.equal(
    await platform.env.DB.prepare(`
      SELECT count(*) AS count
      FROM rate_limit_reservations
      WHERE durable_job_id = ?
    `).bind(created.jobId).first("count"),
    1
  );
  assert.equal(
    await new D1JobLeaseStore(platform.env.DB).complete(created.jobId, retry.token),
    true
  );

  const distinct = await createAuthorizedJob(
    "state-rate-limit-distinct-job",
    "pull_request",
    {
      ...identity,
      owner: created.job.owner,
      repo: created.job.repo,
    }
  );
  const distinctResult = await limiter.checkAndRecordForOwnedJob(
    distinct.jobId,
    distinct.leaseToken,
    distinct.job
  );
  assert.equal(distinctResult.authorized, true);
  assert.equal(distinctResult.decision.allowed, false);
  assert.match(distinctResult.decision.reason, /cooldown/);
});

test("cooldown bypass eligibility comes from the authoritative review trigger", async () => {
  const regular = await createAuthorizedJob("state-cooldown-bypass-denied");
  const regularOwnership = {
    jobId: regular.jobId,
    leaseToken: regular.leaseToken,
  };
  assert.deepEqual(
    await (await callState(regularOwnership, {
      operation: "check_and_record_rate_limit",
    })).json(),
    { decision: { allowed: true } }
  );
  assert.equal(
    (await callState(regularOwnership, {
      operation: "check_and_record_rate_limit",
      bypassCooldown: true,
    })).status,
    400
  );
  assert.deepEqual(
    await (await callState(regularOwnership, {
      operation: "check_and_record_rate_limit",
    })).json(),
    { decision: { allowed: true } }
  );

  const ci = await createAuthorizedJob("state-cooldown-bypass-allowed", "check_suite");
  const ciOwnership = { jobId: ci.jobId, leaseToken: ci.leaseToken };
  assert.deepEqual(
    await (await callState(ciOwnership, {
      operation: "check_and_record_rate_limit",
    })).json(),
    { decision: { allowed: true } }
  );
  assert.deepEqual(
    await (await callState(ciOwnership, {
      operation: "check_and_record_rate_limit",
    })).json(),
    { decision: { allowed: true } }
  );
});

test("internal routes use no-store and unknown operations fail closed", async () => {
  const notFound = await worker.fetch(
    new Request("https://worker.test/internal/not-an-api"),
    { ...platform.env, REVIEW_QUEUE: queueMock() }
  );
  assert.equal(notFound.status, 404);
  assert.equal(notFound.headers.get("cache-control"), "no-store");

  const created = await createAuthorizedJob("state-unknown-operation");
  const invalid = await callState(
    { jobId: created.jobId, leaseToken: created.leaseToken },
    { operation: "query_database" }
  );
  assert.equal(invalid.status, 400);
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

test("durable scheduling acknowledges queue failure for scheduled recovery", async () => {
  const body = pullRequestPayload();
  const queue = queueMock({ failNext: true });
  const result = await sendWebhook({
    body,
    deliveryId: "retry-delivery",
    signature: signed(body),
    queue,
  });

  assert.equal(result.response.status, 202);
  assert.equal(queue.attempts, 1);
  assert.equal(queue.jobs.length, 0);

  await worker.scheduled({}, {
    ...platform.env,
    ...baseEnv,
    REVIEW_QUEUE: queue,
  });

  assert.equal(queue.attempts, 2);
  assert.equal(queue.jobs.length, 1);
});

test("partial dispatch failure retains pending jobs for scheduled recovery", async () => {
  const body = checkSuitePayload();
  const queue = queueMock({ failAt: 2 });
  const deliveryId = "partial-dispatch";
  const accepted = await sendWebhook({
    body,
    deliveryId,
    event: "check_suite",
    signature: signed(body),
    queue,
  });

  assert.equal(accepted.response.status, 202);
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

test("reviewer readiness gates webhook scheduling and scheduled recovery", async () => {
  const unavailableBody = pullRequestPayload();
  const unavailableQueue = queueMock();
  const unavailableDeliveryId = "reviewer-not-ready-webhook";
  const unavailableWebhook = await sendWebhook({
    body: unavailableBody,
    deliveryId: unavailableDeliveryId,
    signature: signed(unavailableBody),
    env: { REVIEWER_URL: undefined },
    queue: unavailableQueue,
  });
  assert.equal(unavailableWebhook.response.status, 202);
  assert.equal(unavailableQueue.attempts, 0);

  const deliveryHash = await hash(unavailableDeliveryId);
  const scheduledJobs = await platform.env.DB.prepare(`
    SELECT count(*) AS count
    FROM review_jobs
    WHERE delivery_hash = ? AND dispatched_at IS NULL
  `).bind(deliveryHash).first("count");
  assert.equal(scheduledJobs, 1);

  const queue = queueMock();
  await worker.scheduled({}, {
    ...platform.env,
    ...baseEnv,
    REVIEWER_URL: undefined,
    REVIEW_QUEUE: queue,
  });
  assert.equal(queue.attempts, 0);

  await worker.scheduled({}, {
    ...platform.env,
    ...baseEnv,
    REVIEW_QUEUE: queue,
  });
  assert.equal(queue.attempts, 1);
  assert.equal(queue.jobs.length, 1);

  const dispatched = await platform.env.DB.prepare(`
    SELECT count(*) AS count
    FROM review_jobs
    WHERE delivery_hash = ? AND dispatched_at IS NOT NULL
  `).bind(deliveryHash).first("count");
  assert.equal(dispatched, 1);
});

test("worker readiness reports whether the reviewer health endpoint is reachable", async () => {
  const ready = await worker.fetch(new Request("https://worker.test/ready"), {
    ...platform.env,
    ...baseEnv,
  });
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { status: "ready" });

  const unavailable = await worker.fetch(
    new Request("https://worker.test/ready"),
    { ...platform.env, ...baseEnv, REVIEWER_URL: undefined }
  );
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  assert.deepEqual(await unavailable.json(), { status: "not_ready" });
});
