ALTER TABLE cloud_jobs
  ADD COLUMN IF NOT EXISTS model_retry_count integer NOT NULL DEFAULT 0 CHECK (model_retry_count BETWEEN 0 AND 2),
  ADD COLUMN IF NOT EXISTS model_retry_at timestamptz;
