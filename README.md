# Nitpick 

A free, open-source AI code reviewer for pull requests. It looks for real bugs and security problems and ignores style, so there are no nitpicks about naming or formatting.

Nitpick works two ways:

- **GitHub Action:** reviews every PR, posts one comment, fails the check if it finds anything, and approves the PR when the coast is clear.
- **CLI:** review your changes locally before you push.

## GitHub Action

Add `.github/workflows/nitpick.yml`:

```yaml
name: Nitpick
on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write
  models: read

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: fiyinekisola/nitpick@main
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

By default it uses [GitHub Models](https://github.com/marketplace/models) with the built-in `GITHUB_TOKEN`, so there is nothing to sign up for.

### What it does

- Posts a single PR comment listing each issue with a suggested fix, and updates it on every push.
- Fails the check if it finds any issue, medium severity included.
- Submits an **Approve** review when it finds nothing, and dismisses its own earlier approval if a later commit introduces problems.

For approvals with `GITHUB_TOKEN`, enable **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**.

### Inputs

| Input | Default | Description |
| --- | --- | --- |
| `github-token` | `${{ github.token }}` | Token for reading the PR and posting. Also the default AI key. |
| `ai-base-url` | `https://models.github.ai/inference` | Any OpenAI-compatible endpoint. |
| `ai-api-key` | `github-token` | API key for the provider. |
| `model` | `openai/gpt-4.1` | Model name for the provider. |
| `app-id` / `private-key` | none | Optional GitHub App credentials, so reviews post as a bot. |

### Other providers

| Provider | `ai-base-url` |
| --- | --- |
| Gemini | `https://generativelanguage.googleapis.com/v1beta/openai/` |
| Groq | `https://api.groq.com/openai/v1` |
| OpenRouter | `https://openrouter.ai/api/v1` |
| Ollama (local) | `http://localhost:11434/v1` |

Set `model` to a model that provider offers.

## CLI

```bash
export GITHUB_TOKEN=<token with GitHub Models access>   # or AI_API_KEY + AI_BASE_URL
npx nitpick                 # review uncommitted changes
npx nitpick --base main     # review this branch against main
```

The CLI exits with code 1 if it finds any issue, so you can use it in a pre-push hook.

## Limits

- Diffs are truncated at 60,000 characters.
- Models make mistakes. Nitpick is a helper, not a replacement for human review.

## Development

```bash
npm install
npm run typecheck
npm run build   # bundles to dist/, which must be committed for the Action to run
```

## License

MIT
=======
Free, open-source AI code reviewer that catches real bugs and security leaks—with zero nitpicks.
