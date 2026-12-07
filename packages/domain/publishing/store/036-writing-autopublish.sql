ALTER TABLE publishing_writing_plans
  ADD COLUMN IF NOT EXISTS next_publish_at timestamptz;

ALTER TABLE publishing_writing_runs
  ADD COLUMN IF NOT EXISTS draft_revision integer,
  ADD COLUMN IF NOT EXISTS publication_task_id uuid REFERENCES cloud_tasks(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS publication_submission_id uuid REFERENCES publishing_submissions(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS publication_day date,
  ADD COLUMN IF NOT EXISTS publish_error text;

ALTER TABLE publishing_writing_runs DROP CONSTRAINT IF EXISTS publishing_writing_runs_publication_check;
ALTER TABLE publishing_writing_runs ADD CONSTRAINT publishing_writing_runs_publication_check CHECK (
  (draft_revision IS NULL OR (draft_revision > 0 AND draft_id IS NOT NULL))
  AND (
    num_nonnulls(publication_task_id, publication_submission_id, publication_day) = 0
    OR (
      num_nonnulls(publication_task_id, publication_submission_id, publication_day) = 3
      AND draft_revision IS NOT NULL
      AND publication_task_id <> task_id
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS publishing_writing_runs_publication_task
  ON publishing_writing_runs(publication_task_id) WHERE publication_task_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS publishing_writing_runs_publication_submission
  ON publishing_writing_runs(publication_submission_id) WHERE publication_submission_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS publishing_writing_runs_publication_day
  ON publishing_writing_runs(plan_id, publication_day) WHERE publication_day IS NOT NULL;
