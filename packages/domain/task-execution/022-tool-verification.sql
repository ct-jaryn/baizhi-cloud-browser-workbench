CREATE TABLE IF NOT EXISTS cloud_task_tool_verifications (
  task_id uuid NOT NULL,
  call_id text NOT NULL,
  actor_id text NOT NULL,
  request_id text NOT NULL,
  expected_revision integer NOT NULL CHECK (expected_revision >= 0),
  action text NOT NULL CHECK (action IN ('continue_read_only','close')),
  outcome text NOT NULL CHECK (outcome IN ('applied','not_applied','unresolved')),
  note text CHECK (length(note) BETWEEN 1 AND 500),
  session_id text CHECK (session_id ~ '^[A-Za-z0-9_-]{1,160}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (task_id,call_id),
  UNIQUE (task_id,actor_id,request_id),
  FOREIGN KEY (task_id,call_id) REFERENCES cloud_task_tool_deliveries(task_id,call_id) ON DELETE CASCADE,
  CHECK (outcome='unresolved' OR note IS NOT NULL),
  CHECK ((action='continue_read_only') = (session_id IS NOT NULL)),
  CHECK (action='close' OR outcome <> 'unresolved')
);
