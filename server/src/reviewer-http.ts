import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

const DEFAULT_MAX_BODY_BYTES = 16 * 1024;
const JOB_ID_PATTERN = /^[a-f0-9]{64}$/;
const LEASE_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ReviewOwnership {
  jobId: string;
  leaseToken: string;
}

export interface ReviewerHttpDependencies {
  sharedSecret?: string;
  authorizeJob?: (ownership: ReviewOwnership) => Promise<boolean>;
  processJob?: (ownership: ReviewOwnership) => Promise<void>;
  maxBodyBytes?: number;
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

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: ReviewerHttpDependencies,
  maxBodyBytes: number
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

  let authorized: boolean;
  try {
    authorized = await dependencies.authorizeJob(ownership);
  } catch {
    respond(response, 503, { error: "reviewer_unavailable" });
    return;
  }
  if (!authorized) {
    respond(response, 409, { error: "invalid_or_expired_ownership" });
    return;
  }

  try {
    await dependencies.processJob(ownership);
  } catch {
    respond(response, 500, { error: "review_failed" });
    return;
  }
  respond(response, 200, { status: "completed" });
}

export function createReviewerHttpServer(
  dependencies: ReviewerHttpDependencies
): Server {
  const maxBodyBytes = dependencies.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error("Invalid reviewer request body limit.");
  }

  return createServer((request, response) => {
    void handleRequest(request, response, dependencies, maxBodyBytes).catch(() => {
      if (response.headersSent) {
        response.destroy();
      } else {
        respond(response, 500, { error: "review_failed" });
      }
    });
  });
}
