import {
  LARGE_CHANGE_LINE_THRESHOLD,
  SMALL_CHANGE_FILE_THRESHOLD,
  SMALL_CHANGE_LINE_THRESHOLD,
  SENSITIVE_PATH_PATTERNS,
  SURE_O_METER_THRESHOLD,
} from "./constants";

export type Risk = "low" | "medium" | "high";
export type ChangeSize = "small" | "medium" | "large";

export interface SureOMeterInput {
  risk: Risk;
  riskReason: string;
  modelConfidence: number;
  additions: number;
  deletions: number;
  filesChanged: number;
  changedPaths: string[];
  statedGoalPresent: boolean;
  intentVerified: boolean;
  reviewerDirectedText: boolean;
  authorTrusted: boolean;
  findingsCount: number;
}

export interface SureOMeter {
  risk: Risk;
  riskReason: string;
  size: ChangeSize;
  linesChanged: number;
  filesChanged: number;
  modelConfidence: number;
  score: number;
  intentCapApplied: boolean;
  intentCapReason: string;
  reviewerDirectedText: boolean;
  authorTrusted: boolean;
  humanReviewNeeded: boolean;
  humanReviewReasons: string[];
}

export function isSensitivePath(path: string): boolean {
  const normalised = path.replace(/\\/g, "/");
  return SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(normalised));
}

export function calculateSureOMeter(input: SureOMeterInput): SureOMeter {
  const linesChanged = input.additions + input.deletions;
  const sensitivePath = input.changedPaths.find(isSensitivePath);
  const risk: Risk = sensitivePath ? "high" : input.risk;
  const riskReason = sensitivePath
    ? `Sensitive path changed: ${sensitivePath}.`
    : input.riskReason;
  const size: ChangeSize =
    linesChanged < SMALL_CHANGE_LINE_THRESHOLD &&
    input.filesChanged < SMALL_CHANGE_FILE_THRESHOLD
      ? "small"
      : linesChanged > LARGE_CHANGE_LINE_THRESHOLD
        ? "large"
        : "medium";
  const riskPenalty = risk === "high" ? 25 : risk === "medium" ? 10 : 0;
  const sizePenalty = size === "large" ? 15 : size === "medium" ? 5 : 0;
  const scoreBeforeIntentCap = Math.max(
    0,
    Math.min(100, input.modelConfidence) - riskPenalty - sizePenalty
  );
  const intentCapApplied = !input.statedGoalPresent || !input.intentVerified;
  const intentCapReason = input.statedGoalPresent
    ? "the stated goal could not be verified"
    : "no stated goal was available to verify";
  const scoreBeforeHumanReviewCap = intentCapApplied
    ? Math.min(scoreBeforeIntentCap, 70)
    : scoreBeforeIntentCap;
  const humanReviewNeeded =
    scoreBeforeHumanReviewCap < SURE_O_METER_THRESHOLD ||
    risk === "high" ||
    size === "large" ||
    !input.statedGoalPresent ||
    !input.intentVerified ||
    input.reviewerDirectedText ||
    !input.authorTrusted ||
    input.findingsCount > 0;
  const score = humanReviewNeeded
    ? Math.min(scoreBeforeHumanReviewCap, SURE_O_METER_THRESHOLD - 1)
    : scoreBeforeHumanReviewCap;
  const humanReviewReasons: string[] = [];
  if (risk === "high") humanReviewReasons.push(`High risk: ${riskReason}`);
  if (size === "large") humanReviewReasons.push("The change is large.");
  if (score < SURE_O_METER_THRESHOLD) {
    humanReviewReasons.push(`Sure-o-meter score is below ${SURE_O_METER_THRESHOLD}.`);
  }
  if (!input.statedGoalPresent || !input.intentVerified) {
    humanReviewReasons.push(
      `${intentCapReason[0].toUpperCase()}${intentCapReason.slice(1)}.`
    );
  }
  if (input.reviewerDirectedText) {
    humanReviewReasons.push("PR text appears to address the reviewer.");
  }
  if (!input.authorTrusted) {
    humanReviewReasons.push("Author association requires human review.");
  }
  if (input.findingsCount > 0) {
    humanReviewReasons.push(`${input.findingsCount} finding(s) need human review.`);
  }

  return {
    risk,
    riskReason,
    size,
    linesChanged,
    filesChanged: input.filesChanged,
    modelConfidence: input.modelConfidence,
    score,
    intentCapApplied,
    intentCapReason,
    reviewerDirectedText: input.reviewerDirectedText,
    authorTrusted: input.authorTrusted,
    humanReviewNeeded,
    humanReviewReasons,
  };
}
