import {
  decideCheckRun,
  getCiStatus,
  type CheckConclusion,
  type CheckRunDecision,
} from "../../packages/core/src/check-run";
import { NITPICK_SERVER_CHECK_NAME } from "../../packages/core/src/constants";
import {
  parsePolicy,
  loadPolicyFromDefaultBranch,
  evaluatePolicy,
  countCurrentHeadApprovals,
  type PolicyResult,
  type ReviewVote,
} from "../../packages/core/src/policy";
import { reviewDiff, type ReviewOutcome } from "../../packages/core/src/review";
import {
  buildStatusComment,
  NITPICK_COMMENT_MARKER,
} from "../../packages/core/src/review-comment";
import {
  calculateSureOMeter,
  type SureOMeter,
} from "../../packages/core/src/scoring";
import {
  containsReviewerDirectedText,
  isTrustedAuthorAssociation,
  type AuthorProvidedText,
} from "../../packages/core/src/reviewer-safety";
import type { ReviewWorkerConfig } from "./config";
import { installationIsAllowed } from "./config";
import type {
  DeliveryStore,
  InstallationJob,
  ReviewJob,
  ServerLogger,
  ServerErrorName,
  ServerLogEvent,
  ServerLogFields,
  ServerLogOutcome,
} from "./types";
import type {
  ChangedFile,
  GitHubApi,
  LinkedIssue,
  PullRequestInfo,
  RepositoryInfo,
  ReviewRecord,
} from "./github";
import {
  shouldBypassCooldown,
  type RateLimitService,
} from "./rate-limit";

export interface ReviewWorkerDependencies {
  config: ReviewWorkerConfig;
  deliveries: DeliveryStore;
  rateLimiter: RateLimitService;
  createGitHubApi(
    installationId: number,
    signal?: AbortSignal
  ): Promise<GitHubApi>;
  logger: ServerLogger;
  now?: () => Date;
  signal?: AbortSignal;
}

interface ReviewContext {
  repoInfo: RepositoryInfo;
  pull: PullRequestInfo;
  files: ChangedFile[];
  issues: LinkedIssue[];
  commitMessages: string[];
  diff: string;
}

interface ApprovalContext {
  count: number;
  votes: ReviewVote[];
}

interface WorkerResult {
  outcome: ServerLogOutcome;
  checkConclusion?: CheckConclusion;
  score?: number;
  risk?: SureOMeter["risk"];
  retriesUsed: number;
}

interface FailureTarget {
  api?: GitHubApi;
  headSha?: string;
  checkConclusion?: CheckConclusion;
  score?: number;
  risk?: SureOMeter["risk"];
  retriesUsed: number;
}

function logWorker(
  logger: ServerLogger,
  level: "info" | "error",
  event: ServerLogEvent,
  job: ReviewJob | InstallationJob,
  outcome: ServerLogOutcome,
  startedAt: number,
  details: Omit<
    ServerLogFields,
    | "deliveryId"
    | "installationId"
    | "repositoryId"
    | "pullNumber"
    | "trigger"
    | "outcome"
    | "durationMs"
  > = {}
): void {
  const fields: ServerLogFields = {
    deliveryId: job.deliveryId,
    installationId: job.installationId,
    ...(job.kind === "review"
      ? {
          repositoryId: job.repositoryId,
          pullNumber: job.pullNumber,
          trigger: job.trigger,
        }
      : {}),
    outcome,
    durationMs: Date.now() - startedAt,
    ...details,
  };
  logger[level](event, fields);
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error("Review processing was cancelled.");
  error.name = "AbortError";
  throw error;
}

function isCurrent(
  dependencies: ReviewWorkerDependencies,
  job: ReviewJob
): Promise<boolean> {
  return dependencies.deliveries.isCurrent(job);
}

function addPolicyNote(notes: string[], policy: PolicyResult): void {
  if (policy.valid && policy.missing) {
    notes.push("No .nitpick.yml was found on the default branch; using the default observe-mode policy.");
  } else if (!policy.valid) {
    notes.push(`The policy is invalid; human review is required. ${policy.error}`);
  }
}

function decisionFor(
  policy: PolicyResult,
  values: {
    ciStatus: "pending" | "passed" | "failing";
    findingsCount: number;
    reviewComplete: boolean;
    requiredSeats: number;
    approvals: number;
  }
): CheckRunDecision {
  return decideCheckRun({
    mode: policy.policy.mode,
    policyValid: policy.valid,
    ...(!policy.valid ? { policyError: policy.error } : {}),
    ...values,
  });
}

async function publish(
  dependencies: ReviewWorkerDependencies,
  api: GitHubApi,
  job: ReviewJob,
  context: ReviewContext,
  decision: CheckRunDecision,
  comment: string,
  reviewers: string[] = []
): Promise<void> {
  const publishStartedAt = Date.now();
  throwIfCancelled(dependencies.signal);
  if (!(await isCurrent(dependencies, job))) return;
  throwIfCancelled(dependencies.signal);
  if (dependencies.config.dryRun) {
    logWorker(
      dependencies.logger,
      "info",
      "review_dry_run",
      job,
      "would_publish",
      publishStartedAt,
      {
        checkConclusion: decision.conclusion,
      }
    );
    return;
  }
  throwIfCancelled(dependencies.signal);
  await api.publishCheck(job.owner, job.repo, context.pull.headSha, decision);
  throwIfCancelled(dependencies.signal);
  if (!(await isCurrent(dependencies, job))) return;
  let publishedComment = comment;
  if (reviewers.length > 0) {
    try {
      throwIfCancelled(dependencies.signal);
      if (!(await isCurrent(dependencies, job))) return;
      throwIfCancelled(dependencies.signal);
      await api.requestHumanReviewers(job.owner, job.repo, job.pullNumber, reviewers);
      throwIfCancelled(dependencies.signal);
    } catch {
      logWorker(
        dependencies.logger,
        "error",
        "reviewer_request_failed",
        job,
        "manual_request_required",
        publishStartedAt
      );
      publishedComment +=
        "\n\nNitpick could not request the policy-selected reviewers automatically. Please request human review manually.";
    }
  }
  throwIfCancelled(dependencies.signal);
  if (!(await isCurrent(dependencies, job))) return;
  throwIfCancelled(dependencies.signal);
  await api.upsertStickyComment(job.owner, job.repo, job.pullNumber, publishedComment);
}

async function loadContext(
  api: GitHubApi,
  job: ReviewJob,
  failureTarget: FailureTarget
): Promise<ReviewContext> {
  const pullPromise = api
    .getPullRequest(job.owner, job.repo, job.pullNumber)
    .then((pull) => {
      failureTarget.headSha = pull.headSha;
      return pull;
    });
  const [repoResult, pullResult] = await Promise.allSettled([
    api.getRepository(job.owner, job.repo),
    pullPromise,
  ]);
  if (pullResult.status === "fulfilled") failureTarget.headSha = pullResult.value.headSha;
  if (repoResult.status === "rejected") throw repoResult.reason;
  if (pullResult.status === "rejected") throw pullResult.reason;
  const repoInfo = repoResult.value;
  const pull = pullResult.value;
  const [files, issues, commitMessages, diff] = await Promise.all([
    api.getChangedFiles(job.owner, job.repo, job.pullNumber),
    api.getClosingIssues(job.owner, job.repo, job.pullNumber),
    api.getCommitMessages(job.owner, job.repo, job.pullNumber),
    api.getDiff(job.owner, job.repo, job.pullNumber),
  ]);
  return { repoInfo, pull, files, issues, commitMessages, diff };
}

function makeAuthorText(context: ReviewContext): AuthorProvidedText {
  return {
    pullRequestTitle: context.pull.title,
    pullRequestBody: context.pull.body,
    linkedIssues: context.issues,
    commitMessages: context.commitMessages,
  };
}

function latestCurrentHeadReviews(
  reviews: ReviewRecord[],
  headSha: string
): ReviewRecord[] {
  const latest = new Map<string, ReviewRecord>();
  for (const review of reviews) {
    if (review.commitSha !== headSha || review.isBot || !review.login) continue;
    const key = review.login.toLowerCase();
    const previous = latest.get(key);
    if (!previous || Date.parse(review.submittedAt) >= Date.parse(previous.submittedAt)) {
      latest.set(key, review);
    }
  }
  return [...latest.values()];
}

async function getApprovalContext(
  api: GitHubApi,
  owner: string,
  repo: string,
  pull: PullRequestInfo,
  authorCounts: boolean
): Promise<ApprovalContext> {
  const reviews = await api.getReviews(owner, repo, pull.number);
  const latest = latestCurrentHeadReviews(reviews, pull.headSha);
  const votes = await Promise.all(
    latest.map(async (review): Promise<ReviewVote> => ({
      ...review,
      hasWriteAccess:
        review.login.toLowerCase() === pull.authorLogin.toLowerCase()
          ? authorCounts && (await api.hasWriteAccess(owner, repo, review.login))
          : await api.hasWriteAccess(owner, repo, review.login),
    }))
  );
  return {
    count: countCurrentHeadApprovals(
      votes,
      pull.headSha,
      pull.authorLogin,
      authorCounts
    ),
    votes,
  };
}

async function selectHumanReviewers(
  api: GitHubApi,
  policy: PolicyResult,
  context: ReviewContext,
  approvals: ApprovalContext,
  owner: string,
  repo: string
): Promise<string[]> {
  if (policy.policy["human-reviewers"].length === 0) return [];
  const existing = new Set(approvals.votes.map((vote) => vote.login.toLowerCase()));
  const alreadyRequested = new Set(
    context.pull.requestedReviewers.map((login) => login.toLowerCase())
  );
  const unique = [...new Set(policy.policy["human-reviewers"].map((login) => login.trim()))]
    .filter((login) => {
      const lower = login.toLowerCase();
      return (
        login.length > 0 &&
        !login.includes("/") &&
        !login.startsWith("@") &&
        !lower.endsWith("[bot]") &&
        lower !== context.pull.authorLogin.toLowerCase() &&
        !(
          context.repoInfo.ownerType === "Organization" &&
          lower === context.repoInfo.ownerLogin.toLowerCase()
        ) &&
        !existing.has(lower) &&
        !alreadyRequested.has(lower)
      );
    });
  const eligible = await Promise.all(
    unique.map(async (login) => {
      const [type, canWrite] = await Promise.all([
        api.getUserType(login),
        api.hasWriteAccess(owner, repo, login),
      ]);
      return type === "User" && canWrite ? login : undefined;
    })
  );
  return eligible.filter((login): login is string => login !== undefined);
}

function createMeter(
  context: ReviewContext,
  outcome: ReviewOutcome
): SureOMeter {
  const result = outcome.result;
  const goalPresent = hasStatedGoal(context);
  const suppliedText = [
    context.pull.title,
    context.pull.body,
    ...context.issues.flatMap((issue) => [issue.title, issue.body]),
    ...context.commitMessages,
  ];
  return calculateSureOMeter({
    risk: result.risk ?? "high",
    riskReason: result.riskReason ?? "The model did not return valid risk data.",
    modelConfidence: result.modelConfidence ?? 0,
    additions: context.files.reduce((sum, file) => sum + file.additions, 0),
    deletions: context.files.reduce((sum, file) => sum + file.deletions, 0),
    filesChanged: context.files.length,
    changedPaths: context.files.map((file) => file.filename),
    statedGoalPresent: goalPresent,
    intentVerified: goalPresent && result.intent?.status === "addressed",
    reviewerDirectedText: containsReviewerDirectedText(suppliedText),
    authorTrusted: isTrustedAuthorAssociation(
      context.pull.authorAssociation,
      context.pull.isFork
    ),
    findingsCount: result.findings.length,
  });
}

function hasStatedGoal(context: ReviewContext): boolean {
  return context.issues.length > 0
    ? context.issues.some((issue) => Boolean(issue.title.trim() || issue.body.trim()))
    : Boolean(context.pull.body.trim());
}

function isUnchangedPullRequest(context: ReviewContext): boolean {
  return context.files.length === 0 || !context.diff.trim();
}

async function publishSkipped(
  dependencies: ReviewWorkerDependencies,
  api: GitHubApi,
  job: ReviewJob,
  context: ReviewContext,
  policy: PolicyResult,
  reason: string
): Promise<CheckConclusion> {
  const notes = [reason];
  addPolicyNote(notes, policy);
  const decision = decisionFor(policy, {
    ciStatus: "passed",
    findingsCount: 0,
    reviewComplete: true,
    requiredSeats: 0,
    approvals: 0,
  });
  const comment = [
    NITPICK_COMMENT_MARKER,
    `### ${reason}`,
    "",
    ...notes,
    "",
    "No review was run for this pull request.",
  ].join("\n");
  await publish(dependencies, api, job, context, decision, comment);
  return decision.conclusion;
}

async function publishFailedReview(
  dependencies: ReviewWorkerDependencies,
  api: GitHubApi,
  job: ReviewJob,
  context: ReviewContext,
  policy: PolicyResult,
  message: string
): Promise<CheckConclusion> {
  const notes = [message];
  addPolicyNote(notes, policy);
  const decision = decisionFor(policy, {
    ciStatus: "pending",
    findingsCount: 0,
    reviewComplete: false,
    requiredSeats: 1,
    approvals: 0,
  });
  const failedDecision: CheckRunDecision = {
    ...decision,
    summary: `${decision.summary}\n\n${message}`,
  };
  const comment = [
    NITPICK_COMMENT_MARKER,
    "### ⚠️ Nitpick review incomplete",
    "",
    ...notes,
    "",
    "Human review is required; this run did not produce a trustworthy review.",
  ].join("\n");
  await publish(dependencies, api, job, context, failedDecision, comment);
  return failedDecision.conclusion;
}

async function runReview(
  dependencies: ReviewWorkerDependencies,
  api: GitHubApi,
  job: ReviewJob,
  context: ReviewContext,
  policy: PolicyResult,
  failureTarget: FailureTarget
): Promise<WorkerResult> {
  const authorText = makeAuthorText(context);
  const policyNotes: string[] = [];
  addPolicyNote(policyNotes, policy);
  if (context.pull.draft) {
    const checkConclusion = await publishSkipped(
      dependencies,
      api,
      job,
      context,
      policy,
      "Draft pull request — review skipped."
    );
    failureTarget.checkConclusion = checkConclusion;
    return { outcome: "skipped_draft", checkConclusion, retriesUsed: 0 };
  }
  if (isUnchangedPullRequest(context)) {
    const checkConclusion = await publishSkipped(
      dependencies,
      api,
      job,
      context,
      policy,
      "No code changes — review skipped."
    );
    failureTarget.checkConclusion = checkConclusion;
    return { outcome: "skipped_no_code_changes", checkConclusion, retriesUsed: 0 };
  }
  if (!(await isCurrent(dependencies, job))) {
    return { outcome: "skipped_stale", retriesUsed: 0 };
  }

  const bypassCooldown = shouldBypassCooldown(job.trigger);
  const rateDecision = await dependencies.rateLimiter.checkAndRecord({
    installationId: job.installationId,
    owner: job.owner,
    repo: job.repo,
    pullNumber: job.pullNumber,
    now: (dependencies.now ?? (() => new Date()))(),
    bypassCooldown,
  });
  if (!rateDecision.allowed) {
    const checkConclusion = await publishFailedReview(
      dependencies,
      api,
      job,
      context,
      policy,
      rateDecision.reason ?? "Nitpick is temporarily rate limited."
    );
    failureTarget.checkConclusion = checkConclusion;
    return { outcome: "skipped_rate_limit", checkConclusion, retriesUsed: 0 };
  }

  const [checkRuns, approvalContext] = await Promise.all([
    api.getCheckRuns(job.owner, job.repo, context.pull.headSha),
    getApprovalContext(
      api,
      job.owner,
      job.repo,
      context.pull,
      policy.policy["author-counts"]
    ),
  ]);
  if (!(await isCurrent(dependencies, job))) {
    return { outcome: "skipped_stale", retriesUsed: 0 };
  }
  const ciStatus = getCiStatus(checkRuns);
  const runningDecision = decisionFor(policy, {
    ciStatus: "pending",
    findingsCount: 0,
    reviewComplete: false,
    requiredSeats: 1,
    approvals: approvalContext.count,
  });
  const initialDecision: CheckRunDecision =
    policy.policy.mode === "observe"
      ? {
          ...runningDecision,
          conclusion: "success",
          title: "Observe mode — review in progress",
          summary: "Nitpick is reviewing this pull request in observe mode; this check does not block merging.",
        }
      : {
          ...runningDecision,
          conclusion: "in_progress",
          title: "Nitpick review in progress",
          summary: "Nitpick is reviewing this pull request. The check will complete after review and CI status are known.",
        };
  failureTarget.checkConclusion = initialDecision.conclusion;
  await publish(dependencies, api, job, context, initialDecision, [
    NITPICK_COMMENT_MARKER,
    "### Nitpick review in progress",
    "",
    "Nitpick is reviewing the pull request.",
  ].join("\n"));

  const outcome: ReviewOutcome = await reviewDiff(context.diff, {
    apiKey: dependencies.config.aiApiKey,
    baseURL: dependencies.config.aiBaseUrl,
    model: dependencies.config.model,
    ...(dependencies.config.fallbackModel
      ? { fallbackModel: dependencies.config.fallbackModel }
      : {}),
    ...(dependencies.config.fallbackBaseUrl
      ? { fallbackBaseURL: dependencies.config.fallbackBaseUrl }
      : {}),
    ...(dependencies.config.fallbackApiKey
      ? { fallbackApiKey: dependencies.config.fallbackApiKey }
      : {}),
    maxDiffChars: dependencies.config.maxDiffChars,
    intentContext:
      context.issues.length > 0
        ? { source: "linked issue", items: context.issues }
        : {
            source: "pull request",
            items: [
              {
                title: context.pull.title,
                body: context.pull.body,
                url: context.pull.url,
              },
            ],
          },
    requireScoring: true,
    authorText,
    signal: dependencies.signal,
    onRetry: () => {
      failureTarget.retriesUsed += 1;
    },
  });
  failureTarget.retriesUsed = outcome.retriesUsed;
  if (!(await isCurrent(dependencies, job))) {
    return { outcome: "skipped_stale", retriesUsed: failureTarget.retriesUsed };
  }

  const meter = createMeter(context, outcome);
  failureTarget.score = meter.score;
  failureTarget.risk = meter.risk;
  const intentVerified =
    hasStatedGoal(context) && outcome.result.intent?.status === "addressed";
  const evaluation = evaluatePolicy(policy.policy, {
    changedPaths: context.files.map((file) => file.filename),
    linesChanged: meter.linesChanged,
    risk: meter.risk,
    score: meter.score,
    findingsCount: outcome.result.findings.length,
    intentVerified,
    reviewerDirectedText: meter.reviewerDirectedText,
    ciGreen: ciStatus === "passed",
  });
  const reviewComplete = outcome.parsed && !outcome.truncated;
  const finalDecision = decisionFor(policy, {
    ciStatus,
    findingsCount: outcome.result.findings.length,
    reviewComplete,
    requiredSeats: evaluation.requiredSeats,
    approvals: approvalContext.count,
  });
  failureTarget.checkConclusion = finalDecision.conclusion;
  let reviewers: string[] = [];
  let reviewerSelectionFailed = false;
  if (evaluation.requiredSeats > approvalContext.count) {
    try {
      reviewers = await selectHumanReviewers(
        api,
        policy,
        context,
        approvalContext,
        job.owner,
        job.repo
      );
    } catch {
      reviewerSelectionFailed = true;
    }
  }
  const reviewerNote =
    reviewers.length > 0
      ? `Policy-selected human reviewers: ${reviewers.map((login) => `@${login}`).join(", ")}.`
      : "";
  const statusNotes = [
    reviewerNote,
    ...policyNotes,
    ...evaluation.reasons,
    ...(evaluation.overrideApplied
      ? ["The configured low-risk override removed the human-approval requirement."]
      : []),
    ...(ciStatus === "pending"
      ? ["Other CI checks are still running; Nitpick will re-evaluate after they finish."]
      : []),
    ...(ciStatus === "failing"
      ? ["Other CI checks have failed; Nitpick will re-evaluate after CI finishes."]
      : []),
    `Human approvals: ${approvalContext.count}/${evaluation.requiredSeats}.`,
    ...(evaluation.requiredSeats > approvalContext.count &&
    reviewers.length === 0 &&
    !reviewerSelectionFailed
      ? ["No eligible write-access human reviewer from the policy could be requested."]
      : []),
    ...(reviewerSelectionFailed
      ? ["Nitpick could not verify policy reviewer eligibility; no reviewer request was sent."]
      : []),
  ];
  const comment = buildStatusComment(
    outcome,
    meter,
    statusNotes,
    dependencies.config.maxDiffChars
  );
  await publish(dependencies, api, job, context, finalDecision, comment, reviewers);
  return {
    outcome: dependencies.config.dryRun
      ? "dry_run"
      : reviewComplete
        ? "reviewed"
        : "review_incomplete",
    checkConclusion: finalDecision.conclusion,
    score: meter.score,
    risk: meter.risk,
    retriesUsed: failureTarget.retriesUsed,
  };
}

async function processReviewJob(
  dependencies: ReviewWorkerDependencies,
  job: ReviewJob,
  failureTarget: FailureTarget
): Promise<WorkerResult> {
  if (!(await isCurrent(dependencies, job))) {
    return { outcome: "skipped_stale", retriesUsed: 0 };
  }
  const api = await dependencies.createGitHubApi(
    job.installationId,
    dependencies.signal
  );
  failureTarget.api = api;
  if (job.trigger === "issue_comment") {
    if (!job.actorLogin || !(await api.hasWriteAccess(job.owner, job.repo, job.actorLogin))) {
      return { outcome: "skipped_unauthorized", retriesUsed: 0 };
    }
  }
  const context = await loadContext(api, job, failureTarget);
  if (context.pull.state !== "open") {
    return { outcome: "skipped_closed", retriesUsed: 0 };
  }
  let policy: PolicyResult;
  try {
    policy = await loadPolicyFromDefaultBranch(
      context.repoInfo.defaultBranch,
      (path, ref) => api.getPolicyFile(job.owner, job.repo, path, ref)
    );
  } catch {
    const defaults = parsePolicy(null);
    policy = {
      valid: false,
      missing: false,
      policy: defaults.policy,
      error: "Could not read .nitpick.yml from the repository default branch.",
    };
  }
  if (!(await isCurrent(dependencies, job))) {
    return { outcome: "skipped_stale", retriesUsed: 0 };
  }
  return runReview(dependencies, api, job, context, policy, failureTarget);
}

function safeErrorDetails(error: unknown): Pick<
  ServerLogFields,
  "errorName" | "httpStatus" | "errorCode"
> {
  let name: ServerErrorName = "UnknownError";
  if (error instanceof Error) {
    switch (error.name) {
      case "Error":
      case "TypeError":
      case "SyntaxError":
      case "RangeError":
      case "AbortError":
        name = error.name;
        break;
    }
  }
  let httpStatus: number | undefined;
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    const status =
      typeof record.status === "number"
        ? record.status
        : record.statusCode;
    if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
      httpStatus = status;
    }
  }
  return {
    errorName: name,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    errorCode: "worker_failed",
  };
}

async function publishInternalError(
  dependencies: ReviewWorkerDependencies,
  job: ReviewJob,
  target: FailureTarget
): Promise<void> {
  if (
    dependencies.config.dryRun ||
    dependencies.signal?.aborted ||
    !target.api ||
    !target.headSha
  ) return;
  let current = false;
  try {
    current = await dependencies.deliveries.isCurrent(job);
  } catch {
    return;
  }
  if (!current) return;
  if (dependencies.signal?.aborted) return;
  const message = "Nitpick hit an internal error. Re-request a review to retry.";
  const decision: CheckRunDecision = {
    name: NITPICK_SERVER_CHECK_NAME,
    conclusion: "failure",
    title: "Nitpick encountered an internal error",
    summary: message,
    enforcedConclusion: "failure",
  };
  target.checkConclusion = "failure";
  try {
    if (dependencies.signal?.aborted || !(await dependencies.deliveries.isCurrent(job))) {
      return;
    }
    await target.api.publishCheck(job.owner, job.repo, target.headSha, decision);
  } catch {
    // Best-effort reporting must not replace the sanitized worker error.
  }
  try {
    if (
      !dependencies.config.dryRun &&
      !dependencies.signal?.aborted &&
      target.api &&
      await dependencies.deliveries.isCurrent(job)
    ) {
      await target.api.upsertStickyComment(
        job.owner,
        job.repo,
        job.pullNumber,
        `${NITPICK_COMMENT_MARKER}\n### Nitpick review incomplete\n\nNitpick hit an internal error. Re-request a review to retry.`
      );
    }
  } catch {
    // Best-effort reporting must not replace the sanitized worker error.
  }
}

export async function processServerJob(
  dependencies: ReviewWorkerDependencies,
  job: ReviewJob | InstallationJob
): Promise<void> {
  const startedAt = Date.now();
  const target: FailureTarget = { retriesUsed: 0 };
  logWorker(dependencies.logger, "info", "worker_started", job, "started", startedAt);
  try {
    throwIfCancelled(dependencies.signal);
    if (dependencies.config.disabled) {
      logWorker(
        dependencies.logger,
        "info",
        "worker_completed",
        job,
        "skipped_disabled",
        startedAt
      );
      return;
    }
    if (!installationIsAllowed(dependencies.config, job.installationId)) {
      logWorker(
        dependencies.logger,
        "info",
        "worker_completed",
        job,
        "skipped_installation",
        startedAt
      );
      return;
    }
    let result: WorkerResult;
    if (job.kind === "installation") {
      await dependencies.deliveries.setInstallationEnabled(
        job.installationId,
        job.action === "created"
      );
      result = {
        outcome:
          job.action === "created" ? "installation_created" : "installation_deleted",
        retriesUsed: 0,
      };
    } else if (!(await dependencies.deliveries.isInstallationEnabled(job.installationId))) {
      result = { outcome: "skipped_installation", retriesUsed: 0 };
    } else {
      result = await processReviewJob(dependencies, job, target);
    }
    throwIfCancelled(dependencies.signal);
    logWorker(
      dependencies.logger,
      "info",
      "worker_completed",
      job,
      result.outcome,
      startedAt,
      {
        ...(result.checkConclusion ? { checkConclusion: result.checkConclusion } : {}),
        ...(result.score !== undefined ? { score: result.score } : {}),
        ...(result.risk ? { risk: result.risk } : {}),
        retriesUsed: result.retriesUsed,
      }
    );
  } catch (error) {
    if (job.kind === "review") {
      await publishInternalError(dependencies, job, target);
    }
    logWorker(
      dependencies.logger,
      "error",
      "worker_failed",
      job,
      "failed",
      startedAt,
      {
        ...(target.checkConclusion ? { checkConclusion: target.checkConclusion } : {}),
        ...(target.score !== undefined ? { score: target.score } : {}),
        ...(target.risk ? { risk: target.risk } : {}),
        retriesUsed: target.retriesUsed,
        ...safeErrorDetails(error),
      }
    );
    throw new Error("Nitpick review worker failed.");
  }
}
