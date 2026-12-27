ALTER TABLE review_jobs
ADD COLUMN processing_lease_token TEXT;

ALTER TABLE review_jobs
ADD COLUMN processing_lease_until INTEGER;
