const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateSureOMeter } = require("../.test-dist/packages/core/src/scoring.js");

const base = {
  risk: "low",
  riskReason: "No notable risk.",
  modelConfidence: 96,
  additions: 20,
  deletions: 10,
  filesChanged: 2,
  changedPaths: ["docs/guide.md", "README.md"],
  statedGoalPresent: true,
  intentVerified: true,
  reviewerDirectedText: false,
  authorTrusted: true,
  findingsCount: 0,
};

test("small safe changes retain high confidence without human review", () => {
  const result = calculateSureOMeter(base);
  assert.equal(result.size, "small");
  assert.equal(result.score, 96);
  assert.equal(result.humanReviewNeeded, false);
});

test("safe changes can retain a perfect score without human review", () => {
  const result = calculateSureOMeter({ ...base, modelConfidence: 100 });
  assert.equal(result.score, 100);
  assert.equal(result.modelConfidence, 100);
  assert.equal(result.humanReviewNeeded, false);
});

test("large changes need human review and lower the score", () => {
  const result = calculateSureOMeter({
    ...base,
    additions: 250,
    deletions: 151,
  });
  assert.equal(result.size, "large");
  assert.equal(result.score, 79);
  assert.equal(result.humanReviewNeeded, true);
});

test("sensitive paths force high risk", () => {
  const result = calculateSureOMeter({
    ...base,
    changedPaths: [".github/workflows/ci.yml"],
  });
  assert.equal(result.risk, "high");
  assert.equal(result.score, 71);
  assert.equal(result.humanReviewNeeded, true);
});

test("missing description or goal verification needs human review", () => {
  const result = calculateSureOMeter({ ...base, statedGoalPresent: false });
  assert.equal(result.humanReviewNeeded, true);
  assert.equal(result.score, 70);
  assert.equal(result.intentCapApplied, true);
  assert.ok(result.humanReviewReasons.some((reason) => reason.includes("stated goal")));
});

test("unverified intent caps the score at 70", () => {
  const result = calculateSureOMeter({ ...base, intentVerified: false });
  assert.equal(result.score, 70);
  assert.equal(result.intentCapApplied, true);
});

test("findings need human review", () => {
  const result = calculateSureOMeter({ ...base, findingsCount: 1 });
  assert.equal(result.humanReviewNeeded, true);
  assert.ok(result.humanReviewReasons.some((reason) => reason.includes("finding")));
});

test("reviewer-directed text forces human review", () => {
  const result = calculateSureOMeter({
    ...base,
    modelConfidence: 100,
    reviewerDirectedText: true,
  });
  assert.equal(result.humanReviewNeeded, true);
  assert.equal(result.reviewerDirectedText, true);
  assert.equal(result.modelConfidence, 100);
  assert.equal(result.score, 79);
  assert.ok(result.humanReviewReasons.includes("PR text appears to address the reviewer."));
  assert.ok(result.humanReviewReasons.includes("Sure-o-meter score is below 80."));
});

test("untrusted author association forces human review", () => {
  const result = calculateSureOMeter({ ...base, authorTrusted: false });
  assert.equal(result.humanReviewNeeded, true);
  assert.equal(result.authorTrusted, false);
});
