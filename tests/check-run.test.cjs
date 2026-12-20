const test = require("node:test");
const assert = require("node:assert/strict");
const { decideCheckRun, getCiStatus } = require("../.test-dist/packages/core/src/check-run.js");

const base = {
  mode: "enforce",
  policyValid: true,
  ciStatus: "passed",
  findingsCount: 0,
  reviewComplete: true,
  requiredSeats: 1,
  approvals: 0,
};

test("enforce maps unmet approvals to action_required and success when satisfied", () => {
  const waiting = decideCheckRun(base);
  assert.equal(waiting.conclusion, "action_required");
  assert.match(waiting.title, /Waiting on human review \(0\/1\)/);
  assert.equal(decideCheckRun({ ...base, approvals: 1 }).conclusion, "success");
});

test("invalid policy and findings fail, while pending CI stays in progress", () => {
  const invalid = decideCheckRun({ ...base, policyValid: false, policyError: "bad schema" });
  assert.equal(invalid.conclusion, "failure");
  assert.match(invalid.summary, /bad schema/);
  assert.equal(decideCheckRun({ ...base, findingsCount: 1 }).conclusion, "failure");
  assert.equal(decideCheckRun({ ...base, ciStatus: "pending" }).conclusion, "in_progress");
});

test("observe always succeeds and reports the enforced decision", () => {
  const result = decideCheckRun({ ...base, mode: "observe" });
  assert.equal(result.conclusion, "success");
  assert.match(result.summary, /Enforce mode would conclude/);
  assert.equal(result.enforcedConclusion, "action_required");
});

test("pending CI does not mask already-blocking findings", () => {
  const result = decideCheckRun({ ...base, ciStatus: "pending", findingsCount: 1 });
  assert.equal(result.conclusion, "failure");
});

test("CI-gate lookup ignores Nitpick's own check run", () => {
  assert.equal(
    getCiStatus([{ name: "Nitpick", status: "in_progress", conclusion: null }]),
    "pending"
  );
  assert.equal(
    getCiStatus([
      { name: "Nitpick", status: "completed", conclusion: "failure" },
      { name: "Build", status: "completed", conclusion: "success" },
    ]),
    "passed"
  );
});
