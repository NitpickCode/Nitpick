import type { SureOMeter } from "./scoring";

export const NITPICK_COMMENT_MARKER = "<!-- nitpick-status -->";

type Severity = "critical" | "high" | "medium";

interface Finding {
  file: string;
  line: number;
  severity: Severity;
  title: string;
  explanation: string;
  suggestion?: string;
}

interface IntentAssessment {
  status: "addressed" | "unaddressed" | "unclear";
  explanation: string;
}

export interface ReviewCommentOutcome {
  result: {
    summary: string;
    findings: Finding[];
    intent?: IntentAssessment;
  };
  parsed: boolean;
  truncated: boolean;
}

function formatFinding(finding: Finding): string {
  const icon =
    finding.severity === "critical" ? "🔴" : finding.severity === "high" ? "🟠" : "🟡";
  let body = `${icon} **${finding.title}** (${finding.severity})\n\n${finding.explanation}`;
  if (finding.suggestion) body += `\n\n**Suggested fix:** ${finding.suggestion}`;
  return body;
}

export function formatSureOMeter(meter: SureOMeter): string {
  const filled = Math.floor(meter.score / 20);
  const bar = `${"🟩".repeat(filled)}${"⬜".repeat(5 - filled)}`;
  const humanReview = meter.humanReviewNeeded ? "needed" : "not needed";
  const factors = [
    `- Risk: ${meter.risk} — ${meter.riskReason}`,
    `- Size: ${meter.size} — ${meter.linesChanged} lines across ${meter.filesChanged} file(s).`,
    `- Model confidence: ${meter.modelConfidence}/100; the final score cannot exceed this signal.`,
    meter.intentCapApplied
      ? `- Intent verification: ${meter.intentCapReason}; score capped at 70.`
      : "- Intent verification: stated goal verified.",
    ...(meter.reviewerDirectedText
      ? ["- PR text appears to address the reviewer."]
      : []),
    ...(!meter.authorTrusted
      ? ["- Author association requires human review."]
      : []),
    ...(meter.humanReviewReasons.length
      ? [`- Human review reason(s): ${meter.humanReviewReasons.join(" ")}`]
      : ["- No human review trigger was detected."]),
  ];

  return [
    `Sure-o-meter: ${bar} ${meter.score}/100`,
    `Risk: ${meter.risk} | Size: ${meter.size} (${meter.linesChanged} lines, ${meter.filesChanged} files) | Human review: ${humanReview}`,
    "<details>",
    "<summary>Why this score?</summary>",
    "",
    ...factors,
    "</details>",
  ].join("\n");
}

export function buildStatusComment(
  outcome: ReviewCommentOutcome,
  meter: SureOMeter,
  statusNotes: string[],
  maxDiffChars: number
): string {
  const { result, parsed, truncated } = outcome;
  const notes: string[] = [];
  if (!parsed) {
    notes.push(
      "Nitpick could not parse the model's response, so this run is not a review and nothing was approved."
    );
  }
  if (truncated) {
    notes.push(
      `The diff was larger than ${maxDiffChars.toLocaleString()} characters, so only the first part was reviewed and nothing was approved.`
    );
  }
  const heading = notes.length
    ? "⚠️ Nitpick review incomplete"
    : result.findings.length === 0 &&
        (!result.intent || result.intent.status === "addressed")
      ? "✅ Nitpick review"
      : "🔍 Nitpick review";
  const intentBlock = result.intent
    ? `\n\n**Intended problem: ${result.intent.status}.** ${result.intent.explanation}`
    : "";
  let reviewText: string;

  if (result.findings.length === 0) {
    const codeReview =
      result.intent?.status === "unaddressed" || result.intent?.status === "unclear"
        ? "No code-level issues found."
        : "No real issues found.";
    reviewText = `${codeReview} ${result.summary}${intentBlock}`;
  } else {
    const order: Severity[] = ["critical", "high", "medium"];
    const sorted = [...result.findings].sort(
      (a, b) => order.indexOf(a.severity) - order.indexOf(b.severity)
    );
    const list = sorted
      .map((finding) => `#### \`${finding.file}:${finding.line}\`\n\n${formatFinding(finding)}`)
      .join("\n\n---\n\n");
    reviewText =
      `${result.summary}${intentBlock}\n\n` +
      `**${result.findings.length} issue(s) found.**\n\n${list}`;
  }

  const noteBlock = notes.length
    ? `\n\n> ${notes.join("\n>\n> ")}\n`
    : "";
  const statusBlock = statusNotes.filter(Boolean).join("\n\n");

  return `${NITPICK_COMMENT_MARKER}\n### ${heading}\n\n${reviewText}${noteBlock}${statusBlock ? `\n\n${statusBlock}` : ""}\n\n${formatSureOMeter(meter)}`;
}
