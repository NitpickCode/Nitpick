import type { ReviewJobReviewer } from "./queue-consumer";
import { PROCESSING_LEASE_MS } from "./job-lease";

const REQUEST_TIMEOUT_MS = 4 * 60 * 1000;
const HEALTH_TIMEOUT_MS = 5_000;
const LEASE_RENEWAL_INTERVAL_MS = PROCESSING_LEASE_MS / 3;
const MAX_RESPONSE_BYTES = 4096;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export interface CloudflareReviewerConfig {
  REVIEWER_URL?: string;
  REVIEWER_SHARED_SECRET?: string;
}

function reviewerConfiguration(config: CloudflareReviewerConfig): {
  endpoint: URL;
  healthEndpoint: URL;
  sharedSecret: string;
} {
  if (
    typeof config.REVIEWER_URL !== "string" ||
    config.REVIEWER_URL.length === 0 ||
    typeof config.REVIEWER_SHARED_SECRET !== "string" ||
    config.REVIEWER_SHARED_SECRET.length === 0 ||
    config.REVIEWER_SHARED_SECRET.trim() !== config.REVIEWER_SHARED_SECRET
  ) {
    throw new Error("Reviewer configuration is missing or invalid.");
  }

  let baseUrl: URL;
  try {
    baseUrl = new URL(config.REVIEWER_URL);
  } catch {
    throw new Error("Reviewer URL is invalid.");
  }

  const hostname = baseUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isLocalHttp = baseUrl.protocol === "http:" && LOCAL_HOSTS.has(hostname);
  if (
    (baseUrl.protocol !== "https:" && !isLocalHttp) ||
    baseUrl.username !== "" ||
    baseUrl.password !== "" ||
    baseUrl.search !== "" ||
    baseUrl.hash !== ""
  ) {
    throw new Error("Reviewer URL must use HTTPS.");
  }

  return {
    endpoint: new URL("/review", baseUrl),
    healthEndpoint: new URL("/health", baseUrl),
    sharedSecret: config.REVIEWER_SHARED_SECRET,
  };
}

export async function isCloudflareReviewerReachable(
  config: CloudflareReviewerConfig
): Promise<boolean> {
  let healthEndpoint: URL;
  try {
    healthEndpoint = reviewerConfiguration(config).healthEndpoint;
  } catch {
    return false;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  let response: Response | undefined;
  try {
    response = await fetch(healthEndpoint, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: controller.signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return false;
    }

    const result = await readResponseJson(response);
    return (
      !controller.signal.aborted &&
      typeof result === "object" &&
      result !== null &&
      !Array.isArray(result) &&
      (result as Record<string, unknown>).status === "ok"
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    controller.abort();
    if (response) {
      try {
        await response.body?.cancel();
      } catch {
        // The body may already be consumed or cancelled.
      }
    }
  }
}

async function readResponseJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("Reviewer response is invalid.");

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
        throw new Error("Reviewer response is too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    throw new Error("Reviewer response is invalid.");
  }
}

export function createCloudflareReviewer(
  config: CloudflareReviewerConfig
): ReviewJobReviewer {
  return {
    validateConfiguration() {
      reviewerConfiguration(config);
    },

    async review(_job, ownership) {
      const { endpoint, sharedSecret } = reviewerConfiguration(config);
      const controller = new AbortController();
      let timeoutExpired = false;
      let leaseLost = false;
      let finished = false;
      let renewalTimer: ReturnType<typeof setTimeout>;
      let response: Response | undefined;
      let responseConsumed = false;

      const renewLease = async (): Promise<void> => {
        if (finished) return;
        try {
          const renewed = await ownership.renewLease();
          if (finished) return;
          if (!renewed) {
            leaseLost = true;
            controller.abort();
            return;
          }
        } catch {
          if (finished) return;
          leaseLost = true;
          controller.abort();
          return;
        }
        if (finished) return;
        renewalTimer = setTimeout(() => {
          void renewLease();
        }, LEASE_RENEWAL_INTERVAL_MS);
      };

      const timeout = setTimeout(() => {
        timeoutExpired = true;
        controller.abort();
      }, REQUEST_TIMEOUT_MS);
      renewalTimer = setTimeout(() => {
        void renewLease();
      }, LEASE_RENEWAL_INTERVAL_MS);

      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${sharedSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jobId: ownership.jobId,
            leaseToken: ownership.leaseToken,
          }),
          redirect: "manual",
          signal: controller.signal,
        });

        if (timeoutExpired) throw new Error("Reviewer request timed out.");
        if (leaseLost) throw new Error("Review job lease was lost.");
        if (response.status !== 200) {
          await response.body?.cancel();
          throw new Error("Reviewer returned an unsuccessful response.");
        }

        const result = await readResponseJson(response);
        responseConsumed = true;
        if (timeoutExpired) throw new Error("Reviewer request timed out.");
        if (leaseLost) throw new Error("Review job lease was lost.");
        if (
          typeof result !== "object" ||
          result === null ||
          Array.isArray(result) ||
          (result as Record<string, unknown>).status !== "completed"
        ) {
          throw new Error("Reviewer did not complete the review.");
        }
      } catch {
        if (timeoutExpired) throw new Error("Reviewer request timed out.");
        if (leaseLost) throw new Error("Review job lease was lost.");
        throw new Error("Reviewer request failed.");
      } finally {
        finished = true;
        clearTimeout(timeout);
        clearTimeout(renewalTimer);
        controller.abort();
        if (response && !responseConsumed) {
          try {
            await response.body?.cancel();
          } catch {
            // The body may already be disturbed or cancelled by the abort signal.
          }
        }
      }
    },
  };
}
