import type {
  ReviewJob,
  ReviewTrigger,
  ServerJob,
} from "../../server/src/types";

const DEFAULT_PROCESSING_LEASE_MS = 5 * 60 * 1000;

export type JobLeaseClaim =
  | { status: "missing" }
  | { status: "completed" }
  | { status: "busy" }
  | {
      status: "acquired";
      token: string;
      leaseUntil: number;
      job: ServerJob;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReviewTrigger(value: unknown): value is ReviewTrigger {
  return value === "pull_request" ||
    value === "pull_request_review" ||
    value === "issue_comment" ||
    value === "check_suite";
}

function isServerJob(value: unknown): value is ServerJob {
  if (
    !isRecord(value) ||
    typeof value.deliveryId !== "string" ||
    typeof value.installationId !== "number"
  ) {
    return false;
  }

  if (value.kind === "installation") {
    return value.action === "created" || value.action === "deleted";
  }

  return value.kind === "review" &&
    typeof value.owner === "string" &&
    typeof value.repo === "string" &&
    typeof value.repositoryId === "number" &&
    typeof value.pullNumber === "number" &&
    isReviewTrigger(value.trigger) &&
    (value.actorLogin === undefined || typeof value.actorLogin === "string") &&
    typeof value.generation === "number";
}

function parseJob(payloadJson: string): ServerJob {
  const payload: unknown = JSON.parse(payloadJson);
  if (!isServerJob(payload)) {
    throw new Error("Invalid stored job.");
  }
  return payload;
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
    durationMs = DEFAULT_PROCESSING_LEASE_MS
  ): Promise<JobLeaseClaim> {
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const now = Date.now();
        const leaseUntil = leaseExpiry(now, durationMs);
        const token = crypto.randomUUID();
        const acquired = await this.db.prepare(`
          UPDATE review_jobs
          SET processing_lease_token = ?, processing_lease_until = ?
          WHERE job_id = ?
            AND completed_at IS NULL
            AND (
              processing_lease_token IS NULL
              OR processing_lease_until IS NULL
              OR processing_lease_until <= ?
            )
          RETURNING payload_json
        `).bind(token, leaseUntil, jobId, now)
          .first<{ payload_json: string }>();

        if (acquired) {
          return {
            status: "acquired",
            token,
            leaseUntil,
            job: parseJob(acquired.payload_json),
          };
        }

        const current = await this.db.prepare(`
          SELECT completed_at, processing_lease_token, processing_lease_until
          FROM review_jobs
          WHERE job_id = ?
        `).bind(jobId).first<{
          completed_at: number | null;
          processing_lease_token: string | null;
          processing_lease_until: number | null;
        }>();

        if (!current) return { status: "missing" };
        if (current.completed_at !== null) return { status: "completed" };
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
    durationMs = DEFAULT_PROCESSING_LEASE_MS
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
      `).bind(leaseExpiry(now, durationMs), jobId, token, now).run();

      return result.meta.changes === 1;
    } catch {
      throw new Error("Could not renew review job lease.");
    }
  }

  async complete(jobId: string, token: string): Promise<boolean> {
    try {
      const now = Date.now();
      const result = await this.db.prepare(`
        UPDATE review_jobs
        SET completed_at = ?,
            processing_lease_token = NULL,
            processing_lease_until = NULL
        WHERE job_id = ?
          AND processing_lease_token = ?
          AND processing_lease_until > ?
          AND completed_at IS NULL
      `).bind(now, jobId, token, now).run();

      return result.meta.changes === 1;
    } catch {
      throw new Error("Could not complete review job.");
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
      `).bind(jobId, token, now).run();

      return result.meta.changes === 1;
    } catch {
      throw new Error("Could not release review job lease.");
    }
  }
}
