import type {
  ReviewTrigger,
  ServerJob,
} from "../../server/src/types";

export const PROCESSING_LEASE_MS = 5 * 60 * 1000;
export const MAX_PROCESSING_ATTEMPTS = 5;
export const MAX_RETRY_DELAY_SECONDS = 60 * 60;
const JOB_ID_PATTERN = /^[a-f0-9]{64}$/;
const LEASE_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ReviewJobOwnership {
  jobId: string;
  leaseToken: string;
}

export type JobFailureCode =
  | "invalid_payload"
  | "review_failed"
  | "lease_completion_failed"
  | "attempts_exhausted";

export type JobLeaseClaim =
  | { status: "missing" }
  | { status: "completed" }
  | { status: "terminal_failed" }
  | { status: "busy" }
  | { status: "delayed"; retryAfter: number }
  | {
      status: "acquired";
      token: string;
      leaseUntil: number;
      attempts: number;
      job: ServerJob;
    };

export type JobAttemptFailure =
  | { status: "retry"; retryAfter: number }
  | { status: "terminal" }
  | { status: "lease_lost" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReviewTrigger(value: unknown): value is ReviewTrigger {
  return value === "pull_request" ||
    value === "pull_request_review" ||
    value === "issue_comment" ||
    value === "check_suite";
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isServerJob(value: unknown): value is ServerJob {
  if (
    !isRecord(value) ||
    typeof value.deliveryId !== "string" ||
    value.deliveryId.length === 0 ||
    !positiveInteger(value.installationId)
  ) {
    return false;
  }

  if (value.kind === "installation") {
    return value.action === "created" || value.action === "deleted";
  }

  return value.kind === "review" &&
    typeof value.owner === "string" &&
    value.owner.length > 0 &&
    typeof value.repo === "string" &&
    value.repo.length > 0 &&
    positiveInteger(value.repositoryId) &&
    positiveInteger(value.pullNumber) &&
    isReviewTrigger(value.trigger) &&
    (value.actorLogin === undefined || typeof value.actorLogin === "string") &&
    positiveInteger(value.generation);
}

export function parseServerJobPayload(payloadJson: string): ServerJob | undefined {
  try {
    const payload: unknown = JSON.parse(payloadJson);
    return isServerJob(payload) ? payload : undefined;
  } catch {
    return undefined;
  }
}

export function parseReviewJobOwnership(
  value: unknown
): ReviewJobOwnership | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 2) return undefined;
  return parseReviewJobOwnershipFields(value);
}

export function parseReviewJobOwnershipFields(
  value: unknown
): ReviewJobOwnership | undefined {
  if (
    !isRecord(value) ||
    !Object.hasOwn(value, "jobId") ||
    !Object.hasOwn(value, "leaseToken") ||
    typeof value.jobId !== "string" ||
    !JOB_ID_PATTERN.test(value.jobId) ||
    typeof value.leaseToken !== "string" ||
    !LEASE_TOKEN_PATTERN.test(value.leaseToken)
  ) {
    return undefined;
  }
  return { jobId: value.jobId, leaseToken: value.leaseToken };
}

function leaseExpiry(now: number, durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new Error("Invalid processing lease duration.");
  }
  return now + durationMs;
}

export class D1JobLeaseStore {
  constructor(private readonly db: D1Database) {}

  async claim(
    jobId: string,
    durationMs = PROCESSING_LEASE_MS
  ): Promise<JobLeaseClaim> {
    try {
      const now = Date.now();
      const exhausted = await this.db.prepare(`
        UPDATE review_jobs
        SET terminal_failed_at = ?,
            failure_code = 'attempts_exhausted',
            processing_lease_token = NULL,
            processing_lease_until = NULL
        WHERE job_id = ?
          AND completed_at IS NULL
          AND terminal_failed_at IS NULL
          AND processing_attempts >= ?
          AND (
            processing_lease_token IS NULL
            OR processing_lease_until IS NULL
            OR processing_lease_until <= ?
          )
      `).bind(now, jobId, MAX_PROCESSING_ATTEMPTS, now).run();
      if (exhausted.meta.changes === 1) return { status: "terminal_failed" };

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const now = Date.now();
        const leaseUntil = leaseExpiry(now, durationMs);
        const token = crypto.randomUUID();
        const acquired = await this.db.prepare(`
          UPDATE review_jobs
          SET processing_lease_token = ?,
              processing_lease_until = ?,
              processing_attempts = processing_attempts + 1
          WHERE job_id = ?
            AND completed_at IS NULL
            AND terminal_failed_at IS NULL
            AND processing_attempts < ?
            AND (retry_after IS NULL OR retry_after <= ?)
            AND (
              processing_lease_token IS NULL
              OR processing_lease_until IS NULL
              OR processing_lease_until <= ?
            )
          RETURNING payload_json, processing_attempts
        `).bind(
          token,
          leaseUntil,
          jobId,
          MAX_PROCESSING_ATTEMPTS,
          now,
          now
        )
          .first<{ payload_json: string; processing_attempts: number }>();

        if (acquired) {
          const job = parseServerJobPayload(acquired.payload_json);
          if (!job) {
            const invalidated = await this.db.prepare(`
              UPDATE review_jobs
              SET terminal_failed_at = ?,
                  failure_code = 'invalid_payload',
                  processing_lease_token = NULL,
                  processing_lease_until = NULL
              WHERE job_id = ?
                AND processing_lease_token = ?
                AND processing_lease_until > ?
                AND completed_at IS NULL
                AND terminal_failed_at IS NULL
            `).bind(Date.now(), jobId, token, Date.now()).run();
            if (invalidated.meta.changes !== 1) {
              throw new Error("Could not mark invalid review job.");
            }
            return { status: "terminal_failed" };
          }

          return {
            status: "acquired",
            token,
            leaseUntil,
            attempts: acquired.processing_attempts,
            job,
          };
        }

        const current = await this.db.prepare(`
          SELECT completed_at, terminal_failed_at, processing_lease_token,
                 processing_lease_until, retry_after
          FROM review_jobs
          WHERE job_id = ?
        `).bind(jobId).first<{
          completed_at: number | null;
          terminal_failed_at: number | null;
          processing_lease_token: string | null;
          processing_lease_until: number | null;
          retry_after: number | null;
        }>();

        if (!current) return { status: "missing" };
        if (current.completed_at !== null) return { status: "completed" };
        if (current.terminal_failed_at !== null) {
          return { status: "terminal_failed" };
        }
        if (current.retry_after !== null && current.retry_after > Date.now()) {
          return { status: "delayed", retryAfter: current.retry_after };
        }
        if (
          current.processing_lease_token !== null &&
          current.processing_lease_until !== null &&
          current.processing_lease_until > Date.now()
        ) {
          return { status: "busy" };
        }
      }

      throw new Error("Could not acquire processing lease.");
    } catch {
      throw new Error("Could not claim review job.");
    }
  }

  async renew(
    jobId: string,
    token: string,
    durationMs = PROCESSING_LEASE_MS
  ): Promise<boolean> {
    try {
      const now = Date.now();
      const result = await this.db.prepare(`
        UPDATE review_jobs
        SET processing_lease_until = ?
        WHERE job_id = ?
          AND processing_lease_token = ?
          AND processing_lease_until > ?
          AND completed_at IS NULL
          AND terminal_failed_at IS NULL
      `).bind(leaseExpiry(now, durationMs), jobId, token, now).run();

      return result.meta.changes === 1;
    } catch {
      throw new Error("Could not renew review job lease.");
    }
  }

  async authorize(
    jobId: string,
    token: string
  ): Promise<ServerJob | undefined> {
    try {
      const row = await this.db.prepare(`
        SELECT payload_json
        FROM review_jobs
        WHERE job_id = ?
          AND processing_lease_token = ?
          AND processing_lease_until > ?
          AND completed_at IS NULL
          AND terminal_failed_at IS NULL
      `).bind(jobId, token, Date.now())
        .first<{ payload_json: string }>();

      if (!row) return undefined;
      const job = parseServerJobPayload(row.payload_json);
      if (!job) throw new Error("Stored review job is invalid.");
      return job;
    } catch {
      throw new Error("Could not authorize review job.");
    }
  }

  async complete(jobId: string, token: string): Promise<boolean> {
    try {
      const now = Date.now();
      const result = await this.db.prepare(`
        UPDATE review_jobs
        SET completed_at = ?,
            retry_after = NULL,
            processing_lease_token = NULL,
            processing_lease_until = NULL
        WHERE job_id = ?
          AND processing_lease_token = ?
          AND processing_lease_until > ?
          AND completed_at IS NULL
          AND terminal_failed_at IS NULL
      `).bind(now, jobId, token, now).run();

      return result.meta.changes === 1;
    } catch {
      throw new Error("Could not complete review job.");
    }
  }

  async recordFailure(
    jobId: string,
    token: string,
    attempts: number,
    failureCode: JobFailureCode
  ): Promise<JobAttemptFailure> {
    try {
      const now = Date.now();
      const terminal = attempts >= MAX_PROCESSING_ATTEMPTS;
      const delaySeconds = Math.min(
        30 * 2 ** Math.max(0, attempts - 1),
        MAX_RETRY_DELAY_SECONDS
      );
      const retryAfter = now + delaySeconds * 1000;
      const result = await this.db.prepare(`
        UPDATE review_jobs
        SET terminal_failed_at = CASE WHEN ? THEN ? ELSE NULL END,
            failure_code = CASE WHEN ? THEN ? ELSE NULL END,
            retry_after = CASE WHEN ? THEN NULL ELSE ? END,
            processing_lease_token = NULL,
            processing_lease_until = NULL
        WHERE job_id = ?
          AND processing_lease_token = ?
          AND processing_lease_until > ?
          AND completed_at IS NULL
          AND terminal_failed_at IS NULL
          AND processing_attempts = ?
      `).bind(
        terminal ? 1 : 0,
        now,
        terminal ? 1 : 0,
        failureCode,
        terminal ? 1 : 0,
        retryAfter,
        jobId,
        token,
        now,
        attempts
      ).run();

      if (result.meta.changes !== 1) return { status: "lease_lost" };
      return terminal
        ? { status: "terminal" }
        : { status: "retry", retryAfter };
    } catch {
      throw new Error("Could not record review job failure.");
    }
  }

  async release(jobId: string, token: string): Promise<boolean> {
    try {
      const now = Date.now();
      const result = await this.db.prepare(`
        UPDATE review_jobs
        SET processing_lease_token = NULL,
            processing_lease_until = NULL
        WHERE job_id = ?
          AND processing_lease_token = ?
          AND processing_lease_until > ?
          AND completed_at IS NULL
          AND terminal_failed_at IS NULL
      `).bind(jobId, token, now).run();

      return result.meta.changes === 1;
    } catch {
      throw new Error("Could not release review job lease.");
    }
  }
}
