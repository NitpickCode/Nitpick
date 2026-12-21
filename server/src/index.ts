import { app, type InvocationContext } from "@azure/functions";
import { createAzureStorage } from "./azure-storage";
import { loadServerConfig } from "./config";
import { OctokitGitHubApi } from "./github";
import { TableRateLimiter } from "./rate-limit";
import { handleWebhook } from "./webhook";
import type { ServerJob, ServerLogger } from "./types";
import { processServerJob } from "./worker";

const config = loadServerConfig(process.env);
const storage = createAzureStorage(config);
let storageInitialization: Promise<void> | undefined;

function initializeStorage(): Promise<void> {
  if (!storageInitialization) storageInitialization = storage.initialize();
  return storageInitialization;
}

function createLogger(context: InvocationContext): ServerLogger {
  return {
    info: (event, fields) => context.log(event, fields),
    error: (event, fields) => context.error(event, fields),
  };
}

function parseServerJob(message: string): ServerJob {
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    throw new Error("Queue message is not valid JSON.");
  }
  if (!isRecord(value) || typeof value.kind !== "string") {
    throw new Error("Queue message does not contain a valid job.");
  }
  if (value.kind === "installation") {
    if (
      typeof value.deliveryId !== "string" ||
      !positiveInteger(value.installationId) ||
      (value.action !== "created" && value.action !== "deleted")
    ) {
      throw new Error("Queue message does not contain a valid installation job.");
    }
    return {
      kind: "installation",
      deliveryId: value.deliveryId,
      installationId: value.installationId,
      action: value.action,
    };
  }
  if (
    value.kind === "review" &&
    typeof value.deliveryId === "string" &&
    positiveInteger(value.installationId) &&
    positiveInteger(value.repositoryId) &&
    typeof value.owner === "string" &&
    typeof value.repo === "string" &&
    positiveInteger(value.pullNumber) &&
    positiveInteger(value.generation) &&
    isReviewTrigger(value.trigger) &&
    (value.actorLogin === undefined || typeof value.actorLogin === "string")
  ) {
    return {
      kind: "review",
      deliveryId: value.deliveryId,
      installationId: value.installationId,
      owner: value.owner,
      repo: value.repo,
      repositoryId: value.repositoryId,
      pullNumber: value.pullNumber,
      generation: value.generation,
      trigger: value.trigger,
      ...(typeof value.actorLogin === "string" ? { actorLogin: value.actorLogin } : {}),
    };
  }
  throw new Error("Queue message does not contain a valid review job.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isReviewTrigger(
  value: unknown
): value is Extract<ServerJob, { kind: "review" }>["trigger"] {
  return (
    value === "pull_request" ||
    value === "pull_request_review" ||
    value === "issue_comment" ||
    value === "check_suite"
  );
}

app.http("webhook", {
  methods: ["POST"],
  authLevel: "anonymous",
  route: "webhook",
  handler: async (request, context) => {
    try {
      const result = await handleWebhook(
        { headers: request.headers, body: request.body },
        {
          config,
          deliveries: storage,
          queue: storage,
          logger: createLogger(context),
          initializeStorage,
        }
      );
      return {
        status: result.status,
        headers: { "content-type": "application/json" },
        body: result.body,
      };
    } catch {
      context.error("webhook_initialization_failed");
      return {
        status: 503,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "Webhook service is temporarily unavailable." }),
      };
    }
  },
});

app.storageQueue("reviewWorker", {
  queueName: "review-jobs",
  connection: "AzureWebJobsStorage",
  handler: async (message: string, context) => {
    const job = parseServerJob(message);
    if (!config.disabled) await initializeStorage();
    await processServerJob(
      {
        config,
        deliveries: storage,
        rateLimiter: new TableRateLimiter(storage.rateLimitStorage.table, config),
        createGitHubApi: (installationId) =>
          OctokitGitHubApi.forInstallation(config, installationId),
        logger: createLogger(context),
      },
      job
    );
  },
});
