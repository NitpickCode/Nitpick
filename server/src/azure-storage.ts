import { DefaultAzureCredential } from "@azure/identity";
import {
  TableClient,
  type TableEntity,
} from "@azure/data-tables";
import {
  QueueServiceClient,
  type QueueClient,
} from "@azure/storage-queue";
import { createHash } from "node:crypto";
import type { ServerConfig } from "./config";
import type {
  DeliveryStore,
  ReviewJobQueue,
  ServerJob,
} from "./types";

const QUEUE_NAME = "review-jobs";
const DELIVERY_TABLE = "WebhookDeliveries";
const REVIEW_STATE_TABLE = "ReviewState";
const RATE_LIMIT_TABLE = "RateLimits";
const TABLE_NAMES = [DELIVERY_TABLE, REVIEW_STATE_TABLE, RATE_LIMIT_TABLE];

interface DeliveryEntity {
  partitionKey: string;
  rowKey: string;
  receivedAt: string;
}

interface GenerationEntity {
  partitionKey: string;
  rowKey: string;
  generation: number;
}

interface InstallationEntity {
  partitionKey: string;
  rowKey: string;
  enabled: boolean;
}

export interface RateLimitStorage {
  table: TableClient;
}

export class AzureStorageAdapter implements DeliveryStore, ReviewJobQueue {
  readonly rateLimitStorage: RateLimitStorage;

  constructor(
    private readonly deliveryTable: TableClient,
    private readonly reviewStateTable: TableClient,
    private readonly rateLimitTable: TableClient,
    private readonly queueClient: QueueClient
  ) {
    this.rateLimitStorage = { table: rateLimitTable };
  }

  async initialize(): Promise<void> {
    await Promise.all([
      this.deliveryTable.createTable().catch((error: unknown) => {
        if (!isStatus(error, 409)) throw error;
      }),
      this.reviewStateTable.createTable().catch((error: unknown) => {
        if (!isStatus(error, 409)) throw error;
      }),
      this.rateLimitTable.createTable().catch((error: unknown) => {
        if (!isStatus(error, 409)) throw error;
      }),
      this.queueClient.createIfNotExists(),
    ]);
  }

  async claimDelivery(deliveryId: string): Promise<boolean> {
    const entity: TableEntity<DeliveryEntity> = {
      partitionKey: "github",
      rowKey: hash(deliveryId),
      receivedAt: new Date().toISOString(),
    };
    try {
      await this.deliveryTable.createEntity(entity);
      return true;
    } catch (error) {
      if (isStatus(error, 409)) return false;
      throw new Error("Could not record webhook delivery.");
    }
  }

  async releaseDelivery(deliveryId: string): Promise<void> {
    try {
      await this.deliveryTable.deleteEntity("github", hash(deliveryId));
    } catch (error) {
      if (!isStatus(error, 404)) throw new Error("Could not release webhook delivery.");
    }
  }

  async nextGeneration(owner: string, repo: string, pullNumber: number): Promise<number> {
    const partitionKey = repositoryPartition(owner, repo);
    const rowKey = `pr-${pullNumber}`;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        const current = await this.reviewStateTable.getEntity<GenerationEntity>(
          partitionKey,
          rowKey
        );
        const generation = current.generation + 1;
        try {
          await this.reviewStateTable.updateEntity(
            { partitionKey, rowKey, generation },
            "Replace",
            { etag: current.etag }
          );
          return generation;
        } catch (error) {
          if (isStatus(error, 412)) continue;
          throw error;
        }
      } catch (error) {
        if (!isStatus(error, 404)) {
          if (isStatus(error, 412)) continue;
          throw new Error("Could not schedule pull request review.");
        }
        try {
          await this.reviewStateTable.createEntity({
            partitionKey,
            rowKey,
            generation: 1,
          });
          return 1;
        } catch (createError) {
          if (isStatus(createError, 409)) continue;
          throw new Error("Could not schedule pull request review.");
        }
      }
    }
    throw new Error("Could not schedule pull request review after concurrent updates.");
  }

  async isCurrent(job: import("./types").ReviewJob): Promise<boolean> {
    try {
      const current = await this.reviewStateTable.getEntity<GenerationEntity>(
        repositoryPartition(job.owner, job.repo),
        `pr-${job.pullNumber}`
      );
      return current.generation === job.generation;
    } catch (error) {
      if (isStatus(error, 404)) return false;
      throw new Error("Could not verify review job version.");
    }
  }

  async setInstallationEnabled(installationId: number, enabled: boolean): Promise<void> {
    try {
      await this.rateLimitTable.upsertEntity<InstallationEntity>(
        {
          partitionKey: "installation-status",
          rowKey: String(installationId),
          enabled,
        },
        "Replace"
      );
    } catch {
      throw new Error("Could not update installation status.");
    }
  }

  async isInstallationEnabled(installationId: number): Promise<boolean> {
    try {
      const entity = await this.rateLimitTable.getEntity<InstallationEntity>(
        "installation-status",
        String(installationId)
      );
      return entity.enabled;
    } catch (error) {
      if (isStatus(error, 404)) return true;
      throw new Error("Could not verify installation status.");
    }
  }

  async removeInstallation(installationId: number): Promise<void> {
    await this.setInstallationEnabled(installationId, false);
  }

  async enqueue(job: ServerJob): Promise<void> {
    try {
      await this.queueClient.sendMessage(
        Buffer.from(JSON.stringify(job), "utf8").toString("base64")
      );
    } catch {
      throw new Error("Could not enqueue review job.");
    }
  }
}

export function createAzureStorage(config: ServerConfig): AzureStorageAdapter {
  let queueService: QueueServiceClient;
  let tables: TableClient[];
  const storageConnectionString = config.storageConnectionString;
  const storageAccountName = config.storageAccountName;
  if (storageConnectionString) {
    queueService = QueueServiceClient.fromConnectionString(storageConnectionString);
    tables = TABLE_NAMES.map((tableName) =>
      TableClient.fromConnectionString(storageConnectionString, tableName)
    );
  } else if (storageAccountName) {
    const credential = new DefaultAzureCredential();
    queueService = new QueueServiceClient(
      `https://${storageAccountName}.queue.core.windows.net`,
      credential
    );
    tables = TABLE_NAMES.map(
      (tableName) =>
        new TableClient(
          `https://${storageAccountName}.table.core.windows.net`,
          tableName,
          credential
        )
    );
  } else {
    throw new Error("Azure Storage configuration is missing.");
  }
  const queueClient = queueService.getQueueClient(QUEUE_NAME);
  const [deliveryTable, reviewStateTable, rateLimitTable] = tables;
  return new AzureStorageAdapter(
    deliveryTable,
    reviewStateTable,
    rateLimitTable,
    queueClient
  );
}

export function repositoryPartition(owner: string, repo: string): string {
  return `repo-${hash(`${owner.toLowerCase()}/${repo.toLowerCase()}`)}`;
}

export function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isStatus(error: unknown, statusCode: number): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    typeof error.statusCode === "number" &&
    error.statusCode === statusCode
  );
}
