const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { createServer } = require("node:http");
const {
  D1JobOutbox,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/outbox.js");
const {
  D1JobLeaseStore,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/job-lease.js");
const {
  createQueueConsumer,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/queue-consumer.js");
const {
  createCloudflareReviewer,
  isCloudflareReviewerReachable,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/reviewer-adapter.js");
const {
  PROCESSING_LEASE_MS,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/job-lease.js");
const { hash } = require("../../.test-dist/cloudflare-tests/cloudflare/src/storage.js");
const worker = require("../../.test-dist/cloudflare-tests/cloudflare/src/index.js").default;

let platform;
let db;
let outbox;
let leases;

before(async () => {
  const { getPlatformProxy } = await import("wrangler");

  platform = await getPlatformProxy({
    configPath: resolve(__dirname, "../wrangler.jsonc"),
    persist: false,
    remoteBindings: false,
  });
  db = platform.env.DB;
  outbox = new D1JobOutbox(db);
  leases = new D1JobLeaseStore(db);

  for (const file of [
    "0001_initial.sql",
    "0002_rate_limits.sql",
    "0003_job_outbox.sql",
    "0004_processing_leases.sql",
    "0005_processing_retries.sql",
    "0006_idempotent_rate_limit_reservations.sql",
  ]) {
    const sql = readFileSync(
      resolve(__dirname, "../migrations", file),
      "utf8"
    );
    for (const statement of sql.trim().split(/;\s*(?=(?:CREATE|ALTER)\b|$)/i)) {
      if (statement.trim()) await db.prepare(statement).run();
    }
  }
});

after(async () => {
  await platform?.dispose();
});

function review(deliveryId, repo) {
  return {
    kind: "review",
    deliveryId,
    installationId: 7,
    owner: "Example",
    repo,
    repositoryId: 42,
    pullNumber: 11,
    trigger: "pull_request",
  };
}

async function createJob(deliveryId) {
  await outbox.scheduleDelivery(deliveryId, [
    review(deliveryId, `${deliveryId}-repo`),
  ]);
  const deliveryHash = await hash(deliveryId);
  const row = await db.prepare(`
    SELECT job_id FROM review_jobs WHERE delivery_hash = ?
  `).bind(deliveryHash).first();
  return row.job_id;
}

async function jobState(jobId) {
  return db.prepare(`
    SELECT processing_attempts, retry_after, completed_at,
           terminal_failed_at, failure_code, processing_lease_until
    FROM review_jobs WHERE job_id = ?
  `).bind(jobId).first();
}

function message(body, attempts = 1) {
  return {
    body,
    attempts,
    acknowledged: false,
    retryOptions: undefined,
    ack() {
      this.acknowledged = true;
    },
    retry(options) {
      this.retryOptions = options;
    },
  };
}

function consume(item, reviewer) {
  return createQueueConsumer({ review: reviewer })(
    { messages: [item] },
    { DB: db }
  );
}

async function withMockReviewer(handler, run) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

function consumeWithReviewer(item, reviewer) {
  return createQueueConsumer(reviewer)(
    { messages: [item] },
    { DB: db }
  );
}

test("queue pause defers jobs before claiming leases while disabled or reviewer is unavailable", async () => {
  const pausedEnvironments = [
    { DISABLED: "true" },
    { DISABLED: "false", REVIEWER_URL: undefined },
  ];
  for (const [index, env] of pausedEnvironments.entries()) {
    const jobId = await createJob(`consumer-paused-${index}`);
    const item = message(jobId);
    await worker.queue({ messages: [item] }, { DB: db, ...env });

    assert.deepEqual(item.retryOptions, { delaySeconds: 60 });
    assert.equal(item.acknowledged, false);
    const state = await jobState(jobId);
    assert.equal(state.processing_attempts, 0);
    assert.equal(state.processing_lease_until, null);
  }
});

test("reviewer readiness uses a bounded, redirect-free health request", async () => {
  await withMockReviewer((request, response) => {
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/health");
    assert.equal(request.headers.authorization, undefined);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok" }));
  }, async (url) => {
    assert.equal(
      await isCloudflareReviewerReachable({
        REVIEWER_URL: url,
        REVIEWER_SHARED_SECRET: "readiness-test-secret",
      }),
      true
    );
  });

  let redirectedRequests = 0;
  let redirectTarget;
  await withMockReviewer((request, response) => {
    if (request.url === "/target") {
      redirectedRequests += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "ok" }));
      return;
    }
    response.writeHead(302, { location: redirectTarget });
    response.end();
  }, async (url) => {
    redirectTarget = `${new URL(url).origin}/target`;
    assert.equal(
      await isCloudflareReviewerReachable({
        REVIEWER_URL: url,
        REVIEWER_SHARED_SECRET: "readiness-test-secret",
      }),
      false
    );
    assert.equal(redirectedRequests, 0);
  });

  assert.equal(await isCloudflareReviewerReachable({}), false);
});

function deferred() {
  let resolve;
  const promise = new Promise((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function withFakeAdapterTimers(run) {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const timers = [];
  global.setTimeout = (callback, delay, ...args) => {
    if (delay === 4 * 60 * 1000 || delay === PROCESSING_LEASE_MS / 3) {
      const timer = { callback, delay, args, cleared: false };
      timers.push(timer);
      return timer;
    }
    return originalSetTimeout(callback, delay, ...args);
  };
  global.clearTimeout = (timer) => {
    if (timer && typeof timer === "object" && "callback" in timer) {
      timer.cleared = true;
      return;
    }
    originalClearTimeout(timer);
  };
  try {
    await run(timers);
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
}

test("processes a successful job once and acknowledges duplicate delivery", async () => {
  const jobId = await createJob("consumer-duplicate");
  const reviewed = [];
  const reviewer = async (job) => reviewed.push(job);
  const first = message(jobId);

  await consume(first, reviewer);
  assert.equal(first.acknowledged, true);
  assert.deepEqual(reviewed, [{
    ...review("consumer-duplicate", "consumer-duplicate-repo"),
    generation: 1,
  }]);

  const duplicate = message(jobId);
  await consume(duplicate, reviewer);
  assert.equal(duplicate.acknowledged, true);
  assert.equal(reviewed.length, 1);
});

test("retries a job while another delivery holds its processing lease", async () => {
  const jobId = await createJob("consumer-busy");
  const heldLease = await leases.claim(jobId);
  assert.equal(heldLease.status, "acquired");
  if (heldLease.status !== "acquired") return;
  const attemptsBeforeBusyDelivery = (await jobState(jobId)).processing_attempts;

  const busy = message(jobId);
  await consume(busy, async () => assert.fail("busy job must not be reviewed"));
  assert.deepEqual(busy.retryOptions, { delaySeconds: 60 });
  assert.equal((await jobState(jobId)).processing_attempts, attemptsBeforeBusyDelivery);

  assert.equal(await leases.release(jobId, heldLease.token), true);
  const retried = message(jobId, 2);
  await consume(retried, async () => {});
  assert.equal(retried.acknowledged, true);
});

test("releases a failed job lease and allows a later attempt to complete", async () => {
  const jobId = await createJob("consumer-recovery");
  const failed = message(jobId);
  await consume(failed, async () => {
    throw new Error("private provider response");
  });
  assert.deepEqual(failed.retryOptions, { delaySeconds: 30 });
  assert.doesNotMatch(JSON.stringify(failed), /private provider response/);
  const failedState = await jobState(jobId);
  assert.equal(failedState.processing_attempts, 1);
  assert.equal(failedState.failure_code, null);
  assert.ok(failedState.retry_after > Date.now());

  await db.prepare(`
    UPDATE review_jobs SET retry_after = ? WHERE job_id = ?
  `).bind(Date.now() - 1, jobId).run();
  const recovered = message(jobId, 2);
  await consume(recovered, async () => {});
  assert.equal(recovered.acknowledged, true);
  assert.equal((await leases.claim(jobId)).status, "completed");
});

test("exposes the job ID, lease token, and lease renewal to the reviewer", async () => {
  const jobId = await createJob("consumer-renewal");
  const processed = message(jobId);
  let ownership;
  await consume(processed, async (_job, lease) => {
    ownership = lease;
    assert.equal(await lease.renewLease(), true);
  });
  assert.equal(processed.acknowledged, true);
  assert.equal(ownership.jobId, jobId);
  assert.match(ownership.leaseToken, /^[0-9a-f-]{36}$/);
  assert.equal(await leases.renew(jobId, ownership.leaseToken), false);
});

test("acknowledges malformed queue IDs and invalid stored payloads", async () => {
  const malformedId = message("not-a-job-id");
  await consume(malformedId, async () => assert.fail("invalid ID must not be reviewed"));
  assert.equal(malformedId.acknowledged, true);

  const jobId = await createJob("consumer-invalid-payload");
  await db.prepare(`
    UPDATE review_jobs SET payload_json = ? WHERE job_id = ?
  `).bind("{}", jobId).run();
  const invalidPayload = message(jobId);
  await consume(invalidPayload, async () => assert.fail("invalid job must not be reviewed"));
  assert.equal(invalidPayload.acknowledged, true);
  assert.equal((await leases.claim(jobId)).status, "terminal_failed");
});

test("records terminal failure instead of acknowledging an exhausted job silently", async () => {
  const jobId = await createJob("consumer-bounded-retries");
  let exhausted;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    exhausted = message(jobId, attempt);
    await consume(exhausted, async () => {
      throw new Error("private transient failure");
    });
    if (attempt < 5) {
      assert.deepEqual(exhausted.retryOptions, {
        delaySeconds: 30 * 2 ** (attempt - 1),
      });
      await db.prepare(`
        UPDATE review_jobs SET retry_after = ? WHERE job_id = ?
      `).bind(Date.now() - 1, jobId).run();
    }
  }
  assert.equal(exhausted.acknowledged, true);
  assert.equal(exhausted.retryOptions, undefined);
  const state = await jobState(jobId);
  assert.equal(state.processing_attempts, 5);
  assert.ok(state.terminal_failed_at > 0);
  assert.equal(state.failure_code, "review_failed");
  assert.equal(state.retry_after, null);

  const duplicate = message(jobId);
  await consume(duplicate, async () => assert.fail("terminal job must not run"));
  assert.equal(duplicate.acknowledged, true);
});

test("redispatches dispatched jobs after expired leases and respects completion and failure", async () => {
  await db.prepare(`
    UPDATE review_jobs
    SET dispatched_at = ?, lease_token = NULL, lease_until = NULL
  `).bind(Date.now()).run();
  const completedId = await createJob("consumer-completed-no-redispatch");
  const sent = [];
  const queue = { async send(id) { sent.push(id); } };
  assert.equal(await outbox.dispatchPending(queue), 1);
  const completedClaim = await leases.claim(completedId);
  assert.equal(completedClaim.status, "acquired");
  if (completedClaim.status !== "acquired") return;
  assert.equal(await leases.complete(completedId, completedClaim.token), true);

  const recoveredId = await createJob("consumer-expired-lease-recovery");
  assert.equal(await outbox.dispatchPending(queue), 1);
  const recoveredClaim = await leases.claim(recoveredId);
  assert.equal(recoveredClaim.status, "acquired");
  if (recoveredClaim.status !== "acquired") return;
  await db.prepare(`
    UPDATE review_jobs
    SET processing_attempts = 3, processing_lease_token = NULL,
        processing_lease_until = NULL, retry_after = NULL,
        dispatched_at = ?, lease_until = NULL
    WHERE job_id = ?
  `).bind(Date.now() - 5 * 60 * 1000, recoveredId).run();
  assert.equal(await outbox.dispatchPending(queue), 1);
  assert.equal(sent.filter((id) => id === recoveredId).length, 2);

  const activeId = await createJob("consumer-active-lease-no-redispatch");
  assert.equal(await outbox.dispatchPending(queue), 1);
  const activeClaim = await leases.claim(activeId);
  assert.equal(activeClaim.status, "acquired");
  if (activeClaim.status !== "acquired") return;
  await db.prepare(`
    UPDATE review_jobs SET dispatched_at = ?, lease_until = NULL
    WHERE job_id = ?
  `).bind(Date.now() - 5 * 60 * 1000, activeId).run();
  assert.equal(await outbox.dispatchPending(queue), 0);
  assert.equal(sent.filter((id) => id === activeId).length, 1);

  const retryId = await createJob("consumer-durable-backoff");
  assert.equal(await outbox.dispatchPending(queue), 1);
  const retryClaim = await leases.claim(retryId);
  assert.equal(retryClaim.status, "acquired");
  if (retryClaim.status !== "acquired") return;
  const retryResult = await leases.recordFailure(
    retryId,
    retryClaim.token,
    retryClaim.attempts,
    "review_failed"
  );
  assert.equal(retryResult.status, "retry");
  assert.equal(await outbox.dispatchPending(queue), 0);
  await db.prepare(`
    UPDATE review_jobs SET retry_after = ?, dispatched_at = ? WHERE job_id = ?
  `).bind(Date.now() - 1, Date.now() - 2, retryId).run();
  assert.equal(await outbox.dispatchPending(queue), 1);
  assert.equal(sent.filter((id) => id === retryId).length, 2);

  const failedId = await createJob("consumer-terminal-no-redispatch");
  assert.equal(await outbox.dispatchPending(queue), 1);
  const failedClaim = await leases.claim(failedId);
  assert.equal(failedClaim.status, "acquired");
  if (failedClaim.status !== "acquired") return;
  await db.prepare(`
    UPDATE review_jobs
    SET processing_attempts = 5, processing_lease_until = ?, lease_until = NULL
    WHERE job_id = ?
  `).bind(Date.now() - 1, failedId).run();
  assert.equal(await outbox.dispatchPending(queue), 0);
  const state = await jobState(failedId);
  assert.ok(state.terminal_failed_at > 0);
  assert.equal(state.failure_code, "attempts_exhausted");
  assert.equal(sent.includes(completedId), true);
  assert.equal(sent.filter((id) => id === completedId).length, 1);
});

test("HTTP reviewer receives only job ownership and completes the durable job", async () => {
  const jobId = await createJob("consumer-http-reviewer-success");
  const requestSecret = "mock-reviewer-secret";

  await withMockReviewer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/review");
    assert.equal(request.headers.authorization, `Bearer ${requestSecret}`);
    assert.equal(request.headers["content-type"], "application/json");
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.deepEqual(Object.keys(body).sort(), ["jobId", "leaseToken"]);
    assert.equal(body.jobId, jobId);
    assert.match(body.leaseToken, /^[0-9a-f-]{36}$/);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "completed" }));
  }, async (url) => {
    const completed = message(jobId);
    await consumeWithReviewer(completed, createCloudflareReviewer({
      REVIEWER_URL: url,
      REVIEWER_SHARED_SECRET: requestSecret,
    }));
    assert.equal(completed.acknowledged, true);
    assert.equal((await jobState(jobId)).completed_at > 0, true);
  });
});

test("HTTP reviewer failures use durable retries and never follow redirects", async () => {
  const jobId = await createJob("consumer-http-reviewer-redirect");
  let redirectedRequests = 0;
  await withMockReviewer((_request, response) => {
    redirectedRequests += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "completed" }));
  }, async (redirectTarget) => {
    await withMockReviewer((_request, response) => {
      response.writeHead(302, {
        location: `${redirectTarget}/leaked`,
      });
      response.end("private response body");
    }, async (url) => {
      const item = message(jobId);
      await consumeWithReviewer(item, createCloudflareReviewer({
        REVIEWER_URL: url,
        REVIEWER_SHARED_SECRET: "redirect-test-secret",
      }));
      assert.deepEqual(item.retryOptions, { delaySeconds: 30 });
      assert.equal(item.acknowledged, false);
      const state = await jobState(jobId);
      assert.equal(state.processing_attempts, 1);
      assert.equal(state.failure_code, null);
      assert.ok(state.retry_after > Date.now());
    });
  });
  assert.equal(redirectedRequests, 0);
});

test("HTTP reviewer requires an exact completed response and configured credentials", async () => {
  const jobId = await createJob("consumer-http-reviewer-incomplete");
  await withMockReviewer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "pending" }));
  }, async (url) => {
    const incomplete = message(jobId);
    await consumeWithReviewer(incomplete, createCloudflareReviewer({
      REVIEWER_URL: url,
      REVIEWER_SHARED_SECRET: "incomplete-test-secret",
    }));
    assert.deepEqual(incomplete.retryOptions, { delaySeconds: 30 });
    await db.prepare(`
      UPDATE review_jobs SET retry_after = ? WHERE job_id = ?
    `).bind(Date.now() - 1, jobId).run();
    const missingConfig = message(jobId);
    await consumeWithReviewer(missingConfig, createCloudflareReviewer({}));
    assert.deepEqual(missingConfig.retryOptions, { delaySeconds: 60 });
    assert.equal((await jobState(jobId)).processing_attempts, 1);
  });
});

test("in-flight lease renewal does not schedule another timer after review cleanup", async () => {
  const requestReceived = deferred();
  const sendResponse = deferred();
  const renewalStarted = deferred();
  const finishRenewal = deferred();

  await withMockReviewer(async (request, response) => {
    for await (const _chunk of request) {
      // Consume the request before holding the response.
    }
    requestReceived.resolve();
    await sendResponse.promise;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "completed" }));
  }, async (url) => {
    await withFakeAdapterTimers(async (timers) => {
      const reviewer = createCloudflareReviewer({
        REVIEWER_URL: url,
        REVIEWER_SHARED_SECRET: "renewal-race-secret",
      });
      const reviewing = reviewer.review(review("renewal-race", "repo"), {
        jobId: "a".repeat(64),
        leaseToken: "00000000-0000-4000-8000-000000000001",
        renewLease() {
          renewalStarted.resolve();
          return finishRenewal.promise;
        },
      });

      await requestReceived.promise;
      const renewalTimer = timers.find(
        (timer) => timer.delay === PROCESSING_LEASE_MS / 3
      );
      assert.ok(renewalTimer);
      renewalTimer.callback(...renewalTimer.args);
      await renewalStarted.promise;
      sendResponse.resolve();
      await reviewing;
      finishRenewal.resolve(true);
      await Promise.resolve();
      await Promise.resolve();

      assert.equal(
        timers.filter((timer) => timer.delay === PROCESSING_LEASE_MS / 3).length,
        1
      );
      assert.equal(renewalTimer.cleared, true);
    });
  });
});

test("timeout raised while reading the response body prevents completion", async () => {
  const bodyReadStarted = deferred();
  const finishBody = deferred();
  const originalFetch = global.fetch;
  let requestSignal;

  await withFakeAdapterTimers(async (timers) => {
    global.fetch = async (_url, init) => {
      requestSignal = init.signal;
      const body = new ReadableStream({
        pull(controller) {
          bodyReadStarted.resolve();
          return finishBody.promise.then(() => {
            controller.enqueue(
              new TextEncoder().encode(JSON.stringify({ status: "completed" }))
            );
            controller.close();
          });
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    try {
      const reviewer = createCloudflareReviewer({
        REVIEWER_URL: "http://localhost:3000",
        REVIEWER_SHARED_SECRET: "timeout-race-secret",
      });
      const reviewing = reviewer.review(review("timeout-race", "repo"), {
        jobId: "b".repeat(64),
        leaseToken: "00000000-0000-4000-8000-000000000002",
        async renewLease() {
          return true;
        },
      });

      await bodyReadStarted.promise;
      const timeout = timers.find((timer) => timer.delay === 4 * 60 * 1000);
      assert.ok(timeout);
      timeout.callback(...timeout.args);
      finishBody.resolve();
      await assert.rejects(reviewing, /Reviewer request timed out/);
      assert.equal(requestSignal.aborted, true);
      assert.equal(timeout.cleared, true);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test("missing reviewer configuration retries without consuming processing attempts", async () => {
  const jobId = await createJob("consumer-http-reviewer-missing-config");
  const reviewer = createCloudflareReviewer({});

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const item = message(jobId, attempt + 1);
    await consumeWithReviewer(item, reviewer);
    assert.deepEqual(item.retryOptions, { delaySeconds: 60 });
    assert.equal(item.acknowledged, false);
  }

  assert.equal((await jobState(jobId)).processing_attempts, 0);
});

test("claim atomically terminalizes expired exhausted jobs", async () => {
  const jobId = await createJob("consumer-exhausted-claim");
  await db.prepare(`
    UPDATE review_jobs
    SET processing_attempts = 5, processing_lease_token = ?,
        processing_lease_until = ?
    WHERE job_id = ?
  `).bind("expired-test-token", Date.now() - 1, jobId).run();

  assert.deepEqual(await leases.claim(jobId), { status: "terminal_failed" });
  const state = await jobState(jobId);
  assert.ok(state.terminal_failed_at > 0);
  assert.equal(state.failure_code, "attempts_exhausted");
  assert.equal(state.processing_lease_until, null);
});

test("dispatch finalization preserves retry_after changes made during queue send", async () => {
  await db.prepare(`
    UPDATE review_jobs
    SET dispatched_at = ?, lease_token = NULL, lease_until = NULL
  `).bind(Date.now()).run();
  const jobId = await createJob("consumer-preserve-backoff");
  const retryAfter = Date.now() + 10 * 60 * 1000;
  const queue = {
    async send(id) {
      assert.equal(id, jobId);
      await db.prepare(`
        UPDATE review_jobs SET retry_after = ? WHERE job_id = ?
      `).bind(retryAfter, id).run();
    },
  };

  assert.equal(await outbox.dispatchPending(queue), 1);
  assert.equal((await jobState(jobId)).retry_after, retryAfter);
});
