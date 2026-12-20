import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { Risk } from "./scoring";

const overrideSchema = z
  .object({
    enabled: z.boolean().default(false),
    "min-score": z.number().int().min(0).max(100).default(90),
  })
  .strict();

const ruleSchema = z
  .object({
    paths: z.array(z.string().min(1)).min(1),
    seats: z.number().int().min(0),
    override: overrideSchema.optional(),
  })
  .strict();

const policySchema = z
  .object({
    version: z.literal(1),
    mode: z.enum(["observe", "enforce"]).default("observe"),
    "human-reviewers": z.array(z.string().min(1)).default(["fiyinekisola"]),
    "sensitive-paths": z
      .array(z.string().min(1))
      .default([".github/workflows/**", "action.yml", "package.json", "**/auth/**"]),
    size: z
      .object({
        small: z.number().int().positive().default(100),
        medium: z.number().int().positive().default(400),
      })
      .strict()
      .default({ small: 100, medium: 400 }),
    "score-threshold": z.number().int().min(0).max(100).default(80),
    "author-counts": z.boolean().default(false),
    rules: z
      .array(ruleSchema)
      .default([{ paths: ["**"], seats: 1 }]),
  })
  .strict()
  .superRefine((policy, context) => {
    if (policy.size.small >= policy.size.medium) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "size.small must be less than size.medium",
        path: ["size", "small"],
      });
    }
  });

export type NitpickPolicy = z.infer<typeof policySchema>;

export type PolicyResult =
  | { valid: true; missing: boolean; policy: NitpickPolicy }
  | { valid: false; missing: false; policy: NitpickPolicy; error: string };

export interface PolicyEvaluationInput {
  changedPaths: string[];
  linesChanged: number;
  risk: Risk;
  score: number;
  findingsCount: number;
  intentVerified: boolean;
  reviewerDirectedText: boolean;
  ciGreen: boolean;
}

export interface PolicyEvaluation {
  requiredSeats: number;
  size: "small" | "medium" | "large";
  matchedRules: number;
  forcedHumanReview: boolean;
  overrideApplied: boolean;
  reasons: string[];
}

const defaultPolicy = policySchema.parse({ version: 1 });

function policyError(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "policy"}: ${issue.message}`)
    .join("; ");
}

export function parsePolicy(content: string | null | undefined): PolicyResult {
  if (content === null || content === undefined) {
    return { valid: true, missing: true, policy: defaultPolicy };
  }
  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(content);
  } catch (error) {
    return {
      valid: false,
      missing: false,
      policy: defaultPolicy,
      error: `Invalid .nitpick.yml YAML: ${error instanceof Error ? error.message : "parse error"}`,
    };
  }
  const parsed = policySchema.safeParse(parsedYaml);
  if (!parsed.success) {
    return {
      valid: false,
      missing: false,
      policy: defaultPolicy,
      error: `Invalid .nitpick.yml: ${policyError(parsed.error)}`,
    };
  }
  return { valid: true, missing: false, policy: parsed.data };
}

export async function loadPolicyFromDefaultBranch(
  defaultBranch: string,
  readContents: (path: ".nitpick.yml", ref: string) => Promise<string | null>
): Promise<PolicyResult> {
  if (!defaultBranch.trim()) {
    throw new Error("Cannot load .nitpick.yml without the repository default branch.");
  }
  const content = await readContents(".nitpick.yml", defaultBranch);
  return parsePolicy(content);
}

export function globMatches(pattern: string, filePath: string): boolean {
  const normalisedPattern = pattern.replace(/\\/g, "/").replace(/^\/+/, "");
  const normalisedPath = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  let source = "";
  for (let index = 0; index < normalisedPattern.length; index += 1) {
    const character = normalisedPattern[index];
    if (character === "*" && normalisedPattern[index + 1] === "*") {
      index += 1;
      if (normalisedPattern[index + 1] === "/") {
        index += 1;
        source += "(?:.*/)?";
      } else {
        source += ".*";
      }
    } else if (character === "*") {
      source += "[^/]*";
    } else if (character === "?") {
      source += "[^/]";
    } else {
      source += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`).test(normalisedPath);
}

export function evaluatePolicy(
  policy: NitpickPolicy,
  input: PolicyEvaluationInput
): PolicyEvaluation {
  const changedPaths = input.changedPaths.map((path) => path.replace(/\\/g, "/"));
  const matches = policy.rules.filter((rule) =>
    rule.paths.some((pattern) =>
      changedPaths.some((path) => globMatches(pattern, path))
    )
  );
  const lines = Math.max(0, input.linesChanged);
  const size: PolicyEvaluation["size"] =
    lines < policy.size.small
      ? "small"
      : lines > policy.size.medium
        ? "large"
        : "medium";
  const sensitivePath = changedPaths.find((path) =>
    policy["sensitive-paths"].some((pattern) => globMatches(pattern, path))
  );
  const reasons: string[] = [];
  if (sensitivePath) reasons.push(`Sensitive path changed: ${sensitivePath}.`);
  if (size === "large") reasons.push("The change is large.");
  if (input.score < policy["score-threshold"]) {
    reasons.push(`The score is below ${policy["score-threshold"]}.`);
  }
  if (!input.intentVerified) reasons.push("The stated goal could not be verified.");
  if (input.reviewerDirectedText) reasons.push("PR text appears to address the reviewer.");
  if (input.findingsCount > 0) reasons.push(`${input.findingsCount} finding(s) need human review.`);
  const forcedHumanReview = reasons.length > 0;
  const baseSeats = matches.reduce((highest, rule) => Math.max(highest, rule.seats), 0);
  const eligibleOverride = matches.some(
    (rule) =>
      rule.override?.enabled === true &&
      input.score >= rule.override["min-score"] &&
      input.risk === "low" &&
      size === "small" &&
      input.findingsCount === 0 &&
      input.ciGreen
  );
  const overrideApplied = eligibleOverride && !forcedHumanReview;
  const requiredSeats = forcedHumanReview
    ? Math.max(1, baseSeats)
    : overrideApplied
      ? 0
      : baseSeats;
  return {
    requiredSeats,
    size,
    matchedRules: matches.length,
    forcedHumanReview,
    overrideApplied,
    reasons,
  };
}

export interface ReviewVote {
  login: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  commitSha: string;
  submittedAt: string;
  isBot: boolean;
  hasWriteAccess: boolean;
}

export function countCurrentHeadApprovals(
  reviews: ReviewVote[],
  currentHeadSha: string,
  authorLogin: string,
  authorCounts: boolean
): number {
  const latestByReviewer = new Map<string, ReviewVote>();
  for (const review of reviews) {
    const login = review.login.toLowerCase();
    if (
      review.commitSha !== currentHeadSha ||
      review.isBot ||
      !review.hasWriteAccess ||
      (!authorCounts && login === authorLogin.toLowerCase())
    ) {
      continue;
    }
    const previous = latestByReviewer.get(login);
    if (!previous || Date.parse(review.submittedAt) >= Date.parse(previous.submittedAt)) {
      latestByReviewer.set(login, review);
    }
  }
  return [...latestByReviewer.values()].filter((review) => review.state === "APPROVED").length;
}
