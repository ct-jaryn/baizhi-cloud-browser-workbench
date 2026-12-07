CREATE TABLE IF NOT EXISTS cloud_external_task_attempts (
  root_task_id uuid NOT NULL REFERENCES cloud_tasks(id) ON DELETE RESTRICT,
  task_id uuid NOT NULL UNIQUE REFERENCES cloud_tasks(id) ON DELETE RESTRICT,
  attempt integer NOT NULL CHECK (attempt BETWEEN 2 AND 100),
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  reviewed_previous_outcome boolean NOT NULL,
  PRIMARY KEY (root_task_id, attempt),
  UNIQUE (root_task_id, request_id),
  CHECK (root_task_id <> task_id)
);
