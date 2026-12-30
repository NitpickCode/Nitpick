import type { TableClient } from "@azure/data-tables";
import type { ServerConfig } from "./config";
import { hash } from "./azure-storage";
import type { ReviewTrigger } from "./types";

interface LimitCounterEntity {
  partitionKey: string;
  rowKey: string;
  count: number;
  updatedAt: string;
}

interface CooldownEntity {
  partitionKey: string;
  rowKey: string;
  lastReviewAt: string;
}

export interface RateLimitDecision {
  allowed: boolean;
  reason?: string;
}

export interface RateLimitRequest {
  installationId: number;
  owner: string;
  repo: string;
  pullNumber: number;
  now: Date;
  bypassCooldown?: boolean;
}

export interface RateLimitService {
  checkAndRecord(request: RateLimitRequest): Promise<RateLimitDecision>;
}

export function shouldBypassCooldown(trigger: ReviewTrigger): boolean {
  return trigger === "check_suite" || trigger === "pull_request_review";
}

export class TableRateLimiter implements RateLimitService {
  constructor(
    private readonly table: TableClient,
    private readonly config: Pick<
      ServerConfig,
      | "installationDailyReviewCap"
      | "repositoryDailyReviewCap"
      | "pullRequestCooldownMs"
    >
  ) {}

  async checkAndRecord(request: RateLimitRequest): Promise<RateLimitDecision> {
    const day = request.now.toISOString().slice(0, 10);
    const repositoryHash = hash(`${request.owner.toLowerCase()}/${request.repo.toLowerCase()}`);
    const cooldownKey = {
      partitionKey: `pr-${repositoryHash}`,
      rowKey: String(request.pullNumber),
    };
    const cooldownAvailable =
      request.bypassCooldown ||
      (await this.reserveCooldown(cooldownKey.partitionKey, cooldownKey.rowKey, request.now));
    if (!cooldownAvailable) {
      return { allowed: false, reason: "Nitpick is within the per-PR review cooldown." };
    }

    const installationKey = {
      partitionKey: `installation-${request.installationId}`,
      rowKey: `daily-${day}`,
    };
    const installationReserved = await this.reserveCounter(
      installationKey.partitionKey,
      installationKey.rowKey,
      this.config.installationDailyReviewCap,
      request.now
    );
    if (!installationReserved) {
      if (!request.bypassCooldown) {
        await this.releaseCooldown(cooldownKey.partitionKey, cooldownKey.rowKey);
      }
      return { allowed: false, reason: "The installation daily review cap has been reached." };
    }

    const repositoryKey = {
      partitionKey: `repo-${repositoryHash}`,
      rowKey: `daily-${day}`,
    };
    const repositoryReserved = await this.reserveCounter(
      repositoryKey.partitionKey,
      repositoryKey.rowKey,
      this.config.repositoryDailyReviewCap,
      request.now
    );
    if (!repositoryReserved) {
      await this.decrementCounter(installationKey.partitionKey, installationKey.rowKey);
      if (!request.bypassCooldown) {
        await this.releaseCooldown(cooldownKey.partitionKey, cooldownKey.rowKey);
      }
      return { allowed: false, reason: "The repository daily review cap has been reached." };
    }

    return { allowed: true };
  }

  private async reserveCounter(
    partitionKey: string,
    rowKey: string,
    maximum: number,
    now: Date
  ): Promise<boolean> {
    if (maximum === 0) return false;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        const current = await this.table.getEntity<LimitCounterEntity>(partitionKey, rowKey);
        if (current.count >= maximum) return false;
        try {
          await this.table.updateEntity(
            {
              partitionKey,
              rowKey,
              count: current.count + 1,
              updatedAt: now.toISOString(),
            },
            "Replace",
            { etag: current.etag }
          );
          return true;
        } catch (error) {
          if (isStatus(error, 412)) continue;
          throw error;
        }
      } catch (error) {
        if (!isStatus(error, 404)) {
          if (isStatus(error, 412)) continue;
          throw new Error("Could not update review rate limit.");
        }
        try {
          await this.table.createEntity({
            partitionKey,
            rowKey,
            count: 1,
            updatedAt: now.toISOString(),
          });
          return true;
        } catch (createError) {
          if (isStatus(createError, 409)) continue;
          throw new Error("Could not update review rate limit.");
        }
      }
    }
    throw new Error("Could not update review rate limit after concurrent requests.");
  }

  private async decrementCounter(partitionKey: string, rowKey: string): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        const current = await this.table.getEntity<LimitCounterEntity>(partitionKey, rowKey);
        if (current.count <= 0) return;
        try {
          await this.table.updateEntity(
            { partitionKey, rowKey, count: current.count - 1, updatedAt: current.updatedAt },
            "Replace",
            { etag: current.etag }
          );
          return;
        } catch (error) {
          if (isStatus(error, 412)) continue;
          throw error;
        }
      } catch (error) {
        if (isStatus(error, 404)) return;
        if (isStatus(error, 412)) continue;
        throw new Error("Could not roll back review rate limit.");
      }
    }
    throw new Error("Could not roll back review rate limit after concurrent updates.");
  }

  private async reserveCooldown(
    partitionKey: string,
    rowKey: string,
    now: Date
  ): Promise<boolean> {
    const nowTime = now.getTime();
    const cooldown = this.config.pullRequestCooldownMs;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        const current = await this.table.getEntity<CooldownEntity>(partitionKey, rowKey);
        if (nowTime - Date.parse(current.lastReviewAt) < cooldown) return false;
        try {
          await this.table.updateEntity(
            { partitionKey, rowKey, lastReviewAt: now.toISOString() },
            "Replace",
            { etag: current.etag }
          );
          return true;
        } catch (error) {
          if (isStatus(error, 412)) continue;
          throw error;
        }
      } catch (error) {
        if (!isStatus(error, 404)) {
          if (isStatus(error, 412)) continue;
          throw new Error("Could not update per-PR review cooldown.");
        }
        try {
          await this.table.createEntity({
            partitionKey,
            rowKey,
            lastReviewAt: now.toISOString(),
          });
          return true;
        } catch (createError) {
          if (isStatus(createError, 409)) continue;
          throw new Error("Could not update per-PR review cooldown.");
        }
      }
    }
    throw new Error("Could not update per-PR review cooldown after concurrent requests.");
  }

  private async releaseCooldown(partitionKey: string, rowKey: string): Promise<void> {
    try {
      await this.table.deleteEntity(partitionKey, rowKey);
    } catch (error) {
      if (!isStatus(error, 404)) {
        throw new Error("Could not roll back per-PR review cooldown.");
      }
    }
  }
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
