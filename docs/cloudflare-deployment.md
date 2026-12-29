# Cloudflare and standalone reviewer deployment

This deployment uses a Cloudflare Worker, D1, a Cloudflare Queue, and the
standalone Node.js reviewer. Azure Functions remains a separate supported
deployment; the Cloudflare path does not require Azure Storage settings.

The Worker consumes one queue message at a time (`max_batch_size: 1`,
`max_concurrency: 1`) and allows five queue retries. The durable D1 job record
remains authoritative. Run one standalone reviewer instance: duplicate
suppression is process-local, and GitHub publication is not exactly-once.

## Configuration inventory

Set Worker variables and secrets in the Cloudflare environment. Set reviewer
variables and secrets in the standalone service environment. The two
`REVIEWER_*_SECRET` values must match on both sides; do not put secret values in
Wrangler configuration, source control, logs, or deployment notes.

| Component | Name | Required | Purpose |
| --- | --- | --- | --- |
| Worker | `GITHUB_APP_ID` | Yes | GitHub App identity for webhook validation and job creation. |
| Worker | `GITHUB_WEBHOOK_SECRET` (secret) | Yes | Validates GitHub webhook signatures. |
| Worker | `REVIEWER_URL` | Yes | HTTPS base URL for the standalone reviewer. HTTP is accepted only for localhost development. |
| Worker | `REVIEWER_SHARED_SECRET` (secret) | Yes | Bearer authentication for `POST /review`; must match the reviewer. |
| Worker | `REVIEWER_STATE_SECRET` (secret) | Yes | Authenticates internal state API calls; must match the reviewer. |
| Worker | `DISABLED` | No | `true` ignores incoming webhooks and pauses queue processing and scheduled recovery. Leave unset or set to `false` to process. |
| Worker | `ALLOWED_INSTALLATION_IDS` | No | Comma-separated GitHub installation allowlist. |
| Worker | `DENIED_INSTALLATION_IDS` | No | Comma-separated GitHub installation denylist. |
| Worker | `MAX_WEBHOOK_BODY_BYTES` | No | Webhook body limit; default is 1,000,000 bytes. |
| Worker | `INSTALLATION_DAILY_REVIEW_CAP` | No | Per-installation daily review cap; default is 100. |
| Worker | `REPOSITORY_DAILY_REVIEW_CAP` | No | Per-repository daily review cap; default is 30. |
| Worker | `PR_COOLDOWN_MINUTES` | No | Pull-request cooldown; default is 15 minutes. |
| Worker | `DB` binding | Yes | D1 database binding configured in `wrangler.jsonc`. |
| Worker | `REVIEW_QUEUE` binding | Yes | Queue producer and consumer binding configured in `wrangler.jsonc`. |
| Reviewer | `GITHUB_APP_ID` | Yes | GitHub App identity. |
| Reviewer | `GITHUB_APP_PRIVATE_KEY` (secret) | Yes | GitHub App private key in PEM format. |
| Reviewer | `AI_API_KEY` (secret) | Yes | API key for the configured AI provider. |
| Reviewer | `REVIEWER_SHARED_SECRET` (secret) | Yes | Must match the Worker secret. |
| Reviewer | `REVIEWER_STATE_URL` | Yes | HTTPS base URL of the deployed Worker state API; localhost HTTP is allowed for local development. |
| Reviewer | `REVIEWER_STATE_SECRET` (secret) | Yes | Must match the Worker state secret. |
| Reviewer | `DRY_RUN` | Initial rollout | Set to `true` for the initial deployment; this prevents GitHub publication. |
| Reviewer | `REVIEWER_LIVE_EXECUTION` | No | Live publication is enabled only when set to `true` and `DRY_RUN` is not `true`. Keep unset until safeguards have been verified. |
| Reviewer | `PORT` | No | HTTP listener port; default is 3000. |
| Reviewer | `DISABLED` | No | Reviewer kill switch. Do not use it as the initial webhook gate; the Worker `DISABLED` setting pauses ingestion and scheduled recovery without completing queued jobs as skipped. |
| Reviewer | `ALLOWED_INSTALLATION_IDS` | No | Comma-separated GitHub installation allowlist. |
| Reviewer | `DENIED_INSTALLATION_IDS` | No | Comma-separated GitHub installation denylist. |
| Reviewer | `AI_BASE_URL`, `MODEL` | No | AI-compatible API base URL and model; repository defaults apply when omitted. |
| Reviewer | `FALLBACK_MODEL`, `FALLBACK_BASE_URL`, `FALLBACK_API_KEY` (secret) | No | Optional fallback AI provider configuration. |
| Reviewer | `MAX_DIFF_CHARS` | No | Maximum diff size passed to the AI provider. |

`INSTALLATION_DAILY_REVIEW_CAP`, `REPOSITORY_DAILY_REVIEW_CAP`, and
`PR_COOLDOWN_MINUTES` are enforced by the Worker state API. Keep these values
configured on the Worker. `GITHUB_WEBHOOK_SECRET` is not needed by the reviewer;
Azure-only storage settings are not needed by either Cloudflare component.

Store secrets using the hosting platform's secret manager. For example, from
the `cloudflare` directory, `npx wrangler secret put REVIEWER_SHARED_SECRET`
and `npx wrangler secret put REVIEWER_STATE_SECRET` prompt for secret values.
Never pass actual values as command-line arguments.

## Local testing

Use test GitHub App credentials and a non-production AI account. Keep reviewer
publication disabled with `DRY_RUN=true`. The reviewer and Worker may use
localhost HTTP during local development; all non-local reviewer URLs require
HTTPS.

From the repository root, install dependencies and run both test suites,
typechecks, and builds:

```sh
npm ci
npm test
npm test --workspace @nitpick/cloudflare
npm run typecheck
npm run typecheck --workspace @nitpick/cloudflare
npm run build:reviewer
npm run build
```

Apply migrations to the local D1 database, then start the Worker and reviewer
using local-only credentials:

```sh
npm run db:migrate:local --workspace @nitpick/cloudflare
npm run build:reviewer
```

In separate terminals, start each service:

```sh
npm run dev --workspace @nitpick/cloudflare
```

```sh
npm run start:reviewer
```

Provide the Worker's values through local Wrangler development variables and
the reviewer's values through the local process environment. Do not reuse
production secrets. Check `GET /health` on both services and `GET /ready` on
the Worker; readiness returns success only when the configured reviewer
`/health` endpoint responds successfully. Exercise webhook delivery and queue
processing with mocked providers or a test installation before enabling a
production webhook.

## Deployment order

1. Provision the D1 database and `nitpick-queue` through the operator's approved
   Cloudflare process. This repository's deployment instructions do not create
   cloud resources.
2. Set Worker bindings, variables, and secrets from the inventory above. Keep
   `DISABLED=true`. Set the standalone reviewer's `DRY_RUN=true` and leave
   `REVIEWER_LIVE_EXECUTION` unset.
3. Apply D1 migrations before deploying code. From the repository root, the
   operator command is
   `npx wrangler d1 migrations apply nitpick-data --remote --config cloudflare/wrangler.jsonc`.
   Confirm that migrations `0001` through `0006` have been applied.
4. Validate the Wrangler configuration locally with
   `npx wrangler deploy --dry-run` from `cloudflare`. Deploy the Worker with
   `DISABLED=true`; do not configure or enable the GitHub webhook yet.
5. Start exactly one standalone reviewer instance, configured with the
   deployed Worker's HTTPS URL and matching shared/state secrets. Keep dry-run
   enabled.
6. Confirm reviewer `GET /health` and Worker `GET /health` return success, then
   confirm Worker `GET /ready` returns `{"status":"ready"}`. This verifies that
   the Worker can reach the reviewer before webhook intake is enabled.
7. Set the Worker `DISABLED=false`, confirm `/ready` again, then configure or
   enable the GitHub webhook. Keep the reviewer in dry-run and inspect behavior
   before considering live publication.
8. Enable live publication only after reviewing GitHub App permissions,
   installation restrictions, AI-provider data handling, dry-run results,
   monitoring, and rollback readiness. To do so, set
   `REVIEWER_LIVE_EXECUTION=true` and ensure `DRY_RUN` is not `true`.

The Worker authenticates and routes actionable webhooks, then persists their
jobs to D1 before checking reviewer readiness. If the reviewer is unavailable,
the Worker returns 202 and leaves the jobs pending; it does not depend on
GitHub redelivery. Scheduled outbox recovery dispatches those jobs when the
reviewer becomes reachable. Queue messages are also deferred before lease
claiming while the reviewer is unavailable or `DISABLED=true`, so that pause
does not consume durable processing attempts.

`DISABLED=true` is an intentional ingress pause: signed webhooks are
acknowledged without creating jobs, and queue/scheduled processing is paused.
Do not leave the GitHub webhook active while using this kill switch if those
events must be retained. Re-enable the Worker only after readiness succeeds.
If a webhook receives 503 because D1 could not durably schedule it, inspect the
delivery and D1 outbox state rather than assuming GitHub will retry it.

## Health, monitoring, and rollback

- `GET /health` is a liveness check on each service. `GET /ready` on the Worker
  is the dependency readiness check; an unavailable reviewer returns 503.
- Monitor the Cloudflare Queue's backlog, retry, and dropped-message indicators
  (and dead-letter queue, if configured); Worker error counts; and sanitized
  reviewer outcomes. Investigate sustained 503 responses, growing queue age,
  repeated retries, and terminal D1 job failures. Never log or export lease
  tokens, secrets, PR payloads, or raw provider/reviewer responses.
- Use D1 job status and attempt/failure metadata for durable-job diagnosis.
  Do not inspect or export stored payload bodies as routine monitoring data.
- For rollback, first disable the GitHub webhook source, then set the Worker
  `DISABLED=true` to pause queue processing and scheduled recovery. Allow
  in-flight work to finish, then stop or roll back the reviewer and Worker
  together. Keep the queue and D1 data intact; do not delete pending jobs.
  Migrations are additive—retain them during code rollback and verify the older
  Worker version remains compatible before reverting any schema.
- Re-enable intake only after `/ready` succeeds and the rollback issue is
  resolved. Keep dry-run enabled until the deployment is verified again.

Azure Functions deployment and validation remain documented separately in
[`azure.md`](azure.md); no Azure configuration is changed by this deployment.
