import type { ServerConfig } from "../../server/src/config";
import type {
  RateLimitService,
  RateLimitRequest,
  RateLimitDecision,
} from "../../server/src/rate-limit";
import { repositoryHash } from "./storage";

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
    try {
      await this.db.prepare(`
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
      `).bind(
        crypto.randomUUID(),
        request.installationId,
        await repositoryHash(request.owner, request.repo),
        request.pullNumber,
        request.now.toISOString().slice(0, 10),
        request.now.getTime(),
        this.config.installationDailyReviewCap,
        this.config.repositoryDailyReviewCap,
        this.config.pullRequestCooldownMs,
        request.bypassCooldown ? 1 : 0
      ).run();

      return { allowed: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : "";

      if (/\bpr_cooldown\b/.test(message)) {
        return {
          allowed: false,
          reason: "Nitpick is within the per-PR review cooldown.",
        };
      }

      if (/\binstallation_cap\b/.test(message)) {
        return {
          allowed: false,
          reason: "The installation daily review cap has been reached.",
        };
      }

      if (/\brepository_cap\b/.test(message)) {
        return {
          allowed: false,
          reason: "The repository daily review cap has been reached.",
        };
      }

      throw new Error("Could not update review rate limit.");
    }
  }
}
