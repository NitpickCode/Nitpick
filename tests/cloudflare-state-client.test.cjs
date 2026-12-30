const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const {
  CloudflareStateClient,
} = require("../.test-dist/server/src/cloudflare-state-client.js");

const job = {
  kind: "review",
  deliveryId: "state-client-delivery",
  installationId: 7,
  owner: "example",
  repo: "repo",
  repositoryId: 42,
  pullNumber: 11,
  trigger: "pull_request",
  generation: 3,
};
const installationJob = {
  kind: "installation",
  deliveryId: "state-client-installation",
  installationId: 8,
  action: "created",
};

async function withServer(handler, run) {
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

function respond(response, status, value, headers = {}) {
  response.writeHead(status, {
    "content-type": "application/json",
    ...headers,
  });
  response.end(JSON.stringify(value));
}

test("Cloudflare state client maps processServerJob state operations", async () => {
  const operations = [];
  const secret = "local-state-client-secret";
  await withServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/internal/jobs/state");
    assert.equal(request.headers.authorization, `Bearer ${secret}`);
    assert.equal(request.headers["content-type"], "application/json");
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    operations.push(body);
    const isInstallation = body.jobId === "b".repeat(64);
    assert.equal(body.jobId, isInstallation ? "b".repeat(64) : "a".repeat(64));
    assert.equal(
      body.leaseToken,
      isInstallation
        ? "00000000-0000-4000-8000-000000000002"
        : "00000000-0000-4000-8000-000000000001"
    );
    assert.deepEqual(
      Object.keys(body).sort(),
      (body.operation === "set_installation_enabled"
        ? ["enabled", "jobId", "leaseToken", "operation"]
        : ["jobId", "leaseToken", "operation"]).sort()
    );
    assert.equal(request.headers["cache-control"], undefined);

    switch (body.operation) {
      case "get_job":
        respond(
          response,
          200,
          { job: isInstallation ? installationJob : job },
          { "cache-control": "no-store" }
        );
        break;
      case "is_current":
        respond(response, 200, { current: false }, { "cache-control": "no-store" });
        break;
      case "is_installation_enabled":
        respond(response, 200, { enabled: true }, { "cache-control": "no-store" });
        break;
      case "set_installation_enabled":
        assert.equal(body.enabled, true);
        respond(response, 200, { updated: true }, { "cache-control": "no-store" });
        break;
      case "check_and_record_rate_limit":
        respond(
          response,
          200,
          { decision: { allowed: false, reason: "cooldown" } },
          { "cache-control": "no-store" }
        );
        break;
      default:
        respond(response, 400, { error: "unknown operation" });
    }
  }, async (url) => {
    const client = new CloudflareStateClient({
      url,
      stateSecret: secret,
      jobId: "a".repeat(64),
      leaseToken: "00000000-0000-4000-8000-000000000001",
    });

    assert.deepEqual(await client.getJob(), job);
    assert.equal(await client.deliveries.isCurrent(job), false);
    assert.equal(await client.deliveries.isInstallationEnabled(7), true);
    assert.deepEqual(
      await client.rateLimiter.checkAndRecord({
        installationId: 7,
        owner: "example",
        repo: "repo",
        pullNumber: 11,
        now: new Date(0),
        bypassCooldown: false,
      }),
      { allowed: false, reason: "cooldown" }
    );

    const installationClient = new CloudflareStateClient({
      url,
      stateSecret: secret,
      jobId: "b".repeat(64),
      leaseToken: "00000000-0000-4000-8000-000000000002",
    });
    assert.deepEqual(await installationClient.getJob(), installationJob);
    await installationClient.deliveries.setInstallationEnabled(8, true);
  });

  assert.deepEqual(
    operations.map(({ operation }) => operation),
    [
      "get_job",
      "is_current",
      "is_installation_enabled",
      "check_and_record_rate_limit",
      "get_job",
      "set_installation_enabled",
    ]
  );
});

test("Cloudflare state client requires HTTPS outside localhost", () => {
  assert.throws(() => new CloudflareStateClient({
    url: "http://state.example.com",
    stateSecret: "state-secret",
    jobId: "a".repeat(64),
    leaseToken: "00000000-0000-4000-8000-000000000001",
  }), /must use HTTPS/);
  assert.throws(() => new CloudflareStateClient({
    url: "https://state.example.com",
    stateSecret: " ",
    jobId: "a".repeat(64),
    leaseToken: "00000000-0000-4000-8000-000000000001",
  }), /secret is missing or invalid/);
});

test("Cloudflare state client rejects redirects and sanitizes response errors", async () => {
  let requests = 0;
  await withServer((_request, response) => {
    requests += 1;
    response.writeHead(302, {
      location: "/redirect-target",
      "content-type": "text/plain",
    });
    response.end("private-token-response");
  }, async (url) => {
    const client = new CloudflareStateClient({
      url,
      stateSecret: "state-secret",
      jobId: "a".repeat(64),
      leaseToken: "00000000-0000-4000-8000-000000000001",
    });
    await assert.rejects(client.getJob(), (error) => {
      assert.match(error.message, /HTTP 302/);
      assert.doesNotMatch(error.message, /private-token-response/);
      return true;
    });
  });
  assert.equal(requests, 1);
});

test("Cloudflare state client times out without exposing transport details", async () => {
  await withServer((_request, response) => {
    setTimeout(() => respond(response, 200, { job }), 100);
  }, async (url) => {
    const client = new CloudflareStateClient({
      url,
      stateSecret: "state-secret",
      jobId: "a".repeat(64),
      leaseToken: "00000000-0000-4000-8000-000000000001",
      timeoutMs: 10,
    });
    await assert.rejects(client.getJob(), /request timed out/);
  });
});

test("Cloudflare state client enforces its deadline while reading the response body", async () => {
  await withServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.flushHeaders();
    setTimeout(() => response.end(JSON.stringify({ job })), 100);
  }, async (url) => {
    const client = new CloudflareStateClient({
      url,
      stateSecret: "state-secret",
      jobId: "a".repeat(64),
      leaseToken: "00000000-0000-4000-8000-000000000001",
      timeoutMs: 20,
    });
    await assert.rejects(client.getJob(), /request timed out/);
  });
});

test("Cloudflare state client rejects mismatched storage arguments before sending operations", async () => {
  let requests = 0;
  await withServer(async (request, response) => {
    requests += 1;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    respond(response, 200, {
      job: body.jobId === "b".repeat(64) ? installationJob : job,
    });
  }, async (url) => {
    const client = new CloudflareStateClient({
      url,
      stateSecret: "state-secret",
      jobId: "a".repeat(64),
      leaseToken: "00000000-0000-4000-8000-000000000001",
    });
    await client.getJob();
    const mismatchedReview = { ...job, repo: "other-repo" };
    await assert.rejects(client.deliveries.isCurrent(mismatchedReview), /do not match/);
    await assert.rejects(
      client.deliveries.isCurrent({ ...job, installationId: 8 }),
      /do not match/
    );
    await assert.rejects(
      client.deliveries.isCurrent({ ...job, pullNumber: 12 }),
      /do not match/
    );
    await assert.rejects(client.deliveries.isInstallationEnabled(8), /do not match/);
    await assert.rejects(client.rateLimiter.checkAndRecord({
      installationId: 8,
      owner: "example",
      repo: "repo",
      pullNumber: 11,
      now: new Date(),
      bypassCooldown: false,
    }), /do not match/);
    await assert.rejects(client.rateLimiter.checkAndRecord({
      installationId: 7,
      owner: "example",
      repo: "other-repo",
      pullNumber: 11,
      now: new Date(),
      bypassCooldown: false,
    }), /do not match/);
    await assert.rejects(client.rateLimiter.checkAndRecord({
      installationId: 7,
      owner: "example",
      repo: "repo",
      pullNumber: 12,
      now: new Date(),
      bypassCooldown: false,
    }), /do not match/);
    await assert.rejects(client.rateLimiter.checkAndRecord({
      installationId: 7,
      owner: "example",
      repo: "repo",
      pullNumber: 11,
      now: new Date(),
      bypassCooldown: true,
    }), /do not match/);

    const installationClient = new CloudflareStateClient({
      url,
      stateSecret: "state-secret",
      jobId: "b".repeat(64),
      leaseToken: "00000000-0000-4000-8000-000000000002",
    });
    await assert.rejects(
      installationClient.deliveries.setInstallationEnabled(9, true),
      /do not match/
    );
    await assert.rejects(
      installationClient.deliveries.setInstallationEnabled(8, false),
      /do not match/
    );
  });
  assert.equal(requests, 2);
});
