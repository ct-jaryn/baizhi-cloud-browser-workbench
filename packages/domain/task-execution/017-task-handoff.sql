CREATE TABLE IF NOT EXISTS cloud_task_handoff_requests (
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  task_id uuid NOT NULL REFERENCES cloud_task_execution(task_id) ON DELETE CASCADE,
  request_id text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{8,128}$'),
  actor_id text NOT NULL,
  session_id text NOT NULL CHECK (session_id ~ '^[A-Za-z0-9_-]{1,160}$'),
  action text NOT NULL CHECK (action IN ('begin','reissue','cancel','revoke')),
  expected_revision integer NOT NULL CHECK (expected_revision >= 0),
  expected_status text NOT NULL,
  expected_expires_at bigint CHECK (expected_expires_at > 0),
  user_requested boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','applied','rejected','unknown')),
  result_status text,
  result_control_state text,
  result_expires_at bigint CHECK (result_expires_at > 0),
  failure_code text,
  deadline_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (task_id, request_id),
  CHECK ((action = 'begin' AND expected_status IN ('none','completed','cancelled','expired','revoked') AND expected_expires_at IS NULL) OR
    (action IN ('reissue','cancel') AND expected_status = 'waiting') OR (action = 'revoke' AND expected_status = 'in_progress')),
  CHECK (user_requested = (action = 'revoke')),
  CHECK ((status = 'applied') = (result_status IS NOT NULL)),
  CHECK ((status = 'applied') = (result_control_state IS NOT NULL)),
  CHECK ((status = 'applied' AND action IN ('begin','reissue')) = (result_expires_at IS NOT NULL)),
  CHECK ((status IN ('rejected','unknown')) = (failure_code IS NOT NULL)),
  CHECK (status <> 'applied' OR (action IN ('begin','reissue') AND result_status = 'waiting' AND
    result_control_state = 'human_action_pending' AND result_expires_at IS NOT NULL) OR
    (action = 'cancel' AND result_status = 'cancelled' AND result_control_state = 'agent' AND result_expires_at IS NULL) OR
    (action = 'revoke' AND result_status = 'revoked' AND result_control_state = 'agent' AND result_expires_at IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS cloud_task_one_pending_handoff
  ON cloud_task_handoff_requests(task_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS cloud_task_handoff_tail ON cloud_task_handoff_requests(task_id, seq DESC);
