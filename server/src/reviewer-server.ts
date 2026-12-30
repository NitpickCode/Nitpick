import type { Server } from "node:http";
import { loadReviewerConfig } from "./config";
import {
  CloudflareStateClient,
  CloudflareStateOwnershipError,
} from "./cloudflare-state-client";
import { OctokitGitHubApi, type GitHubApi } from "./github";
import { createReviewerHttpServer } from "./reviewer-http";
import type { ReviewOwnership } from "./reviewer-http";
import type { ServerLogger } from "./types";
import { processServerJob } from "./worker";

export interface StandaloneReviewerOptions {
  env?: NodeJS.ProcessEnv;
  createGitHubApi?: (
    installationId: number,
    signal?: AbortSignal
  ) => Promise<GitHubApi>;
  logger?: ServerLogger;
  executionDeadlineMs?: number;
}

function requiredReviewerValue(
  env: NodeJS.ProcessEnv,
  name: string
): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}.`);
  return value;
}

function consoleLogger(): ServerLogger {
  return {
    info: (event, fields) => console.info(event, {
      outcome: fields.outcome,
      installationId: fields.installationId,
      repositoryId: fields.repositoryId,
      pullNumber: fields.pullNumber,
      durationMs: fields.durationMs,
      retriesUsed: fields.retriesUsed,
    }),
    error: (event, fields) => console.error(event, {
      outcome: fields.outcome,
      errorName: fields.errorName,
      errorCode: fields.errorCode,
      httpStatus: fields.httpStatus,
    }),
  };
}

export function createStandaloneReviewerHttpServer(
  options: StandaloneReviewerOptions = {}
): Server {
  const env = options.env ?? process.env;
  const config = loadReviewerConfig(env);
  const sharedSecret = requiredReviewerValue(env, "REVIEWER_SHARED_SECRET");
  const stateUrl = requiredReviewerValue(env, "REVIEWER_STATE_URL");
  const stateSecret = requiredReviewerValue(env, "REVIEWER_STATE_SECRET");
  const createStateClient = (ownership: ReviewOwnership, signal?: AbortSignal) =>
    new CloudflareStateClient({
      url: stateUrl,
      stateSecret,
      jobId: ownership.jobId,
      leaseToken: ownership.leaseToken,
      signal,
    });
  createStateClient({
    jobId: "a".repeat(64),
    leaseToken: "123e4567-e89b-42d3-a456-426614174000",
  });

  const createGitHubApi =
    options.createGitHubApi ??
    ((installationId, signal) =>
      OctokitGitHubApi.forInstallation(config, installationId, signal));
  const logger = options.logger ?? consoleLogger();

  return createReviewerHttpServer({
    sharedSecret,
    executionDeadlineMs: options.executionDeadlineMs,
    authorizeJob: async (ownership, signal) => {
      try {
        await createStateClient(ownership, signal).getJob();
        return true;
      } catch (error) {
        if (error instanceof CloudflareStateOwnershipError) return false;
        throw error;
      }
    },
    processJob: async (ownership, _authorizedJob, signal) => {
      const state = createStateClient(ownership, signal);
      const job = await state.getJob();
      if (signal.aborted) {
        const error = new Error("Review processing was cancelled.");
        error.name = "AbortError";
        throw error;
      }
      await processServerJob({
        config,
        deliveries: state.deliveries,
        rateLimiter: state.rateLimiter,
        createGitHubApi,
        logger,
        signal,
      }, job);
    },
  });
}

export function startReviewerServer(): Server {
  const configuredPort = process.env.PORT;
  const port = configuredPort === undefined ? 3000 : Number(configuredPort);
  if (
    configuredPort !== undefined &&
    !/^\d+$/.test(configuredPort) ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535
  ) {
    throw new Error("PORT must be a valid TCP port.");
  }

  const server = createStandaloneReviewerHttpServer();
  server.listen(port, () => {
    process.stdout.write(`Reviewer server listening on port ${port}.\n`);
  });
  return server;
}

if (require.main === module) startReviewerServer();
