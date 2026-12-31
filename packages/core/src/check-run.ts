import { NITPICK_SERVER_CHECK_NAME } from "./constants";

export type CiStatus = "pending" | "passed" | "failing";
export type CheckConclusion = "success" | "failure" | "action_required" | "in_progress";

export interface CiCheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  id?: number;
  url?: string;
  checkSuiteId?: number;
  isNitpickAction?: boolean;
  identityLookupFailed?: boolean;
}

export interface CiWorkflowJob {
  name: string;
  workflowName: string | null;
  checkRunUrl?: string;
}

export interface NitpickActionCheckIdentity {
  currentCheckRunId?: number;
  workflowName?: string;
  jobName?: string;
}

export async function identifyNitpickActionCheckRuns(
  checkRuns: CiCheckRun[],
  identity: NitpickActionCheckIdentity,
  listWorkflowJobs: (checkRun: CiCheckRun) => Promise<CiWorkflowJob[]>,
  onIdentityLookupError?: (error: unknown) => void
): Promise<CiCheckRun[]> {
  const hasWorkflowIdentity = Boolean(identity.workflowName && identity.jobName);
  const actionChecks = await Promise.all(
    checkRuns
      .filter(
        (checkRun) =>
          hasWorkflowIdentity &&
          !(
            typeof identity.currentCheckRunId === "number" &&
            checkRun.id === identity.currentCheckRunId
          ) &&
          checkRun.name === identity.jobName &&
          typeof checkRun.checkSuiteId === "number"
      )
      .map(async (checkRun) => {
        try {
          const jobs = await listWorkflowJobs(checkRun);
          const ownCheckRunUrls = new Set(
            jobs
              .filter(
                (job) =>
                  job.workflowName === identity.workflowName &&
                  job.name === identity.jobName &&
                  job.checkRunUrl
              )
              .map((job) => job.checkRunUrl)
          );
          return {
            checkRun,
            isNitpickAction: Boolean(checkRun.url && ownCheckRunUrls.has(checkRun.url)),
          };
        } catch (error) {
          onIdentityLookupError?.(error);
          return { checkRun, isNitpickAction: false, identityLookupFailed: true };
        }
      })
  );
  const ownCheckRunUrls = new Set(
    actionChecks
      .filter((checkRun) => checkRun.isNitpickAction)
      .map((checkRun) => checkRun.checkRun.url)
  );
  const identityLookupFailures = new Set(
    actionChecks
      .filter((checkRun) => checkRun.identityLookupFailed)
      .map((checkRun) => checkRun.checkRun)
  );
  return checkRuns.map((checkRun) => ({
    ...checkRun,
    isNitpickAction:
      (typeof identity.currentCheckRunId === "number" &&
        checkRun.id === identity.currentCheckRunId) ||
      Boolean(checkRun.url && ownCheckRunUrls.has(checkRun.url)),
    ...(identityLookupFailures.has(checkRun) ? { identityLookupFailed: true } : {}),
  }));
}

function getExternalCheckRuns(checkRuns: CiCheckRun[]): CiCheckRun[] {
  return checkRuns.filter(
    (checkRun) =>
      checkRun.name !== NITPICK_SERVER_CHECK_NAME && checkRun.isNitpickAction !== true
  );
}

export function getFailingCiChecks(checkRuns: CiCheckRun[]): CiCheckRun[] {
  return getExternalCheckRuns(checkRuns).filter(
    (checkRun) =>
      checkRun.status === "completed" &&
      ["failure", "cancelled", "timed_out", "action_required"].includes(
        checkRun.conclusion ?? ""
      )
  );
}

export function getCiStatus(checkRuns: CiCheckRun[]): CiStatus {
  const externalChecks = getExternalCheckRuns(checkRuns);
  if (getFailingCiChecks(checkRuns).length > 0) return "failing";
  if (
    externalChecks.length === 0 ||
    externalChecks.some(
      (checkRun) =>
        checkRun.status !== "completed" ||
        !["success", "neutral", "skipped"].includes(checkRun.conclusion ?? "")
    )
  ) {
    return "pending";
  }
  return "passed";
}

export interface CheckRunDecisionInput {
  mode: "observe" | "enforce";
  policyValid: boolean;
  policyError?: string;
  ciStatus: CiStatus;
  findingsCount: number;
  reviewComplete: boolean;
  requiredSeats: number;
  approvals: number;
}

export interface CheckRunDecision {
  name: typeof NITPICK_SERVER_CHECK_NAME;
  conclusion: CheckConclusion;
  title: string;
  summary: string;
  enforcedConclusion: Exclude<CheckConclusion, "in_progress">;
}

function evaluateEnforcement(
  input: CheckRunDecisionInput
): { conclusion: Exclude<CheckConclusion, "in_progress">; title: string; summary: string } {
  if (!input.policyValid) {
    const reason = input.policyError ?? "The policy could not be validated.";
    return {
      conclusion: "failure",
      title: "Invalid Nitpick policy",
      summary: `Nitpick requires human review because the policy is invalid.\n\n${reason}`,
    };
  }
  if (!input.reviewComplete) {
    return {
      conclusion: "failure",
      title: "Nitpick review incomplete",
      summary: "Nitpick could not complete a trustworthy review; human review is required.",
    };
  }
  if (input.findingsCount > 0) {
    return {
      conclusion: "failure",
      title: `${input.findingsCount} blocking finding(s)`,
      summary: `Nitpick found ${input.findingsCount} finding(s). Resolve them before merging.`,
    };
  }
  if (input.ciStatus === "failing") {
    return {
      conclusion: "failure",
      title: "CI checks failed",
      summary: "Other CI checks have failed. Nitpick will re-evaluate after they pass.",
    };
  }
  if (input.requiredSeats > input.approvals) {
    return {
      conclusion: "action_required",
      title: `Waiting on human review (${input.approvals}/${input.requiredSeats})`,
      summary: `Human approvals required: ${input.approvals}/${input.requiredSeats}.`,
    };
  }
  return {
    conclusion: "success",
    title: "Nitpick requirements met",
    summary: "Nitpick review and configured human-approval requirements are satisfied.",
  };
}

export function decideCheckRun(input: CheckRunDecisionInput): CheckRunDecision {
  const enforced = evaluateEnforcement(input);
  if (input.mode === "observe") {
    const pending =
      input.policyValid &&
      input.reviewComplete &&
      input.ciStatus === "pending" &&
      enforced.conclusion !== "failure";
    return {
      name: NITPICK_SERVER_CHECK_NAME,
      conclusion: "success",
      title: "Observe mode",
      summary: [
        "Nitpick is in observe mode; this check does not block merging.",
        `Enforce mode would conclude: **${pending ? "in_progress" : enforced.conclusion}** — ${pending ? "CI checks are still running." : enforced.title}.`,
        enforced.summary,
      ].join("\n\n"),
      enforcedConclusion: enforced.conclusion,
    };
  }
  if (input.policyValid && input.reviewComplete && input.ciStatus === "pending" &&
      enforced.conclusion !== "failure") {
    return {
      name: NITPICK_SERVER_CHECK_NAME,
      conclusion: "in_progress",
      title: "Waiting on CI",
      summary: "Other CI checks are still running. Nitpick will complete this check when CI finishes.",
      enforcedConclusion: enforced.conclusion,
    };
  }
  return {
    name: NITPICK_SERVER_CHECK_NAME,
    conclusion: enforced.conclusion,
    title: enforced.title,
    summary: enforced.summary,
    enforcedConclusion: enforced.conclusion,
  };
}
