const test = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const {
  handleWebhook,
} = require("../.test-dist/server/src/webhook.js");
const {
  routeWebhookEvent,
} = require("../.test-dist/server/src/routing.js");
const {
  verifyGitHubSignature,
} = require("../.test-dist/server/src/signature.js");
const {
  TableRateLimiter,
} = require("../.test-dist/server/src/rate-limit.js");
const {
  processServerJob,
} = require("../.test-dist/server/src/worker.js");
const {
  loadServerConfig,
  loadReviewerConfig,
} = require("../.test-dist/server/src/config.js");
const {
  parsePolicy,
  loadPolicyFromDefaultBranch,
} = require("../.test-dist/packages/core/src/policy.js");

const webhookSecret = "test-webhook-secret";

function signedBody(body) {
  const raw = Buffer.from(JSON.stringify(body));
  const signature = `sha256=${createHmac("sha256", webhookSecret).update(raw).digest("hex")}`;
  return { raw, signature };
}

function requestFor(body, signature, overrides = {}) {
  const raw = Buffer.from(JSON.stringify(body));
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(raw);
      controller.close();
    },
  });
  const headers = new Headers({
    "content-length": String(raw.length),
    "x-hub-signature-256": signature,
    "x-github-delivery": "delivery-1",
    "x-github-event": "pull_request",
    ...overrides.headers,
  });
  return { headers, body: stream };
}

function baseConfig(overrides = {}) {
  return {
    githubAppId: "123",
    githubWebhookSecret: webhookSecret,
    githubAppPrivateKey: "not-used",
    aiApiKey: "test-key",
    aiBaseUrl: "https://provider.invalid/v1",
    model: "test-model",
    storageConnectionString: "UseDevelopmentStorage=true",
    disabled: false,
    dryRun: false,
    allowedInstallationIds: [],
    deniedInstallationIds: [],
    maxWebhookBodyBytes: 100_000,
    maxDiffChars: 10_000,
    installationDailyReviewCap: 20,
    repositoryDailyReviewCap: 10,
    pullRequestCooldownMs: 60_000,
    ...overrides,
  };
}

function webhookPayload(overrides = {}) {
  return {
    action: "opened",
    installation: { id: 7 },
    repository: { id: 11, full_name: "owner/repo" },
    pull_request: { number: 42 },
    sender: { login: "contributor", type: "User" },
    ...overrides,
  };
}

function createWebhookDependencies(overrides = {}) {
  const calls = { claimed: 0, queued: [], released: 0, generations: 0, logs: [] };
  const dependencies = {
    config: baseConfig(),
    deliveries: {
      claimDelivery: async () => {
        calls.claimed += 1;
        return true;
      },
      releaseDelivery: async () => {
        calls.released += 1;
      },
      nextGeneration: async () => {
        calls.generations += 1;
        return calls.generations;
      },
    },
    queue: {
      enqueue: async (job) => calls.queued.push(job),
    },
    logger: {
      info: (event, fields) => calls.logs.push({ event, fields }),
      error: (event, fields) => calls.logs.push({ event, fields }),
    },
    ...overrides,
  };
  return { dependencies, calls };
}

test("GitHub signatures accept the exact body and reject invalid, short, and tampered signatures", () => {
  const body = Buffer.from('{"action":"opened"}');
  const signature = `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`;
  assert.equal(verifyGitHubSignature(body, signature, webhookSecret), true);
  assert.equal(verifyGitHubSignature(body, "sha256=abc", webhookSecret), false);
  assert.equal(verifyGitHubSignature(body, `sha256=${"0".repeat(64)}`, webhookSecret), false);
  assert.equal(
    verifyGitHubSignature(Buffer.from('{"action":"closed"}'), signature, webhookSecret),
    false
  );
});

test("startup configuration reports missing setting names without exposing values", () => {
  assert.throws(
    () => loadServerConfig({}),
    (error) => {
      assert.match(error.message, /GITHUB_APP_ID/);
      assert.match(error.message, /GITHUB_WEBHOOK_SECRET/);
      assert.match(error.message, /GITHUB_APP_PRIVATE_KEY/);
      assert.match(error.message, /AI_API_KEY/);
      assert.match(error.message, /AzureWebJobsStorage/);
      assert.doesNotMatch(error.message, /test-webhook-secret/);
      return true;
    }
  );
});

test("standalone reviewer configuration is independent of Azure storage and defaults to dry run", () => {
  const env = {
    GITHUB_APP_ID: "123",
    GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nlocal-key\\n-----END PRIVATE KEY-----",
    AI_API_KEY: "local-ai-key",
  };
  const reviewerConfig = loadReviewerConfig(env);
  assert.equal(reviewerConfig.dryRun, true);
  assert.equal(reviewerConfig.storageConnectionString, undefined);
  assert.equal(reviewerConfig.storageAccountName, undefined);
  assert.equal(
    loadReviewerConfig({ ...env, REVIEWER_LIVE_EXECUTION: "true" }).dryRun,
    false
  );
  assert.throws(
    () => loadServerConfig({
      ...env,
      GITHUB_WEBHOOK_SECRET: webhookSecret,
    }),
    /AzureWebJobsStorage or AZURE_STORAGE_ACCOUNT_NAME/
  );
});

test("webhook rejects invalid signatures before parsing even when disabled", async () => {
  const payload = webhookPayload();
  const { raw } = signedBody(payload);
  let storageInitializations = 0;
  const { dependencies, calls } = createWebhookDependencies({
    config: baseConfig({ disabled: true }),
    initializeStorage: async () => {
      storageInitializations += 1;
    },
  });
  const response = await handleWebhook(
    requestFor(payload, `sha256=${"0".repeat(64)}`),
    dependencies
  );
  assert.equal(response.status, 401);
  assert.equal(calls.claimed, 0);
  assert.equal(storageInitializations, 0);
  assert.equal(raw.length > 0, true);
});

test("webhook kill switch ignores signed events without claiming or queuing them", async () => {
  const payload = webhookPayload();
  const { signature } = signedBody(payload);
  let storageInitializations = 0;
  const { dependencies, calls } = createWebhookDependencies({
    config: baseConfig({ disabled: true }),
    initializeStorage: async () => {
      storageInitializations += 1;
    },
  });
  const response = await handleWebhook(requestFor(payload, signature), dependencies);
  assert.equal(response.status, 202);
  assert.equal(calls.claimed, 0);
  assert.equal(calls.queued.length, 0);
  assert.equal(storageInitializations, 0);
});

test("webhook rejects request bodies larger than the configured cap", async () => {
  const payload = webhookPayload();
  const { signature } = signedBody(payload);
  const { dependencies } = createWebhookDependencies({
    config: baseConfig({ maxWebhookBodyBytes: 1 }),
  });
  const response = await handleWebhook(requestFor(payload, signature), dependencies);
  assert.equal(response.status, 413);
});

test("webhook deduplication queues a delivery only once", async () => {
  const payload = webhookPayload();
  const { signature } = signedBody(payload);
  const { dependencies, calls } = createWebhookDependencies({
    deliveries: {
      claimDelivery: async () => {
        calls.claimed += 1;
        return calls.claimed === 1;
      },
      releaseDelivery: async () => {
        calls.released += 1;
      },
      nextGeneration: async () => 1,
    },
  });
  const first = await handleWebhook(requestFor(payload, signature), dependencies);
  const second = await handleWebhook(requestFor(payload, signature), dependencies);
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.equal(calls.queued.length, 1);
  assert.equal(calls.queued[0].kind, "review");
});

test("event routing ignores bots and reviewer requests for anyone but Nitpick-Bot", () => {
  const payload = webhookPayload();
  assert.deepEqual(
    routeWebhookEvent("pull_request", "delivery", {
      ...payload,
      sender: { login: "renovate[bot]", type: "Bot" },
    }),
    []
  );
  assert.deepEqual(
    routeWebhookEvent("pull_request", "delivery", {
      ...payload,
      action: "review_requested",
      requested_reviewer: { login: "someone-else" },
    }),
    []
  );
  const nitpickRequest = routeWebhookEvent("pull_request", "delivery", {
    ...payload,
    action: "review_requested",
    requested_reviewer: { login: "Nitpick-Bot[bot]" },
  });
  assert.equal(nitpickRequest.length, 1);
  assert.equal(nitpickRequest[0].pullNumber, 42);
  assert.deepEqual(
    routeWebhookEvent("issue_comment", "delivery", {
      ...payload,
      action: "created",
      issue: { number: 42, pull_request: { url: "https://example.invalid" } },
      comment: {
        body: "@nitpick rerun",
        user: { login: "someone[bot]", type: "Bot" },
      },
    }),
    []
  );
  assert.deepEqual(
    routeWebhookEvent("issue_comment", "delivery", {
      ...payload,
      action: "edited",
      issue: { number: 42, pull_request: { url: "https://example.invalid" } },
      comment: {
        body: "@nitpick rerun",
        user: { login: "contributor", type: "User" },
      },
    }),
    []
  );
  const checkSuite = {
    action: "completed",
    installation: { id: 7 },
    repository: { id: 11, full_name: "owner/repo" },
    sender: { login: "github-actions[bot]", type: "Bot" },
    check_suite: {
      app: { id: 999, slug: "external-ci" },
      pull_requests: [{ number: 42 }],
    },
  };
  assert.equal(routeWebhookEvent("check_suite", "delivery", checkSuite).length, 1);
  assert.deepEqual(
    routeWebhookEvent(
      "check_suite",
      "delivery",
      { ...checkSuite, check_suite: { ...checkSuite.check_suite, app: { id: 123, slug: "nitpick-bot" } } },
      "123"
    ),
    []
  );
});

class MemoryTable {
  constructor() {
    this.entities = new Map();
    this.version = 0;
  }

  key(partitionKey, rowKey) {
    return `${partitionKey}/${rowKey}`;
  }

  async getEntity(partitionKey, rowKey) {
    const entity = this.entities.get(this.key(partitionKey, rowKey));
    if (!entity) throw { statusCode: 404 };
    return { ...entity };
  }

  async createEntity(entity) {
    const key = this.key(entity.partitionKey, entity.rowKey);
    if (this.entities.has(key)) throw { statusCode: 409 };
    this.entities.set(key, { ...entity, etag: String(++this.version) });
  }

  async updateEntity(entity, _mode, options) {
    const key = this.key(entity.partitionKey, entity.rowKey);
    const previous = this.entities.get(key);
    if (!previous) throw { statusCode: 404 };
    if (options.etag !== previous.etag) throw { statusCode: 412 };
    this.entities.set(key, { ...previous, ...entity, etag: String(++this.version) });
  }

  async deleteEntity(partitionKey, rowKey) {
    this.entities.delete(this.key(partitionKey, rowKey));
  }
}

test("rate limits enforce cooldown and per-installation caps", async () => {
  const table = new MemoryTable();
  const limiter = new TableRateLimiter(table, {
    installationDailyReviewCap: 1,
    repositoryDailyReviewCap: 5,
    pullRequestCooldownMs: 60_000,
  });
  const first = await limiter.checkAndRecord({
    installationId: 7,
    owner: "owner",
    repo: "repo",
    repositoryId: 11,
    pullNumber: 42,
    now: new Date("2026-03-01T12:00:00Z"),
  });
  const cooldown = await limiter.checkAndRecord({
    installationId: 7,
    owner: "owner",
    repo: "repo",
    pullNumber: 42,
    now: new Date("2026-03-01T12:00:10Z"),
  });
  const dailyCap = await limiter.checkAndRecord({
    installationId: 7,
    owner: "owner",
    repo: "repo",
    pullNumber: 43,
    now: new Date("2026-03-01T12:00:20Z"),
  });
  assert.equal(first.allowed, true);
  assert.equal(cooldown.allowed, false);
  assert.match(cooldown.reason, /cooldown/);
  assert.equal(dailyCap.allowed, false);
  assert.match(dailyCap.reason, /installation daily review cap/);
});

test("rate limits enforce repository caps and permit explicit CI re-evaluation", async () => {
  const table = new MemoryTable();
  const limiter = new TableRateLimiter(table, {
    installationDailyReviewCap: 10,
    repositoryDailyReviewCap: 1,
    pullRequestCooldownMs: 60_000,
  });
  const first = await limiter.checkAndRecord({
    installationId: 7,
    owner: "owner",
    repo: "repo",
    pullNumber: 42,
    now: new Date("2026-03-01T12:00:00Z"),
  });
  const repoLimit = await limiter.checkAndRecord({
    installationId: 7,
    owner: "owner",
    repo: "repo",
    pullNumber: 43,
    now: new Date("2026-03-01T12:01:00Z"),
  });
  assert.equal(first.allowed, true);
  assert.equal(repoLimit.allowed, false);
  assert.match(repoLimit.reason, /repository daily review cap/);

  const bypassLimiter = new TableRateLimiter(new MemoryTable(), {
    installationDailyReviewCap: 10,
    repositoryDailyReviewCap: 10,
    pullRequestCooldownMs: 60_000,
  });
  await bypassLimiter.checkAndRecord({
    installationId: 7,
    owner: "owner",
    repo: "repo",
    pullNumber: 42,
    now: new Date("2026-03-01T12:00:00Z"),
  });
  const reevaluation = await bypassLimiter.checkAndRecord({
    installationId: 7,
    owner: "owner",
    repo: "repo",
    pullNumber: 42,
    now: new Date("2026-03-01T12:00:10Z"),
    bypassCooldown: true,
  });
  assert.equal(reevaluation.allowed, true);
});

test("policy loader reads only the supplied default branch", async () => {
  const calls = [];
  const result = await loadPolicyFromDefaultBranch("main", async (path, ref) => {
    calls.push({ path, ref });
    return "version: 1\nmode: enforce\n";
  });
  assert.equal(result.valid, true);
  assert.deepEqual(calls, [{ path: ".nitpick.yml", ref: "main" }]);
  assert.equal(parsePolicy(null).policy.mode, "observe");
});

test("rerun commands from users without write access do not trigger work", async () => {
  let pullRequestReads = 0;
  const job = {
    kind: "review",
    deliveryId: "delivery-command",
    installationId: 7,
    owner: "owner",
    repo: "repo",
    pullNumber: 42,
    trigger: "issue_comment",
    actorLogin: "read-only-user",
    generation: 1,
  };
  await processServerJob(
    {
      config: baseConfig(),
      deliveries: {
        isCurrent: async () => true,
        isInstallationEnabled: async () => true,
      },
      rateLimiter: { checkAndRecord: async () => ({ allowed: true }) },
      createGitHubApi: async () => ({
        hasWriteAccess: async () => false,
        getRepository: async () => {
          pullRequestReads += 1;
          throw new Error("must not be called");
        },
      }),
      logger: { info: () => {}, error: () => {} },
    },
    job
  );
  assert.equal(pullRequestReads, 0);
});

test("dry run performs review work but never publishes checks, comments, or reviewer requests", async () => {
  const originalFetch = global.fetch;
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "Looks good.",
                intent: { status: "addressed", explanation: "The goal is met." },
                findings: [],
                risk: "low",
                riskReason: "Small isolated change.",
                modelConfidence: 96,
              }),
            },
          },
        ],
      }),
      { status: 200 }
    );
  };
  const calls = { policyRef: "", published: 0, requested: 0, logs: [], reviewerLookups: [] };
  const api = {
    getRepository: async () => ({
      id: 11,
      defaultBranch: "main",
      ownerLogin: "owner",
      ownerType: "User",
    }),
    getPullRequest: async () => ({
      number: 42,
      title: "Add safe change",
      body: "This adds a feature.",
      url: "https://github.com/owner/repo/pull/42",
      headSha: "head-sha",
      authorLogin: "author",
      authorAssociation: "OWNER",
      requestedReviewers: [],
      isFork: false,
      draft: false,
      state: "open",
    }),
    getChangedFiles: async () => [
      { filename: "src/change.ts", additions: 2, deletions: 0 },
    ],
    getClosingIssues: async () => [],
    getCommitMessages: async () => ["Add safe change"],
    getDiff: async () => "diff --git a/src/change.ts b/src/change.ts\n+export const safe = true;\n",
    getPolicyFile: async (_owner, _repo, _path, ref) => {
      calls.policyRef = ref;
      return "version: 1\nmode: enforce\nhuman-reviewers: [author, organization, reviewer]\nrules:\n  - paths: [\"**\"]\n    seats: 1\n";
    },
    getCheckRuns: async () => [
      { name: "Build", status: "completed", conclusion: "success" },
    ],
    getReviews: async () => [],
    hasWriteAccess: async () => true,
    getUserType: async (login) => {
      calls.reviewerLookups.push(login);
      return login === "organization" ? "Organization" : "User";
    },
    publishCheck: async () => {
      calls.published += 1;
    },
    upsertStickyComment: async () => {
      calls.published += 1;
    },
    requestHumanReviewers: async () => {
      calls.requested += 1;
    },
  };
  const job = {
    kind: "review",
    deliveryId: "delivery-dry-run",
    installationId: 7,
    owner: "owner",
    repo: "repo",
    repositoryId: 11,
    pullNumber: 42,
    trigger: "pull_request",
    generation: 1,
  };
  try {
    await processServerJob(
      {
        config: baseConfig({ dryRun: true }),
        deliveries: {
          isCurrent: async () => true,
          isInstallationEnabled: async () => true,
        },
        rateLimiter: { checkAndRecord: async () => ({ allowed: true }) },
        createGitHubApi: async () => api,
        logger: {
          info: (event, fields) => calls.logs.push({ event, fields }),
          error: (event, fields) => calls.logs.push({ event, fields }),
        },
      },
      job
    );
    assert.equal(fetchCalls, 1);
    assert.equal(calls.policyRef, "main");
    assert.equal(calls.published, 0);
    assert.equal(calls.requested, 0);
    const dryRunLog = calls.logs
      .filter((entry) => entry.event === "review_dry_run")
      .at(-1);
    assert.ok(dryRunLog);
    assert.deepEqual(
      Object.keys(dryRunLog.fields).sort(),
      [
        "checkConclusion",
        "deliveryId",
        "durationMs",
        "installationId",
        "outcome",
        "pullNumber",
        "repositoryId",
        "trigger",
      ].sort()
    );
    assert.equal(dryRunLog.fields.outcome, "would_publish");
    const completedLog = calls.logs.find((entry) => entry.event === "worker_completed");
    assert.ok(completedLog);
    assert.equal(completedLog.fields.outcome, "dry_run");
    assert.equal(completedLog.fields.repositoryId, 11);
    assert.equal(completedLog.fields.checkConclusion, "action_required");
    assert.equal(typeof completedLog.fields.score, "number");
    assert.equal(completedLog.fields.risk, "low");
    assert.equal(completedLog.fields.retriesUsed, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test("worker sanitizes model, parse, and Octokit failures and never logs PR canaries", async () => {
  const canary = "CANARY_SECRET_123";
  const originalFetch = global.fetch;
  for (const failure of ["model", "parse", "octokit"]) {
    const logs = [];
    const publishedChecks = [];
    const publishedComments = [];
    let stickyUpdates = 0;
    const api = {
      getRepository: async () => ({
        id: 11,
        defaultBranch: "main",
        ownerLogin: "owner",
        ownerType: "User",
      }),
      getPullRequest: async () => ({
        number: 42,
        title: canary,
        body: canary,
        url: "https://github.com/owner/repo/pull/42",
        headSha: "head-sha",
        authorLogin: "author",
        authorAssociation: "OWNER",
        requestedReviewers: [],
        isFork: false,
        draft: false,
        state: "open",
      }),
      getChangedFiles: async () => [
        { filename: "src/change.ts", additions: 1, deletions: 0 },
      ],
      getClosingIssues: async () => [],
      getCommitMessages: async () => [],
      getDiff: async () => `diff --git a/file b/file\n+${canary}`,
      getPolicyFile: async () => null,
      getCheckRuns: async () => [
        { name: "Build", status: "completed", conclusion: "success" },
      ],
      getReviews: async () => [],
      hasWriteAccess: async () => true,
      getUserType: async () => "User",
      getComments: async () => [{ id: 1, body: canary }],
      publishCheck: async (_owner, _repo, _sha, decision) => {
        publishedChecks.push(decision);
      },
      upsertStickyComment: async (_owner, _repo, _number, body) => {
        stickyUpdates += 1;
        await api.getComments();
        if (failure === "octokit" && stickyUpdates === 2) {
          throw Object.assign(new Error(canary), { status: 503 });
        }
        publishedComments.push(body);
      },
      requestHumanReviewers: async () => {},
    };
    const payload = JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              summary: "Review complete.",
              intent: { status: "addressed", explanation: "The goal is met." },
              findings: [],
              risk: "low",
              riskReason: "Small change.",
              modelConfidence: 95,
            }),
          },
        },
      ],
    });
    global.fetch = async () => {
      if (failure === "model") throw new Error(canary);
      return new Response(failure === "parse" ? canary : payload, { status: 200 });
    };
    const job = {
      kind: "review",
      deliveryId: `delivery-${failure}`,
      installationId: 7,
      owner: "owner",
      repo: "repo",
      repositoryId: 11,
      pullNumber: 42,
      trigger: "pull_request",
      generation: 1,
    };
    try {
      await assert.rejects(
        processServerJob(
          {
            config: baseConfig(),
            deliveries: {
              isCurrent: async () => true,
              isInstallationEnabled: async () => true,
            },
            rateLimiter: { checkAndRecord: async () => ({ allowed: true }) },
            createGitHubApi: async () => api,
            logger: {
              info: (event, fields) => logs.push({ event, fields }),
              error: (event, fields) => logs.push({ event, fields }),
            },
          },
          job
        ),
        (error) => {
          assert.equal(error.message, "Nitpick review worker failed.");
          assert.equal(error.message.includes(canary), false);
          return true;
        }
      );
    } finally {
      global.fetch = originalFetch;
    }
    assert.equal(JSON.stringify(logs).includes(canary), false, failure);
    assert.ok(logs.some((entry) => entry.event === "worker_started"));
    assert.ok(logs.some((entry) => entry.event === "worker_failed"));
    const failureLog = logs.find((entry) => entry.event === "worker_failed");
    assert.equal(failureLog.fields.errorCode, "worker_failed");
    assert.equal(failureLog.fields.errorName, "Error");
    assert.equal(
      failureLog.fields.httpStatus,
      failure === "octokit" ? 503 : undefined
    );
    assert.equal(failureLog.fields.repositoryId, 11);
    assert.equal(failureLog.fields.pullNumber, 42);
    assert.equal(typeof failureLog.fields.durationMs, "number");
    assert.equal(typeof failureLog.fields.retriesUsed, "number");
    assert.ok(
      publishedChecks.some(
        (check) =>
          check.conclusion === "failure" &&
          check.summary.includes("Nitpick hit an internal error. Re-request a review to retry.")
      )
    );
    assert.ok(
      publishedComments.some((body) =>
        body.includes("Nitpick hit an internal error. Re-request a review to retry.")
      )
    );
  }
});
