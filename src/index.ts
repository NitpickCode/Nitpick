import * as core from "@actions/core";
import * as github from "@actions/github";
import { createAppAuth } from "@octokit/auth-app";
import { runGitDiff } from "./git-diff";
import {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  GITHUB_ACTIONS_BOT_LOGIN,
  LEGACY_NITPICK_BOT_LOGIN,
  MAX_DIFF_CHARS,
  NITPICK_BOT_LOGIN,
} from "../packages/core/src/constants";
import {
  getCiStatus,
  getFailingCiChecks,
  identifyNitpickActionCheckRuns,
  type NitpickActionCheckIdentity,
  type CiWorkflowJob,
} from "../packages/core/src/check-run";
import { buildStatusComment, formatSureOMeter } from "../packages/core/src/review-comment";
import { calculateSureOMeter } from "../packages/core/src/scoring";
import {
  containsReviewerDirectedText,
  isTrustedAuthorAssociation,
  type AuthorProvidedText,
} from "../packages/core/src/reviewer-safety";
import { reviewDiff } from "../packages/core/src/review";
import type { Finding, IntentContext } from "../packages/core/src/review";

const COMMENT_MARKER = "<!-- nitpick-status -->";
const LEGACY_COMMENT_MARKER = "<!-- nitpick-review -->";
const APPROVAL_MARKER = "<!-- nitpick-approval -->";

interface ActionPullRequest {
  number: number;
  title: string;
  body: string;
  html_url?: string;
  head: { sha: string };
  authorAssociation: string;
  isFork: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------- GitHub Action mode ----------

function normalisePem(input: string): string {
  let pem = input.trim().replace(/^["']+|["']+$/g, "");
  // A secret pasted as one line often carries literal backslash-n sequences.
  if (pem.includes("\\n")) pem = pem.replace(/\\n/g, "\n");
  pem = pem.replace(/\r\n?/g, "\n").trim();
  const hasHeader = /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem);
  const hasFooter = /-----END [A-Z ]*PRIVATE KEY-----/.test(pem);
  if (!hasHeader || !hasFooter) {
    throw new Error(
      "The private-key input is not a PEM private key: the BEGIN and END lines are missing. " +
        "Paste the whole .pem file you downloaded from the App settings, starting with " +
        '"-----BEGIN RSA PRIVATE KEY-----" and ending with "-----END RSA PRIVATE KEY-----". ' +
        "The App's client secret is a different value and will not work here."
    );
  }
  return `${pem}\n`;
}

async function getToken(
  token: string,
  appId: string,
  privateKey: string,
  owner: string,
  repo: string
): Promise<{ token: string; login: string }> {
  if (!appId || !privateKey) return { token, login: GITHUB_ACTIONS_BOT_LOGIN };
  const pem = normalisePem(privateKey);
  const auth = createAppAuth({ appId: String(appId).trim(), privateKey: pem });
  const appAuth = await auth({ type: "app" });
  const { data: installation } = await github
    .getOctokit(appAuth.token)
    .rest.apps.getRepoInstallation({ owner, repo });
  const inst = await auth({ type: "installation", installationId: installation.id });
  const login = installation.app_slug ? `${installation.app_slug}[bot]` : NITPICK_BOT_LOGIN;
  return { token: inst.token, login };
}

type OctokitClient = ReturnType<typeof github.getOctokit>;

interface ReviewerTarget {
  kind: "user" | "team";
  login: string;
}

function isAuthFailure(error: unknown): boolean {
  return (
    isRecord(error) &&
    typeof error.status === "number" &&
    (error.status === 401 || error.status === 403)
  );
}

function parseReviewerInput(input: string): ReviewerTarget[] {
  return input
    .split(",")
    .map((value) => value.trim().replace(/^@/, ""))
    .filter(Boolean)
    .map((login) => {
      if (login.includes("/")) return { kind: "team", login: login.split("/").pop() ?? login };
      return { kind: "user", login };
    });
}

function formatFinding(f: Finding): string {
  const icon = f.severity === "critical" ? "🔴" : f.severity === "high" ? "🟠" : "🟡";
  let body = `${icon} **${f.title}** (${f.severity})\n\n${f.explanation}`;
  if (f.suggestion) body += `\n\n**Suggested fix:** ${f.suggestion}`;
  return body;
}

function codeOwnersPatternMatches(pattern: string, filePath: string): boolean {
  const normalised = pattern.replace(/\\/g, "/").replace(/^\/|\/$/g, "");
  const hasSlash = normalised.includes("/");
  let source = "";
  for (let index = 0; index < normalised.length; index += 1) {
    const character = normalised[index];
    if (character === "*" && normalised[index + 1] === "*") {
      index += 1;
      if (normalised[index + 1] === "/") {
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
  return new RegExp(`${hasSlash ? "^" : "(?:^|.*/)"}${source}(?:/.*)?$`).test(
    filePath.replace(/\\/g, "/")
  );
}

async function getCodeOwnerTargets(
  octokit: OctokitClient,
  owner: string,
  repo: string,
  changedPaths: string[]
): Promise<ReviewerTarget[]> {
  for (const path of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    let text: string;
    try {
      const { data } = await octokit.rest.repos.getContent({ owner, repo, path });
      if (Array.isArray(data) || !("content" in data) || typeof data.content !== "string") {
        continue;
      }
      text = Buffer.from(data.content, "base64").toString("utf8");
    } catch (error) {
      if (isRecord(error) && error.status === 404) continue;
      core.warning(`Could not read ${path} for CODEOWNERS: ${errorMessage(error)}`);
      continue;
    }

    const rules = text.split(/\r?\n/).flatMap((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) return [];
      const [pattern, ...owners] = trimmed.split(/\s+/);
      return owners.length
        ? [{ pattern, owners: owners.filter((entry) => entry.startsWith("@")) }]
        : [];
    });
    const matched = new Set<string>();
    for (const changedPath of changedPaths) {
      let ownersForFile: string[] = [];
      for (const rule of rules) {
        if (codeOwnersPatternMatches(rule.pattern, changedPath)) {
          ownersForFile = rule.owners;
        }
      }
      ownersForFile.forEach((entry) => matched.add(entry));
    }
    return [...matched].map((entry) => {
      const login = entry.replace(/^@/, "");
      return login.includes("/")
        ? { kind: "team", login: login.split("/").pop() ?? login }
        : { kind: "user", login };
    });
  }
  return [];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

function positiveInteger(value: string): number | undefined {
  const parsed = Number(value.trim());
  return value.trim() && Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : undefined;
}

async function runAction() {
  const githubToken = core.getInput("github-token");
  const reviewToken = core.getInput("review-token");
  const appId = core.getInput("app-id");
  const privateKey = core.getInput("private-key");
  const humanReviewersInput = core.getInput("human-reviewers");
  const baseURL = core.getInput("ai-base-url") || DEFAULT_BASE_URL;
  const apiKey = core.getInput("ai-api-key") || process.env.AI_API_KEY || "";
  const model = core.getInput("model") || DEFAULT_MODEL;
  const workflowIdentity: NitpickActionCheckIdentity = {
    currentCheckRunId: positiveInteger(core.getInput("check-run-id")),
    workflowName: core.getInput("workflow-name") || process.env.GITHUB_WORKFLOW,
    jobName: core.getInput("job-name") || process.env.GITHUB_JOB,
  };

  if (reviewToken) core.setSecret(reviewToken);
  if (privateKey) core.setSecret(privateKey);

  const { owner, repo } = github.context.repo;
  const readOctokit = github.getOctokit(githubToken);
  let pr: ActionPullRequest | undefined;
  const pullRequestEvent = github.context.payload.pull_request;
  if (pullRequestEvent) {
    const baseRepositoryName = pullRequestEvent.base.repo?.full_name;
    const headRepositoryName = pullRequestEvent.head.repo?.full_name;
    pr = {
      number: pullRequestEvent.number,
      title: pullRequestEvent.title,
      body: pullRequestEvent.body ?? "",
      html_url: pullRequestEvent.html_url,
      head: { sha: pullRequestEvent.head.sha },
      authorAssociation: pullRequestEvent.author_association ?? "NONE",
      isFork: !headRepositoryName || headRepositoryName !== baseRepositoryName,
    };
  }
  if (github.context.eventName === "workflow_run") {
    const headSha = github.context.payload.workflow_run?.head_sha;
    if (!headSha) {
      core.info("workflow_run did not include a head SHA; nothing to review.");
      return;
    }
    const { data: associatedPullRequests } =
      await readOctokit.rest.repos.listPullRequestsAssociatedWithCommit({
        owner,
        repo,
        commit_sha: headSha,
        per_page: 100,
      });
    const associatedPullRequest = associatedPullRequests.find(
      (candidate) => candidate.state === "open" && candidate.head.sha === headSha
    );
    if (!associatedPullRequest) {
      core.info(`No open pull request found for workflow_run head ${headSha}.`);
      return;
    }
    pr = {
      number: associatedPullRequest.number,
      title: associatedPullRequest.title,
      body: associatedPullRequest.body ?? "",
      html_url: associatedPullRequest.html_url,
      head: { sha: associatedPullRequest.head.sha },
      authorAssociation: associatedPullRequest.author_association ?? "NONE",
      isFork:
        !associatedPullRequest.head.repo?.full_name ||
        associatedPullRequest.head.repo.full_name !==
          associatedPullRequest.base.repo?.full_name,
    };
  }
  if (!pr) {
    core.setFailed("Nitpick only runs on pull_request_target or workflow_run events.");
    return;
  }

  if (!apiKey) {
    core.setFailed(
      "Nitpick needs an AI provider key. Set the ai-api-key input to a secret, for example GEMINI_API_KEY or GROQ_API_KEY, and point ai-base-url at that provider's OpenAI-compatible endpoint."
    );
    return;
  }

  let writeOctokit = readOctokit;
  let postingLogin = GITHUB_ACTIONS_BOT_LOGIN;
  let commentOnly = false;
  if (reviewToken) {
    writeOctokit = github.getOctokit(reviewToken);
    try {
      const { data: authenticatedUser } = await writeOctokit.rest.users.getAuthenticated();
      postingLogin = authenticatedUser.login;
    } catch (error) {
      if (!isAuthFailure(error)) throw error;
      core.warning(
        "NITPICK_REVIEW_TOKEN was rejected (401/403); falling back to GITHUB_TOKEN. Reviews will be COMMENT only."
      );
      writeOctokit = readOctokit;
      commentOnly = true;
    }
  } else if (appId && privateKey) {
    const appCredentials = await getToken(githubToken, appId, privateKey, owner, repo);
    writeOctokit = github.getOctokit(appCredentials.token);
    postingLogin = appCredentials.login;
  } else {
    core.warning(
      "NITPICK_REVIEW_TOKEN is not configured; falling back to GITHUB_TOKEN. Reviews will be COMMENT only."
    );
    writeOctokit = readOctokit;
    commentOnly = true;
  }

  const withWriteFallback = async <T>(
    operation: (client: OctokitClient) => Promise<T>
  ): Promise<T> => {
    try {
      return await operation(writeOctokit);
    } catch (error) {
      if (writeOctokit === readOctokit || !isAuthFailure(error)) throw error;
      core.warning(
        "The configured review credential was rejected for a write (401/403); falling back to GITHUB_TOKEN. Reviews will be COMMENT only."
      );
      writeOctokit = readOctokit;
      postingLogin = GITHUB_ACTIONS_BOT_LOGIN;
      commentOnly = true;
      return operation(writeOctokit);
    }
  };

  const linkedIssueData = await readOctokit.graphql<{
    repository: {
      pullRequest: {
        closingIssuesReferences: {
          nodes: Array<{ title: string; body: string | null; url: string }>;
        };
      } | null;
    } | null;
  }>(
    `query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          closingIssuesReferences(first: 100) {
            nodes { title body url }
          }
        }
      }
    }`,
    { owner, repo, number: pr.number }
  );
  const linkedIssues = linkedIssueData.repository?.pullRequest?.closingIssuesReferences.nodes;
  if (!linkedIssues) {
    throw new Error(`Could not load pull request #${pr.number} to assess its intent.`);
  }
  const intentContext: IntentContext = linkedIssues.length
    ? {
        source: "linked issue",
        items: linkedIssues.map((issue) => ({
          title: issue.title,
          body: issue.body ?? "",
          url: issue.url,
        })),
      }
    : {
        source: "pull request",
        items: [{ title: pr.title, body: pr.body ?? "", url: pr.html_url }],
      };
  const statedGoal =
    linkedIssues.length > 0
      ? linkedIssues.some((issue) => Boolean(issue.title.trim() || issue.body?.trim()))
      : Boolean(pr.body.trim());

  const [diffResponse, prCommits] = await Promise.all([
    readOctokit.rest.pulls.get({
      owner,
      repo,
      pull_number: pr.number,
      mediaType: { format: "diff" },
    }),
    readOctokit.paginate(readOctokit.rest.pulls.listCommits, {
      owner,
      repo,
      pull_number: pr.number,
      per_page: 100,
    }),
  ]);
  const diff = diffResponse.data as unknown as string;
  if (!diff.trim()) {
    core.info("Empty diff, nothing to review.");
    return;
  }

  const commitMessages = prCommits.map((commit) => commit.commit.message);
  const authorText: AuthorProvidedText = {
    pullRequestTitle: pr.title,
    pullRequestBody: pr.body,
    linkedIssues: linkedIssues.map((issue) => ({
      title: issue.title,
      body: issue.body ?? "",
      url: issue.url,
    })),
    commitMessages,
  };
  const reviewerDirectedText = containsReviewerDirectedText([
    pr.title,
    pr.body,
    ...authorText.linkedIssues.flatMap((issue) => [issue.title, issue.body]),
    ...commitMessages,
  ]);
  const authorTrusted = isTrustedAuthorAssociation(pr.authorAssociation, pr.isFork);
  const outcome = await reviewDiff(diff, {
    baseURL,
    apiKey,
    model,
    intentContext,
    requireScoring: true,
    authorText,
  });
  const { result, parsed, truncated, retriesUsed } = outcome;
  const complete = parsed && !truncated;
  const [checkRunsResponse, changedFiles, existingReviews, pullDetails, repositoryDetails] =
    await Promise.all([
    readOctokit.rest.checks.listForRef({
      owner,
      repo,
      ref: pr.head.sha,
      per_page: 100,
    }),
    readOctokit.paginate(readOctokit.rest.pulls.listFiles, {
      owner,
      repo,
      pull_number: pr.number,
      per_page: 100,
    }),
    readOctokit.paginate(readOctokit.rest.pulls.listReviews, {
      owner,
      repo,
      pull_number: pr.number,
      per_page: 100,
    }),
    readOctokit.rest.pulls.get({
      owner,
      repo,
      pull_number: pr.number,
    }),
    readOctokit.rest.repos.get({ owner, repo }),
  ]);
  const { data: checkRuns } = checkRunsResponse;
  const { data: prDetails } = pullDetails;
  const filesChanged = changedFiles.map((file) => file.filename);
  const additions = changedFiles.reduce((sum, file) => sum + file.additions, 0);
  const deletions = changedFiles.reduce((sum, file) => sum + file.deletions, 0);
  const intentVerified = statedGoal && result.intent?.status === "addressed";
  const meter = calculateSureOMeter({
    risk: result.risk ?? "high",
    riskReason: result.riskReason ?? "The model did not return valid risk data.",
    modelConfidence: result.modelConfidence ?? 0,
    additions,
    deletions,
    filesChanged: changedFiles.length,
    changedPaths: filesChanged,
    statedGoalPresent: statedGoal,
    intentVerified,
    reviewerDirectedText,
    authorTrusted,
    findingsCount: result.findings.length,
  });
  const ciCheckRuns = await identifyNitpickActionCheckRuns(
    checkRuns.check_runs.map((checkRun) => ({
      name: checkRun.name,
      status: checkRun.status,
      conclusion: checkRun.conclusion,
      id: checkRun.id,
      url: checkRun.url,
      checkSuiteId: checkRun.check_suite?.id,
    })),
    workflowIdentity,
    async (checkRun) => {
      if (typeof checkRun.checkSuiteId !== "number") return [];
      const workflowRuns = await readOctokit.paginate(
        readOctokit.rest.actions.listWorkflowRunsForRepo,
        {
          owner,
          repo,
          check_suite_id: checkRun.checkSuiteId,
          per_page: 100,
        }
      );
      const jobsByRun = await Promise.all(
        workflowRuns.map((run) =>
          readOctokit.paginate(readOctokit.rest.actions.listJobsForWorkflowRun, {
            owner,
            repo,
            run_id: run.id,
            per_page: 100,
          })
        )
      );
      return jobsByRun.flat().map(
        (job): CiWorkflowJob => ({
          name: job.name,
          workflowName: job.workflow_name,
          checkRunUrl: job.check_run_url,
        })
      );
    },
    () =>
      core.warning(
        "Could not verify an Action check's workflow/job identity; treating it as external CI."
      )
  );
  const ciStatus = getCiStatus(ciCheckRuns);
  const failedChecks = getFailingCiChecks(ciCheckRuns);
  core.info(
    `Nitpick found ${result.findings.length} issue(s)` +
      `${truncated ? " (diff truncated)" : ""}${parsed ? "" : " (incomplete model response)"}` +
      `${retriesUsed ? ` after ${retriesUsed} ${retriesUsed === 1 ? "retry" : "retries"}` : ""}.`
  );

  const reviewersFromInput = parseReviewerInput(humanReviewersInput);
  let reviewerTargets = reviewersFromInput;
  if (meter.humanReviewNeeded && reviewerTargets.length === 0) {
    reviewerTargets = await getCodeOwnerTargets(readOctokit, owner, repo, filesChanged);
    if (reviewerTargets.length === 0 && repositoryDetails.data.owner.type === "User") {
      reviewerTargets = [{ kind: "user", login: repositoryDetails.data.owner.login }];
    }
  }
  const ownerIsOrganisation = repositoryDetails.data.owner.type === "Organization";
  const authorLogin = prDetails.user?.login?.toLowerCase();
  const reviewedLogins = new Set(
    existingReviews
      .filter((review) => review.commit_id === pr.head.sha)
      .map((review) => review.user?.login?.toLowerCase())
      .filter((login): login is string => Boolean(login))
  );
  const alreadyRequestedUsers = new Set(
    (prDetails.requested_reviewers ?? []).map((reviewer) => reviewer.login.toLowerCase())
  );
  const alreadyRequestedTeams = new Set(
    (prDetails.requested_teams ?? []).map((team) => team.slug.toLowerCase())
  );
  const eligibleReviewers = reviewerTargets.filter((target) => {
    const login = target.login.toLowerCase();
    if (
      !login ||
      login === authorLogin ||
      (ownerIsOrganisation && login === owner.toLowerCase()) ||
      login === postingLogin.toLowerCase() ||
      login === NITPICK_BOT_LOGIN.toLowerCase() ||
      login === LEGACY_NITPICK_BOT_LOGIN.toLowerCase()
    ) {
      return false;
    }
    if (target.kind === "team") return !alreadyRequestedTeams.has(login);
    return !reviewedLogins.has(login) && !alreadyRequestedUsers.has(login);
  });

  let reviewerRequestNote = "";
  if (meter.humanReviewNeeded) {
    const display = eligibleReviewers.map((target) =>
      target.kind === "team" ? `@${owner}/${target.login}` : `@${target.login}`
    );
    if (eligibleReviewers.length === 0) {
      reviewerRequestNote =
        "No eligible reviewers were available to request. Configure the `human-reviewers` input with usernames and/or team slugs.";
    } else {
      try {
        await withWriteFallback((client) =>
          client.rest.pulls.requestReviewers({
            owner,
            repo,
            pull_number: pr.number,
            reviewers: eligibleReviewers
              .filter((target) => target.kind === "user")
              .map((target) => target.login),
            team_reviewers: eligibleReviewers
              .filter((target) => target.kind === "team")
              .map((target) => target.login),
          })
        );
        reviewerRequestNote = `Human review requested from ${display.join(", ")}.`;
      } catch (error) {
        core.warning(`Could not request human review: ${errorMessage(error)}`);
        reviewerRequestNote = `Could not request review automatically. Please ask ${display.join(", ")} to review this change.`;
      }
    }
  }

  const ciNote =
    ciStatus === "failing"
      ? `\n\n**CI is failing.** Failed checks: ${[
          ...new Set(failedChecks.map((checkRun) => checkRun.name)),
        ].join(", ")}.`
      : ciStatus === "pending"
        ? "\n\n**Nitpick is waiting on CI.** Checks are still running or no check runs are available yet."
        : "";
  const humanNote = reviewerRequestNote ? `\n\n**${reviewerRequestNote}**` : "";
  const fallbackNote = commentOnly
    ? "\n\n**Approval is disabled:** the review PAT is missing or unavailable; this run used GITHUB_TOKEN and posted a comment-only review."
    : "";
  const commentBody = buildStatusComment(
    outcome,
    meter,
    [humanNote, ciNote, fallbackNote].map((note) => note.trim()),
    MAX_DIFF_CHARS
  );
  const approvalEligible =
    result.findings.length === 0 &&
    complete &&
    intentVerified &&
    ciStatus === "passed" &&
    !meter.humanReviewNeeded &&
    !reviewerDirectedText &&
    authorTrusted &&
    !commentOnly;

  // Create or update the single Nitpick comment authored by this posting identity.
  const comments = await readOctokit.paginate(readOctokit.rest.issues.listComments, {
    owner,
    repo,
    issue_number: pr.number,
    per_page: 100,
  });
  const findOwnedStatusComment = (login: string) => {
    const normalizedLogin = login.toLowerCase();
    return comments.find(
      (comment) =>
        comment.user?.login?.toLowerCase() === normalizedLogin &&
        (comment.body?.includes(COMMENT_MARKER) ||
          comment.body?.includes(LEGACY_COMMENT_MARKER))
    );
  };
  await withWriteFallback(async (client) => {
    const existing = findOwnedStatusComment(postingLogin);
    if (existing) {
      try {
        await client.rest.issues.updateComment({
          owner,
          repo,
          comment_id: existing.id,
          body: commentBody,
        });
        return;
      } catch (error) {
        if (!isRecord(error) || error.status !== 403) throw error;
        core.warning(
          `Could not update status comment ${existing.id}; posting a new comment: ${errorMessage(error)}`
        );
      }
    }
    await client.rest.issues.createComment({
      owner,
      repo,
      issue_number: pr.number,
      body: commentBody,
    });
  });

  const ourLogins = new Set(
    [postingLogin, NITPICK_BOT_LOGIN, LEGACY_NITPICK_BOT_LOGIN].map((login) =>
      login.toLowerCase()
    )
  );
  const ourApprovals = existingReviews.filter(
    (review) =>
      review.state === "APPROVED" &&
      Boolean(review.user?.login && ourLogins.has(review.user.login.toLowerCase()))
  );
  const dismissEarlierApprovals = async (reason: string): Promise<void> => {
    for (const review of ourApprovals) {
      try {
        await withWriteFallback((client) =>
          client.rest.pulls.dismissReview({
            owner,
            repo,
            pull_number: pr.number,
            review_id: review.id,
            message: reason,
          })
        );
      } catch (error) {
        core.warning(`Could not dismiss earlier approval: ${errorMessage(error)}`);
      }
    }
  };
  const postReview = async (
    event: "APPROVE" | "COMMENT"
  ): Promise<void> => {
    await withWriteFallback(async (client) => {
      const eventToPost = event === "APPROVE" && commentOnly ? "COMMENT" : event;
      if (event === "APPROVE" && eventToPost === "COMMENT") {
        await dismissEarlierApprovals(
          "Nitpick could not approve because the review credential was rejected."
        );
      }
      const latestReview = existingReviews
        .filter(
          (review) =>
            review.user?.login &&
            [
              postingLogin,
              NITPICK_BOT_LOGIN,
              LEGACY_NITPICK_BOT_LOGIN,
            ].some((login) => review.user?.login?.toLowerCase() === login.toLowerCase())
        )
        .sort(
          (a, b) =>
            Date.parse(b.submitted_at ?? "1970-01-01T00:00:00Z") -
            Date.parse(a.submitted_at ?? "1970-01-01T00:00:00Z")
        )[0];
      const expectedState = eventToPost === "APPROVE" ? "APPROVED" : "COMMENTED";
      if (latestReview?.state === expectedState) {
        core.info(`Nitpick's latest review already has the ${eventToPost} verdict.`);
        return;
      }
      const bodyToPost =
        eventToPost === "APPROVE"
          ? `${formatSureOMeter(meter)}\n\n${APPROVAL_MARKER}\n✅ Nitpick found no real issues, confirmed the intended problem is addressed, and all checks passed.`
          : `${formatSureOMeter(meter)}\n\nNitpick verdict: COMMENT. See the sticky status comment for findings, CI status, and reviewer details.`;
      await client.rest.pulls.createReview({
        owner,
        repo,
        pull_number: pr.number,
        commit_id: pr.head.sha,
        event: eventToPost,
        body: bodyToPost,
      });
    });
  };

  if (result.findings.length > 0) {
    await dismissEarlierApprovals("Nitpick found new issues in a later commit.");
    await postReview("COMMENT");
    core.setFailed(`Nitpick found ${result.findings.length} issue(s).`);
    return;
  }

  if (!complete) {
    await dismissEarlierApprovals("Nitpick could not complete a review of this commit.");
    await postReview("COMMENT");
    core.setFailed(
      truncated
        ? "Nitpick did not approve: the diff was truncated, so only part of the change was reviewed."
        : "Nitpick did not approve: the model's response could not be parsed completely."
    );
    return;
  }

  if (!intentVerified) {
    await dismissEarlierApprovals("Nitpick could not verify the stated goal for this change.");
    await postReview("COMMENT");
    core.info("Nitpick did not approve because the stated goal could not be verified.");
    return;
  }

  if (!approvalEligible || commentOnly) {
    await dismissEarlierApprovals("Nitpick could not safely approve this commit.");
    await postReview("COMMENT");
    if (ciStatus === "failing") {
      core.info(
        `Nitpick did not approve because CI is failing: ${failedChecks.map((checkRun) => checkRun.name).join(", ")}.`
      );
    } else if (ciStatus === "pending") {
      core.info("Nitpick did not approve because it is waiting on CI.");
    } else if (meter.humanReviewNeeded) {
      core.info("Nitpick requested a human review and did not approve.");
    } else {
      core.info("Nitpick did not approve because the write credential is comment-only.");
    }
    return;
  }
  await postReview("APPROVE");
}

// ---------- CLI mode ----------

function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const opt = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`nitpick: free AI code review

Usage: npx nitpick-cli [--base <ref>] [--model <name>]

  (no flags)     review all uncommitted changes (git diff HEAD)
  --base <ref>   review the current branch against <ref> (git diff <ref>...HEAD)

Env: AI_BASE_URL, AI_API_KEY, NITPICK_MODEL
Exits with code 1 if any issue is found.`);
    return Promise.resolve();
  }

  const base = opt("--base");
  let diff = "";
  try {
    diff = runGitDiff(base);
  } catch {
    console.error("Could not run git diff. Are you inside a git repository?");
    process.exit(2);
  }
  if (!diff.trim()) {
    console.log("No changes to review.");
    return Promise.resolve();
  }

  const baseURL = process.env.AI_BASE_URL || DEFAULT_BASE_URL;
  const apiKey = process.env.AI_API_KEY || "";
  const model = opt("--model") || process.env.NITPICK_MODEL || DEFAULT_MODEL;
  if (!apiKey) {
    console.error("Set AI_API_KEY to your provider key (Gemini, Groq, OpenRouter or a local Ollama).");
    process.exit(2);
  }

  return reviewDiff(diff, { baseURL, apiKey, model }).then(({ result, parsed, truncated }) => {
    console.log(`\n${result.summary}\n`);
    if (!parsed) {
      console.error("Could not parse the model's response, so this is not a clean result.");
      process.exitCode = 2;
    } else if (truncated) {
      console.error(`Diff was truncated to ${MAX_DIFF_CHARS} characters; later files were not reviewed.`);
    }
    if (result.findings.length === 0) {
      if (parsed) console.log("No real issues found.");
      return;
    }
    for (const f of result.findings) {
      console.log(`${f.file}:${f.line}\n${formatFinding(f)}\n`);
    }
    if (parsed) process.exitCode = 1;
  });
}

// ---------- entry ----------

const main: Promise<void> =
  process.env.GITHUB_ACTIONS === "true" ? runAction() : runCli();
main.catch((err) => {
  if (process.env.GITHUB_ACTIONS === "true") {
    core.setFailed(err.message);
    process.exit(1);
  }
  console.error(err.message);
  process.exitCode = 2;
});
