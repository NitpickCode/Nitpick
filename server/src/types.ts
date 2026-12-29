import type { RawBodyStream } from "./signature";
import type { CheckConclusion } from "../../packages/core/src/check-run";
import type { Risk } from "../../packages/core/src/scoring";

export type ServerEventType =
  | "pull_request"
  | "pull_request_review"
  | "issue_comment"
  | "check_suite"
  | "installation";
export type ServerLogOutcome =
  | "reviewed"
  | "review_started"
  | "review_incomplete"
  | "skipped_draft"
  | "skipped_no_code_changes"
  | "skipped_rate_limit"
  | "skipped_stale"
  | "skipped_closed"
  | "skipped_unauthorized"
  | "skipped_disabled"
  | "skipped_installation"
  | "dry_run"
  | "installation_created"
  | "installation_deleted"
  | "failed"
  | "would_publish"
  | "manual_request_required"
  | "installation_filtered"
  | "ignored"
  | "started";
export type ServerErrorName =
  | "Error"
  | "TypeError"
  | "SyntaxError"
  | "RangeError"
  | "AbortError"
  | "UnknownError";
export type ServerErrorCode = "worker_failed" | "webhook_enqueue_failed";

export interface ServerLogFields {
  deliveryId?: string;
  installationId?: number;
  repositoryId?: number;
  pullNumber?: number;
  eventType?: ServerEventType;
  trigger?: ReviewTrigger;
  outcome?: ServerLogOutcome;
  durationMs?: number;
  checkConclusion?: CheckConclusion;
  score?: number;
  risk?: Risk;
  retriesUsed?: number;
  errorName?: ServerErrorName;
  httpStatus?: number;
  errorCode?: ServerErrorCode;
}

export type ServerLogEvent =
  | "webhook_ignored"
  | "webhook_duplicate"
  | "webhook_queued"
  | "webhook_dedupe_release_failed"
  | "webhook_enqueue_failed"
  | "worker_started"
  | "worker_completed"
  | "worker_failed"
  | "review_dry_run"
  | "reviewer_request_failed"
  | "installation_worker";

export type ReviewTrigger =
  | "pull_request"
  | "pull_request_review"
  | "issue_comment"
  | "check_suite";

export interface UnscheduledReviewJob {
  kind: "review";
  deliveryId: string;
  installationId: number;
  owner: string;
  repo: string;
  repositoryId: number;
  pullNumber: number;
  trigger: ReviewTrigger;
  actorLogin?: string;
}

export interface ReviewJob extends UnscheduledReviewJob {
  generation: number;
}

export interface InstallationJob {
  kind: "installation";
  deliveryId: string;
  installationId: number;
  action: "created" | "deleted";
}

export type ServerJob = ReviewJob | InstallationJob;

export type UnscheduledJob = UnscheduledReviewJob | InstallationJob;

export interface RepositoryId {
  owner: string;
  repo: string;
  repositoryId: number;
}

export interface WebhookRequestLike {
  headers: Pick<Headers, "get">;
  body: RawBodyStream | null;
}

export interface HttpResponseLike {
  status: number;
  body: string;
}

export interface ServerLogger {
  info(event: ServerLogEvent, fields: ServerLogFields): void;
  error(event: ServerLogEvent, fields: ServerLogFields): void;
}

export interface DeliveryStore {
  claimDelivery(deliveryId: string): Promise<boolean>;
  releaseDelivery(deliveryId: string): Promise<void>;
  nextGeneration(owner: string, repo: string, pullNumber: number): Promise<number>;
  isCurrent(job: ReviewJob): Promise<boolean>;
  setInstallationEnabled(installationId: number, enabled: boolean): Promise<void>;
  isInstallationEnabled(installationId: number): Promise<boolean>;
  removeInstallation(installationId: number): Promise<void>;
}

export interface ReviewJobQueue {
  enqueue(job: ServerJob): Promise<void>;
}

export interface WebhookDependencies {
  config: import("./config").WebhookConfig;
  deliveries: DeliveryStore;
  queue?: ReviewJobQueue;
  durableJobs?: {
    scheduleDelivery(deliveryId: string, jobs: UnscheduledJob[]): Promise<boolean>;
    dispatchPending(): Promise<number>;
  };
  logger: ServerLogger;
  initializeStorage?: () => Promise<void>;
  isReviewerReady?: () => Promise<boolean>;
}
