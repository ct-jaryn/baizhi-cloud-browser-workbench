CREATE TABLE IF NOT EXISTS cloud_external_write_reviews (
  task_id uuid NOT NULL REFERENCES cloud_tasks(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES cloud_jobs(id) ON DELETE CASCADE,
  read_job_id uuid NOT NULL REFERENCES cloud_jobs(id) ON DELETE CASCADE,
  outcome text NOT NULL CHECK (outcome IN ('applied','not_applied')),
  verified_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (task_id,job_id),
  CHECK (job_id<>read_job_id)
);

CREATE INDEX IF NOT EXISTS cloud_jobs_external_write_review ON cloud_jobs (task_id,seq)
  WHERE kind='tool' AND status IN ('done','failed') AND (result ? 'code' OR result #> '{effect,uncertain}' = 'true'::jsonb);
