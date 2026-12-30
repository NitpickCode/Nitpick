import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ServerJob } from "./types";

const DEFAULT_MAX_BODY_BYTES = 16 * 1024;
export const DEFAULT_REVIEW_EXECUTION_DEADLINE_MS = 3 * 60 * 1000;
const CLOUDFLARE_REVIEW_REQUEST_TIMEOUT_MS = 4 * 60 * 1000;
const JOB_ID_PATTERN = /^[a-f0-9]{64}$/;
const LEASE_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ReviewOwnership {
  jobId: string;
  leaseToken: string;
}

export interface ReviewerHttpDependencies {
  sharedSecret?: string;
  authorizeJob?: (
    ownership: ReviewOwnership,
    signal: AbortSignal
  ) => Promise<boolean | ServerJob>;
  processJob?: (
    ownership: ReviewOwnership,
    job: ServerJob | undefined,
    signal: AbortSignal
  ) => Promise<void>;
  maxBodyBytes?: number;
  executionDeadlineMs?: number;
}

class BodyTooLargeError extends Error {}

function respond(
  response: ServerResponse,
  status: number,
  body: Record<string, string>
): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function matchesSecret(candidate: string, expected: string): boolean {
  const candidateHash = createHash("sha256").update(candidate, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(candidateHash, expectedHash);
}

function bearerToken(request: IncomingMessage): string | undefined {
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string") return undefined;
  return /^Bearer ([^\s]+)$/i.exec(authorization)?.[1];
}

function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];

    request.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        settled = true;
        chunks.length = 0;
        reject(new BodyTooLargeError());
        request.resume();
        return;
      }
      chunks.push(buffer);
    });

    request.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    request.on("error", (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });

    request.on("aborted", () => {
      if (settled) return;
      settled = true;
      reject(new Error("Request body was aborted."));
    });
  });
}

function parseOwnership(body: Buffer): ReviewOwnership | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }

  const fields = value as Record<string, unknown>;
  if (
    Object.keys(fields).length !== 2 ||
    !Object.hasOwn(fields, "jobId") ||
    !Object.hasOwn(fields, "leaseToken") ||
    typeof fields.jobId !== "string" ||
    !JOB_ID_PATTERN.test(fields.jobId) ||
    typeof fields.leaseToken !== "string" ||
    !LEASE_TOKEN_PATTERN.test(fields.leaseToken)
  ) {
    return undefined;
  }

  return { jobId: fields.jobId, leaseToken: fields.leaseToken };
}

function pathname(request: IncomingMessage): string | undefined {
  try {
    return new URL(request.url ?? "/", "http://localhost").pathname;
  } catch {
    return undefined;
  }
}

function ownershipKey(ownership: ReviewOwnership): string {
  return `${ownership.jobId}:${ownership.leaseToken}`;
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: ReviewerHttpDependencies,
  maxBodyBytes: number,
  executionDeadlineMs: number,
  activeLeases: Set<string>
): Promise<void> {
  const path = pathname(request);
  if (!path) {
    respond(response, 400, { error: "invalid_request" });
    return;
  }

  if (path === "/health" && request.method === "GET") {
    respond(response, 200, { status: "ok" });
    return;
  }
  if (path === "/health" || path === "/review" && request.method !== "POST") {
    respond(response, 405, { error: "method_not_allowed" });
    return;
  }
  if (path !== "/review") {
    respond(response, 404, { error: "not_found" });
    return;
  }

  const secret = dependencies.sharedSecret;
  const token = bearerToken(request);
  if (!secret) {
    respond(response, 503, { error: "reviewer_unavailable" });
    return;
  }
  if (!token || !matchesSecret(token, secret)) {
    respond(response, 401, { error: "unauthorized" });
    return;
  }
  if (!dependencies.authorizeJob || !dependencies.processJob) {
    respond(response, 503, { error: "reviewer_unavailable" });
    return;
  }

  if (request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    request.resume();
    respond(response, 415, { error: "unsupported_media_type" });
    return;
  }

  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined && Number(contentLength) > maxBodyBytes) {
    request.resume();
    respond(response, 413, { error: "payload_too_large" });
    return;
  }

  let body: Buffer;
  try {
    body = await readBody(request, maxBodyBytes);
  } catch (error) {
    respond(
      response,
      error instanceof BodyTooLargeError ? 413 : 400,
      { error: error instanceof BodyTooLargeError ? "payload_too_large" : "invalid_request" }
    );
    return;
  }

  const ownership = parseOwnership(body);
  if (!ownership) {
    respond(response, 400, { error: "invalid_review_request" });
    return;
  }

  const key = ownershipKey(ownership);
  if (activeLeases.has(key)) {
    respond(response, 409, { error: "review_already_processing" });
    return;
  }
  activeLeases.add(key);
  const controller = new AbortController();
  let deadlineExpired = false;
  const deadlineTimer = setTimeout(() => {
    deadlineExpired = true;
    controller.abort();
    if (!response.destroyed && !response.writableEnded) {
      respond(response, 504, { error: "review_deadline_exceeded" });
    }
  }, executionDeadlineMs);
  const abortOnDisconnect = () => {
    if (!response.writableEnded) controller.abort();
  };
  request.once("aborted", abortOnDisconnect);
  response.once("close", abortOnDisconnect);
  request.socket.once("close", abortOnDisconnect);

  try {
    let authorized: boolean | ServerJob;
    try {
      authorized = await dependencies.authorizeJob(ownership, controller.signal);
    } catch {
      if (!response.destroyed && !response.writableEnded) {
        respond(response, 503, { error: "reviewer_unavailable" });
      }
      return;
    }
    if (!authorized) {
      if (!response.destroyed && !response.writableEnded) {
        respond(response, 409, { error: "invalid_or_expired_ownership" });
      }
      return;
    }
    if (controller.signal.aborted) return;

    try {
      await dependencies.processJob(
        ownership,
        authorized === true ? undefined : authorized,
        controller.signal
      );
    } catch {
      if (!deadlineExpired && !controller.signal.aborted &&
          !response.destroyed && !response.writableEnded) {
        respond(response, 500, { error: "review_failed" });
      }
      return;
    }
    if (
      !deadlineExpired &&
      !controller.signal.aborted &&
      !response.destroyed &&
      !response.writableEnded
    ) {
      respond(response, 200, { status: "completed" });
    }
  } finally {
    clearTimeout(deadlineTimer);
    request.removeListener("aborted", abortOnDisconnect);
    response.removeListener("close", abortOnDisconnect);
    request.socket.removeListener("close", abortOnDisconnect);
    activeLeases.delete(key);
  }
}

export function createReviewerHttpServer(
  dependencies: ReviewerHttpDependencies
): Server {
  const maxBodyBytes = dependencies.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error("Invalid reviewer request body limit.");
  }
  const executionDeadlineMs =
    dependencies.executionDeadlineMs ?? DEFAULT_REVIEW_EXECUTION_DEADLINE_MS;
  if (
    !Number.isSafeInteger(executionDeadlineMs) ||
    executionDeadlineMs <= 0 ||
    executionDeadlineMs >= CLOUDFLARE_REVIEW_REQUEST_TIMEOUT_MS
  ) {
    throw new Error("Reviewer execution deadline must be shorter than the Cloudflare request timeout.");
  }
  const activeLeases = new Set<string>();

  return createServer((request, response) => {
    void handleRequest(
      request,
      response,
      dependencies,
      maxBodyBytes,
      executionDeadlineMs,
      activeLeases
    ).catch(() => {
      if (response.headersSent || response.destroyed) {
        response.destroy();
      } else {
        respond(response, 500, { error: "review_failed" });
      }
    });
  });
}
