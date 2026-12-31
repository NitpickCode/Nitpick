# Hosted Nitpick server on Azure

The hosted server runs Nitpick as the Nitpick-Bot GitHub App and gates merging with a
check run named **Nitpick**. It never submits an `APPROVE` review and never checks out
or runs pull-request code. The Azure files in this repository are scaffolding only;
they do not deploy resources or create/register a GitHub App.

## GitHub App setup

Configure the App with these repository permissions:

| Permission | Access |
| --- | --- |
| Actions | Read-only |
| Pull requests | Read and write |
| Checks | Read and write |
| Contents | Read-only |
| Issues | Read-only |
| Metadata | Read-only |

Subscribe to these webhook events:

- `pull_request`: opened, synchronize, reopened, edited, ready_for_review, review_requested
- `pull_request_review`: submitted, dismissed
- `issue_comment`: created
- `check_suite`: completed
- `installation`: created, deleted

Set the webhook URL to `https://<function-app-host>/api/webhook` and configure a
webhook secret. The App ID, webhook secret, and generated private key are server
configuration; repository users do not need to create bot accounts, tokens, or secrets.
Generate a private key from the GitHub App's **Private keys** settings and store it as
the `GITHUB_APP_PRIVATE_KEY` Key Vault secret. Store `GITHUB_WEBHOOK_SECRET` and
`AI_API_KEY` as Key Vault secrets too. The infrastructure template grants the Function
App managed identity access to read those secrets.

The App must be installed on repositories it reviews. For local development, create a
test App and install it on a test repository rather than using a production installation.

When the hosted reviewer also needs to recognize the GitHub Action's check, configure
`NITPICK_WORKFLOW_NAME` and `NITPICK_JOB_NAME` to the workflow and job display names.
They default to `Nitpick` and `review`. If the metadata is unavailable or does not
match, the check remains an external CI check.

## Branch protection

The **Nitpick** check must have run at least once in the repository before GitHub shows
it as a selectable required status check in branch protection. Select the check named
exactly `Nitpick`.

In `enforce` mode the check blocks on findings, invalid or unavailable policy, pending
CI, or missing required human approvals. Repository owners who want Nitpick's check to
be the review gate may set required human reviews to zero in branch protection, but
should do so only with an `enforce` policy and an explicitly enabled low-risk override.
The example override is disabled by default; sensitive paths, findings, large changes,
and other forced-review conditions still require a human approval.

## Policy file

Nitpick reads `.nitpick.yml` only from the repository's default branch. The file is
validated as version 1. A missing file uses the default observe-mode policy. An invalid
file or an unreadable default-branch policy is a failure requiring human review in
enforce mode; observe mode remains successful but reports the enforced failure and its
reason in the check summary.

```yaml
version: 1
mode: observe        # observe | enforce
human-reviewers: [fiyinekisola]
sensitive-paths: [".github/workflows/**", "action.yml", "package.json", "**/auth/**"]
size: { small: 100, medium: 400 }     # lines changed
score-threshold: 80
rules:
  - paths: ["**"]
    seats: 1                          # human approvals required
  - paths: ["docs/**", "**/*.md"]
    seats: 1
    override:                         # off by default
      enabled: false
      min-score: 90                   # risk low, size small, no findings, CI green
```

Rules matching changed files use the highest `seats` value. Sensitive paths, large
changes, findings, an unverified stated goal, or PR text addressed to the reviewer
force at least one human approval and cannot be bypassed by an override. The
`author-counts` policy key defaults to `false`; set it to `true` only if a PR author's
own qualifying approval should count. The server requests only individual GitHub users
listed in `human-reviewers` who have write access; it does not request the PR author or
an organization.

Observe mode always reports a successful check and describes what enforce mode would
decide. Enforce mode applies the policy and produces `success`, `action_required`, or
`failure`; while other CI checks are running, Nitpick remains `in_progress`.

## Local development

Install Node.js 20, npm dependencies, Azure Functions Core Tools v4, and the Azure
Storage emulator/Azurite. Copy `server/local.settings.json.example` to
`server/local.settings.json`, then enter credentials for a test GitHub App and AI
provider. The real local settings file is gitignored. Keep `DRY_RUN=true` while testing;
it runs the review but does not publish checks, comments, or reviewer requests.

Run the Functions host from the repository root:

```sh
npm ci
npm run build:server
npm run start:server
```

Create a channel at [smee.io](https://smee.io/), set the GitHub App webhook URL to the
channel URL, and run the smee client in a second terminal:

```sh
npx smee-client --url https://smee.io/<your-channel> --target http://localhost:7071/api/webhook
```

The local Functions endpoint is `http://localhost:7071/api/webhook`. A valid webhook
signature is still required. Use a test repository and verify the host logs contain only
event identifiers, outcomes, and timings—not PR contents, diffs, comments, secrets, or
tokens.

## Configuration and privacy

Required settings are `GITHUB_APP_ID`, `GITHUB_WEBHOOK_SECRET`,
`GITHUB_APP_PRIVATE_KEY`, `AI_API_KEY`, and either `AzureWebJobsStorage` or
`AZURE_STORAGE_ACCOUNT_NAME`. Optional settings include `AI_BASE_URL`, `MODEL`,
`FALLBACK_MODEL`, `FALLBACK_BASE_URL`, `FALLBACK_API_KEY`, `DISABLED`,
`ALLOWED_INSTALLATION_IDS`, `DENIED_INSTALLATION_IDS`, `DRY_RUN`,
`MAX_WEBHOOK_BODY_BYTES`, `MAX_DIFF_CHARS`, `INSTALLATION_DAILY_REVIEW_CAP`,
`REPOSITORY_DAILY_REVIEW_CAP`, and `PR_COOLDOWN_MINUTES`. The Function App obtains
GitHub and AI credentials through Key Vault references; storage access uses its
system-assigned managed identity.

Pull-request diffs and author-provided PR text, linked issue text, and commit messages
are sent to the configured AI provider for review. Check the provider's data handling,
retention, and free-tier terms before enabling the service for private repositories.
Large diffs are truncated before the model call, and the result says when truncation
occurred. Draft pull requests and empty diffs are skipped.
