import type {
  UnscheduledJob,
  UnscheduledReviewJob,
} from "../../server/src/types";
import {
  MAX_PROCESSING_ATTEMPTS,
} from "./job-lease";
import { hash, repositoryHash } from "./storage";

const MAX_DISPATCH_BATCH_SIZE = 10;
const DISPATCH_LEASE_MS = 4 * 60 * 1000;

interface PreparedJob {
  jobId: string;
  payload: UnscheduledJob;
  repositoryHash?: string;
  pullNumber?: number;
}

function isReviewJob(job: UnscheduledJob): job is UnscheduledReviewJob {
  return job.kind === "review";
}

export class D1JobOutbox {
  constructor(private readonly db: D1Database) {}

  async scheduleDelivery(
    deliveryId: string,
    jobs: UnscheduledJob[]
  ): Promise<boolean> {
    try {
      if (jobs.length === 0) return false;
      if (jobs.some((job) => job.deliveryId !== deliveryId)) {
        throw new Error("Invalid delivery.");
      }

      const deliveryHash = await hash(deliveryId);
      const scheduleToken = crypto.randomUUID();
      const preparedJobs: PreparedJob[] = [];
      const seenJobs = new Set<string>();

      for (const job of jobs) {
        if (isReviewJob(job)) {
          const repoHash = await repositoryHash(job.owner, job.repo);
          const key = `review:${repoHash}:${job.pullNumber}`;
          if (seenJobs.has(key)) continue;
          seenJobs.add(key);

          preparedJobs.push({
            jobId: await hash(`${deliveryHash}:${key}`),
            payload: job,
            repositoryHash: repoHash,
            pullNumber: job.pullNumber,
          });
        } else {
          const key = `installation:${job.installationId}:${job.action}`;
          if (seenJobs.has(key)) continue;
          seenJobs.add(key);

          preparedJobs.push({
            jobId: await hash(`${deliveryHash}:${key}`),
            payload: job,
          });
        }
      }

      const claim = this.db.prepare(`
        INSERT INTO webhook_deliveries
          (delivery_hash, received_at, schedule_token)
        VALUES (?, ?, ?)
        ON CONFLICT(delivery_hash) DO NOTHING
      `).bind(deliveryHash, Date.now(), scheduleToken);

      const statements: D1PreparedStatement[] = [claim];

      const reviews = preparedJobs.filter(
        (job): job is PreparedJob & {
          repositoryHash: string;
          pullNumber: number;
        } => job.repositoryHash !== undefined && job.pullNumber !== undefined
      );

      if (reviews.length > 0) {
        statements.push(this.db.prepare(`
          INSERT INTO review_generations
            (repository_hash, pull_number, generation)
          SELECT
            json_extract(value, '$.repositoryHash'),
            json_extract(value, '$.pullNumber'),
            1
          FROM json_each(?)
          WHERE EXISTS (
            SELECT 1 FROM webhook_deliveries
            WHERE delivery_hash = ? AND schedule_token = ?
          )
          ON CONFLICT(repository_hash, pull_number)
          DO UPDATE SET generation = generation + 1
        `).bind(
          JSON.stringify(reviews.map(({ repositoryHash: repoHash, pullNumber }) => ({
            repositoryHash: repoHash,
            pullNumber,
          }))),
          deliveryHash,
          scheduleToken
        ));
      }

      if (preparedJobs.length > 0) {
        statements.push(this.db.prepare(`
          INSERT INTO review_jobs
            (job_id, delivery_hash, payload_json, created_at)
          SELECT
            json_extract(value, '$.jobId'),
            ?,
            CASE json_extract(value, '$.payload.kind')
              WHEN 'review' THEN json_set(
                json_extract(value, '$.payload'),
                '$.generation',
                (
                  SELECT generation FROM review_generations
                  WHERE repository_hash = json_extract(value, '$.repositoryHash')
                    AND pull_number = json_extract(value, '$.pullNumber')
                )
              )
              ELSE json_extract(value, '$.payload')
            END,
            ?
          FROM json_each(?)
          WHERE EXISTS (
            SELECT 1 FROM webhook_deliveries
            WHERE delivery_hash = ? AND schedule_token = ?
          )
        `).bind(
          deliveryHash,
          Date.now(),
          JSON.stringify(preparedJobs),
          deliveryHash,
          scheduleToken
        ));
      }

      const results = await this.db.batch(statements);
      return results[0]?.meta.changes === 1;
    } catch {
      throw new Error("Could not schedule webhook delivery.");
    }
  }

  async dispatchPending(queue: Queue<string>): Promise<number> {
    try {
      const now = Date.now();
      await this.db.prepare(`
        UPDATE review_jobs
        SET terminal_failed_at = ?, failure_code = 'attempts_exhausted',
            processing_lease_token = NULL, processing_lease_until = NULL
        WHERE completed_at IS NULL
          AND terminal_failed_at IS NULL
          AND processing_attempts >= ?
          AND (
            processing_lease_token IS NULL
            OR processing_lease_until IS NULL
            OR processing_lease_until <= ?
          )
      `).bind(now, MAX_PROCESSING_ATTEMPTS, now).run();

      const leaseToken = crypto.randomUUID();
      const claimed = await this.db.prepare(`
        UPDATE review_jobs
        SET lease_token = ?, lease_until = ?
        WHERE job_id IN (
          SELECT job_id
          FROM review_jobs
          WHERE completed_at IS NULL
            AND terminal_failed_at IS NULL
            AND (lease_until IS NULL OR lease_until <= ?)
            AND (
              processing_lease_until IS NULL
              OR processing_lease_until <= ?
            )
            AND (retry_after IS NULL OR retry_after <= ?)
            AND (
              dispatched_at IS NULL
              OR dispatched_at <= ?
              OR (
                retry_after IS NOT NULL
                AND retry_after <= ?
                AND dispatched_at <= retry_after
              )
            )
          ORDER BY created_at, job_id
          LIMIT ?
        )
          AND completed_at IS NULL
          AND terminal_failed_at IS NULL
          AND (lease_until IS NULL OR lease_until <= ?)
          AND (
            processing_lease_until IS NULL
            OR processing_lease_until <= ?
          )
          AND (retry_after IS NULL OR retry_after <= ?)
          AND (
            dispatched_at IS NULL
            OR dispatched_at <= ?
            OR (
              retry_after IS NOT NULL
              AND retry_after <= ?
              AND dispatched_at <= retry_after
            )
          )
        RETURNING job_id
      `).bind(
        leaseToken,
        now + DISPATCH_LEASE_MS,
        now,
        now,
        now,
        now - DISPATCH_LEASE_MS,
        now,
        MAX_DISPATCH_BATCH_SIZE,
        now,
        now,
        now,
        now - DISPATCH_LEASE_MS,
        now,
      ).all<{ job_id: string }>();

      if (claimed.results.length === 0) return 0;

      const dispatchedIds: string[] = [];
      let dispatchFailed = false;
      for (const { job_id: jobId } of claimed.results) {
        try {
          await queue.send(jobId);
          dispatchedIds.push(jobId);
        } catch {
          dispatchFailed = true;
          break;
        }
      }

      const updates: D1PreparedStatement[] = [];
      if (dispatchedIds.length > 0) {
        updates.push(this.db.prepare(`
          UPDATE review_jobs
          SET dispatched_at = ?, lease_token = NULL, lease_until = NULL
          WHERE lease_token = ?
            AND job_id IN (SELECT value FROM json_each(?))
            AND completed_at IS NULL
            AND terminal_failed_at IS NULL
        `).bind(Date.now(), leaseToken, JSON.stringify(dispatchedIds)));
      }
      if (dispatchFailed) {
        updates.push(this.db.prepare(`
          UPDATE review_jobs
          SET lease_token = NULL, lease_until = NULL
          WHERE lease_token = ?
            AND completed_at IS NULL
            AND terminal_failed_at IS NULL
            AND job_id NOT IN (SELECT value FROM json_each(?))
        `).bind(leaseToken, JSON.stringify(dispatchedIds)));
      }
      if (updates.length > 0) await this.db.batch(updates);

      if (dispatchFailed) throw new Error("Queue submission failed.");
      return dispatchedIds.length;
    } catch {
      throw new Error("Could not dispatch review jobs.");
    }
  }
}
