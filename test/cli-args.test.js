const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseCliOptions } = require("../lib/cli-args.js");

test("accepts --flag value", () => {
  assert.deepEqual(parseCliOptions(["--base", "main", "--model", "m1"]), {
    help: false,
    base: "main",
    model: "m1",
  });
});

test("accepts --flag=value", () => {
  assert.deepEqual(parseCliOptions(["--base=main", "--model=m1"]), {
    help: false,
    base: "main",
    model: "m1",
  });
});

test("keeps '=' inside an inline value", () => {
  assert.equal(parseCliOptions(["--model=a=b"]).model, "a=b");
});

test("no flags means no base or model override", () => {
  assert.deepEqual(parseCliOptions([]), { help: false });
});

test("help flags still parse", () => {
  assert.equal(parseCliOptions(["--help"]).help, true);
  assert.equal(parseCliOptions(["-h"]).help, true);
});

for (const args of [
  ["--base"],
  ["--base="],
  ["--base", ""],
  ["--base", "--model", "m1"],
  ["--base", "--help"],
  ["--model"],
  ["--model="],
  ["--model", "--base", "main"],
]) {
  test(`missing value is a usage error: ${JSON.stringify(args)}`, () => {
    assert.throws(() => parseCliOptions(args), /Missing value for --(base|model)/);
  });
}
