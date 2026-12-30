const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const {
  D1RateLimiter,
} = require("../../.test-dist/cloudflare-tests/cloudflare/src/rate-limit.js");

let platform;
let db;

before(async () => {
  const { getPlatformProxy } = await import("wrangler");

  platform = await getPlatformProxy({
    configPath: resolve(__dirname, "../wrangler.jsonc"),
    persist: false,
    remoteBindings: false,
  });

  db = platform.env.DB;

  for (const file of [
    "0001_initial.sql",
    "0002_rate_limits.sql",
    "0006_idempotent_rate_limit_reservations.sql",
  ]) {
    const sql = readFileSync(
      resolve(__dirname, "../migrations", file),
      "utf8"
    );

    // Preserve the complete multi-statement SQL trigger.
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

function request(overrides = {}) {
  return {
    installationId: 1,
    owner: "example",
    repo: "test",
    pullNumber: 1,
    now: new Date("2026-12-26T12:00:00Z"),
    ...overrides,
  };
}

function limiter(overrides = {}) {
  return new D1RateLimiter(db, {
    installationDailyReviewCap: 10,
    repositoryDailyReviewCap: 10,
    pullRequestCooldownMs: 60_000,
    ...overrides,
  });
}

test("D1 enforces cooldown and permits explicit bypass", async () => {
  const service = limiter();

  const first = await service.checkAndRecord(request());
  assert.equal(first.allowed, true);

  const second = await service.checkAndRecord(request());
  assert.equal(second.allowed, false);
  assert.match(second.reason, /cooldown/);

  const bypass = await service.checkAndRecord(
    request({ bypassCooldown: true })
  );
  assert.equal(bypass.allowed, true);
});

test("D1 enforces installation daily caps", async () => {
  const service = limiter({
    installationDailyReviewCap: 1,
  });

  const first = await service.checkAndRecord(
    request({ installationId: 2, repo: "installation-cap" })
  );
  assert.equal(first.allowed, true);

  const second = await service.checkAndRecord(
    request({
      installationId: 2,
      repo: "installation-cap",
      pullNumber: 2,
      bypassCooldown: true,
    })
  );

  assert.equal(second.allowed, false);
  assert.match(second.reason, /installation daily review cap/);
});

test("D1 enforces repository daily caps", async () => {
  const service = limiter({
    repositoryDailyReviewCap: 1,
  });

  const first = await service.checkAndRecord(
    request({ installationId: 3, repo: "repository-cap" })
  );
  assert.equal(first.allowed, true);

  const second = await service.checkAndRecord(
    request({
      installationId: 3,
      repo: "repository-cap",
      pullNumber: 2,
    })
  );

  assert.equal(second.allowed, false);
  assert.match(second.reason, /repository daily review cap/);
});

test("concurrent D1 reservations cannot exceed the daily cap", async () => {
  const service = limiter({
    installationDailyReviewCap: 2,
    repositoryDailyReviewCap: 2,
  });

  const results = await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      service.checkAndRecord(
        request({
          installationId: 4,
          repo: "concurrent",
          pullNumber: index + 1,
        })
      )
    )
  );

  assert.equal(results.filter(result => result.allowed).length, 2);
  assert.equal(results.filter(result => !result.allowed).length, 8);
});

test("unexpected database errors do not leak private details", async () => {
  const service = new D1RateLimiter({
    prepare() {
      throw new Error("PRIVATE_DATABASE_CANARY");
    },
  }, {
    installationDailyReviewCap: 10,
    repositoryDailyReviewCap: 10,
    pullRequestCooldownMs: 60_000,
  });

  await assert.rejects(
    service.checkAndRecord(request()),
    error => {
      assert.equal(error.message, "Could not update review rate limit.");
      assert.doesNotMatch(error.message, /PRIVATE_DATABASE_CANARY/);
      return true;
    }
  );
});
