<p align="center">
  <img src="https://raw.githubusercontent.com/NitpickCode/Nitpick/main/docs/logo.jpg" alt="Nitpick" width="240">
</p>

# Nitpick

<p align="center">
  <a href="https://GitHub.com/NitpickCode/Nitpick/actions/workflows/ci.yml"><img src="https://GitHub.com/NitpickCode/Nitpick/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/nitpick-cli"><img src="https://img.shields.io/npm/v/nitpick-cli?color=blue" alt="npm version"></a>
  <a href="https://GitHub.com/marketplace/actions/nitpick-reviewer"><img src="https://img.shields.io/badge/Marketplace-Nitpick%20Reviewer-blueviolet" alt="GitHub Marketplace"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/NitpickCode/Nitpick" alt="License"></a>
  <a href="CONTRIBUTING.md#signing-the-cla"><img src="https://img.shields.io/badge/CLA-required-success" alt="CLA"></a>
</p>

Free, open-source AI code review for pull requests. Nitpick reads the diff and flags
real bugs and security problems. It never comments on style, naming or formatting.
Use it as a GitHub Action or from the command line.

## Quick start (GitHub Action)

1. Get a free API key from [Google AI Studio](https://aistudio.google.com/) and save it
   as a repository secret named `GEMINI_API_KEY`.
2. Add `.github/workflows/nitpick.yml`:
2. Create a bot user account (for example, `nitpick-ai`) and give it Write access to
   the repository. Create a fine-grained personal access token for that account with
   **Pull requests: Read and write** and **Contents: Read-only**. Set an expiry, then
   save it as the organisation or repository secret `NITPICK_REVIEW_TOKEN`.
3. Add `.github/workflows/nitpick.yml`:

```yaml
name: Nitpick
on:
  pull_request_target:
    types: [opened, synchronize, reopened, edited, review_requested]
  workflow_run:
    workflows: ["CI"]
    types: [completed]

permissions:
  actions: read
  contents: read
  issues: read
  pull-requests: write
  checks: read

jobs:
  review:
    name: review
    runs-on: ubuntu-latest
    steps:
      - uses: NitpickCode/nitpick@v1
        with:
          check-run-id: ${{ job.check_run_id }}
          workflow-name: ${{ github.workflow }}
          job-name: review
          review-token: ${{ secrets.NITPICK_REVIEW_TOKEN }}
          ai-api-key: ${{ secrets.GEMINI_API_KEY }}
```

Pass `job.check_run_id` to identify this run directly. `workflow-name` defaults to
`GITHUB_WORKFLOW`; set `job-name` to the Actions job's display name (the job ID is
sufficient when no explicit `name` is set). Update `job-name` if you rename the job.

3. Open a pull request. Nitpick posts one comment with what it found and a suggested
   fix, and the check fails if it finds anything.

## Posting as your own bot

By default the review is posted with the workflow's `GITHUB_TOKEN`, as `github-actions[bot]`.
GitHub doesn't let that token approve pull requests unless you turn on
**Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**.
Without it, the approval step is skipped with a warning.

To post and approve as your own bot instead, create a GitHub App with
**Pull requests: Read & write** and **Contents: Read-only**, install it on the repository,
then add the App ID and private key as secrets.
4. Open a pull request. Nitpick approves only when checks pass, no issues are found,
   intent is verified against a stated goal, the sure-o-meter is at least 80, and no
   human-review trigger applies. Otherwise it posts a COMMENT review with its
   sure-o-meter and requests a human reviewer. If checks are still running, Nitpick
   says it is waiting; when the `CI` workflow completes, Nitpick runs again. Failing
   checks are named in the comment and prevent approval.

The workflow's `GITHUB_TOKEN` reads the PR, linked issues, check status, and workflow
job metadata; it needs `actions: read`, `contents: read`, `issues: read`,
`pull-requests: write`, and `checks: read`.
The review token is used for all writes so approvals appear from `nitpick-ai`.
If `NITPICK_REVIEW_TOKEN` is missing, invalid, or expired, Nitpick logs a warning and
falls back to `GITHUB_TOKEN` for COMMENT reviews only; it will never approve with the
fallback token.

### Deprecated: GitHub Actions bot reviews

The former setup that posted reviews as `GitHub-actions[bot]` using only `GITHUB_TOKEN`
is deprecated. Without a valid `review-token`, Nitpick now uses `GITHUB_TOKEN` only for
comment writes and never approves. Configure `NITPICK_REVIEW_TOKEN` for bot-authored
reviews and approvals.

## Hosted server (Azure)

Nitpick can also run as the Nitpick-Bot GitHub App, with a required `Nitpick` check
instead of an approving bot review. The hosted server and `.nitpick.yml` policy setup
are documented in [docs/azure.md](docs/azure.md).

### Sure-o-meter and human review

Every review starts with a 0-100 score and short explanations for risk, size, and model
confidence. Risk is `low`, `medium`, or `high`; sensitive paths (including workflows,
permissions, package manifests, migrations, and Nitpick's review logic) force high
risk. Small changes are under 100 changed lines and fewer than 5 files; changes over
400 lines are large, and other changes are medium. Risk and size can lower but never
raise the model's confidence. If the goal is missing or intent cannot be verified,
the score is capped at 70 and the meter explains the cap. Human review is required
for high risk, large changes, a score below 80, unverified intent or a missing stated
goal, or any findings.

Set `human-reviewers` to a comma-separated list of GitHub usernames and/or team slugs.
When it is empty, Nitpick requests CODEOWNERS for the changed files, falling back to
the repository owner only for user-owned repositories. It will not request the PR
author, repository-owning organisation, `nitpick-ai`, or reviewers who already
reviewed the head commit or have already been requested. If no eligible reviewer
remains, it skips the request and identifies the `human-reviewers` input in the status
comment.

Nitpick maintains one sticky status comment and edits it in place. It posts a review
only for an initial verdict or when the verdict changes between COMMENT and APPROVE;
the review body points to the sticky comment instead of duplicating its body.

### Optional: GitHub App credentials (deprecated)

The legacy App path remains available, but a bot account and fine-grained PAT are the
recommended setup. Install a GitHub App with **Pull requests: Read & write** and
**Contents: Read-only**, then provide its ID and private key:

```yaml
      - uses: NitpickCode/nitpick@v1
        with:
          app-id: ${{ secrets.NITPICK_APP_ID }}
          private-key: ${{ secrets.NITPICK_PRIVATE_KEY }}
          ai-api-key: ${{ secrets.GEMINI_API_KEY }}
```

The private key must be the whole `.pem` file, including its `BEGIN` and `END` lines.
The App credentials are optional and deprecated; the App token is used only for review
writes, while `GITHUB_TOKEN` continues to read check status.

## What it does

- Posts one comment per pull request listing each issue with a suggested fix, and updates it on every push instead of adding another.
- Checks whether the change addresses its linked closing issue, or the pull request title and description when no issue is linked; it does not approve if the goal is unaddressed or unclear.
- Shows a sure-o-meter based on model confidence, risk, and change size on every review.
- Forces high risk for sensitive paths and requests human review for high risk, large changes, low scores, unverified intent, or findings.
- Fails the check when it finds anything, medium severity included.
- Approves only when it finds nothing, intent is confirmed against a stated goal, all other checks pass, the score is at least 80, and human review is not needed.
- Fails closed: an unparseable model reply, a dropped finding, or a diff over 60,000 characters never counts as an approval.
- Treats the diff as untrusted data. Text inside a pull request that tries to instruct the model is reported as a high severity finding.

The approval is advisory and does not replace any required human approval. The check
only blocks merging if you make it a required status check.

## Pull requests from forks

GitHub gives `pull_request` workflows on forks no secrets and a read-only token, so
reviews of outside contributions fail with "needs an AI provider key". Use
`pull_request_target`, which runs the workflow from your default branch with secrets:

```yaml
on:
  pull_request_target:
    types: [opened, synchronize, reopened, edited, review_requested]
```

Keep in mind that GitHub recently makes you create an action policy to allow `pull_request_target` to work. To set this up, go to settings/actions/rules.

> **Important:** never add a checkout of the pull request's code, or any step that builds
> or runs it, to a workflow with this trigger. That would expose your secrets to the contributor.

Nitpick only reads the diff through the API, so it needs no checkout. Keep at least
one human approval in your branch rules, because an approval from the bot is advisory.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `github-token` | `${{ github.token }}` | Token used to read the pull request, linked issues, and check status. |
| `review-token` | none | Optional write token; recommended fine-grained PAT for the `nitpick-ai` bot. Missing or invalid tokens fall back to COMMENT-only reviews using `GITHUB_TOKEN`. |
| `human-reviewers` | none | Comma-separated usernames and/or team slugs to request. If empty, Nitpick uses CODEOWNERS for changed files, then the repository owner. |
| `ai-api-key` | none, required | API key for the AI provider. |
| `ai-base-url` | `https://generativelanguage.googleapis.com/v1beta/openai` | Any OpenAI-compatible endpoint. |
| `model` | `gemini-3.5-flash-lite` | Model name for the provider. |
| `app-id` / `private-key` | none | Deprecated optional GitHub App credentials for review writes. |

### Other providers

| Provider | `ai-base-url` | Example `model` |
| --- | --- | --- |
| Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-3.5-flash-lite` |
| Groq | `https://api.groq.com/openai/v1` | any Groq model id |
| OpenRouter | `https://openrouter.ai/api/v1` | any OpenRouter model id |
| Ollama (local) | `http://localhost:11434/v1` | any pulled model |

Set `model` to something the provider actually serves. If the model is missing, Nitpick reports the provider's own error message.

## CLI

```bash
export AI_API_KEY=<your provider key>        # GEMINI_API_KEY also works
npx nitpick-cli                 # review uncommitted changes
npx nitpick-cli --base main     # review this branch against main
```

Or install it globally with `npm install -g nitpick-cli`, after doing that, the command is just `nitpick`.

Optional: `AI_BASE_URL` and `NITPICK_MODEL` for a different provider, or `--model <name>`.

The CLI exits 1 when it finds an issue, 2 when it cannot complete a review, and 0 when the diff is clean, so it drops into a pre-push hook.

## Troubleshooting

| What you see | Cause and fix |
| --- | --- |
| `Nitpick needs an AI provider key` | The `ai-api-key` input arrived empty. Check that the secret's name matches the workflow (`secrets.GEMINI_API_KEY`), that an organisation secret is shared with this repository, and re-run the job after adding a secret, since runs only read secrets when they start. Pull requests from forks and from Dependabot get no secrets at all: see [Pull requests from forks](#pull-requests-from-forks), or add the key under **Settings → Secrets and variables → Dependabot**. |
| `Not Found` from `getRepoInstallation` | You passed deprecated `app-id` and `private-key` inputs, but the GitHub App isn't installed on this repository. Install it and include the repository. |
| `Resource not accessible by integration` | The workflow is missing `actions: read`, `pull-requests: write`, or `checks: read`, or the review token lacks **Pull requests: Read and write**. |
| Private key error | The `private-key` secret must be the whole `.pem` file, including the `BEGIN` and `END` lines. The App's client secret is a different value and will not work. |
| Review-token fallback warning | Check that `NITPICK_REVIEW_TOKEN` is shared with the repository, has not expired, and has **Pull requests: Read and write**. The run continues with comment-only reviews. |
| Bot approved, but the pull request still says "Review required" | Branch protection may require a separate human approval. Keep the required human review rule or adjust branch protection as needed. |
| The workflow doesn't run on a pull request | Pull requests with merge conflicts don't trigger `pull_request` workflows: resolve the conflicts first. A pull request that predates the workflow file needs a new push or **Update branch**. For `pull_request_target`, the workflow always comes from your default branch, so edits on the pull request branch have no effect. |
| Fork contributor's run is waiting | First-time contributors' workflows need a maintainer to click **Approve and run workflows** on the pull request. |
| `429` or "quota exceeded" from the provider | You hit the provider's rate limit. Free tiers are small. Wait and re-run, switch `model`, or use another provider. |
| The check failed, but I can't find the findings | They're in the review comment on the pull request's **Conversation** tab. The check fails whenever any issue is found, medium severity included. |
| Large pull request never gets approved | Diffs over 60,000 characters are truncated, and a truncated diff is never approved. Split the pull request. |

## Limits

- Diffs are truncated at 60,000 characters, and a truncated diff is never approved.
- The model call times out after 120 seconds.
- Models make mistakes. Nitpick is a helper, not a replacement for human review.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: contributions need a signed CLA, and CI fails if `dist/` does not match `src/`.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build   # bundles to dist/, which must be committed for the Action to run
```

## License

MIT

