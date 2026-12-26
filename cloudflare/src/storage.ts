import type {
  DeliveryStore,
  ReviewJobQueue,
  ReviewJob,
  ServerJob,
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

export class D1StorageAdapter implements DeliveryStore, ReviewJobQueue {
  constructor(
    private readonly db: D1Database,
    private readonly queue: Queue<ServerJob>
  ) {}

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

  async enqueue(job: ServerJob): Promise<void> {
    await this.queue.send(job);
  }
}
