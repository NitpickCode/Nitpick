const test = require("node:test");
const assert = require("node:assert/strict");
const { reviewDiff } = require("../.test-dist/packages/core/src/review.js");

function successResponse() {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({ summary: "Clean.", intent: null, findings: [] }),
          },
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

test("review call retries transient provider errors", async () => {
  const originalFetch = global.fetch;
  let attempts = 0;
  global.fetch = async () => {
    attempts += 1;
    return attempts === 1
      ? new Response("temporary", { status: 503, statusText: "Unavailable" })
      : successResponse();
  };
  try {
    const outcome = await reviewDiff("diff", {
      apiKey: "test-key",
      baseURL: "https://provider.invalid/v1",
      model: "primary",
      maxAttempts: 2,
      retryBaseDelayMs: 0,
    });
    assert.equal(attempts, 2);
    assert.equal(outcome.parsed, true);
    assert.equal(outcome.retriesUsed, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test("raw model response logging is injected only for unparseable model content", async () => {
  const originalFetch = global.fetch;
  const loggedResponses = [];
  global.fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: "unparseable model response" } }],
      }),
      { status: 200 }
    );
  try {
    const outcome = await reviewDiff("diff", {
      apiKey: "test-key",
      maxAttempts: 1,
      onRawModelResponse: (response) => loggedResponses.push(response),
    });
    assert.equal(outcome.parsed, false);
    assert.deepEqual(loggedResponses, ["unparseable model response"]);
  } finally {
    global.fetch = originalFetch;
  }
});

test("review call uses the optional fallback model after primary failure", async () => {
  const originalFetch = global.fetch;
  const requestedModels = [];
  global.fetch = async (_url, init) => {
    const payload = JSON.parse(init.body);
    requestedModels.push(payload.model);
    return payload.model === "primary"
      ? new Response("temporary", { status: 429, statusText: "Rate Limited" })
      : successResponse();
  };
  try {
    const outcome = await reviewDiff("diff", {
      apiKey: "test-key",
      baseURL: "https://provider.invalid/v1",
      model: "primary",
      fallbackModel: "backup",
      maxAttempts: 1,
      retryBaseDelayMs: 0,
    });
    assert.deepEqual(requestedModels, ["primary", "backup"]);
    assert.equal(outcome.parsed, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test("fallback credentials and base URL are used only for the fallback model", async () => {
  const originalFetch = global.fetch;
  const attempts = [];
  global.fetch = async (url, init) => {
    const payload = JSON.parse(init.body);
    attempts.push({ url: String(url), authorization: init.headers.Authorization, model: payload.model });
    return payload.model === "primary"
      ? new Response("temporary", { status: 503, statusText: "Unavailable" })
      : successResponse();
  };
  try {
    const outcome = await reviewDiff("diff", {
      apiKey: "primary-key",
      baseURL: "https://primary.invalid/v1",
      model: "primary",
      fallbackApiKey: "fallback-key",
      fallbackBaseURL: "https://fallback.invalid/v2",
      fallbackModel: "backup",
      maxAttempts: 1,
      retryBaseDelayMs: 0,
    });
    assert.equal(outcome.parsed, true);
    assert.deepEqual(attempts, [
      {
        url: "https://primary.invalid/v1/chat/completions",
        authorization: "Bearer primary-key",
        model: "primary",
      },
      {
        url: "https://fallback.invalid/v2/chat/completions",
        authorization: "Bearer fallback-key",
        model: "backup",
      },
    ]);
  } finally {
    global.fetch = originalFetch;
  }
});

test("review fails closed with a clear message when the provider is unavailable", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () =>
    new Response("temporary", { status: 500, statusText: "Server Error" });
  try {
    await assert.rejects(
      reviewDiff("diff", {
        apiKey: "test-key",
        baseURL: "https://provider.invalid/v1",
        model: "primary",
        maxAttempts: 1,
        retryBaseDelayMs: 0,
      }),
      /could not complete the model review with "primary"/i
    );
  } finally {
    global.fetch = originalFetch;
  }
});
