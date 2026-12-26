CREATE TABLE IF NOT EXISTS webhook_deliveries (
    delivery_hash TEXT PRIMARY KEY,
    received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS review_generations (
    repository_hash TEXT NOT NULL,
    pull_number INTEGER NOT NULL,
    generation INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (repository_hash, pull_number)
);

CREATE TABLE IF NOT EXISTS installation_status (
    installation_id INTEGER PRIMARY KEY,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
);

CREATE TABLE IF NOT EXISTS rate_limit_counters (
    scope TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    day TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
    PRIMARY KEY (scope, scope_key, day)
);

CREATE TABLE IF NOT EXISTS review_cooldowns (
    repository_hash TEXT NOT NULL,
    pull_number INTEGER NOT NULL,
    last_review_at INTEGER NOT NULL,
    PRIMARY KEY (repository_hash, pull_number)
);

CREATE INDEX IF NOT EXISTS idx_deliveries_received
    ON webhook_deliveries(received_at);

CREATE INDEX IF NOT EXISTS idx_rate_limit_day
    ON rate_limit_counters(day);
