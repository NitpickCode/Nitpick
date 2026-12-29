import type { ServerJob } from "../../server/src/types";
import {
  D1JobLeaseStore,
  type JobFailureCode,
  MAX_RETRY_DELAY_SECONDS,
} from "./job-lease";

const BUSY_RETRY_DELAY_SECONDS = 60;
const JOB_ID_PATTERN = /^[a-f0-9]{64}$/;

export interface ReviewJobOwnership {
  jobId: string;
  leaseToken: string;
  renewLease(): Promise<boolean>;
}

export interface ReviewJobReviewer {
  validateConfiguration?(): void;
  review(job: ServerJob, ownership: ReviewJobOwnership): Promise<void>;
}

interface ReviewQueueMessage {
  body: unknown;
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

interface ReviewQueueBatch {
  messages: readonly ReviewQueueMessage[];
}

export interface QueueConsumerDependencies {
  leases: D1JobLeaseStore;
  reviewer: ReviewJobReviewer;
}

export function createQueueConsumer(
  reviewer: ReviewJobReviewer,
  isReady: () => Promise<boolean> = async () => true
): (
  batch: MessageBatch<unknown>,
  env: { DB: D1Database }
) => Promise<void> {
  return async (batch, env) => {
    let ready = false;
    try {
      ready = await isReady();
    } catch {
      ready = false;
    }

    if (!ready) {
      for (const message of batch.messages) {
        message.retry({ delaySeconds: BUSY_RETRY_DELAY_SECONDS });
      }
      return;
    }

    await consumeQueueBatch(batch, {
      leases: new D1JobLeaseStore(env.DB),
      reviewer,
    });
  };
}

function retryDelaySeconds(retryAfter: number): number {
  return Math.min(
    Math.max(1, Math.ceil((retryAfter - Date.now()) / 1000)),
    MAX_RETRY_DELAY_SECONDS
  );
}

async function processMessage(
  message: ReviewQueueMessage,
  dependencies: QueueConsumerDependencies
): Promise<void> {
  if (
    typeof message.body !== "string" ||
    !JOB_ID_PATTERN.test(message.body)
  ) {
    message.ack();
    return;
  }

  const jobId = message.body;
  let token: string | undefined;
  let attempts = 0;
  let failureCode: JobFailureCode = "review_failed";
  try {
    try {
      dependencies.reviewer.validateConfiguration?.();
    } catch {
      message.retry({ delaySeconds: BUSY_RETRY_DELAY_SECONDS });
      return;
    }

    const claim = await dependencies.leases.claim(jobId);
    if (
      claim.status === "missing" ||
      claim.status === "completed" ||
      claim.status === "terminal_failed"
    ) {
      message.ack();
      return;
    }
    if (claim.status === "busy") {
      message.retry({ delaySeconds: BUSY_RETRY_DELAY_SECONDS });
      return;
    }
    if (claim.status === "delayed") {
      message.retry({ delaySeconds: retryDelaySeconds(claim.retryAfter) });
      return;
    }

    const leaseToken = claim.token;
    token = leaseToken;
    attempts = claim.attempts;
    await dependencies.reviewer.review(claim.job, {
      jobId,
      leaseToken,
      renewLease: () => dependencies.leases.renew(jobId, leaseToken),
    });
    failureCode = "lease_completion_failed";
    if (!await dependencies.leases.complete(jobId, leaseToken)) {
      throw new Error("Could not complete review job.");
    }
    message.ack();
  } catch {
    if (token === undefined) {
      message.retry({ delaySeconds: BUSY_RETRY_DELAY_SECONDS });
      return;
    }

    try {
      const failure = await dependencies.leases.recordFailure(
        jobId,
        token,
        attempts,
        failureCode
      );
      if (failure.status === "terminal") {
        message.ack();
      } else if (failure.status === "retry") {
        message.retry({ delaySeconds: retryDelaySeconds(failure.retryAfter) });
      } else {
        message.retry({ delaySeconds: BUSY_RETRY_DELAY_SECONDS });
      }
    } catch {
      message.retry({ delaySeconds: BUSY_RETRY_DELAY_SECONDS });
    }
  }
}

export async function consumeQueueBatch(
  batch: ReviewQueueBatch,
  dependencies: QueueConsumerDependencies
): Promise<void> {
  await Promise.all(
    batch.messages.map((message) => processMessage(message, dependencies))
  );
}
