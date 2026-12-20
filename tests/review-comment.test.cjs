const test = require("node:test");
const assert = require("node:assert/strict");
const { buildStatusComment } = require("../.test-dist/packages/core/src/review-comment.js");

const meter = {
  risk: "low",
  riskReason: "No notable risk.",
  size: "small",
  linesChanged: 34,
  filesChanged: 2,
  modelConfidence: 92,
  score: 92,
  intentCapApplied: false,
  intentCapReason: "",
  reviewerDirectedText: false,
  authorTrusted: true,
  humanReviewNeeded: false,
  humanReviewReasons: [],
};

test("status comment puts review and status before the collapsible score factors", () => {
  const body = buildStatusComment(
    {
      result: {
        summary: "Review summary.",
        findings: [
          {
            file: "src/example.ts",
            line: 12,
            severity: "medium",
            title: "Finding title",
            explanation: "Finding explanation.",
          },
        ],
        intent: { status: "addressed", explanation: "Goal confirmed." },
      },
      parsed: true,
      truncated: false,
    },
    meter,
    ["**Human review requested from @reviewer.**", "**CI is waiting.**"],
    60000
  );

  const positions = [
    body.indexOf("<!-- nitpick-status -->"),
    body.indexOf("### 🔍 Nitpick review"),
    body.indexOf("Review summary."),
    body.indexOf("Intended problem: addressed"),
    body.indexOf("Finding title"),
    body.indexOf("Human review requested"),
    body.indexOf("CI is waiting"),
    body.indexOf("Sure-o-meter:"),
    body.indexOf("<details>"),
    body.indexOf("<summary>Why this score?</summary>"),
  ];
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.match(body, /Risk: low \| Size: small \(34 lines, 2 files\) \| Human review: not needed/);
  for (const factor of [
    "- Risk:",
    "- Size:",
    "- Model confidence:",
    "- Intent verification:",
    "- No human review trigger was detected.",
  ]) {
    assert.ok(body.includes(factor));
  }
  assert.ok(body.indexOf("<details>") < body.indexOf("</details>"));
});
