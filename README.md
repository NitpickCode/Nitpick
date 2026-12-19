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
2. Add `.GitHub/workflows/nitpick.yml`:

```yaml
name: Nitpick
on:
  pull_request_target:
    types: [opened, synchronize, reopened]
  workflow_run:
    workflows: ["CI"]
    types: [completed]

permissions:
  contents: read
  issues: read
  pull-requests: write
  checks: read

jobs:
  review:
    name: Nitpick
    runs-on: ubuntu-latest
    steps:
      - uses: NitpickCode/nitpick@v1
        with:
          ai-api-key: ${{ secrets.GEMINI_API_KEY }}
```

3. Open a pull request. Nitpick posts a review comment unless all checks on the PR's
   head commit have passed, it found no issues, and it confirmed the requested change
   is addressed. It then posts an approval. If checks are still running, Nitpick says
   it is waiting; when the `CI` workflow completes, Nitpick runs again. Failing checks
   are named in the comment and prevent approval.

The workflow needs `checks: read` to inspect check runs. If you use a GitHub App
(`app-id` and `private-key`), grant the App **Checks: Read-only** permission as well
as the permissions listed below.

## Posting as your own bot

By default the review is posted with the workflow's `GitHub_TOKEN`, as `GitHub-actions[bot]`.
GitHub doesn't let that token approve pull requests unless you turn on
**Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**.
Without it, the approval step is skipped with a warning.

To post and approve as your own bot instead, create a GitHub App with
**Pull requests: Read & write**, **Issues: Read & write**, **Checks: Read-only**, and
**Contents: Read-only**,
install it on the repository, then add the App ID and private key as secrets.

```yaml
      - uses: NitpickCode/nitpick@v1
        with:
          app-id: ${{ secrets.NITPICK_APP_ID }}
          private-key: ${{ secrets.NITPICK_PRIVATE_KEY }}
          ai-api-key: ${{ secrets.GEMINI_API_KEY }}
```

The private key must be the whole `.pem` file, including the `-----BEGIN RSA PRIVATE KEY-----` and `-----END RSA PRIVATE KEY-----` lines. The App's client secret is a different value and will not work.

## What it does

- Posts one comment per pull request listing each issue with a suggested fix, and updates it on every push instead of adding another.
- Checks whether the change addresses its linked closing issue, or the pull request title and description when no issue is linked; it does not approve if the goal is unaddressed or unclear.
- Fails the check when it finds anything, medium severity included.
- Approves when it finds nothing, and dismisses its own earlier approval if a later commit introduces a problem.
- Fails closed: an unparseable model reply, a dropped finding, or a diff over 60,000 characters never counts as an approval.
- Treats the diff as untrusted data. Text inside a pull request that tries to instruct the model is reported as a high severity finding.

The approval is advisory: the bot doesn't count as a reviewer with write access. The check
only blocks merging if you make it a required status check.

## Pull requests from forks

GitHub gives `pull_request` workflows on forks no secrets and a read-only token, so
reviews of outside contributions fail with "needs an AI provider key". Use
`pull_request_target`, which runs the workflow from your default branch with secrets:

```yaml
on:
  pull_request_target:
    types: [opened, synchronize, reopened]
```

Keep in mind that GitHub recently makes you create an action policy to allow `pull_request_target` to work. To set this up, go to settings/actions/rules.

> **Important:** never add a checkout of the pull request's code, or any step that builds
> or runs it, to a workflow with this trigger. That would expose your secrets to the contributor.

Nitpick only reads the diff through the API, so it needs no checkout. Keep at least
one human approval in your branch rules, because an approval from the bot is advisory.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `GitHub-token` | `${{ GitHub.token }}` | Token used to read the pull request and linked issues. |
| `ai-api-key` | none, required | API key for the AI provider. |
| `ai-base-url` | `https://generativelanguage.googleapis.com/v1beta/openai` | Any OpenAI-compatible endpoint. |
| `model` | `gemini-3.5-flash-lite` | Model name for the provider. |
| `app-id` / `private-key` | none | Optional GitHub App credentials, so reviews post as your bot. |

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
| `Not Found` from `getRepoInstallation` | You passed `app-id` and `private-key`, but the GitHub App isn't installed on this repository. Install it and include the repository. If the App belongs to another account, it must be set to public first. |
| `Resource not accessible by integration` | The workflow is missing `pull-requests: write` under `permissions:`, or your GitHub App lacks **Pull requests: Read & write** and **Issues: Read & write**. After changing App permissions, accept the update on the installation. |
| Private key error | The `private-key` secret must be the whole `.pem` file, including the `BEGIN` and `END` lines. The App's client secret is a different value and will not work. |
| "Could not post approval" warning | Enable **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**, or use a GitHub App. |
| Bot approved, but the pull request still says "Review required" | Working as intended. The bot's approval is advisory and doesn't count as a reviewer with write access. Use a human review, or make the Nitpick check required. |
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
npm run build   # bundles to dist/, which must be committed for the Action to run
```

## License

MIT
