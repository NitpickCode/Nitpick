const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  buildGitDiffArgs,
  runGitDiff,
} = require("../.test-dist/src/git-diff.js");

test("base ref becomes a single literal argument, not a shell command", () => {
  assert.deepEqual(buildGitDiffArgs("main"), ["diff", "main...HEAD"]);
  assert.deepEqual(buildGitDiffArgs(), ["diff", "HEAD"]);
});

test("command substitution in --base is not executed", () => {
  const probe = path.join(os.tmpdir(), `nitpick-injection-${process.pid}`);
  try {
    fs.rmSync(probe, { force: true });
    const base = `main$(touch ${probe})`;
    assert.throws(() => runGitDiff(base));
    assert.equal(
      fs.existsSync(probe),
      false,
      "the injected command must not be executed"
    );
  } finally {
    fs.rmSync(probe, { force: true });
  }
});
