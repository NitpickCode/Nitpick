ALTER TABLE webhook_deliveries
ADD COLUMN schedule_token TEXT;

CREATE TABLE review_jobs (
    job_id TEXT PRIMARY KEY,
    delivery_hash TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    created_at INTEGER NOT NULL,
    dispatched_at INTEGER,
    completed_at INTEGER,
    lease_token TEXT,
    lease_until INTEGER
);

CREATE INDEX idx_review_jobs_pending
    ON review_jobs(created_at)
    WHERE dispatched_at IS NULL
      AND completed_at IS NULL;