# Standalone reviewer

See [Cloudflare and standalone reviewer deployment](cloudflare-deployment.md)
for the complete environment-variable inventory, local validation, deployment
order, readiness checks, monitoring, and rollback procedure.

The standalone Node.js reviewer receives Cloudflare queue-worker requests at
`POST /review` and uses the Cloudflare state API for authoritative jobs,
generation checks, installation status, and rate-limit reservations. Build and
start it with `npm run build:reviewer` and `npm run start:reviewer`.

Configure `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `AI_API_KEY`,
`REVIEWER_SHARED_SECRET`, `REVIEWER_STATE_URL`, and `REVIEWER_STATE_SECRET`.
The shared secret authenticates Cloudflare's `/review` request; the separate
state secret authenticates requests from the reviewer to Cloudflare. The
reviewer URL settings must use HTTPS except for localhost testing. Azure Storage
settings are not used by this process.

The standalone reviewer defaults to dry-run. GitHub publication stays disabled
unless `REVIEWER_LIVE_EXECUTION=true`; `DRY_RUN=true` always keeps it disabled.
Keep live execution off until production safeguards, credentials, installation
restrictions, and monitoring have been reviewed. `DISABLED=true`,
`ALLOWED_INSTALLATION_IDS`, and `DENIED_INSTALLATION_IDS` retain their existing
kill-switch and installation-filter behavior.

The server-side processing deadline is three minutes, shorter than Cloudflare's
four-minute reviewer request timeout. Processing receives cooperative
cancellation when that deadline expires or the client disconnects.

Run one reviewer instance only. Duplicate suppression is process-local, and
there is no distributed execution lock. Rate-limit reservations are idempotent
per durable job, but GitHub publication is not exactly-once: a process or
network failure can occur after a check, comment, or reviewer request was
published and before the durable job is completed. A retry may therefore
publish again.
