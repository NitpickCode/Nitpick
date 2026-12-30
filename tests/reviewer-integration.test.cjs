const { test } = require("node:test");
const assert = require("node:assert/strict");
const { request: httpRequest } = require("node:http");
const { createServer } = require("node:http");
const {
  createStandaloneReviewerHttpServer,
} = require("../.test-dist/server/src/reviewer-server.js");
const {
  DEFAULT_REVIEW_EXECUTION_DEADLINE_MS,
} = require("../.test-dist/server/src/reviewer-http.js");

const REVIEWER_SECRET = "local-reviewer-secret";
const STATE_SECRET = "local-state-secret";
const JOB_ID = "a".repeat(64);
const LEASE_TOKEN = "123e4567-e89b-42d3-a456-426614174000";
const job = {
  kind: "review",
  deliveryId: "local-review-delivery",
  installationId: 7,
  owner: "owner",
  repo: "repo",
  repositoryId: 11,
  pullNumber: 42,
  trigger: "pull_request",
  generation: 1,
};

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function jsonBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function json(response, status, value) {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(value));
}

function mockGitHub(calls, fail = false) {
  return {
    getRepository: async () => {
      calls.githubReads += 1;
      if (fail) throw new Error("private GitHub provider details");
      return {
        id: 11,
        defaultBranch: "main",
        ownerLogin: "owner",
        ownerType: "User",
      };
    },
    getPullRequest: async () => ({
      number: 42,
      title: "Add a safe change",
      body: "The change adds a safe feature.",
      url: "https://github.com/owner/repo/pull/42",
      headSha: "head-sha",
      authorLogin: "author",
      authorAssociation: "CONTRIBUTOR",
      requestedReviewers: [],
      isFork: false,
      draft: false,
      state: "open",
    }),
    getChangedFiles: async () => [{ filename: "src/change.ts", additions: 1, deletions: 0 }],
    getClosingIssues: async () => [],
    getCommitMessages: async () => ["Add safe change"],
    getDiff: async () => "diff --git a/src/change.ts b/src/change.ts\n+export const safe = true;\n",
    getPolicyFile: async () => null,
    getCheckRuns: async () => [
      { name: "Build", status: "completed", conclusion: "success" },
    ],
    getReviews: async () => [],
    hasWriteAccess: async () => true,
    getUserType: async () => "User",
    getComments: async () => [],
    publishCheck: async () => {
      calls.githubWrites += 1;
    },
    upsertStickyComment: async () => {
      calls.githubWrites += 1;
    },
    requestHumanReviewers: async () => {
      calls.githubWrites += 1;
    },
  };
}

async function withReviewer(options, callback) {
  const originalFetch = global.fetch;
  const calls = {
    stateOperations: [],
    githubReads: 0,
    githubWrites: 0,
    aiCalls: 0,
    aiAborted: false,
    logs: [],
  };
  let stateOwnsJob = true;
  let stateIsCurrent = options.current !== false;
  let failAi = false;
  let releaseAi;
  let aiGate;

  const stateServer = createServer(async (request, response) => {
    const body = await jsonBody(request);
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/internal/jobs/state");
    assert.equal(request.headers.authorization, `Bearer ${STATE_SECRET}`);
    calls.stateOperations.push(body.operation);
    if (
      body.jobId !== JOB_ID ||
      body.leaseToken !== LEASE_TOKEN ||
      !stateOwnsJob
    ) {
      json(response, 409, { error: "invalid_ownership" });
      return;
    }

    switch (body.operation) {
      case "get_job":
        json(response, 200, { job });
        break;
      case "is_current":
        json(response, 200, { current: stateIsCurrent });
        break;
      case "is_installation_enabled":
        json(response, 200, { enabled: true });
        break;
      case "check_and_record_rate_limit":
        json(response, 200, { decision: { allowed: true } });
        break;
      default:
        json(response, 400, { error: "unknown_operation" });
    }
  });
  await listen(stateServer);
  const stateAddress = stateServer.address();

  global.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === "http://ai.local/v1/chat/completions") {
      calls.aiCalls += 1;
      if (aiGate) {
        await new Promise((resolve, reject) => {
          const signal = init.signal;
          const cleanup = () => signal?.removeEventListener("abort", onAbort);
          const onAbort = () => {
            calls.aiAborted = true;
            cleanup();
            const error = new Error("AI request aborted");
            error.name = "AbortError";
            reject(error);
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
          aiGate.then(() => {
            cleanup();
            resolve();
          });
        });
      }
      if (failAi) throw new Error("private AI provider response and key");
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              summary: "No issues found.",
              intent: { status: "addressed", explanation: "The requested change is present." },
              findings: [],
              risk: "low",
              riskReason: "A small isolated change.",
              modelConfidence: 95,
            }),
          },
        }],
      }), { status: 200 });
    }
    return originalFetch(input, init);
  };

  const logger = {
    info: (event, fields) => calls.logs.push({ event, fields }),
    error: (event, fields) => calls.logs.push({ event, fields }),
  };
  const reviewer = createStandaloneReviewerHttpServer({
    env: {
      GITHUB_APP_ID: "123",
      GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nlocal-test-key\\n-----END PRIVATE KEY-----",
      AI_API_KEY: "local-ai-key",
      AI_BASE_URL: "http://ai.local/v1",
      MODEL: "local-test-model",
      REVIEWER_SHARED_SECRET: REVIEWER_SECRET,
      REVIEWER_STATE_URL: `http://127.0.0.1:${stateAddress.port}`,
      REVIEWER_STATE_SECRET: STATE_SECRET,
      REVIEWER_LIVE_EXECUTION: "true",
      INSTALLATION_DAILY_REVIEW_CAP: "10",
      REPOSITORY_DAILY_REVIEW_CAP: "10",
      PR_COOLDOWN_MINUTES: "0",
    },
    createGitHubApi: async () => mockGitHub(calls, options.failGitHub),
    logger,
    executionDeadlineMs: options.executionDeadlineMs,
  });
  await listen(reviewer);
  const reviewerAddress = reviewer.address();

  try {
    await callback({
      url: `http://127.0.0.1:${reviewerAddress.port}`,
      calls,
      setCurrent: (current) => { stateIsCurrent = current; },
      setOwnsJob: (owns) => { stateOwnsJob = owns; },
      failAi: () => { failAi = true; },
      blockAi: () => {
        aiGate = new Promise((resolve) => { releaseAi = resolve; });
      },
      releaseAi: () => releaseAi(),
    });
  } finally {
    global.fetch = originalFetch;
    await Promise.all([close(reviewer), close(stateServer)]);
  }
}

function reviewRequest(url, options = {}) {
  const { signal, ...headers } = options;
  return fetch(`${url}/review`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${REVIEWER_SECRET}`,
      "content-type": "application/json",
      ...headers,
    },
    signal,
    body: JSON.stringify({ jobId: JOB_ID, leaseToken: LEASE_TOKEN }),
  });
}

function startRawReviewRequest(url) {
  let resolveResponse;
  let rejectResponse;
  const responsePromise = new Promise((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });
  const request = httpRequest(new URL("/review", url), {
    method: "POST",
    agent: false,
    headers: {
      authorization: `Bearer ${REVIEWER_SECRET}`,
      "content-type": "application/json",
    },
  }, (response) => {
    const chunks = [];
    response.on("data", (chunk) => chunks.push(chunk));
    response.on("end", () => resolveResponse({
      status: response.statusCode,
      body: Buffer.concat(chunks).toString("utf8"),
    }));
  });
  request.on("error", rejectResponse);
  request.end(JSON.stringify({ jobId: JOB_ID, leaseToken: LEASE_TOKEN }));
  return { response: responsePromise, abort: () => request.destroy() };
}

test("standalone reviewer loads its authoritative job and completes a full mocked review", async () => {
  await withReviewer({}, async ({ url, calls }) => {
    const response = await reviewRequest(url);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "completed" });
    assert.ok(calls.stateOperations.includes("check_and_record_rate_limit"));
    assert.equal(calls.aiCalls, 1);
    assert.equal(calls.githubWrites, 5);
    const completed = calls.logs.find((entry) => entry.event === "worker_completed");
    assert.equal(completed.fields.outcome, "reviewed");
  });
});

test("stale jobs complete without invoking providers or publishing", async () => {
  await withReviewer({ current: false }, async ({ url, calls }) => {
    const response = await reviewRequest(url);
    assert.equal(response.status, 200);
    assert.equal(calls.aiCalls, 0);
    assert.equal(calls.githubReads, 0);
    assert.equal(calls.githubWrites, 0);
    assert.equal(
      calls.logs.find((entry) => entry.event === "worker_completed").fields.outcome,
      "skipped_stale"
    );
  });
});

test("unauthorized requests and invalid lease ownership do not process jobs", async () => {
  await withReviewer({}, async ({ url, calls, setOwnsJob }) => {
    const unauthorized = await reviewRequest(url, {
      authorization: "Bearer wrong-secret",
    });
    assert.equal(unauthorized.status, 401);
    assert.equal(calls.stateOperations.length, 0);

    setOwnsJob(false);
    const invalidLease = await reviewRequest(url);
    assert.equal(invalidLease.status, 409);
    assert.equal(calls.aiCalls, 0);
    assert.equal(calls.githubReads, 0);
  });
});

test("duplicate execution for the same job and lease is rejected while processing", async () => {
  await withReviewer({}, async ({ url, calls, blockAi, releaseAi }) => {
    blockAi();
    const first = reviewRequest(url);
    while (calls.aiCalls === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const duplicate = await reviewRequest(url);
    assert.equal(duplicate.status, 409);
    releaseAi();
    assert.equal((await first).status, 200);
    assert.equal(calls.aiCalls, 1);
  });
});

test("disconnect cancellation reaches the AI request and is not reported as completion", async () => {
  await withReviewer({}, async ({ url, calls, blockAi }) => {
    blockAi();
    const pending = startRawReviewRequest(url);
    while (calls.aiCalls === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    pending.abort();
    await assert.rejects(pending.response);
    for (let attempt = 0; attempt < 20 && !calls.aiAborted; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(calls.aiAborted, true);
    assert.equal(
      calls.logs.some((entry) => entry.event === "worker_completed"),
      false
    );
  });
});

test("server deadline cancels processing before the Cloudflare request deadline", async () => {
  assert.ok(DEFAULT_REVIEW_EXECUTION_DEADLINE_MS < 4 * 60 * 1000);
  await withReviewer({ executionDeadlineMs: 200 }, async ({ url, calls, blockAi }) => {
    blockAi();
    const response = await reviewRequest(url);
    assert.equal(response.status, 504);
    assert.deepEqual(await response.json(), { error: "review_deadline_exceeded" });
    for (let attempt = 0; attempt < 20 && !calls.aiAborted; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(calls.aiAborted, true);
    assert.equal(
      calls.logs.some((entry) => entry.event === "worker_completed"),
      false
    );
  });
});

test("GitHub and AI provider failures return sanitized failures, not completion", async () => {
  await withReviewer({ failGitHub: true }, async ({ url, calls }) => {
    const response = await reviewRequest(url);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "review_failed" });
    assert.equal(calls.logs.some((entry) =>
      JSON.stringify(entry).includes("private GitHub provider details")), false);
  });

  await withReviewer({}, async ({ url, calls, failAi }) => {
    failAi();
    const response = await reviewRequest(url);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "review_failed" });
    assert.equal(calls.logs.some((entry) =>
      JSON.stringify(entry).includes("private AI provider response and key")), false);
  });
});
