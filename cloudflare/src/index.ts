import { loadWebhookConfig } from "../../server/src/config";
import { handleWebhook } from "../../server/src/webhook";
import type { ServerLogger } from "../../server/src/types";
import { D1JobOutbox } from "./outbox";
import { D1JobLeaseStore, parseReviewJobOwnership } from "./job-lease";
import { createQueueConsumer } from "./queue-consumer";
import { createCloudflareReviewer } from "./reviewer-adapter";
import { D1StorageAdapter } from "./storage";

const INTERNAL_AUTHORIZE_PATH = "/internal/jobs/authorize";
const MAX_AUTHORIZATION_BODY_BYTES = 16 * 1024;
const BEARER_PATTERN = /^Bearer ([^\s]+)$/i;

interface Env {
  DB: D1Database;
  REVIEW_QUEUE: Queue<string>;
  REVIEWER_URL?: string;
  REVIEWER_SHARED_SECRET?: string;
  REVIEWER_STATE_SECRET?: string;
  GITHUB_APP_ID: string;
  GITHUB_WEBHOOK_SECRET: string;
  DISABLED?: string;
  ALLOWED_INSTALLATION_IDS?: string;
  DENIED_INSTALLATION_IDS?: string;
  MAX_WEBHOOK_BODY_BYTES?: string;
}

class AuthorizationBodyTooLargeError extends Error {}

async function matchesReviewerStateSecret(
  request: Request,
  expectedSecret: string
): Promise<boolean> {
  const authorization = request.headers.get("authorization");
  const candidate = authorization
    ? BEARER_PATTERN.exec(authorization)?.[1]
    : undefined;
  if (!candidate) return false;

  const encoder = new TextEncoder();
  const [candidateDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
    crypto.subtle.digest("SHA-256", encoder.encode(expectedSecret)),
  ]);
  const candidateBytes = new Uint8Array(candidateDigest);
  const expectedBytes = new Uint8Array(expectedDigest);
  let difference = 0;
  for (let index = 0; index < candidateBytes.length; index += 1) {
    difference |= candidateBytes[index] ^ expectedBytes[index];
  }
  return difference === 0;
}

async function readAuthorizationBody(request: Request): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_AUTHORIZATION_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // The request may already be cancelled by the runtime.
        }
        throw new AuthorizationBodyTooLargeError();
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

async function handleJobAuthorization(
  request: Request,
  env: Env
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json(
      { error: "method_not_allowed" },
      { status: 405, headers: { Allow: "POST" } }
    );
  }

  const stateSecret = env.REVIEWER_STATE_SECRET;
  if (
    typeof stateSecret !== "string" ||
    stateSecret.length === 0 ||
    stateSecret.trim() !== stateSecret
  ) {
    return Response.json({ error: "authorization_unavailable" }, { status: 503 });
  }

  try {
    if (!await matchesReviewerStateSecret(request, stateSecret)) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
  } catch {
    return Response.json({ error: "authorization_unavailable" }, { status: 503 });
  }

  if (
    request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !==
    "application/json"
  ) {
    return Response.json({ error: "unsupported_media_type" }, { status: 415 });
  }

  const contentLength = request.headers.get("content-length");
  if (
    contentLength !== null &&
    /^\d+$/.test(contentLength) &&
    Number(contentLength) > MAX_AUTHORIZATION_BODY_BYTES
  ) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }

  let body: Uint8Array;
  try {
    body = await readAuthorizationBody(request);
  } catch (error) {
    if (error instanceof AuthorizationBodyTooLargeError) {
      return Response.json({ error: "payload_too_large" }, { status: 413 });
    }
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }
  const ownership = parseReviewJobOwnership(payload);
  if (!ownership) {
    return Response.json({ error: "invalid_job_ownership" }, { status: 400 });
  }

  try {
    const job = await new D1JobLeaseStore(env.DB).authorize(
      ownership.jobId,
      ownership.leaseToken
    );
    if (!job) {
      return Response.json({ error: "invalid_or_expired_ownership" }, { status: 409 });
    }
    return Response.json({ job });
  } catch {
    return Response.json({ error: "authorization_unavailable" }, { status: 503 });
  }
}

const logger: ServerLogger = {
  info(event, fields) {
    console.info(event, {
      eventType: fields.eventType,
      outcome: fields.outcome,
    });
  },
  error(event, fields) {
    console.error(event, {
      outcome: fields.outcome,
      errorCode: fields.errorCode,
    });
  },
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ status: "ok" });
    }

    if (url.pathname === INTERNAL_AUTHORIZE_PATH) {
      return handleJobAuthorization(request, env);
    }

    if (url.pathname !== "/webhook") {
      return new Response("Not found.", { status: 404 });
    }

    if (request.method !== "POST") {
      return new Response("Method not allowed.", {
        status: 405,
        headers: { Allow: "POST" },
      });
    }

    try {
      const config = loadWebhookConfig({
        GITHUB_APP_ID: env.GITHUB_APP_ID,
        GITHUB_WEBHOOK_SECRET: env.GITHUB_WEBHOOK_SECRET,
        DISABLED: env.DISABLED,
        ALLOWED_INSTALLATION_IDS: env.ALLOWED_INSTALLATION_IDS,
        DENIED_INSTALLATION_IDS: env.DENIED_INSTALLATION_IDS,
        MAX_WEBHOOK_BODY_BYTES: env.MAX_WEBHOOK_BODY_BYTES,
      });

      const storage = new D1StorageAdapter(env.DB);
      const outbox = new D1JobOutbox(env.DB);

      const result = await handleWebhook(request, {
        config,
        deliveries: storage,
        durableJobs: {
          scheduleDelivery: (deliveryId, jobs) =>
            outbox.scheduleDelivery(deliveryId, jobs),
          dispatchPending: () => outbox.dispatchPending(env.REVIEW_QUEUE),
        },
        logger,
      });

      return new Response(result.body, {
        status: result.status,
        headers: { "Content-Type": "application/json" },
      });
    } catch {
      console.error("webhook_processing_failed");

      return Response.json(
        { message: "Webhook service unavailable." },
        { status: 503 }
      );
    }
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env
  ): Promise<void> {
    try {
      const outbox = new D1JobOutbox(env.DB);
      await outbox.dispatchPending(env.REVIEW_QUEUE);
    } catch {
      logger.error("webhook_enqueue_failed", {
        outcome: "failed",
        errorCode: "webhook_enqueue_failed",
      });
    }
  },

  async queue(
    batch: MessageBatch<unknown>,
    env: Env
  ): Promise<void> {
    await createQueueConsumer(createCloudflareReviewer({
      REVIEWER_URL: env.REVIEWER_URL,
      REVIEWER_SHARED_SECRET: env.REVIEWER_SHARED_SECRET,
    }))(batch, env);
  },
} satisfies ExportedHandler<Env>;
