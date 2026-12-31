const test = require("node:test");
const assert = require("node:assert/strict");
const { reviewDiff } = require("../.test-dist/packages/core/src/review.js");
const { buildStatusComment } = require("../.test-dist/packages/core/src/review-comment.js");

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

async function reviewContent(content) {
  const originalFetch = global.fetch;
  global.fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [{
          message: {
            content,
          },
        }],
      }),
      { status: 200 }
    );

  try {
    return await reviewDiff("diff", {
      apiKey: "test-key",
      maxAttempts: 1,
    });
  } finally {
    global.fetch = originalFetch;
  }
}

const reviewPayload = (payload) => reviewContent(JSON.stringify(payload));

const genericIncompleteSummary = "Nitpick could not parse the model's response.";
const validFinding = {
  file: "example.js",
  line: 1,
  severity: "medium",
  title: "Wrong total",
  explanation: "Expected zero.",
};

test("review call preserves a valid finding", async () => {
  const originalFetch = global.fetch;
  global.fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              summary: "Reviewed.",
              findings: [{
                file: "example.js",
                line: 1,
                severity: "medium",
                title: "Wrong total",
                explanation: "Expected zero.",
              }],
            }),
          },
        }],
      }),
      { status: 200 }
    );

  try {
    const outcome = await reviewDiff("diff", {
      apiKey: "test-key",
      maxAttempts: 1,
    });

    assert.equal(outcome.parsed, true);
    assert.equal(outcome.result.findings.length, 1);
    assert.equal(outcome.result.findings[0].title, "Wrong total");
  } finally {
    global.fetch = originalFetch;
  }
});

test("truncated reviews keep whole lines, warn the model, and preserve visible findings", async () => {
  const originalFetch = global.fetch;
  let request;
  global.fetch = async (_url, init) => {
    request = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              summary: "Reviewed the supplied portion.",
              findings: [validFinding],
            }),
          },
        }],
      }),
      { status: 200 }
    );
  };

  try {
    const outcome = await reviewDiff(
      "first line\nsecond line continues past the limit\nthird line\n",
      { apiKey: "test-key", maxAttempts: 1, maxDiffChars: 15 }
    );

    assert.equal(outcome.parsed, true);
    assert.equal(outcome.truncated, true);
    assert.deepEqual(outcome.result.findings, [validFinding]);

    const [systemMessage, userMessage] = request.messages;
    assert.match(systemMessage.content, /incomplete and ends at a truncation boundary/i);
    assert.match(systemMessage.content, /not the actual end\s+of the source file/i);
    assert.match(systemMessage.content, /Do not report missing code, incomplete declarations/i);
    assert.match(userMessage.content, /This diff is incomplete and ends at a truncation boundary/i);
    assert.match(userMessage.content, /<diff>\nfirst line\n\n<\/diff>/);
    assert.doesNotMatch(userMessage.content, /second line/);

    const comment = buildStatusComment(
      outcome,
      {
        risk: "low",
        riskReason: "No notable risk.",
        size: "small",
        linesChanged: 1,
        filesChanged: 1,
        modelConfidence: 90,
        score: 90,
        intentCapApplied: false,
        intentCapReason: "",
        reviewerDirectedText: false,
        authorTrusted: true,
        humanReviewNeeded: false,
        humanReviewReasons: [],
      },
      [],
      15
    );
    assert.match(comment, /Nitpick review incomplete/);
    assert.match(comment, /nothing was approved/);
    assert.match(comment, /Wrong total/);
  } finally {
    global.fetch = originalFetch;
  }
});

test("missing summary makes an otherwise valid finding incomplete", async () => {
  const outcome = await reviewPayload({ findings: [validFinding] });

  assert.equal(outcome.parsed, false);
  assert.equal(outcome.result.summary, genericIncompleteSummary);
  assert.deepEqual(outcome.result.findings, [validFinding]);
});

test("non-string summary is replaced and does not leak", async () => {
  const canary = "PRIVATE_NON_STRING_SUMMARY_CANARY";
  const outcome = await reviewPayload({
    summary: { private: canary },
    findings: [validFinding],
  });

  assert.equal(outcome.parsed, false);
  assert.equal(outcome.result.summary, genericIncompleteSummary);
  assert.deepEqual(outcome.result.findings, [validFinding]);
  assert.equal(JSON.stringify(outcome).includes(canary), false);
});

test("missing findings replaces a private summary with the generic incomplete summary", async () => {
  const canary = "PRIVATE_MISSING_FINDINGS_CANARY";
  const outcome = await reviewPayload({ summary: canary });

  assert.equal(outcome.parsed, false);
  assert.equal(outcome.result.summary, genericIncompleteSummary);
  assert.deepEqual(outcome.result.findings, []);
  assert.equal(JSON.stringify(outcome).includes(canary), false);
});

test("non-array findings replaces a private summary with the generic incomplete summary", async () => {
  const canary = "PRIVATE_NON_ARRAY_FINDINGS_CANARY";
  const outcome = await reviewPayload({ summary: canary, findings: {} });

  assert.equal(outcome.parsed, false);
  assert.equal(outcome.result.summary, genericIncompleteSummary);
  assert.deepEqual(outcome.result.findings, []);
  assert.equal(JSON.stringify(outcome).includes(canary), false);
});

test("invalid findings are discarded while valid findings are preserved", async () => {
  const canary = "PRIVATE_MIXED_FINDINGS_CANARY";
  const outcome = await reviewPayload({
    summary: canary,
    findings: [
      validFinding,
      { ...validFinding, line: 0, title: "Invalid line" },
      "invalid finding",
    ],
  });

  assert.equal(outcome.parsed, false);
  assert.equal(outcome.result.summary, genericIncompleteSummary);
  assert.deepEqual(outcome.result.findings, [validFinding]);
  assert.equal(JSON.stringify(outcome).includes(canary), false);
  assert.equal(JSON.stringify(outcome).includes("Invalid line"), false);
});

const fence = "```";
const fenced = (text, language = "json") => `${fence}${language}\n${text}\n${fence}`;
const cleanReview = JSON.stringify({ summary: "Clean.", findings: [] });
const reviewSuggesting = (suggestion) =>
  JSON.stringify({ summary: "Reviewed.", findings: [{ ...validFinding, suggestion }] });

for (const [name, wrap] of [
  ["a plain reply", (json) => json],
  ["a fenced reply", (json) => fenced(json)],
  ["a fenced reply with text around it", (json) => `Here:\n${fenced(json)}\nSee {total}.`],
]) {
  test(`${name} keeps a finding whose suggestion has a code block`, async () => {
    const suggestion = `Use:\n${fenced("if (ok) { total = 0; }", "js")}`;
    const outcome = await reviewContent(wrap(reviewSuggesting(suggestion)));

    assert.equal(outcome.parsed, true);
    assert.deepEqual(outcome.result.findings, [{ ...validFinding, suggestion }]);
  });
}

test("a review quoted in a suggestion never replaces the real one", async () => {
  const reply = reviewSuggesting(`Return:\n${fenced(cleanReview)}`);

  const outcome = await reviewContent(reply);
  assert.equal(outcome.parsed, true);
  assert.equal(outcome.result.findings.length, 1);

  // Cut off after the quoted review, with and without a fence around the reply.
  const cut = reply.slice(0, reply.lastIndexOf(fence) + fence.length);
  for (const broken of [cut, `${fence}json\n${cut}`, `Here: ${cut}`]) {
    const incomplete = await reviewContent(broken);
    assert.equal(incomplete.parsed, false);
  }
});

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

test("malformed inner model content is replaced with a generic incomplete summary", async () => {
  const originalFetch = global.fetch;
  const canary = "PRIVATE_RESPONSE_CANARY";
  global.fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: canary } }],
      }),
      { status: 200 }
    );
  try {
    const outcome = await reviewDiff("diff", {
      apiKey: "test-key",
      maxAttempts: 1,
    });
    assert.equal(outcome.parsed, false);
    assert.equal(outcome.result.summary, "Nitpick could not parse the model's response.");
    assert.doesNotMatch(JSON.stringify(outcome), new RegExp(canary));

    const comment = buildStatusComment(
      outcome,
      {
        risk: "high",
        riskReason: "No valid model risk assessment.",
        size: "small",
        linesChanged: 1,
        filesChanged: 1,
        modelConfidence: 0,
        score: 0,
        intentCapApplied: false,
        intentCapReason: "",
        reviewerDirectedText: false,
        authorTrusted: true,
        humanReviewNeeded: true,
        humanReviewReasons: [],
      },
      [],
      60_000
    );
    assert.doesNotMatch(comment, new RegExp(canary));
    assert.match(comment, /could not parse the model's response/i);
  } finally {
    global.fetch = originalFetch;
  }
});

test("invalid structured model output does not leak its summary", async () => {
  const originalFetch = global.fetch;
  const canary = "PRIVATE_RESPONSE_CANARY";
  global.fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              summary: canary,
              findings: [],
              intent: null,
            }),
          },
        }],
      }),
      { status: 200 }
    );
  try {
    const outcome = await reviewDiff("diff", {
      apiKey: "test-key",
      maxAttempts: 1,
      requireScoring: true,
    });
    assert.equal(outcome.parsed, false);
    assert.doesNotMatch(JSON.stringify(outcome), new RegExp(canary));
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
