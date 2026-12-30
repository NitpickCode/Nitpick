import { installationIsAllowed } from "./config";
import { routeWebhookEvent } from "./routing";
import { RequestBodyTooLargeError, readRawBody, verifyGitHubSignature } from "./signature";
import type {
  HttpResponseLike,
  ServerEventType,
  ServerJob,
  UnscheduledReviewJob,
  UnscheduledJob,
  WebhookDependencies,
  WebhookRequestLike,
} from "./types";

function eventType(value: string): ServerEventType | undefined {
  return value === "pull_request" ||
    value === "pull_request_review" ||
    value === "issue_comment" ||
    value === "check_suite" ||
    value === "installation"
    ? value
    : undefined;
}

function response(status: number, message: string): HttpResponseLike {
  return {
    status,
    body: JSON.stringify({ message }),
  };
}

function isReviewJob(job: UnscheduledJob): job is UnscheduledReviewJob {
  return job.kind === "review";
}

export async function handleWebhook(
  request: WebhookRequestLike,
  dependencies: WebhookDependencies
): Promise<HttpResponseLike> {
  const { config, deliveries, queue, logger } = dependencies;

  const contentLength = request.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength)) {
    if (Number(contentLength) > config.maxWebhookBodyBytes) {
      return response(413, "Webhook body is too large.");
    }
  }

  let rawBody: Buffer;
  try {
    rawBody = await readRawBody(request.body, config.maxWebhookBodyBytes);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return response(413, "Webhook body is too large.");
    }
    return response(400, "Could not read the webhook body.");
  }

  if (
    !verifyGitHubSignature(
      rawBody,
      request.headers.get("x-hub-signature-256"),
      config.githubWebhookSecret
    )
  ) {
    return response(401, "Invalid webhook signature.");
  }

  if (config.disabled) return response(202, "Webhook processing is disabled.");

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return response(400, "Webhook body must be valid JSON.");
  }

  const deliveryId = request.headers.get("x-github-delivery")?.trim();
  const eventName = request.headers.get("x-github-event")?.trim();
  if (!deliveryId || !eventName) {
    return response(400, "GitHub delivery and event headers are required.");
  }
  const safeEventType = eventType(eventName);

  const jobs = routeWebhookEvent(eventName, deliveryId, payload, config.githubAppId);
  if (jobs.length === 0) {
    logger.info("webhook_ignored", {
      deliveryId,
      ...(safeEventType ? { eventType: safeEventType } : {}),
      outcome: "ignored",
    });
    return response(202, "Webhook event is not actionable.");
  }

  const installationId = jobs[0].installationId;
  if (!installationIsAllowed(config, installationId)) {
    logger.info("webhook_ignored", {
      deliveryId,
      ...(safeEventType ? { eventType: safeEventType } : {}),
      installationId,
      outcome: "installation_filtered",
    });
    return response(202, "Installation is not enabled for review.");
  }

  let claimed = false;
  try {
    await dependencies.initializeStorage?.();

    if (dependencies.durableJobs) {
      const scheduled = await dependencies.durableJobs.scheduleDelivery(
        deliveryId,
        jobs
      );
      let reviewerReady = true;
      try {
        reviewerReady =
          (await dependencies.isReviewerReady?.()) ?? true;
      } catch {
        reviewerReady = false;
      }

      if (reviewerReady) {
        try {
          await dependencies.durableJobs.dispatchPending();
        } catch {
          logger.error("webhook_enqueue_failed", {
            deliveryId,
            ...(safeEventType ? { eventType: safeEventType } : {}),
            installationId,
            outcome: "failed",
            errorCode: "webhook_enqueue_failed",
          });
        }
      }

      if (!scheduled) {
        logger.info("webhook_duplicate", {
          deliveryId,
          ...(safeEventType ? { eventType: safeEventType } : {}),
          installationId,
        });
        return response(202, "Webhook delivery was already received.");
      }

      logger.info("webhook_queued", {
        deliveryId,
        ...(safeEventType ? { eventType: safeEventType } : {}),
        installationId,
      });
      return response(202, "Webhook accepted.");
    }

    if (!queue) throw new Error("Review job queue is unavailable.");
    claimed = await deliveries.claimDelivery(deliveryId);
    if (!claimed) {
      logger.info("webhook_duplicate", {
        deliveryId,
        ...(safeEventType ? { eventType: safeEventType } : {}),
        installationId,
      });
      return response(202, "Webhook delivery was already received.");
    }

    for (const job of jobs) {
      const queuedJob: ServerJob = isReviewJob(job)
        ? {
            ...job,
            generation: await deliveries.nextGeneration(
              job.owner,
              job.repo,
              job.pullNumber
            ),
          }
        : job;
      await queue.enqueue(queuedJob);
    }
    logger.info("webhook_queued", {
      deliveryId,
      ...(safeEventType ? { eventType: safeEventType } : {}),
      installationId,
    });
    return response(202, "Webhook accepted.");
  } catch {
    if (claimed) {
      try {
        await deliveries.releaseDelivery(deliveryId);
      } catch {
        logger.error("webhook_dedupe_release_failed", {
          deliveryId,
          ...(safeEventType ? { eventType: safeEventType } : {}),
        });
      }
    }
    logger.error("webhook_enqueue_failed", {
      deliveryId,
      ...(safeEventType ? { eventType: safeEventType } : {}),
      installationId,
      outcome: "failed",
      errorCode: "webhook_enqueue_failed",
    });
    return response(503, "Webhook could not be queued. GitHub may retry this delivery.");
  }
}
