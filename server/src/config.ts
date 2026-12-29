import { DEFAULT_BASE_URL, DEFAULT_MODEL, MAX_DIFF_CHARS } from "../../packages/core/src/constants";

export interface ServerConfig {
  githubAppId: string;
  githubWebhookSecret: string;
  githubAppPrivateKey: string;
  aiApiKey: string;
  aiBaseUrl: string;
  model: string;
  fallbackModel?: string;
  fallbackBaseUrl?: string;
  fallbackApiKey?: string;
  storageConnectionString?: string;
  storageAccountName?: string;
  disabled: boolean;
  dryRun: boolean;
  allowedInstallationIds: number[];
  deniedInstallationIds: number[];
  maxWebhookBodyBytes: number;
  maxDiffChars: number;
  installationDailyReviewCap: number;
  repositoryDailyReviewCap: number;
  pullRequestCooldownMs: number;
}

export type ReviewWorkerConfig = Omit<
  ServerConfig,
  "githubWebhookSecret" | "storageConnectionString" | "storageAccountName"
>;

export type WebhookConfig = Pick<
  ServerConfig,
  | "githubAppId"
  | "githubWebhookSecret"
  | "disabled"
  | "allowedInstallationIds"
  | "deniedInstallationIds"
  | "maxWebhookBodyBytes"
>;

function requiredValue(
  env: NodeJS.ProcessEnv,
  name: string,
  missing: string[]
): string {
  const value = env[name]?.trim();
  if (!value) {
    missing.push(name);
    return "";
  }
  return value;
}

function integerSetting(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number
): number {
  const value = env[name];
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${name} must be an integer greater than or equal to ${minimum}.`);
  }
  return parsed;
}

function installationIds(env: NodeJS.ProcessEnv, name: string): number[] {
  const value = env[name]?.trim();
  if (!value) return [];
  const ids = value.split(",").map((entry) => Number(entry.trim()));
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw new Error(`${name} must contain comma-separated positive installation IDs.`);
  }
  return [...new Set(ids)];
}

function normalisePrivateKey(value: string): string {
  const key = value
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .replace(/\\n/g, "\n")
    .replace(/\r\n?/g, "\n");
  if (
    !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key) ||
    !/-----END [A-Z ]*PRIVATE KEY-----/.test(key)
  ) {
    throw new Error("GITHUB_APP_PRIVATE_KEY must be a complete PEM private key.");
  }
  return `${key.trim()}\n`;
}

export function loadWebhookConfig(
  env: NodeJS.ProcessEnv
): WebhookConfig {
  const missing: string[] = [];
  const githubAppId = requiredValue(env, "GITHUB_APP_ID", missing);
  const githubWebhookSecret = requiredValue(
    env, "GITHUB_WEBHOOK_SECRET", missing
  );

  if (missing.length) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}.`
    );
  }

  return {
    githubAppId,
    githubWebhookSecret,
    disabled: env.DISABLED?.trim().toLowerCase() === "true",
    allowedInstallationIds: installationIds(env, "ALLOWED_INSTALLATION_IDS"),
    deniedInstallationIds: installationIds(env, "DENIED_INSTALLATION_IDS"),
    maxWebhookBodyBytes: integerSetting(
      env, "MAX_WEBHOOK_BODY_BYTES", 1_000_000, 1
    ),
  };
}

function loadRuntimeConfig(
  env: NodeJS.ProcessEnv,
  mode: "azure"
): ServerConfig;
function loadRuntimeConfig(
  env: NodeJS.ProcessEnv,
  mode: "reviewer"
): ReviewWorkerConfig;
function loadRuntimeConfig(
  env: NodeJS.ProcessEnv,
  mode: "azure" | "reviewer"
): ServerConfig | ReviewWorkerConfig {
  const missing: string[] = [];
  const githubAppId = requiredValue(env, "GITHUB_APP_ID", missing);
  const githubWebhookSecret =
    mode === "azure"
      ? requiredValue(env, "GITHUB_WEBHOOK_SECRET", missing)
      : undefined;
  const rawPrivateKey = requiredValue(env, "GITHUB_APP_PRIVATE_KEY", missing);
  const aiApiKey = requiredValue(env, "AI_API_KEY", missing);
  const storageConnectionString =
    env.AzureWebJobsStorage?.trim() || env.AZURE_STORAGE_CONNECTION_STRING?.trim();
  const storageAccountName =
    env.AZURE_STORAGE_ACCOUNT_NAME?.trim() ||
    env.AzureWebJobsStorage__accountName?.trim();
  if (
    mode === "azure" &&
    !storageConnectionString &&
    !storageAccountName
  ) {
    missing.push("AzureWebJobsStorage or AZURE_STORAGE_ACCOUNT_NAME");
  }
  if (missing.length) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}.`);
  }

  const fallbackModel = env.FALLBACK_MODEL?.trim() || undefined;
  const fallbackBaseUrl = env.FALLBACK_BASE_URL?.trim() || undefined;
  const fallbackApiKey = env.FALLBACK_API_KEY?.trim() || undefined;
  const rawDisabled = env.DISABLED?.trim().toLowerCase();
  const rawDryRun = env.DRY_RUN?.trim().toLowerCase();
  const allowedInstallationIds = installationIds(env, "ALLOWED_INSTALLATION_IDS");
  const deniedInstallationIds = installationIds(env, "DENIED_INSTALLATION_IDS");

  const config = {
    githubAppId,
    githubAppPrivateKey: normalisePrivateKey(rawPrivateKey),
    aiApiKey,
    aiBaseUrl: env.AI_BASE_URL?.trim() || DEFAULT_BASE_URL,
    model: env.MODEL?.trim() || DEFAULT_MODEL,
    fallbackModel,
    fallbackBaseUrl,
    fallbackApiKey,
    disabled: rawDisabled === "true",
    dryRun:
      rawDryRun === "true" ||
      (mode === "reviewer" &&
        env.REVIEWER_LIVE_EXECUTION?.trim().toLowerCase() !== "true"),
    allowedInstallationIds,
    deniedInstallationIds,
    maxWebhookBodyBytes: integerSetting(env, "MAX_WEBHOOK_BODY_BYTES", 1_000_000, 1),
    maxDiffChars: integerSetting(env, "MAX_DIFF_CHARS", MAX_DIFF_CHARS, 1),
    installationDailyReviewCap: integerSetting(
      env,
      "INSTALLATION_DAILY_REVIEW_CAP",
      100,
      0
    ),
    repositoryDailyReviewCap: integerSetting(env, "REPOSITORY_DAILY_REVIEW_CAP", 30, 0),
    pullRequestCooldownMs:
      integerSetting(env, "PR_COOLDOWN_MINUTES", 15, 0) * 60_000,
  };

  return mode === "azure"
    ? {
        ...config,
        githubWebhookSecret: githubWebhookSecret!,
        storageConnectionString,
        storageAccountName,
      }
    : config;
}

export function loadServerConfig(env: NodeJS.ProcessEnv): ServerConfig {
  return loadRuntimeConfig(env, "azure");
}

export function loadReviewerConfig(env: NodeJS.ProcessEnv): ReviewWorkerConfig {
  return loadRuntimeConfig(env, "reviewer");
}

export function installationIsAllowed(
  config: Pick<ServerConfig, "allowedInstallationIds" | "deniedInstallationIds">,
  installationId: number
): boolean {
  if (config.deniedInstallationIds.includes(installationId)) return false;
  return (
    config.allowedInstallationIds.length === 0 ||
    config.allowedInstallationIds.includes(installationId)
  );
}
