import { loadWebhookConfig } from "../../server/src/config";
import { handleWebhook } from "../../server/src/webhook";
import type { ServerLogger } from "../../server/src/types";
import { D1JobOutbox } from "./outbox";
import { createQueueConsumer } from "./queue-consumer";
import {
  createCloudflareReviewer,
  isCloudflareReviewerReachable,
} from "./reviewer-adapter";
import { handleReviewerStateApi } from "./state-api";
import { D1StorageAdapter } from "./storage";

interface Env {
  DB: D1Database;
  REVIEW_QUEUE: Queue<string>;
  REVIEWER_URL?: string;
  REVIEWER_SHARED_SECRET?: string;
  REVIEWER_STATE_SECRET?: string;
  INSTALLATION_DAILY_REVIEW_CAP?: string;
  REPOSITORY_DAILY_REVIEW_CAP?: string;
  PR_COOLDOWN_MINUTES?: string;
  GITHUB_APP_ID: string;
  GITHUB_WEBHOOK_SECRET: string;
  DISABLED?: string;
  ALLOWED_INSTALLATION_IDS?: string;
  DENIED_INSTALLATION_IDS?: string;
  MAX_WEBHOOK_BODY_BYTES?: string;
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

function reviewerConfig(env: Env) {
  return {
    REVIEWER_URL: env.REVIEWER_URL,
    REVIEWER_SHARED_SECRET: env.REVIEWER_SHARED_SECRET,
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json(
        { status: "ok" },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    if (url.pathname === "/ready" && request.method === "GET") {
      const ready = await isCloudflareReviewerReachable(reviewerConfig(env));
      return Response.json(
        { status: ready ? "ready" : "not_ready" },
        {
          status: ready ? 200 : 503,
          headers: { "Cache-Control": "no-store" },
        }
      );
    }

    if (url.pathname.startsWith("/internal/")) {
      return await handleReviewerStateApi(request, env) ??
        Response.json(
          { error: "not_found" },
          { status: 404, headers: { "Cache-Control": "no-store" } }
        );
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
        isReviewerReady: () =>
          isCloudflareReviewerReachable(reviewerConfig(env)),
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
    if (env.DISABLED?.trim().toLowerCase() === "true") return;
    if (!(await isCloudflareReviewerReachable(reviewerConfig(env)))) {
      console.warn("reviewer_unavailable_recovery_paused");
      return;
    }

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
    const processBatch = createQueueConsumer(
      createCloudflareReviewer(reviewerConfig(env)),
      async () =>
        env.DISABLED?.trim().toLowerCase() !== "true" &&
        await isCloudflareReviewerReachable(reviewerConfig(env))
    );
    await processBatch(batch, env);
  },
} satisfies ExportedHandler<Env>;
