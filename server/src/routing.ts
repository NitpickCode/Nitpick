import { parseCommentCommand } from "../../packages/core/src/commands";
import type { ReviewTrigger, RepositoryId, UnscheduledJob } from "./types";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function isNitpickBot(login: string | undefined): boolean {
  return (login ?? "").toLowerCase().replace(/\[bot\]$/, "") === "nitpick-bot";
}

function isBot(user: unknown): boolean {
  if (!isRecord(user)) return false;
  const type = stringValue(user.type)?.toLowerCase();
  const login = stringValue(user.login);
  return type === "bot" || Boolean(login?.toLowerCase().endsWith("[bot]")) || isNitpickBot(login);
}

function repository(payload: JsonRecord): RepositoryId | undefined {
  if (!isRecord(payload.repository)) return undefined;
  const numericId = positiveInteger(payload.repository.id);
  if (!numericId) return undefined;
  const fullName = stringValue(payload.repository.full_name);
  if (fullName) {
    const [owner, repo, ...extra] = fullName.split("/");
    if (owner && repo && extra.length === 0) {
      return { owner, repo, repositoryId: numericId };
    }
  }
  const owner = isRecord(payload.repository.owner)
    ? stringValue(payload.repository.owner.login)
    : undefined;
  const repo = stringValue(payload.repository.name);
  return owner && repo ? { owner, repo, repositoryId: numericId } : undefined;
}

function pullNumber(value: unknown): number | undefined {
  return isRecord(value) ? positiveInteger(value.number) : undefined;
}

function reviewJob(
  deliveryId: string,
  installationId: number,
  repositoryId: RepositoryId,
  pullNumberValue: number,
  trigger: ReviewTrigger,
  actorLogin?: string
): UnscheduledJob {
  return {
    kind: "review",
    deliveryId,
    installationId,
    owner: repositoryId.owner,
    repo: repositoryId.repo,
    repositoryId: repositoryId.repositoryId,
    pullNumber: pullNumberValue,
    trigger,
    ...(actorLogin ? { actorLogin } : {}),
  };
}

const PULL_REQUEST_ACTIONS = new Set([
  "opened",
  "synchronize",
  "reopened",
  "edited",
  "ready_for_review",
  "review_requested",
]);

export function routeWebhookEvent(
  eventName: string,
  deliveryId: string,
  payload: unknown,
  ownAppId?: string
): UnscheduledJob[] {
  // CI check suites commonly come from bot apps; the App ID is filtered below.
  if (
    !isRecord(payload) ||
    (eventName !== "check_suite" && isBot(payload.sender))
  ) {
    return [];
  }
  const installationId = isRecord(payload.installation)
    ? positiveInteger(payload.installation.id)
    : undefined;
  if (!installationId) return [];

  if (eventName === "installation") {
    const action = stringValue(payload.action);
    if (action !== "created" && action !== "deleted") return [];
    return [{ kind: "installation", deliveryId, installationId, action }];
  }

  const repositoryId = repository(payload);
  if (!repositoryId) return [];

  if (eventName === "pull_request") {
    const action = stringValue(payload.action);
    if (!action || !PULL_REQUEST_ACTIONS.has(action)) return [];
    if (action === "review_requested") {
      const requestedReviewer = isRecord(payload.requested_reviewer)
        ? stringValue(payload.requested_reviewer.login)
        : undefined;
      if (!isNitpickBot(requestedReviewer)) return [];
    }
    if (!isRecord(payload.pull_request)) return [];
    const number = pullNumber(payload.pull_request);
    return number
      ? [reviewJob(deliveryId, installationId, repositoryId, number, "pull_request")]
      : [];
  }

  if (eventName === "pull_request_review") {
    const action = stringValue(payload.action);
    if (action !== "submitted" && action !== "dismissed") return [];
    const number = pullNumber(payload.pull_request);
    return number
      ? [reviewJob(deliveryId, installationId, repositoryId, number, "pull_request_review")]
      : [];
  }

  if (eventName === "issue_comment") {
    const issue = isRecord(payload.issue) ? payload.issue : undefined;
    if (payload.action !== "created" || !issue || !isRecord(issue.pull_request)) return [];
    const comment = isRecord(payload.comment) ? payload.comment : undefined;
    if (!comment || isBot(comment.user)) return [];
    const actorLogin = isRecord(comment.user)
      ? stringValue(comment.user.login)
      : undefined;
    if (!actorLogin) return [];
    const body = stringValue(comment.body) ?? "";
    const command = parseCommentCommand(body, {
      edited: false,
      isBot: false,
      hasWriteAccess: true,
    });
    const number = pullNumber(issue);
    return command && number
      ? [reviewJob(deliveryId, installationId, repositoryId, number, "issue_comment", actorLogin)]
      : [];
  }

  if (eventName === "check_suite" && payload.action === "completed") {
    if (!isRecord(payload.check_suite)) return [];
    const app = isRecord(payload.check_suite.app) ? payload.check_suite.app : undefined;
    const appId = app ? positiveInteger(app.id) : undefined;
    const appSlug = app ? stringValue(app.slug)?.toLowerCase() : undefined;
    if (
      (ownAppId && appId !== undefined && String(appId) === ownAppId) ||
      appSlug === "nitpick-bot"
    ) {
      return [];
    }
    const pullRequests = Array.isArray(payload.check_suite.pull_requests)
      ? payload.check_suite.pull_requests
      : [];
    const jobs: UnscheduledJob[] = [];
    for (const pullRequest of pullRequests) {
      const number = pullNumber(pullRequest);
      if (number) {
        jobs.push(
          reviewJob(deliveryId, installationId, repositoryId, number, "check_suite")
        );
      }
    }
    return jobs;
  }

  return [];
}
