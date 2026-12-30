import type { ServerConfig } from "../../server/src/config";
import type {
  RateLimitService,
  RateLimitRequest,
  RateLimitDecision,
} from "../../server/src/rate-limit";
import { shouldBypassCooldown } from "../../server/src/rate-limit";
import type { ReviewJob } from "../../server/src/types";
import { repositoryHash } from "./storage";

export interface OwnedRateLimitResult {
  authorized: boolean;
  decision: RateLimitDecision;
}

export class D1RateLimiter implements RateLimitService {
  constructor(
    private readonly db: D1Database,
    private readonly config: Pick<
      ServerConfig,
      | "installationDailyReviewCap"
      | "repositoryDailyReviewCap"
      | "pullRequestCooldownMs"
    >
  ) {}

  async checkAndRecord(
    request: RateLimitRequest
  ): Promise<RateLimitDecision> {
    return (await this.record(request)).decision;
  }

  async checkAndRecordForOwnedJob(
    jobId: string,
    token: string,
    job: ReviewJob,
  ): Promise<OwnedRateLimitResult> {
    const bypassCooldown = shouldBypassCooldown(job.trigger);
    return this.record({
      installationId: job.installationId,
      owner: job.owner,
      repo: job.repo,
      pullNumber: job.pullNumber,
      now: new Date(),
      bypassCooldown,
    }, { jobId, token, job });
  }

  private async record(
    request: RateLimitRequest,
    owned?: { jobId: string; token: string; job: ReviewJob }
  ): Promise<OwnedRateLimitResult> {
    try {
      const repository = await repositoryHash(request.owner, request.repo);
      const reservationId = crypto.randomUUID();
      const day = request.now.toISOString().slice(0, 10);
      const requestedAt = request.now.getTime();
      const params = [
        reservationId,
        request.installationId,
        repository,
        request.pullNumber,
        day,
        requestedAt,
        this.config.installationDailyReviewCap,
        this.config.repositoryDailyReviewCap,
        this.config.pullRequestCooldownMs,
        request.bypassCooldown ? 1 : 0,
      ];

      const result = owned
        ? await this.db.prepare(`
            INSERT INTO rate_limit_reservations (
              durable_job_id,
              reservation_id,
              installation_id,
              repository_hash,
              pull_number,
              day,
              requested_at,
              installation_cap,
              repository_cap,
              cooldown_ms,
              bypass_cooldown
            )
            SELECT ?,
              ?,
              CAST(json_extract(j.payload_json, '$.installationId') AS INTEGER),
              ?,
              CAST(json_extract(j.payload_json, '$.pullNumber') AS INTEGER),
              ?, ?, ?, ?, ?, ?
            FROM review_jobs AS j
            WHERE j.job_id = ?
              AND j.processing_lease_token = ?
              AND j.processing_lease_until > ?
              AND j.completed_at IS NULL
              AND j.terminal_failed_at IS NULL
              AND json_extract(j.payload_json, '$.kind') = 'review'
              AND json_extract(j.payload_json, '$.owner') = ?
              AND json_extract(j.payload_json, '$.repo') = ?
              AND json_extract(j.payload_json, '$.installationId') = ?
              AND json_extract(j.payload_json, '$.pullNumber') = ?
              AND NOT EXISTS (
                SELECT 1
                FROM rate_limit_reservations AS existing
                WHERE existing.durable_job_id = ?
              )
            ON CONFLICT(durable_job_id) DO NOTHING
          `).bind(
            owned.jobId,
            reservationId,
            repository,
            day,
            requestedAt,
            this.config.installationDailyReviewCap,
            this.config.repositoryDailyReviewCap,
            this.config.pullRequestCooldownMs,
            request.bypassCooldown ? 1 : 0,
            owned.jobId,
            owned.token,
            Date.now(),
            owned.job.owner,
            owned.job.repo,
            owned.job.installationId,
            owned.job.pullNumber,
            owned.jobId
          ).run()
        : await this.db.prepare(`
            INSERT INTO rate_limit_reservations (
              reservation_id,
              installation_id,
              repository_hash,
              pull_number,
              day,
              requested_at,
              installation_cap,
              repository_cap,
              cooldown_ms,
              bypass_cooldown
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(...params).run();

      if (owned && result.meta.changes === 0) {
        const existing = await this.db.prepare(`
          SELECT 1 AS found
          FROM rate_limit_reservations AS r
          JOIN review_jobs AS j ON j.job_id = r.durable_job_id
          WHERE r.durable_job_id = ?
            AND r.installation_id =
                CAST(json_extract(j.payload_json, '$.installationId') AS INTEGER)
            AND r.repository_hash = ?
            AND r.pull_number =
                CAST(json_extract(j.payload_json, '$.pullNumber') AS INTEGER)
            AND r.bypass_cooldown = ?
            AND j.processing_lease_token = ?
            AND j.processing_lease_until > ?
            AND j.completed_at IS NULL
            AND j.terminal_failed_at IS NULL
            AND json_extract(j.payload_json, '$.kind') = 'review'
            AND json_extract(j.payload_json, '$.owner') = ?
            AND json_extract(j.payload_json, '$.repo') = ?
            AND json_extract(j.payload_json, '$.installationId') = ?
            AND json_extract(j.payload_json, '$.pullNumber') = ?
          LIMIT 1
        `).bind(
          owned.jobId,
          repository,
          request.bypassCooldown ? 1 : 0,
          owned.token,
          Date.now(),
          owned.job.owner,
          owned.job.repo,
          owned.job.installationId,
          owned.job.pullNumber
        ).first<{ found: number }>();

        return existing
          ? { authorized: true, decision: { allowed: true } }
          : { authorized: false, decision: { allowed: false } };
      }

      return { authorized: true, decision: { allowed: true } };
    } catch (error) {
      const message = error instanceof Error ? error.message : "";

      if (/\bpr_cooldown\b/.test(message)) {
        return {
          authorized: true,
          decision: {
            allowed: false,
            reason: "Nitpick is within the per-PR review cooldown.",
          },
        };
      }

      if (/\binstallation_cap\b/.test(message)) {
        return {
          authorized: true,
          decision: {
            allowed: false,
            reason: "The installation daily review cap has been reached.",
          },
        };
      }

      if (/\brepository_cap\b/.test(message)) {
        return {
          authorized: true,
          decision: {
            allowed: false,
            reason: "The repository daily review cap has been reached.",
          },
        };
      }

      throw new Error("Could not update review rate limit.");
    }
  }
}
