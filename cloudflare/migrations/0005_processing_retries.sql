ALTER TABLE review_jobs
ADD COLUMN processing_attempts INTEGER NOT NULL DEFAULT 0;

ALTER TABLE review_jobs
ADD COLUMN retry_after INTEGER;

ALTER TABLE review_jobs
ADD COLUMN terminal_failed_at INTEGER;

ALTER TABLE review_jobs
ADD COLUMN failure_code TEXT;

CREATE INDEX idx_review_jobs_processing_recovery
    ON review_jobs(retry_after, processing_lease_until, created_at)
    WHERE completed_at IS NULL
      AND terminal_failed_at IS NULL;
