import type {
  DeliveryStore,
  ReviewJob,
} from "../../server/src/types";

export async function hash(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);

  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function repositoryHash(
  owner: string,
  repo: string
): Promise<string> {
  return hash(`${owner.toLowerCase()}/${repo.toLowerCase()}`);
}

export class D1StorageAdapter implements DeliveryStore {
  constructor(private readonly db: D1Database) {}

  async claimDelivery(deliveryId: string): Promise<boolean> {
    const result = await this.db.prepare(`
      INSERT INTO webhook_deliveries (delivery_hash, received_at)
      VALUES (?, ?)
      ON CONFLICT(delivery_hash) DO NOTHING
    `).bind(await hash(deliveryId), Date.now()).run();

    return result.meta.changes === 1;
  }

  async releaseDelivery(deliveryId: string): Promise<void> {
    await this.db.prepare(`
      DELETE FROM webhook_deliveries WHERE delivery_hash = ?
    `).bind(await hash(deliveryId)).run();
  }

  async nextGeneration(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<number> {
    const result = await this.db.prepare(`
      INSERT INTO review_generations
        (repository_hash, pull_number, generation)
      VALUES (?, ?, 1)
      ON CONFLICT(repository_hash, pull_number)
      DO UPDATE SET generation = generation + 1
      RETURNING generation
    `).bind(
      await repositoryHash(owner, repo),
      pullNumber
    ).first<{ generation: number }>();

    if (!result) {
      throw new Error("Could not schedule pull request review.");
    }

    return result.generation;
  }

  async isCurrent(job: ReviewJob): Promise<boolean> {
    const result = await this.db.prepare(`
      SELECT generation FROM review_generations
      WHERE repository_hash = ? AND pull_number = ?
    `).bind(
      await repositoryHash(job.owner, job.repo),
      job.pullNumber
    ).first<{ generation: number }>();

    return result?.generation === job.generation;
  }

  async isCurrentForOwnedJob(
    jobId: string,
    token: string,
    job: ReviewJob
  ): Promise<boolean | undefined> {
    try {
      const current = await this.db.prepare(`
        SELECT (
          SELECT generation
          FROM review_generations
          WHERE repository_hash = ?
            AND pull_number = CAST(json_extract(j.payload_json, '$.pullNumber') AS INTEGER)
        ) AS generation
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
          AND json_extract(j.payload_json, '$.generation') = ?
        LIMIT 1
      `).bind(
        await repositoryHash(job.owner, job.repo),
        jobId,
        token,
        Date.now(),
        job.owner,
        job.repo,
        job.installationId,
        job.pullNumber,
        job.generation
      ).first<{ generation: number | null }>();

      return current === null ? undefined : current.generation === job.generation;
    } catch {
      throw new Error("Could not verify review job version.");
    }
  }

  async isInstallationEnabledForOwnedReview(
    jobId: string,
    token: string
  ): Promise<boolean | undefined> {
    try {
      const result = await this.db.prepare(`
        SELECT s.enabled
        FROM review_jobs AS j
        LEFT JOIN installation_status AS s
          ON s.installation_id =
             CAST(json_extract(j.payload_json, '$.installationId') AS INTEGER)
        WHERE j.job_id = ?
          AND j.processing_lease_token = ?
          AND j.processing_lease_until > ?
          AND j.completed_at IS NULL
          AND j.terminal_failed_at IS NULL
          AND json_extract(j.payload_json, '$.kind') = 'review'
        LIMIT 1
      `).bind(jobId, token, Date.now()).first<{ enabled: number | null }>();

      return result === null ? undefined : result.enabled === null || result.enabled === 1;
    } catch {
      throw new Error("Could not verify installation status.");
    }
  }

  async setInstallationEnabledForOwnedJob(
    jobId: string,
    token: string,
    enabled: boolean
  ): Promise<boolean> {
    try {
      const result = await this.db.prepare(`
        INSERT INTO installation_status (installation_id, enabled)
        SELECT
          CAST(json_extract(j.payload_json, '$.installationId') AS INTEGER),
          CASE json_extract(j.payload_json, '$.action')
            WHEN 'created' THEN 1
            WHEN 'deleted' THEN 0
          END
        FROM review_jobs AS j
        WHERE j.job_id = ?
          AND j.processing_lease_token = ?
          AND j.processing_lease_until > ?
          AND j.completed_at IS NULL
          AND j.terminal_failed_at IS NULL
          AND json_extract(j.payload_json, '$.kind') = 'installation'
          AND json_extract(j.payload_json, '$.action') =
              CASE WHEN ? = 1 THEN 'created' ELSE 'deleted' END
        ON CONFLICT(installation_id)
        DO UPDATE SET enabled = excluded.enabled
      `).bind(jobId, token, Date.now(), enabled ? 1 : 0).run();

      return result.meta.changes === 1;
    } catch {
      throw new Error("Could not update installation status.");
    }
  }

  async setInstallationEnabled(
    installationId: number,
    enabled: boolean
  ): Promise<void> {
    await this.db.prepare(`
      INSERT INTO installation_status (installation_id, enabled)
      VALUES (?, ?)
      ON CONFLICT(installation_id)
      DO UPDATE SET enabled = excluded.enabled
    `).bind(installationId, enabled ? 1 : 0).run();
  }

  async isInstallationEnabled(
    installationId: number
  ): Promise<boolean> {
    const result = await this.db.prepare(`
      SELECT enabled FROM installation_status
      WHERE installation_id = ?
    `).bind(installationId).first<{ enabled: number }>();

    return result === null || result.enabled === 1;
  }

  async removeInstallation(installationId: number): Promise<void> {
    await this.setInstallationEnabled(installationId, false);
  }
}
