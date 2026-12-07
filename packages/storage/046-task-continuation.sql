ALTER TABLE cloud_tasks
  ADD COLUMN IF NOT EXISTS continuation_of uuid REFERENCES cloud_tasks(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS cloud_tasks_continuation_parent
  ON cloud_tasks (continuation_of, created_at)
  WHERE continuation_of IS NOT NULL;
