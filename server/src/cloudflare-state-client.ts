import type {
  DeliveryStore,
  InstallationJob,
  ReviewJob,
  ServerJob,
} from "./types";
import type {
  RateLimitDecision,
  RateLimitRequest,
  RateLimitService,
} from "./rate-limit";
import { shouldBypassCooldown } from "./rate-limit";

const STATE_PATH = "/internal/jobs/state";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const JOB_ID_PATTERN = /^[a-f0-9]{64}$/;
const LEASE_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export interface CloudflareStateClientConfig {
  url: string;
  stateSecret: string;
  jobId: string;
  leaseToken: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class CloudflareStateOwnershipError extends Error {
  constructor() {
    super("Cloudflare state API rejected job ownership.");
    this.name = "CloudflareStateOwnershipError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isReviewTrigger(
  value: unknown
): value is ReviewJob["trigger"] {
  return value === "pull_request" ||
    value === "pull_request_review" ||
    value === "issue_comment" ||
    value === "check_suite";
}

function parseServerJob(value: unknown): ServerJob | undefined {
  if (
    !isRecord(value) ||
    typeof value.deliveryId !== "string" ||
    value.deliveryId.length === 0 ||
    !positiveInteger(value.installationId)
  ) {
    return undefined;
  }

  if (value.kind === "installation") {
    if (value.action !== "created" && value.action !== "deleted") {
      return undefined;
    }
    return {
      kind: "installation",
      deliveryId: value.deliveryId,
      installationId: value.installationId,
      action: value.action,
    };
  }

  if (
    value.kind !== "review" ||
    typeof value.owner !== "string" ||
    value.owner.length === 0 ||
    typeof value.repo !== "string" ||
    value.repo.length === 0 ||
    !positiveInteger(value.repositoryId) ||
    !positiveInteger(value.pullNumber) ||
    !positiveInteger(value.generation) ||
    !isReviewTrigger(value.trigger) ||
    (value.actorLogin !== undefined && typeof value.actorLogin !== "string")
  ) {
    return undefined;
  }

  return {
    kind: "review",
    deliveryId: value.deliveryId,
    installationId: value.installationId,
    owner: value.owner,
    repo: value.repo,
    repositoryId: value.repositoryId,
    pullNumber: value.pullNumber,
    generation: value.generation,
    trigger: value.trigger,
    ...(typeof value.actorLogin === "string" ? { actorLogin: value.actorLogin } : {}),
  };
}

async function responseJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("Cloudflare state API response is invalid.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("Cloudflare state API response is too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new Error("Cloudflare state API response is invalid.");
  }
}

function stateEndpoint(value: string): URL {
  let base: URL;
  try {
    base = new URL(value);
  } catch {
    throw new Error("Cloudflare state API URL is invalid.");
  }
  const hostname = base.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const localHttp = base.protocol === "http:" && LOCAL_HOSTS.has(hostname);
  if (
    (base.protocol !== "https:" && !localHttp) ||
    base.username !== "" ||
    base.password !== "" ||
    base.search !== "" ||
    base.hash !== ""
  ) {
    throw new Error("Cloudflare state API URL must use HTTPS.");
  }
  return new URL(STATE_PATH, base);
}

export class CloudflareStateClient {
  readonly deliveries: DeliveryStore;
  readonly rateLimiter: RateLimitService;
  private readonly endpoint: URL;
  private readonly timeoutMs: number;
  private authoritativeJob?: ServerJob;
  private loadingJob?: Promise<ServerJob>;

  constructor(private readonly config: CloudflareStateClientConfig) {
    this.endpoint = stateEndpoint(config.url);
    if (
      typeof config.stateSecret !== "string" ||
      config.stateSecret.length === 0 ||
      config.stateSecret.trim() !== config.stateSecret
    ) {
      throw new Error("Cloudflare state API secret is missing or invalid.");
    }
    if (
      !JOB_ID_PATTERN.test(config.jobId) ||
      !LEASE_TOKEN_PATTERN.test(config.leaseToken)
    ) {
      throw new Error("Review job ownership is invalid.");
    }
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error("Cloudflare state API timeout is invalid.");
    }

    this.deliveries = {
      claimDelivery: async () => {
        throw new Error("Delivery claims are not supported by the reviewer state API.");
      },
      releaseDelivery: async () => {
        throw new Error("Delivery releases are not supported by the reviewer state API.");
      },
      nextGeneration: async () => {
        throw new Error("Generation updates are not supported by the reviewer state API.");
      },
      isCurrent: async (job) => this.isCurrent(job),
      setInstallationEnabled: async (installationId, enabled) =>
        this.setInstallationEnabled(installationId, enabled),
      isInstallationEnabled: async (installationId) =>
        this.isInstallationEnabled(installationId),
      removeInstallation: async (installationId) =>
        this.removeInstallation(installationId),
    };
    this.rateLimiter = {
      checkAndRecord: async (request) => this.checkAndRecord(request),
    };
  }

  async getJob(): Promise<ServerJob> {
    if (this.authoritativeJob) return this.authoritativeJob;
    if (!this.loadingJob) {
      this.loadingJob = this.fetchJob();
    }
    try {
      const job = await this.loadingJob;
      this.authoritativeJob = job;
      return job;
    } finally {
      this.loadingJob = undefined;
    }
  }

  private async fetchJob(): Promise<ServerJob> {
    const response = await this.call("get_job");
    const job = parseServerJob(response.job);
    if (!job) throw new Error("Cloudflare state API returned an invalid job.");
    return job;
  }

  async isCurrent(job: ReviewJob): Promise<boolean> {
    const authoritative = await this.getJob();
    if (
      authoritative.kind !== "review" ||
      job.owner !== authoritative.owner ||
      job.repo !== authoritative.repo ||
      job.installationId !== authoritative.installationId ||
      job.repositoryId !== authoritative.repositoryId ||
      job.pullNumber !== authoritative.pullNumber ||
      job.generation !== authoritative.generation
    ) {
      throw new Error("Storage arguments do not match the authorized review job.");
    }
    const response = await this.call("is_current");
    if (typeof response.current !== "boolean") {
      throw new Error("Cloudflare state API returned an invalid generation result.");
    }
    return response.current;
  }

  async isInstallationEnabled(installationId: number): Promise<boolean> {
    const authoritative = await this.getJob();
    if (
      authoritative.kind !== "review" ||
      installationId !== authoritative.installationId
    ) {
      throw new Error("Storage arguments do not match the authorized review job.");
    }
    const response = await this.call("is_installation_enabled");
    if (typeof response.enabled !== "boolean") {
      throw new Error("Cloudflare state API returned an invalid installation result.");
    }
    return response.enabled;
  }

  async setInstallationEnabled(
    installationId: number,
    enabled: boolean
  ): Promise<void> {
    const authoritative = await this.getJob();
    if (
      authoritative.kind !== "installation" ||
      installationId !== authoritative.installationId ||
      enabled !== (authoritative.action === "created")
    ) {
      throw new Error("Storage arguments do not match the authorized installation job.");
    }
    const response = await this.call("set_installation_enabled", { enabled });
    if (response.updated !== true) {
      throw new Error("Cloudflare state API did not update installation status.");
    }
  }

  async removeInstallation(installationId: number): Promise<void> {
    await this.setInstallationEnabled(installationId, false);
  }

  async checkAndRecord(request: RateLimitRequest): Promise<RateLimitDecision> {
    const authoritative = await this.getJob();
    if (
      authoritative.kind !== "review" ||
      request.installationId !== authoritative.installationId ||
      request.owner !== authoritative.owner ||
      request.repo !== authoritative.repo ||
      request.pullNumber !== authoritative.pullNumber ||
      (request.bypassCooldown === true) !== shouldBypassCooldown(authoritative.trigger)
    ) {
      throw new Error("Rate-limit arguments do not match the authorized review job.");
    }
    const response = await this.call("check_and_record_rate_limit");
    const decision = response.decision;
    if (
      !isRecord(decision) ||
      typeof decision.allowed !== "boolean" ||
      (decision.reason !== undefined && typeof decision.reason !== "string")
    ) {
      throw new Error("Cloudflare state API returned an invalid rate-limit decision.");
    }
    return {
      allowed: decision.allowed,
      ...(typeof decision.reason === "string" ? { reason: decision.reason } : {}),
    };
  }

  private async call(
    operation: string,
    additionalFields: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    let timedOut = false;
    const deadline = performance.now() + this.timeoutMs;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const enforceDeadline = (): void => {
      if (timedOut || performance.now() >= deadline) {
        timedOut = true;
        controller.abort();
        throw new Error("Cloudflare state API request timed out.");
      }
    };
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.stateSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jobId: this.config.jobId,
          leaseToken: this.config.leaseToken,
          operation,
          ...additionalFields,
        }),
        redirect: "manual",
        signal: this.config.signal
          ? AbortSignal.any([controller.signal, this.config.signal])
          : controller.signal,
      });
      enforceDeadline();
      if (response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 409) {
          throw new CloudflareStateOwnershipError();
        }
        throw new Error(`Cloudflare state API request failed (HTTP ${response.status}).`);
      }
      const payload = await responseJson(response);
      enforceDeadline();
      if (!isRecord(payload)) {
        throw new Error("Cloudflare state API response is invalid.");
      }
      return payload;
    } catch (error) {
      if (timedOut) throw new Error("Cloudflare state API request timed out.");
      if (this.config.signal?.aborted) {
        throw new Error("Cloudflare state API request was cancelled.");
      }
      if (error instanceof CloudflareStateOwnershipError) throw error;
      if (error instanceof Error && error.message.startsWith("Cloudflare state API")) {
        throw error;
      }
      throw new Error("Cloudflare state API request failed.");
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }
}
