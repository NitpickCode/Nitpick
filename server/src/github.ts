import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import { NITPICK_COMMENT_MARKER } from "../../packages/core/src/review-comment";
import { NITPICK_SERVER_CHECK_NAME } from "../../packages/core/src/constants";
import {
  identifyNitpickActionCheckRuns,
  type CheckRunDecision,
  type CiWorkflowJob,
  type NitpickActionCheckIdentity,
} from "../../packages/core/src/check-run";
import type { ReviewVote } from "../../packages/core/src/policy";
import type { ServerConfig } from "./config";

export interface RepositoryInfo {
  id: number;
  defaultBranch: string;
  ownerLogin: string;
  ownerType: "User" | "Organization";
}

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string;
  url: string;
  headSha: string;
  authorLogin: string;
  authorAssociation: string;
  requestedReviewers: string[];
  isFork: boolean;
  draft: boolean;
  state: "open" | "closed";
}

export interface ChangedFile {
  filename: string;
  additions: number;
  deletions: number;
}

export interface LinkedIssue {
  title: string;
  body: string;
  url: string;
}

export interface ReviewRecord extends ReviewVote {
  isBot: boolean;
}

export interface ExistingComment {
  id: number;
  body: string;
}

export interface CheckRunRecord {
  name: string;
  status: string;
  conclusion: string | null;
  id?: number;
  url?: string;
  checkSuiteId?: number;
  isNitpickAction?: boolean;
  identityLookupFailed?: boolean;
}

export interface GitHubApi {
  getRepository(owner: string, repo: string): Promise<RepositoryInfo>;
  getPullRequest(owner: string, repo: string, pullNumber: number): Promise<PullRequestInfo>;
  getDiff(owner: string, repo: string, pullNumber: number): Promise<string>;
  getChangedFiles(owner: string, repo: string, pullNumber: number): Promise<ChangedFile[]>;
  getCommitMessages(owner: string, repo: string, pullNumber: number): Promise<string[]>;
  getClosingIssues(owner: string, repo: string, pullNumber: number): Promise<LinkedIssue[]>;
  getPolicyFile(
    owner: string,
    repo: string,
    path: ".nitpick.yml",
    ref: string
  ): Promise<string | null>;
  getCheckRuns(
    owner: string,
    repo: string,
    ref: string,
    identity?: NitpickActionCheckIdentity
  ): Promise<CheckRunRecord[]>;
  getReviews(owner: string, repo: string, pullNumber: number): Promise<ReviewRecord[]>;
  hasWriteAccess(owner: string, repo: string, login: string): Promise<boolean>;
  getUserType(login: string): Promise<string>;
  getComments(owner: string, repo: string, issueNumber: number): Promise<ExistingComment[]>;
  publishCheck(owner: string, repo: string, headSha: string, decision: CheckRunDecision): Promise<void>;
  upsertStickyComment(
    owner: string,
    repo: string,
    issueNumber: number,
    body: string
  ): Promise<void>;
  requestHumanReviewers(
    owner: string,
    repo: string,
    pullNumber: number,
    reviewers: string[]
  ): Promise<void>;
}

export class OctokitGitHubApi implements GitHubApi {
  private constructor(private readonly octokit: Octokit) {}

  static async forInstallation(
    config: ServerConfig,
    installationId: number
  ): Promise<OctokitGitHubApi> {
    const auth = createAppAuth({
      appId: config.githubAppId,
      privateKey: config.githubAppPrivateKey,
    });
    const installationAuth = await auth({
      type: "installation",
      installationId,
    });
    return new OctokitGitHubApi(new Octokit({ auth: installationAuth.token }));
  }

  async getRepository(owner: string, repo: string): Promise<RepositoryInfo> {
    const { data } = await this.octokit.rest.repos.get({ owner, repo });
    return {
      id: data.id,
      defaultBranch: data.default_branch,
      ownerLogin: data.owner.login,
      ownerType: data.owner.type === "Organization" ? "Organization" : "User",
    };
  }

  async getPullRequest(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<PullRequestInfo> {
    const { data } = await this.octokit.rest.pulls.get({
      owner,
      repo,
      pull_number: pullNumber,
    });
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      url: data.html_url,
      headSha: data.head.sha,
      authorLogin: data.user?.login ?? "",
      authorAssociation: data.author_association,
      requestedReviewers: (data.requested_reviewers ?? []).map(
        (reviewer) => reviewer.login
      ),
      isFork:
        !data.head.repo?.full_name ||
        data.head.repo.full_name !== data.base.repo?.full_name,
      draft: data.draft ?? false,
      state: data.state,
    };
  }

  async getDiff(owner: string, repo: string, pullNumber: number): Promise<string> {
    const response = await this.octokit.request(
      "GET /repos/{owner}/{repo}/pulls/{pull_number}",
      {
        owner,
        repo,
        pull_number: pullNumber,
        headers: { accept: "application/vnd.github.v3.diff" },
      }
    );
    if (typeof response.data !== "string") {
      throw new Error("GitHub did not return a textual pull request diff.");
    }
    return response.data;
  }

  async getChangedFiles(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<ChangedFile[]> {
    const files = await this.octokit.paginate(this.octokit.rest.pulls.listFiles, {
      owner,
      repo,
      pull_number: pullNumber,
      per_page: 100,
    });
    return files.map((file) => ({
      filename: file.filename,
      additions: file.additions,
      deletions: file.deletions,
    }));
  }

  async getCommitMessages(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<string[]> {
    const commits = await this.octokit.paginate(this.octokit.rest.pulls.listCommits, {
      owner,
      repo,
      pull_number: pullNumber,
      per_page: 100,
    });
    return commits.map((commit) => commit.commit.message);
  }

  async getClosingIssues(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<LinkedIssue[]> {
    const response = await this.octokit.request("POST /graphql", {
      query: `query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            closingIssuesReferences(first: 100) {
              nodes { title body url }
            }
          }
        }
      }`,
      owner,
      repo,
      number: pullNumber,
    });
    const root: unknown = response.data;
    const nodes = graphQlIssueNodes(root);
    if (!nodes) throw new Error("Could not load linked pull request issues.");
    return nodes;
  }

  async getPolicyFile(
    owner: string,
    repo: string,
    path: ".nitpick.yml",
    ref: string
  ): Promise<string | null> {
    try {
      const { data } = await this.octokit.rest.repos.getContent({
        owner,
        repo,
        path,
        ref,
      });
      if (Array.isArray(data) || !("content" in data) || typeof data.content !== "string") {
        throw new Error("Policy contents are not a file.");
      }
      return Buffer.from(data.content, "base64").toString("utf8");
    } catch (error) {
      if (statusCode(error) === 404) return null;
      throw new Error("Could not read the repository policy from its default branch.");
    }
  }

  async getCheckRuns(
    owner: string,
    repo: string,
    ref: string,
    identity: NitpickActionCheckIdentity = {}
  ): Promise<CheckRunRecord[]> {
    const checks = await this.octokit.paginate(this.octokit.rest.checks.listForRef, {
      owner,
      repo,
      ref,
      per_page: 100,
    });
    const checkRuns = checks.map((check) => ({
      name: check.name,
      status: check.status,
      conclusion: check.conclusion,
      id: check.id,
      url: check.url,
      checkSuiteId: check.check_suite?.id,
    }));
    return identifyNitpickActionCheckRuns(checkRuns, identity, async (checkRun) => {
      if (typeof checkRun.checkSuiteId !== "number") return [];
      const workflowRuns = await this.octokit.paginate(
        this.octokit.rest.actions.listWorkflowRunsForRepo,
        {
          owner,
          repo,
          check_suite_id: checkRun.checkSuiteId,
          per_page: 100,
        }
      );
      const jobsByRun = await Promise.all(
        workflowRuns.map((run) =>
          this.octokit.paginate(this.octokit.rest.actions.listJobsForWorkflowRun, {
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
    });
  }

  async getReviews(owner: string, repo: string, pullNumber: number): Promise<ReviewRecord[]> {
    const reviews = await this.octokit.paginate(this.octokit.rest.pulls.listReviews, {
      owner,
      repo,
      pull_number: pullNumber,
      per_page: 100,
    });
    return reviews.map((review) => {
      const login = review.user?.login ?? "";
      const state = review.state;
      return {
        login,
        state:
          state === "APPROVED" ||
          state === "CHANGES_REQUESTED" ||
          state === "DISMISSED"
            ? state
            : "COMMENTED",
        commitSha: review.commit_id ?? "",
        submittedAt: review.submitted_at ?? "1970-01-01T00:00:00Z",
        isBot:
          review.user?.type === "Bot" || login.toLowerCase().endsWith("[bot]"),
        hasWriteAccess: false,
      };
    });
  }

  async hasWriteAccess(owner: string, repo: string, login: string): Promise<boolean> {
    try {
      const { data } = await this.octokit.rest.repos.getCollaboratorPermissionLevel({
        owner,
        repo,
        username: login,
      });
      return ["admin", "maintain", "write"].includes(data.permission);
    } catch {
      return false;
    }
  }

  async getUserType(login: string): Promise<string> {
    const { data } = await this.octokit.rest.users.getByUsername({ username: login });
    return data.type;
  }

  async getComments(
    owner: string,
    repo: string,
    issueNumber: number
  ): Promise<ExistingComment[]> {
    const comments = await this.octokit.paginate(this.octokit.rest.issues.listComments, {
      owner,
      repo,
      issue_number: issueNumber,
      per_page: 100,
    });
    return comments.map((comment) => ({
      id: comment.id,
      body: comment.body ?? "",
    }));
  }

  async publishCheck(
    owner: string,
    repo: string,
    headSha: string,
    decision: CheckRunDecision
  ): Promise<void> {
    const checks = await this.octokit.paginate(this.octokit.rest.checks.listForRef, {
      owner,
      repo,
      ref: headSha,
      per_page: 100,
    });
    const existing = checks
      .filter(
        (check) =>
          check.name === NITPICK_SERVER_CHECK_NAME && check.head_sha === headSha
      )
      .sort((left, right) => Date.parse(right.started_at ?? "") - Date.parse(left.started_at ?? ""))[0];
    const output = {
      title: decision.title.slice(0, 255),
      summary: decision.summary.slice(0, 65_000),
    };
    if (existing) {
      if (decision.conclusion !== "in_progress") {
        await this.octokit.rest.checks.update({
          owner,
          repo,
          check_run_id: existing.id,
          name: NITPICK_SERVER_CHECK_NAME,
          status: "completed",
          conclusion: decision.conclusion,
          completed_at: new Date().toISOString(),
          output,
        });
      } else {
        await this.octokit.rest.checks.update({
          owner,
          repo,
          check_run_id: existing.id,
          name: NITPICK_SERVER_CHECK_NAME,
          status: "in_progress",
          output,
        });
      }
      return;
    }
    const startedAt = new Date().toISOString();
    if (decision.conclusion !== "in_progress") {
      await this.octokit.rest.checks.create({
        owner,
        repo,
        name: NITPICK_SERVER_CHECK_NAME,
        head_sha: headSha,
        status: "completed",
        conclusion: decision.conclusion,
        started_at: startedAt,
        completed_at: startedAt,
        output,
      });
    } else {
      await this.octokit.rest.checks.create({
        owner,
        repo,
        name: NITPICK_SERVER_CHECK_NAME,
        head_sha: headSha,
        status: "in_progress",
        started_at: startedAt,
        output,
      });
    }
  }

  async upsertStickyComment(
    owner: string,
    repo: string,
    issueNumber: number,
    body: string
  ): Promise<void> {
    const comments = await this.getComments(owner, repo, issueNumber);
    const existing = comments.find((comment) => comment.body.includes(NITPICK_COMMENT_MARKER));
    if (existing) {
      await this.octokit.rest.issues.updateComment({
        owner,
        repo,
        comment_id: existing.id,
        body,
      });
      return;
    }
    await this.octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: issueNumber,
      body,
    });
  }

  async requestHumanReviewers(
    owner: string,
    repo: string,
    pullNumber: number,
    reviewers: string[]
  ): Promise<void> {
    if (reviewers.length === 0) return;
    await this.octokit.rest.pulls.requestReviewers({
      owner,
      repo,
      pull_number: pullNumber,
      reviewers,
    });
  }
}

function graphQlIssueNodes(value: unknown): LinkedIssue[] | undefined {
  if (!isRecord(value) || !isRecord(value.data)) return undefined;
  const repository = isRecord(value.data.repository) ? value.data.repository : undefined;
  const pullRequest =
    repository && isRecord(repository.pullRequest) ? repository.pullRequest : undefined;
  const closing =
    pullRequest && isRecord(pullRequest.closingIssuesReferences)
      ? pullRequest.closingIssuesReferences
      : undefined;
  if (!closing || !Array.isArray(closing.nodes)) return undefined;
  const issues: LinkedIssue[] = [];
  for (const item of closing.nodes) {
    if (!isRecord(item) || typeof item.title !== "string" || typeof item.url !== "string") {
      return undefined;
    }
    issues.push({
      title: item.title,
      body: typeof item.body === "string" ? item.body : "",
      url: item.url,
    });
  }
  return issues;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function statusCode(error: unknown): number | undefined {
  return isRecord(error) && typeof error.status === "number" ? error.status : undefined;
}
