CREATE TABLE IF NOT EXISTS cloud_task_execution (
  task_id uuid PRIMARY KEY REFERENCES cloud_tasks(id) ON DELETE CASCADE,
  phase text NOT NULL DEFAULT 'active' CHECK (phase IN ('active','pausing','paused','resuming','verification_required')),
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  reason text CHECK (reason IN ('user','unconfirmed_tool')),
  checkpoint_ciphertext bytea CHECK (octet_length(checkpoint_ciphertext) BETWEEN 29 AND 1048605),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((phase = 'active' AND reason IS NULL) OR
    (phase IN ('pausing','paused','resuming') AND reason IS NOT NULL AND reason = 'user') OR
    (phase = 'verification_required' AND reason IS NOT NULL AND reason = 'unconfirmed_tool'))
);

CREATE TABLE IF NOT EXISTS cloud_task_control_requests (
  task_id uuid NOT NULL REFERENCES cloud_task_execution(task_id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  request_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('pause','resume')),
  expected_revision integer NOT NULL CHECK (expected_revision >= 0),
  receipt jsonb NOT NULL,
  PRIMARY KEY (task_id, actor_id, request_id)
);

CREATE TABLE IF NOT EXISTS cloud_task_tool_deliveries (
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  task_id uuid NOT NULL REFERENCES cloud_task_execution(task_id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES cloud_jobs(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  tool text NOT NULL,
  mutating boolean NOT NULL,
  fence integer NOT NULL CHECK (fence > 0),
  status text NOT NULL DEFAULT 'begun' CHECK (status IN ('begun','recorded','replan','uncertain')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (task_id, call_id),
  CHECK (status <> 'replan' OR NOT mutating),
  CHECK (status <> 'uncertain' OR mutating)
);
CREATE UNIQUE INDEX IF NOT EXISTS cloud_task_single_pending_delivery ON cloud_task_tool_deliveries(task_id) WHERE status = 'begun';
CREATE INDEX IF NOT EXISTS cloud_task_delivery_tail ON cloud_task_tool_deliveries(task_id, seq DESC);
