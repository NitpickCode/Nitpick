const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

test("CLI distinguishes incomplete reviews from findings and clean reviews", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "nitpick-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(cwd, "gitconfig"),
    GITHUB_ACTIONS: "false",
    AI_API_KEY: "test-only",
    AI_BASE_URL: "http://127.0.0.1:1",
  };
  const git = (...args) => execFileSync("git", args, { cwd, env });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-q", "--allow-empty", "-m", "base");
  writeFileSync(join(cwd, "example.js"), "const total = 1;\n");
  git("add", "example.js");

  const provider = join(cwd, "provider.cjs");
  writeFileSync(provider, `
    globalThis.fetch = async () => new Response(process.env.BODY, { status: Number(process.env.STATUS) });
  `);
  const cli = join(__dirname, "../.test-dist/src/index.js");
  const runRaw = (status, body) => spawnSync(process.execPath, ["--require", provider, cli], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    env: { ...env, STATUS: String(status), BODY: body },
  });
  const run = (status, body) => runRaw(status, JSON.stringify(body));
  const review = (findings) => run(200, {
    choices: [{ message: { content: JSON.stringify({ summary: "Reviewed", findings }) } }],
  });

  const failed = run(503, { error: "Unavailable" });
  assert.match(failed.stderr, /Model call failed with HTTP 503/);
  assert.equal(failed.status, 2);

  const empty = run(200, { choices: [] });
  assert.match(empty.stderr, /The model returned no choices/);
  assert.equal(empty.status, 2);

  const canary = "PRIVATE_RESPONSE_CANARY";
  const malformedOuter = runRaw(200, canary);
  assert.doesNotMatch(malformedOuter.stdout + malformedOuter.stderr, new RegExp(canary));
  assert.match(malformedOuter.stderr, /returned non-JSON/i);
  assert.equal(malformedOuter.status, 2);

  const malformedInner = run(200, {
    choices: [{ message: { content: canary } }],
  });
  assert.doesNotMatch(malformedInner.stdout + malformedInner.stderr, new RegExp(canary));
  assert.match(malformedInner.stdout, /could not parse the model's response/i);
  assert.equal(malformedInner.status, 2);

  const found = review([{
    file: "example.js",
    line: 1,
    severity: "medium",
    title: "Wrong total",
    explanation: "Expected zero.",
  }]);
  assert.match(found.stdout, /Wrong total/);
  assert.equal(found.status, 1);

  const clean = review([]);
  assert.match(clean.stdout, /No real issues found/);
  assert.equal(clean.status, 0);

  const partial = review([
    {
      file: "example.js",
      line: 1,
      severity: "medium",
      title: "Wrong total",
      explanation: "Expected zero.",
    },
    {
      file: "example.js",
      line: "not-a-number",
      severity: "high",
      title: "Bad finding",
      explanation: "Invalid line.",
    },
  ]);
  assert.match(partial.stdout, /example\.js:1/);
  assert.match(partial.stdout, /Wrong total/);
  assert.doesNotMatch(partial.stdout, /Bad finding/);
  assert.doesNotMatch(partial.stdout, /No real issues found/);
  assert.match(partial.stderr, /Could not parse the model's response/);
  assert.equal(partial.status, 2);

  const malformedOnly = review([
    {
      file: "example.js",
      line: 0,
      severity: "high",
      title: "Bad finding",
      explanation: "Invalid line.",
    },
  ]);
  assert.doesNotMatch(malformedOnly.stdout, /No real issues found/);
  assert.match(malformedOnly.stderr, /Could not parse the model's response/);
  assert.equal(malformedOnly.status, 2);
});

test("GitHub Action logs a generic diagnostic for malformed model output", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "nitpick-action-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const canary = "PRIVATE_ACTION_RESPONSE_CANARY";
  const marker = "__CAPTURED_ACTION_LOGS__";
  const preload = join(cwd, "action-mocks.cjs");
  writeFileSync(preload, `
    const Module = require("node:module");
    const originalLoad = Module._load;
    const logs = [];
    const core = {
      getInput(name) {
        return ({ "github-token": "test-token", "ai-api-key": "test-key" })[name] || "";
      },
      setSecret() {},
      info(message) { logs.push({ level: "info", message }); },
      warning(message) { logs.push({ level: "warning", message }); },
      setFailed(message) { logs.push({ level: "failed", message }); },
    };
    const octokit = {
      graphql: async () => ({
        repository: {
          pullRequest: { closingIssuesReferences: { nodes: [] } },
        },
      }),
      rest: {
        pulls: {
          get: async () => ({ data: "diff --git a/file b/file\\n+change" }),
          listCommits: async () => [{ commit: { message: "commit" } }],
        },
      },
      paginate: async (endpoint) => endpoint(),
    };
    const github = {
      context: {
        repo: { owner: "owner", repo: "repo" },
        eventName: "pull_request_target",
        payload: {
          pull_request: {
            number: 42,
            title: "Test change",
            body: "Fix the issue",
            html_url: "https://github.com/owner/repo/pull/42",
            head: { sha: "head-sha", repo: { full_name: "owner/repo" } },
            base: { repo: { full_name: "owner/repo" } },
            author_association: "OWNER",
          },
        },
      },
      getOctokit: () => octokit,
    };
    Module._load = function (request, parent, isMain) {
      if (request === "@actions/core") return core;
      if (request === "@actions/github") return github;
      return originalLoad.call(this, request, parent, isMain);
    };
    globalThis.fetch = async () => new Response(process.env.MODEL_BODY, { status: 200 });
    process.on("exit", () => {
      process.stdout.write("${marker}" + JSON.stringify(logs));
    });
  `);

  const action = join(__dirname, "../.test-dist/src/index.js");
  const result = spawnSync(process.execPath, ["--require", preload, action], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    env: {
      ...process.env,
      GITHUB_ACTIONS: "true",
      MODEL_BODY: canary,
      AI_API_KEY: "test-key",
    },
  });
  const logsStart = result.stdout.lastIndexOf(marker);
  assert.notEqual(logsStart, -1, result.stderr);
  const logs = JSON.parse(result.stdout.slice(logsStart + marker.length));
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(canary));
  assert.doesNotMatch(JSON.stringify(logs), new RegExp(canary));
  assert.ok(
    logs.some(
      (entry) =>
        entry.level === "failed" && /returned non-JSON/i.test(entry.message)
    ),
    JSON.stringify(logs)
  );
});
