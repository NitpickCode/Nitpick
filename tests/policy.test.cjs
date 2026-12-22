const test = require("node:test");
const assert = require("node:assert/strict");
const {
  countCurrentHeadApprovals,
  evaluatePolicy,
  loadPolicyFromDefaultBranch,
  parsePolicy,
} = require("../.test-dist/packages/core/src/policy.js");

const policyText = `version: 1
mode: enforce
human-reviewers: [alice]
sensitive-paths: [".github/workflows/**", "action.yml", "package.json", "**/auth/**"]
size: { small: 100, medium: 400 }
score-threshold: 80
rules:
  - paths: ["**"]
    seats: 1
  - paths: ["docs/**", "**/*.md"]
    seats: 1
    override:
      enabled: true
      min-score: 90
  - paths: ["docs/private/**"]
    seats: 2`;

test("missing policy defaults to valid observe mode", () => {
  const parsed = parsePolicy(null);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.missing, true);
  assert.equal(parsed.policy.mode, "observe");
  assert.equal(parsed.policy["author-counts"], false);
});

test("policy parsing rejects invalid versions and malformed YAML", () => {
  const invalidVersion = parsePolicy("version: 2");
  assert.equal(invalidVersion.valid, false);
  if (!invalidVersion.valid) assert.match(invalidVersion.error, /version/);
  const malformed = parsePolicy("version: [");
  assert.equal(malformed.valid, false);
});

test("policy parsing rejects invalid size ranges, empty rule paths, and unknown keys", () => {
  const badSize = parsePolicy("version: 1\nsize:\n  small: 400\n  medium: 100\n");
  assert.equal(badSize.valid, false);
  if (!badSize.valid) assert.match(badSize.error, /size\.small must be less than size\.medium/);
  const emptyPaths = parsePolicy("version: 1\nrules:\n  - paths: []\n    seats: 1\n");
  assert.equal(emptyPaths.valid, false);
  if (!emptyPaths.valid) assert.match(emptyPaths.error, /rules\.0\.paths/);
  const unknownKey = parsePolicy("version: 1\nextra: true\n");
  assert.equal(unknownKey.valid, false);
  if (!unknownKey.valid) assert.match(unknownKey.error, /extra/);
});

test("policy loading requests the policy only from the supplied default branch", async () => {
  const calls = [];
  const result = await loadPolicyFromDefaultBranch("main", async (path, ref) => {
    calls.push({ path, ref });
    return policyText;
  });
  assert.deepEqual(calls, [{ path: ".nitpick.yml", ref: "main" }]);
  assert.equal(result.valid, true);
});

test("matching rules use the highest seats and enabled doc overrides require safe conditions", () => {
  const parsed = parsePolicy(policyText);
  assert.equal(parsed.valid, true);
  if (!parsed.valid) return;
  const allowed = evaluatePolicy(parsed.policy, {
    changedPaths: ["docs/guide.md"],
    linesChanged: 50,
    risk: "low",
    score: 95,
    findingsCount: 0,
    intentVerified: true,
    reviewerDirectedText: false,
    ciGreen: true,
  });
  assert.equal(allowed.matchedRules, 2);
  assert.equal(allowed.overrideApplied, true);
  assert.equal(allowed.requiredSeats, 0);

  const forced = evaluatePolicy(parsed.policy, {
    changedPaths: ["docs/guide.md"],
    linesChanged: 50,
    risk: "low",
    score: 95,
    findingsCount: 1,
    intentVerified: true,
    reviewerDirectedText: false,
    ciGreen: true,
  });
  assert.equal(forced.overrideApplied, false);
  assert.equal(forced.requiredSeats, 1);

  const highest = evaluatePolicy(parsed.policy, {
    changedPaths: ["docs/private/guide.md"],
    linesChanged: 50,
    risk: "low",
    score: 95,
    findingsCount: 0,
    intentVerified: true,
    reviewerDirectedText: false,
    ciGreen: false,
  });
  assert.equal(highest.requiredSeats, 2);
});

test("sensitive paths and large changes require a human seat", () => {
  const parsed = parsePolicy(policyText);
  assert.equal(parsed.valid, true);
  if (!parsed.valid) return;
  for (const input of [
    { changedPaths: ["action.yml"], linesChanged: 10 },
    { changedPaths: ["src/file.ts"], linesChanged: 401 },
  ]) {
    const result = evaluatePolicy(parsed.policy, {
      ...input,
      risk: "low",
      score: 99,
      findingsCount: 0,
      intentVerified: true,
      reviewerDirectedText: false,
      ciGreen: true,
    });
    assert.ok(result.requiredSeats >= 1);
    assert.equal(result.overrideApplied, false);
  }
});

test("approval count uses latest current-head reviews from humans with write access", () => {
  const reviews = [
    { login: "alice", state: "APPROVED", commitSha: "head", submittedAt: "2026-01-01", isBot: false, hasWriteAccess: true },
    { login: "alice", state: "CHANGES_REQUESTED", commitSha: "head", submittedAt: "2026-01-02", isBot: false, hasWriteAccess: true },
    { login: "bob", state: "APPROVED", commitSha: "old", submittedAt: "2026-01-03", isBot: false, hasWriteAccess: true },
    { login: "bot[bot]", state: "APPROVED", commitSha: "head", submittedAt: "2026-01-04", isBot: true, hasWriteAccess: true },
    { login: "outsider", state: "APPROVED", commitSha: "head", submittedAt: "2026-01-05", isBot: false, hasWriteAccess: false },
    { login: "author", state: "APPROVED", commitSha: "head", submittedAt: "2026-01-06", isBot: false, hasWriteAccess: true },
    { login: "active", state: "APPROVED", commitSha: "head", submittedAt: "2026-01-07", isBot: false, hasWriteAccess: true },
    { login: "reviewer", state: "APPROVED", commitSha: "head", submittedAt: "2026-01-08", isBot: false, hasWriteAccess: true },
    { login: "reviewer", state: "DISMISSED", commitSha: "head", submittedAt: "2026-01-09", isBot: false, hasWriteAccess: true },
  ];
  assert.equal(countCurrentHeadApprovals(reviews, "head", "author", false), 1);
  assert.equal(countCurrentHeadApprovals(reviews, "head", "author", true), 2);
});
