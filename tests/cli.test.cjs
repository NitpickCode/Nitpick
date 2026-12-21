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
  const run = (status, body) => spawnSync(process.execPath, ["--require", provider, cli], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    env: { ...env, STATUS: String(status), BODY: JSON.stringify(body) },
  });
  const review = (findings) => run(200, {
    choices: [{ message: { content: JSON.stringify({ summary: "Reviewed", findings }) } }],
  });

  const failed = run(503, { error: "Unavailable" });
  assert.match(failed.stderr, /Model call failed with 503/);
  assert.equal(failed.status, 2);

  const empty = run(200, { choices: [] });
  assert.match(empty.stderr, /The model returned no choices/);
  assert.equal(empty.status, 2);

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
