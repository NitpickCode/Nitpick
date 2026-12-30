CREATE TABLE IF NOT EXISTS rate_limit_reservations (
    reservation_id TEXT PRIMARY KEY,
    installation_id INTEGER NOT NULL,
    repository_hash TEXT NOT NULL,
    pull_number INTEGER NOT NULL,
    day TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    installation_cap INTEGER NOT NULL CHECK (installation_cap >= 0),
    repository_cap INTEGER NOT NULL CHECK (repository_cap >= 0),
    cooldown_ms INTEGER NOT NULL CHECK (cooldown_ms >= 0),
    bypass_cooldown INTEGER NOT NULL CHECK (bypass_cooldown IN (0, 1))
);

CREATE TRIGGER IF NOT EXISTS enforce_review_limits
BEFORE INSERT ON rate_limit_reservations
BEGIN
    SELECT CASE WHEN NEW.bypass_cooldown = 0 AND EXISTS (
        SELECT 1 FROM review_cooldowns
        WHERE repository_hash = NEW.repository_hash
          AND pull_number = NEW.pull_number
          AND NEW.requested_at - last_review_at < NEW.cooldown_ms
    ) THEN RAISE(ABORT, 'pr_cooldown') END;

    SELECT CASE WHEN COALESCE((
        SELECT count FROM rate_limit_counters
        WHERE scope = 'installation'
          AND scope_key = CAST(NEW.installation_id AS TEXT)
          AND day = NEW.day
    ), 0) >= NEW.installation_cap
    THEN RAISE(ABORT, 'installation_cap') END;

    SELECT CASE WHEN COALESCE((
        SELECT count FROM rate_limit_counters
        WHERE scope = 'repository'
          AND scope_key = NEW.repository_hash
          AND day = NEW.day
    ), 0) >= NEW.repository_cap
    THEN RAISE(ABORT, 'repository_cap') END;

    INSERT INTO rate_limit_counters
        (scope, scope_key, day, count)
    VALUES
        ('installation', CAST(NEW.installation_id AS TEXT), NEW.day, 1),
        ('repository', NEW.repository_hash, NEW.day, 1)
    ON CONFLICT(scope, scope_key, day)
    DO UPDATE SET count = count + 1;

    INSERT INTO review_cooldowns
        (repository_hash, pull_number, last_review_at)
    SELECT NEW.repository_hash, NEW.pull_number, NEW.requested_at
    WHERE NEW.bypass_cooldown = 0
    ON CONFLICT(repository_hash, pull_number)
    DO UPDATE SET last_review_at = excluded.last_review_at;
END;
