const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

function runAction(t, scenario) {
  const cwd = mkdtempSync(join(tmpdir(), "nitpick-action-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const eventPath = join(cwd, "event.json");
  const callsPath = join(cwd, "calls.json");
  const mockPath = join(cwd, "mock.cjs");
  writeFileSync(eventPath, JSON.stringify({
    pull_request: {
      number: 7, title: "Test PR", body: "Fixes bug", html_url: "https://example.org/pr/7",
      head: { sha: "abc123", repo: { full_name: "acme/repo" } },
      base: { repo: { full_name: "acme/repo" } }, author_association: "MEMBER",
    },
  }));
  writeFileSync(mockPath, `
    const Module = require("node:module");
    const { writeFileSync } = require("node:fs");
    const s = JSON.parse(process.env.SCENARIO);
    const calls = [];
    const log = (entry) => { calls.push(entry); writeFileSync(process.env.CALLS_PATH, JSON.stringify(calls)); };
    globalThis.fetch = async () => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        summary: "Reviewed.", findings: s.findings || [], risk: "low", riskReason: "Small.",
        modelConfidence: 90, intent: { status: "addressed", explanation: "Addressed." },
      }) } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
    const load = Module._load;
    Module._load = function (req) {
      const mod = load.apply(this, arguments);
      if (req !== "@actions/github") return mod;
      return { ...mod, getOctokit: (token) => ({
        graphql: async () => ({ repository: { pullRequest: { closingIssuesReferences: { nodes: [] } } } }),
        paginate: async (fn) => (await fn()).data,
        rest: {
          users: { getAuthenticated: async () => ({ data: { login: s.authLogin || "nitpick-ai" } }) },
          repos: { get: async () => ({ data: { owner: { type: "User", login: "acme" } } }) },
          checks: { listForRef: async () => ({ data: { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] } }) },
          pulls: {
            get: async (p) => ({ data: p?.mediaType?.format === "diff"
              ? "diff --git a/a.js b/a.js\\n+const x = 1;\\n"
              : { number: 7, user: { login: "author" }, requested_reviewers: [], requested_teams: [] } }),
            listCommits: async () => ({ data: [{ commit: { message: "feat" } }] }),
            listFiles: async () => ({ data: [{ filename: "a.js", additions: 1, deletions: 0 }] }),
            listReviews: async () => ({ data: s.reviews || [] }),
            dismissReview: async ({ review_id }) => { log({ op: "dismissReview", id: review_id, token }); return { data: {} }; },
            createReview: async () => { log({ op: "createReview", token }); return { data: {} }; },
          },
          issues: {
            listComments: async () => ({ data: s.comments || [] }),
            updateComment: async ({ comment_id }) => {
              log({ op: "updateComment", id: comment_id, token });
              if (s.updateStatus && (!s.updateFailId || comment_id === s.updateFailId)) {
                throw Object.assign(new Error("HTTP " + s.updateStatus), { status: s.updateStatus });
              }
              return { data: { id: comment_id } };
            },
            createComment: async () => { log({ op: "createComment", token }); return { data: { id: 999 } }; },
          },
        },
      }) };
    };
  `);
  const result = spawnSync(process.execPath, ["--require", mockPath, join(__dirname, "../.test-dist/src/index.js")], {
    cwd, encoding: "utf8", timeout: 10_000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request_target",
      GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: "acme/repo",
      "INPUT_GITHUB-TOKEN": "gh-token",
      ...(scenario.reviewToken ? { "INPUT_REVIEW-TOKEN": scenario.reviewToken } : {}),
      "INPUT_AI-API-KEY": "test-only", "INPUT_AI-BASE-URL": "http://127.0.0.1:1/v1",
      SCENARIO: JSON.stringify(scenario), CALLS_PATH: callsPath,
    },
  });
  assert.ok(existsSync(callsPath), `no calls logged (exit ${result.status}):\n${result.stdout}\n${result.stderr}`);
  return { result, calls: JSON.parse(readFileSync(callsPath, "utf8")) };
}

test("ignores spoofed comment and approval markers from other authors", (t) => {
  const { result, calls } = runAction(t, {
    reviewToken: "rev-token", authLogin: "nitpick-ai",
    findings: [{ file: "a.js", line: 1, severity: "high", title: "Bug", explanation: "Broken." }],
    comments: [
      { id: 10, user: { login: "outsider" }, body: "<!-- nitpick-status --> spoof" },
      { id: 11, user: { login: "github-actions[bot]" }, body: "<!-- nitpick-status --> old bot" },
      { id: 12, user: { login: "nitpick-ai" }, body: "<!-- nitpick-status --> own" },
    ],
    reviews: [
      { id: 20, user: { login: "outsider" }, state: "APPROVED", body: "<!-- nitpick-approval -->" },
      { id: 21, user: { login: "nitpick-ai" }, state: "APPROVED", body: "<!-- nitpick-approval -->" },
    ],
  });
  assert.equal(result.status, 1);
  assert.deepEqual(calls.map((c) => [c.op, c.id]), [
    ["updateComment", 12], ["dismissReview", 21], ["createReview", undefined],
  ]);
});

test("falls back to createComment when updating own comment returns 403", (t) => {
  const { result, calls } = runAction(t, {
    reviewToken: "rev-token", authLogin: "nitpick-ai", updateStatus: 403,
    findings: [{ file: "a.js", line: 1, severity: "high", title: "Bug", explanation: "Broken." }],
    comments: [{ id: 30, user: { login: "nitpick-ai" }, body: "<!-- nitpick-status --> own" }],
    reviews: [{ id: 31, user: { login: "nitpick-ai" }, state: "APPROVED", body: "<!-- nitpick-approval -->" }],
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Could not update status comment 30/);
  assert.deepEqual(calls.map((c) => [c.op, c.id]), [
    ["updateComment", 30], ["createComment", undefined], ["dismissReview", 31], ["createReview", undefined],
  ]);
});

test("re-checks comment ownership when write fallback switches to GITHUB_TOKEN", (t) => {
  const { result, calls } = runAction(t, {
    reviewToken: "rev-token", authLogin: "nitpick-ai", updateStatus: 401, updateFailId: 40,
    comments: [
      { id: 40, user: { login: "nitpick-ai" }, body: "<!-- nitpick-status --> app comment" },
      { id: 41, user: { login: "github-actions[bot]" }, body: "<!-- nitpick-status --> actions comment" },
    ],
  });
  assert.equal(result.status, 0);
  assert.deepEqual(calls, [
    { op: "updateComment", id: 40, token: "rev-token" },
    { op: "updateComment", id: 41, token: "gh-token" },
    { op: "createReview", token: "gh-token" },
  ]);
});
