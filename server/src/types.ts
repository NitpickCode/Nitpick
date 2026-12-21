import type { RawBodyStream } from "./signature";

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
  info(event: string, fields: Record<string, string | number | boolean>): void;
  error(event: string, fields: Record<string, string | number | boolean>): void;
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
  config: import("./config").ServerConfig;
  deliveries: DeliveryStore;
  queue: ReviewJobQueue;
  logger: ServerLogger;
}
