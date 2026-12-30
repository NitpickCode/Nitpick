const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const {
  D1JobOutbox,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/outbox.js");
const {
  D1JobLeaseStore,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/job-lease.js");
const { hash, repositoryHash } = require("../../.test-dist/cloudflare-tests/cloudflare/src/storage.js");

let platform;
let db;
let outbox;
let leaseStore;

before(async () => {
  const { getPlatformProxy } = await import("wrangler");

  platform = await getPlatformProxy({
    configPath: resolve(__dirname, "../wrangler.jsonc"),
    persist: false,
    remoteBindings: false,
  });

  db = platform.env.DB;
  outbox = new D1JobOutbox(db);
  leaseStore = new D1JobLeaseStore(db);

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
      if (statement.trim()) {
        await db.prepare(statement).run();
      }
    }
  }
});

after(async () => {
  await platform?.dispose();
});

function review(deliveryId, overrides = {}) {
  return {
    kind: "review",
    deliveryId,
    installationId: 7,
    owner: "Example",
    repo: "Repo",
    repositoryId: 42,
    pullNumber: 11,
    trigger: "pull_request",
    ...overrides,
  };
}

async function storedJobs(deliveryId) {
  const deliveryHash = await hash(deliveryId);
  const result = await db.prepare(`
    SELECT job_id, payload_json
    FROM review_jobs
    WHERE delivery_hash = ?
    ORDER BY job_id
  `).bind(deliveryHash).all();

  return result.results.map((row) => ({
    jobId: row.job_id,
    payload: JSON.parse(row.payload_json),
  }));
}

test("schedules a review with complete metadata and an allocated generation", async () => {
  const deliveryId = "outbox-success";
  const job = review(deliveryId, { repo: "success-repo" });

  assert.equal(await outbox.scheduleDelivery(deliveryId, [job]), true);

  const jobs = await storedJobs(deliveryId);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0].jobId, /^[a-f0-9]{64}$/);
  assert.deepEqual(jobs[0].payload, {
    ...job,
    generation: 1,
  });
  assert.equal(
    (await db.prepare(`
      SELECT schedule_token FROM webhook_deliveries WHERE delivery_hash = ?
    `).bind(await hash(deliveryId)).first()).schedule_token.length > 0,
    true
  );
});

test("schedules multiple pull requests and increments existing generations", async () => {
  const deliveryId = "outbox-multiple";

  assert.equal(
    await outbox.scheduleDelivery(deliveryId, [
      review(deliveryId, { repo: "multiple-repo", pullNumber: 11 }),
      review(deliveryId, { repo: "multiple-repo", pullNumber: 12 }),
    ]),
    true
  );

  const jobs = await storedJobs(deliveryId);
  assert.equal(jobs.length, 2);
  assert.deepEqual(
    jobs.map(({ payload }) => payload.pullNumber).sort(),
    [11, 12]
  );

  const nextDelivery = "outbox-next-generation";
  await outbox.scheduleDelivery(nextDelivery, [
    review(nextDelivery, { repo: "multiple-repo", pullNumber: 11 }),
  ]);
  const nextJobs = await storedJobs(nextDelivery);
  assert.equal(nextJobs[0].payload.generation, 2);
});

test("duplicate delivery does not increment generations or create jobs", async () => {
  const deliveryId = "outbox-duplicate";
  const job = review(deliveryId, { repo: "duplicate-repo" });

  assert.equal(await outbox.scheduleDelivery(deliveryId, [job]), true);
  assert.equal(
    await outbox.scheduleDelivery(deliveryId, [
      review(deliveryId, { repo: "duplicate-repo", pullNumber: 12 }),
    ]),
    false
  );

  assert.equal((await storedJobs(deliveryId)).length, 1);
  assert.equal(
    (await db.prepare(`
      SELECT generation FROM review_generations
      WHERE repository_hash = ? AND pull_number = ?
    `).bind(await repositoryHash(job.owner, job.repo), job.pullNumber)
      .first()).generation,
    1
  );
});

test("an existing delivery with a null scheduling token remains deduplicated", async () => {
  const deliveryId = "outbox-null-token";
  const deliveryHash = await hash(deliveryId);

  await db.prepare(`
    INSERT INTO webhook_deliveries
      (delivery_hash, received_at, schedule_token)
    VALUES (?, ?, NULL)
  `).bind(deliveryHash, Date.now()).run();

  assert.equal(
    await outbox.scheduleDelivery(deliveryId, [
      review(deliveryId, { repo: "null-token-repo" }),
    ]),
    false
  );
  assert.equal((await storedJobs(deliveryId)).length, 0);
  assert.equal(
    (await db.prepare(`
      SELECT schedule_token FROM webhook_deliveries WHERE delivery_hash = ?
    `).bind(deliveryHash).first()).schedule_token,
    null
  );
  assert.equal(
    await db.prepare(`
      SELECT count(*) AS count FROM review_generations
      WHERE repository_hash = ? AND pull_number = 11
    `).bind(await repositoryHash("null-token-repo", "Repo")).first("count"),
    0
  );
});

test("an empty job list does not write a delivery claim", async () => {
  const deliveryId = "outbox-empty";

  assert.equal(await outbox.scheduleDelivery(deliveryId, []), false);
  assert.equal(
    await db.prepare(`
      SELECT count(*) AS count FROM webhook_deliveries WHERE delivery_hash = ?
    `).bind(await hash(deliveryId)).first("count"),
    0
  );
  assert.equal((await storedJobs(deliveryId)).length, 0);
});

test("rejects jobs carrying a different delivery id with a sanitized error", async () => {
  const deliveryId = "outbox-mismatched";
  const job = review(deliveryId, {
    deliveryId: "private-mismatched-delivery",
    repo: "mismatched-repo",
  });

  await assert.rejects(
    outbox.scheduleDelivery(deliveryId, [job]),
    (error) => {
      assert.equal(error.message, "Could not schedule webhook delivery.");
      assert.doesNotMatch(error.message, /private-mismatched-delivery/);
      return true;
    }
  );
  assert.equal(
    await db.prepare(`
      SELECT count(*) AS count FROM webhook_deliveries WHERE delivery_hash = ?
    `).bind(await hash(deliveryId)).first("count"),
    0
  );
  assert.equal((await storedJobs(deliveryId)).length, 0);
  assert.equal(
    await db.prepare(`
      SELECT count(*) AS count FROM review_generations
      WHERE repository_hash = ? AND pull_number = 11
    `).bind(await repositoryHash("mismatched-repo", "Repo")).first("count"),
    0
  );
});

test("concurrent claims schedule a delivery exactly once", async () => {
  const deliveryId = "outbox-concurrent";
  const results = await Promise.all([
    outbox.scheduleDelivery(deliveryId, [
      review(deliveryId, { repo: "concurrent-repo" }),
    ]),
    outbox.scheduleDelivery(deliveryId, [
      review(deliveryId, { repo: "concurrent-repo" }),
    ]),
  ]);

  assert.deepEqual(results.sort(), [false, true]);
  assert.equal((await storedJobs(deliveryId)).length, 1);
});

test("deduplicates repeated pull requests within one delivery", async () => {
  const deliveryId = "outbox-repeated-pr";

  assert.equal(
    await outbox.scheduleDelivery(deliveryId, [
      review(deliveryId, { repo: "repeated-repo" }),
      review(deliveryId, {
        repo: "repeated-repo",
        actorLogin: "different-actor",
      }),
    ]),
    true
  );

  const jobs = await storedJobs(deliveryId);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].payload.generation, 1);
  assert.equal(jobs[0].payload.actorLogin, undefined);
});

test("schedules installation jobs without allocating review generations", async () => {
  const deliveryId = "outbox-installation";

  assert.equal(
    await outbox.scheduleDelivery(deliveryId, [{
      kind: "installation",
      deliveryId,
      installationId: 71,
      action: "deleted",
    }]),
    true
  );

  const jobs = await storedJobs(deliveryId);
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].payload, {
    kind: "installation",
    deliveryId,
    installationId: 71,
    action: "deleted",
  });
  assert.equal(
    await db.prepare(`
      SELECT count(*) AS count FROM review_generations
      WHERE pull_number = 11 AND repository_hash = ?
    `).bind(await repositoryHash("installation-only-repo", "repo"))
      .first("count"),
    0
  );
});

test("rolls back the claim and generation when inserting a job fails", async () => {
  const deliveryId = "outbox-rollback";
  await db.prepare(`
    CREATE TRIGGER fail_outbox_job
    BEFORE INSERT ON review_jobs
    BEGIN
      SELECT RAISE(ABORT, 'private database detail');
    END
  `).run();

  await assert.rejects(
    outbox.scheduleDelivery(deliveryId, [
      review(deliveryId, { repo: "rollback-repo", pullNumber: 98 }),
    ]),
    error => {
      assert.equal(error.message, "Could not schedule webhook delivery.");
      assert.doesNotMatch(error.message, /private database detail/i);
      return true;
    }
  );

  assert.equal(
    await db.prepare(`
      SELECT count(*) AS count FROM webhook_deliveries WHERE delivery_hash = ?
    `).bind(await hash(deliveryId)).first("count"),
    0
  );
  assert.equal(
    await db.prepare(`
      SELECT count(*) AS count FROM review_generations
      WHERE repository_hash = ? AND pull_number = 98
    `).bind(await repositoryHash("rollback-repo", "repo")).first("count"),
    0
  );
  assert.equal((await storedJobs(deliveryId)).length, 0);
  await db.prepare("DROP TRIGGER fail_outbox_job").run();
});

test("dispatches pending jobs in bounded batches using only job IDs", async () => {
  const deliveryId = "outbox-bounded-dispatch";
  await db.prepare(`
    UPDATE review_jobs
    SET dispatched_at = ?, lease_token = NULL, lease_until = NULL
    WHERE dispatched_at IS NULL
  `).bind(Date.now()).run();
  const jobs = Array.from({ length: 12 }, (_, index) =>
    review(deliveryId, {
      repo: "bounded-repo",
      pullNumber: index + 1,
    })
  );
  await outbox.scheduleDelivery(deliveryId, jobs);
  const queue = {
    messages: [],
    async send(message) {
      this.messages.push(message);
    },
  };

  assert.equal(await outbox.dispatchPending(queue), 10);
  assert.equal(queue.messages.length, 10);
  assert.ok(queue.messages.every((message) => /^[a-f0-9]{64}$/.test(message)));
  assert.equal(await outbox.dispatchPending(queue), 2);
  assert.equal(queue.messages.length, 12);
  assert.equal(new Set(queue.messages).size, 12);
});

test("concurrent processing claims acquire only one active lease", async () => {
  const deliveryId = "processing-concurrent";
  const job = review(deliveryId, { repo: "processing-concurrent-repo" });
  await outbox.scheduleDelivery(deliveryId, [job]);
  const [{ jobId }] = await storedJobs(deliveryId);

  const claims = await Promise.all([
    leaseStore.claim(jobId),
    leaseStore.claim(jobId),
  ]);
  const acquired = claims.filter((claim) => claim.status === "acquired");
  const busy = claims.filter((claim) => claim.status === "busy");

  assert.equal(acquired.length, 1);
  assert.equal(busy.length, 1);
  assert.deepEqual(acquired[0].job, { ...job, generation: 1 });
});

test("expired processing leases can be reclaimed and stale tokens cannot mutate jobs", async () => {
  const deliveryId = "processing-expiry";
  const job = review(deliveryId, { repo: "processing-expiry-repo" });
  await outbox.scheduleDelivery(deliveryId, [job]);
  const [{ jobId }] = await storedJobs(deliveryId);

  const firstClaim = await leaseStore.claim(jobId);
  assert.equal(firstClaim.status, "acquired");
  if (firstClaim.status !== "acquired") return;

  await db.prepare(`
    UPDATE review_jobs
    SET processing_lease_until = ?
    WHERE job_id = ?
  `).bind(Date.now() - 1, jobId).run();

  const secondClaim = await leaseStore.claim(jobId);
  assert.equal(secondClaim.status, "acquired");
  if (secondClaim.status !== "acquired") return;
  assert.notEqual(secondClaim.token, firstClaim.token);

  assert.equal(await leaseStore.renew(jobId, firstClaim.token), false);
  assert.equal(await leaseStore.complete(jobId, firstClaim.token), false);
  assert.equal(await leaseStore.release(jobId, firstClaim.token), false);
  assert.equal(await leaseStore.complete(jobId, secondClaim.token), true);
});

test("claims return missing and completed states and completed jobs cannot be reclaimed", async () => {
  assert.deepEqual(await leaseStore.claim("missing-job"), { status: "missing" });

  const deliveryId = "processing-completed";
  await outbox.scheduleDelivery(deliveryId, [
    review(deliveryId, { repo: "processing-completed-repo" }),
  ]);
  const [{ jobId }] = await storedJobs(deliveryId);
  const claim = await leaseStore.claim(jobId);
  assert.equal(claim.status, "acquired");
  if (claim.status !== "acquired") return;

  assert.equal(await leaseStore.complete(jobId, claim.token), true);
  assert.deepEqual(await leaseStore.claim(jobId), { status: "completed" });
  assert.equal(await leaseStore.complete(jobId, claim.token), false);
});

test("processing leases are independent from dispatch leases and dispatched status", async () => {
  const deliveryId = "processing-independent";
  await outbox.scheduleDelivery(deliveryId, [
    review(deliveryId, { repo: "processing-independent-repo" }),
  ]);
  const [{ jobId, payload }] = await storedJobs(deliveryId);
  await db.prepare(`
    UPDATE review_jobs
    SET lease_token = ?, lease_until = ?
    WHERE job_id = ?
  `).bind("dispatch-lease-token", Date.now() + 60_000, jobId).run();

  const claim = await leaseStore.claim(jobId);
  assert.equal(claim.status, "acquired");
  if (claim.status !== "acquired") return;
  assert.deepEqual(claim.job, payload);
  assert.equal(await leaseStore.release(jobId, claim.token), true);
});
