import type { ReviewJob } from "../../server/src/types";
import { D1JobLeaseStore, parseReviewJobOwnership, parseReviewJobOwnershipFields } from "./job-lease";
import { D1RateLimiter } from "./rate-limit";
import { D1StorageAdapter } from "./storage";

const AUTHORIZE_PATH = "/internal/jobs/authorize";
const STATE_PATH = "/internal/jobs/state";
const MAX_BODY_BYTES = 16 * 1024;
const BEARER_PATTERN = /^Bearer ([^\s]+)$/i;

export interface ReviewerStateApiEnv {
  DB: D1Database;
  REVIEWER_STATE_SECRET?: string;
  INSTALLATION_DAILY_REVIEW_CAP?: string;
  REPOSITORY_DAILY_REVIEW_CAP?: string;
  PR_COOLDOWN_MINUTES?: string;
}

class BodyTooLargeError extends Error {}

type StateOperation =
  | { kind: "get_job" }
  | { kind: "is_current" }
  | { kind: "is_installation_enabled" }
  | { kind: "set_installation_enabled"; enabled: boolean }
  | { kind: "check_and_record_rate_limit" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function internalJson(
  body: Record<string, unknown>,
  status = 200
): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

async function matchesSecret(
  request: Request,
  expected: string
): Promise<boolean> {
  const authorization = request.headers.get("authorization");
  const candidate = authorization
    ? BEARER_PATTERN.exec(authorization)?.[1]
    : undefined;
  if (!candidate) return false;

  const encoder = new TextEncoder();
  const [candidateHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const candidateBytes = new Uint8Array(candidateHash);
  const expectedBytes = new Uint8Array(expectedHash);
  let mismatch = 0;
  for (let index = 0; index < candidateBytes.length; index += 1) {
    mismatch |= candidateBytes[index] ^ expectedBytes[index];
  }
  return mismatch === 0;
}

async function readBody(request: Request): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // The request may already be cancelled by the runtime.
        }
        throw new BodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function parseStateOperation(value: unknown): {
  jobId: string;
  leaseToken: string;
  operation: StateOperation;
} | undefined {
  if (!isRecord(value) || typeof value.operation !== "string") return undefined;
  const ownership = parseReviewJobOwnershipFields(value);
  if (!ownership) return undefined;

  const expectedKeys = value.operation === "set_installation_enabled"
    ? ["enabled", "jobId", "leaseToken", "operation"]
    : ["jobId", "leaseToken", "operation"];
  if (
    Object.keys(value).length !== expectedKeys.length ||
    Object.keys(value).some((key) => !expectedKeys.includes(key))
  ) {
    return undefined;
  }

  switch (value.operation) {
    case "get_job":
      return { ...ownership, operation: { kind: "get_job" } };
    case "is_current":
      return { ...ownership, operation: { kind: "is_current" } };
    case "is_installation_enabled":
      return { ...ownership, operation: { kind: "is_installation_enabled" } };
    case "set_installation_enabled":
      return typeof value.enabled === "boolean"
        ? {
            ...ownership,
            operation: { kind: "set_installation_enabled", enabled: value.enabled },
          }
        : undefined;
    case "check_and_record_rate_limit":
      return { ...ownership, operation: { kind: "check_and_record_rate_limit" } };
    default:
      return undefined;
  }
}

function configInteger(
  value: string | undefined,
  name: string,
  fallback: number
): number {
  if (value === undefined || value.trim() === "") return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`Invalid ${name}.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Invalid ${name}.`);
  return parsed;
}

function rateLimiterConfig(env: ReviewerStateApiEnv) {
  return {
    installationDailyReviewCap: configInteger(
      env.INSTALLATION_DAILY_REVIEW_CAP,
      "installation daily review cap",
      100
    ),
    repositoryDailyReviewCap: configInteger(
      env.REPOSITORY_DAILY_REVIEW_CAP,
      "repository daily review cap",
      30
    ),
    pullRequestCooldownMs:
      configInteger(env.PR_COOLDOWN_MINUTES, "PR cooldown", 15) * 60_000,
  };
}

async function handleAuthorize(
  request: Request,
  env: ReviewerStateApiEnv
): Promise<Response> {
  if (request.method !== "POST") {
    return internalJson({ error: "method_not_allowed" }, 405);
  }
  const secret = env.REVIEWER_STATE_SECRET;
  if (!secret || secret.trim() !== secret) {
    return internalJson({ error: "state_api_unavailable" }, 503);
  }
  try {
    if (!await matchesSecret(request, secret)) {
      return internalJson({ error: "unauthorized" }, 401);
    }
  } catch {
    return internalJson({ error: "state_api_unavailable" }, 503);
  }

  const body = await readRequestBody(request);
  if (body instanceof Response) return body;
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    return internalJson({ error: "invalid_request" }, 400);
  }
  const ownership = parseReviewJobOwnership(payload);
  if (!ownership) {
    return internalJson({ error: "invalid_job_ownership" }, 400);
  }
  try {
    const job = await new D1JobLeaseStore(env.DB).authorize(
      ownership.jobId,
      ownership.leaseToken
    );
    return job
      ? internalJson({ job })
      : internalJson({ error: "invalid_or_expired_ownership" }, 409);
  } catch {
    return internalJson({ error: "state_api_unavailable" }, 503);
  }
}

async function readRequestBody(request: Request): Promise<Uint8Array | Response> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return internalJson({ error: "unsupported_media_type" }, 415);
  }
  const contentLength = request.headers.get("content-length");
  if (
    contentLength !== null &&
    /^\d+$/.test(contentLength) &&
    Number(contentLength) > MAX_BODY_BYTES
  ) {
    return internalJson({ error: "payload_too_large" }, 413);
  }
  try {
    return await readBody(request);
  } catch (error) {
    return error instanceof BodyTooLargeError
      ? internalJson({ error: "payload_too_large" }, 413)
      : internalJson({ error: "invalid_request" }, 400);
  }
}

async function handleState(
  request: Request,
  env: ReviewerStateApiEnv
): Promise<Response> {
  if (request.method !== "POST") {
    return internalJson({ error: "method_not_allowed" }, 405);
  }
  const secret = env.REVIEWER_STATE_SECRET;
  if (!secret || secret.trim() !== secret) {
    return internalJson({ error: "state_api_unavailable" }, 503);
  }
  try {
    if (!await matchesSecret(request, secret)) {
      return internalJson({ error: "unauthorized" }, 401);
    }
  } catch {
    return internalJson({ error: "state_api_unavailable" }, 503);
  }

  const body = await readRequestBody(request);
  if (body instanceof Response) return body;
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    return internalJson({ error: "invalid_request" }, 400);
  }
  const parsed = parseStateOperation(payload);
  if (!parsed) return internalJson({ error: "invalid_state_operation" }, 400);

  const leases = new D1JobLeaseStore(env.DB);
  const storage = new D1StorageAdapter(env.DB);
  let job;
  try {
    job = await leases.authorize(parsed.jobId, parsed.leaseToken);
  } catch {
    return internalJson({ error: "state_api_unavailable" }, 503);
  }
  if (!job) {
    return internalJson({ error: "invalid_or_expired_ownership" }, 409);
  }

  try {
    switch (parsed.operation.kind) {
      case "get_job":
        return internalJson({ job });
      case "is_current": {
        if (job.kind !== "review") {
          return internalJson({ error: "operation_not_allowed" }, 409);
        }
        const current = await storage.isCurrentForOwnedJob(
          parsed.jobId,
          parsed.leaseToken,
          job
        );
        return current === undefined
          ? internalJson({ error: "invalid_or_expired_ownership" }, 409)
          : internalJson({ current });
      }
      case "is_installation_enabled": {
        if (job.kind !== "review") {
          return internalJson({ error: "operation_not_allowed" }, 409);
        }
        const enabled = await storage.isInstallationEnabledForOwnedReview(
          parsed.jobId,
          parsed.leaseToken
        );
        return enabled === undefined
          ? internalJson({ error: "invalid_or_expired_ownership" }, 409)
          : internalJson({ enabled });
      }
      case "set_installation_enabled": {
        if (job.kind !== "installation") {
          return internalJson({ error: "operation_not_allowed" }, 409);
        }
        if (parsed.operation.enabled !== (job.action === "created")) {
          return internalJson({ error: "installation_action_mismatch" }, 409);
        }
        const updated = await storage.setInstallationEnabledForOwnedJob(
          parsed.jobId,
          parsed.leaseToken,
          parsed.operation.enabled
        );
        return updated
          ? internalJson({ updated: true })
          : internalJson({ error: "invalid_or_expired_ownership" }, 409);
      }
      case "check_and_record_rate_limit": {
        if (job.kind !== "review") {
          return internalJson({ error: "operation_not_allowed" }, 409);
        }
        const result = await new D1RateLimiter(
          env.DB,
          rateLimiterConfig(env)
        ).checkAndRecordForOwnedJob(parsed.jobId, parsed.leaseToken, job);
        return result.authorized
          ? internalJson({ decision: result.decision })
          : internalJson({ error: "invalid_or_expired_ownership" }, 409);
      }
    }
  } catch {
    return internalJson({ error: "state_api_unavailable" }, 503);
  }
}

export async function handleReviewerStateApi(
  request: Request,
  env: ReviewerStateApiEnv
): Promise<Response | undefined> {
  const pathname = new URL(request.url).pathname;
  if (pathname === AUTHORIZE_PATH) return handleAuthorize(request, env);
  if (pathname === STATE_PATH) return handleState(request, env);
  if (pathname.startsWith("/internal/")) {
    return internalJson({ error: "not_found" }, 404);
  }
  return undefined;
}
