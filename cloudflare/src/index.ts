import { loadWebhookConfig } from "../../server/src/config";
import { handleWebhook } from "../../server/src/webhook";
import type { ServerJob, ServerLogger } from "../../server/src/types";
import { D1StorageAdapter } from "./storage";

interface Env {
  DB: D1Database;
  REVIEW_QUEUE: Queue<ServerJob>;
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ status: "ok" });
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

      const storage = new D1StorageAdapter(env.DB, env.REVIEW_QUEUE);

      const result = await handleWebhook(request, {
        config,
        deliveries: storage,
        queue: storage,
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
} satisfies ExportedHandler<Env>;