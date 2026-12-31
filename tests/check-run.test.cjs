const test = require("node:test");
const assert = require("node:assert/strict");
const {
  decideCheckRun,
  getCiStatus,
  getFailingCiChecks,
  identifyNitpickActionCheckRuns,
} = require("../.test-dist/packages/core/src/check-run.js");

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

test("Nitpick's failed Action check is excluded by exact workflow/job identity", async () => {
  const ownReview = {
    name: "review",
    status: "completed",
    conclusion: "failure",
    url: "https://api.github.com/repos/acme/repo/check-runs/101",
    checkSuiteId: 501,
  };
  const checks = await identifyNitpickActionCheckRuns(
    [
      ownReview,
      { name: "CI", status: "completed", conclusion: "success" },
    ],
    { workflowName: "Nitpick", jobName: "review" },
    async (checkRun) => {
      assert.equal(checkRun.checkSuiteId, 501);
      return [{
        workflowName: "Nitpick",
        name: "review",
        checkRunUrl: ownReview.url,
      }];
    }
  );

  assert.equal(checks[0].isNitpickAction, true);
  assert.equal(getCiStatus(checks), "passed");
  assert.deepEqual(getFailingCiChecks(checks), []);
});

test("an unrelated failed check named review remains an external failure", async () => {
  const unrelatedReview = {
    name: "review",
    status: "completed",
    conclusion: "failure",
    url: "https://api.github.com/repos/acme/repo/check-runs/202",
    checkSuiteId: 502,
  };
  const checks = await identifyNitpickActionCheckRuns(
    [
      unrelatedReview,
      { name: "CI", status: "completed", conclusion: "success" },
    ],
    { workflowName: "Nitpick", jobName: "review" },
    async () => [{
      workflowName: "Nitpick",
      name: "review",
      checkRunUrl: "https://api.github.com/repos/acme/repo/check-runs/101",
    }]
  );

  assert.equal(checks[0].isNitpickAction, false);
  assert.equal(getCiStatus(checks), "failing");
  assert.deepEqual(getFailingCiChecks(checks).map((checkRun) => checkRun.name), ["review"]);
});

test("renamed workflows and jobs are recognized from configured metadata", async () => {
  const renamedCheck = {
    name: "reviewer-job",
    status: "completed",
    conclusion: "failure",
    id: 303,
    url: "https://api.github.com/repos/acme/repo/check-runs/303",
    checkSuiteId: 503,
  };
  const checks = await identifyNitpickActionCheckRuns(
    [renamedCheck, { name: "CI", status: "completed", conclusion: "success" }],
    { workflowName: "Nitpick automation", jobName: "reviewer-job" },
    async () => [{
      workflowName: "Nitpick automation",
      name: "reviewer-job",
      checkRunUrl: renamedCheck.url,
    }]
  );

  assert.equal(checks[0].isNitpickAction, true);
  assert.equal(getCiStatus(checks), "passed");
});

test("job.check_run_id identifies the current Action check without workflow metadata", async () => {
  const ownCheck = {
    name: "renamed-job",
    status: "completed",
    conclusion: "failure",
    id: 404,
  };
  let lookupCalled = false;
  const checks = await identifyNitpickActionCheckRuns(
    [ownCheck, { name: "CI", status: "completed", conclusion: "success" }],
    { currentCheckRunId: 404 },
    async () => {
      lookupCalled = true;
      return [];
    }
  );

  assert.equal(lookupCalled, false);
  assert.equal(checks[0].isNitpickAction, true);
  assert.equal(getCiStatus(checks), "passed");
});

test("the hosted Nitpick reviewer check is excluded", () => {
  const checks = [
    { name: "Nitpick", status: "completed", conclusion: "failure" },
    { name: "CI", status: "completed", conclusion: "success" },
  ];

  assert.equal(getCiStatus(checks), "passed");
  assert.deepEqual(getFailingCiChecks(checks), []);
});

test("genuine external CI failures remain failing", () => {
  const checks = [
    { name: "Nitpick", status: "completed", conclusion: "failure" },
    { name: "CI", status: "completed", conclusion: "success" },
    { name: "Build", status: "completed", conclusion: "failure" },
  ];

  assert.equal(getCiStatus(checks), "failing");
  assert.deepEqual(getFailingCiChecks(checks).map((checkRun) => checkRun.name), ["Build"]);
});

test("missing or unavailable Action identity is not treated as Nitpick's check", async () => {
  const checkWithUrl = {
    name: "review",
    status: "completed",
    conclusion: "failure",
    url: "https://api.github.com/repos/acme/repo/check-runs/101",
    checkSuiteId: 501,
  };
  const missingWorkflowIdentity = await identifyNitpickActionCheckRuns(
    [checkWithUrl],
    { workflowName: "Nitpick", jobName: "review" },
    async () => [{
      workflowName: null,
      name: "review",
      checkRunUrl: checkWithUrl.url,
    }]
  );
  assert.equal(missingWorkflowIdentity[0].isNitpickAction, false);
  assert.equal(getCiStatus(missingWorkflowIdentity), "failing");

  const missingCheckRunUrl = await identifyNitpickActionCheckRuns(
    [{ name: "review", status: "completed", conclusion: "failure", checkSuiteId: 501 }],
    { workflowName: "Nitpick", jobName: "review" },
    async () => [{
      workflowName: "Nitpick",
      name: "review",
      checkRunUrl: checkWithUrl.url,
    }]
  );
  assert.equal(missingCheckRunUrl[0].isNitpickAction, false);
  assert.equal(getCiStatus(missingCheckRunUrl), "failing");

  let lookupCalled = false;
  const missingCheckSuite = await identifyNitpickActionCheckRuns(
    [{ name: "review", status: "completed", conclusion: "failure", url: checkWithUrl.url }],
    { workflowName: "Nitpick", jobName: "review" },
    async () => {
      lookupCalled = true;
      return [];
    }
  );
  assert.equal(lookupCalled, false);
  assert.equal(missingCheckSuite[0].isNitpickAction, false);
  assert.equal(getCiStatus(missingCheckSuite), "failing");

  let missingConfigLookupCalled = false;
  const missingConfig = await identifyNitpickActionCheckRuns(
    [checkWithUrl],
    {},
    async () => {
      missingConfigLookupCalled = true;
      return [];
    }
  );
  assert.equal(missingConfigLookupCalled, false);
  assert.equal(missingConfig[0].isNitpickAction, false);
  assert.equal(getCiStatus(missingConfig), "failing");

  const missingWorkflow = await identifyNitpickActionCheckRuns(
    [checkWithUrl],
    { workflowName: "Nitpick", jobName: "review" },
    async () => []
  );
  assert.equal(missingWorkflow[0].isNitpickAction, false);
  assert.equal(getCiStatus(missingWorkflow), "failing");

  let lookupError;
  const unavailableIdentity = await identifyNitpickActionCheckRuns(
    [checkWithUrl],
    { workflowName: "Nitpick", jobName: "review" },
    async () => {
      throw new Error("Actions job identity unavailable.");
    },
    (error) => {
      lookupError = error;
    }
  );
  assert.match(lookupError.message, /Actions job identity unavailable/);
  assert.equal(unavailableIdentity[0].identityLookupFailed, true);
  assert.equal(unavailableIdentity[0].isNitpickAction, false);
  assert.equal(getCiStatus(unavailableIdentity), "failing");
  assert.deepEqual(
    getFailingCiChecks(unavailableIdentity).map((checkRun) => checkRun.name),
    ["review"]
  );
});

test("a stale display-style Nitpick check name is not excluded by name alone", () => {
  const checks = [
    { name: "Nitpick / review", status: "completed", conclusion: "failure" },
    { name: "CI", status: "completed", conclusion: "success" },
  ];

  assert.equal(getCiStatus(checks), "failing");
  assert.deepEqual(
    getFailingCiChecks(checks).map((checkRun) => checkRun.name),
    ["Nitpick / review"]
  );
});
