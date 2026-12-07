CREATE TABLE IF NOT EXISTS cloud_task_egress_requests (
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  task_id uuid NOT NULL REFERENCES cloud_task_execution(task_id) ON DELETE CASCADE,
  request_id text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{8,128}$'),
  actor_id text NOT NULL,
  session_id text NOT NULL CHECK (session_id ~ '^[A-Za-z0-9_-]{1,160}$'),
  provider_key uuid NOT NULL UNIQUE,
  expected_revision integer NOT NULL CHECK (expected_revision >= 0),
  expected_version bigint NOT NULL CHECK (expected_version BETWEEN 1 AND 9007199254740991),
  target_line_id text NOT NULL CHECK (target_line_id ~ '^[A-Za-z0-9_-]{1,160}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','unknown','applied','rejected')),
  previous_line_id text CHECK (previous_line_id ~ '^[A-Za-z0-9_-]{1,160}$'),
  previous_fee bigint CHECK (previous_fee BETWEEN 0 AND 9007199254740991),
  previous_operation_id text CHECK (previous_operation_id ~ '^[A-Za-z0-9_-]{1,160}$'),
  provider_operation_id text CHECK (provider_operation_id ~ '^[A-Za-z0-9_-]{1,160}$'),
  confirmed_line_id text CHECK (confirmed_line_id ~ '^[A-Za-z0-9_-]{1,160}$'),
  confirmed_version bigint CHECK (confirmed_version BETWEEN 1 AND 9007199254740991),
  confirmed_fee bigint CHECK (confirmed_fee BETWEEN 0 AND 9007199254740991),
  failure_code text CHECK (failure_code ~ '^[a-z0-9_]{1,80}$'),
  deadline_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (task_id, request_id),
  CHECK (previous_line_id IS NOT NULL OR (previous_fee IS NULL AND previous_operation_id IS NULL AND provider_operation_id IS NULL)),
  CHECK ((confirmed_line_id IS NULL) = (confirmed_version IS NULL)),
  CHECK (confirmed_fee IS NULL OR confirmed_line_id IS NOT NULL),
  CHECK (status <> 'applied' OR (provider_operation_id IS NOT NULL AND previous_line_id IS NOT NULL AND
    confirmed_line_id IS NOT NULL AND confirmed_line_id=target_line_id AND confirmed_version>expected_version)),
  CHECK ((status IN ('unknown','rejected')) = (failure_code IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS cloud_task_egress_single_unsettled
  ON cloud_task_egress_requests(task_id) WHERE status IN ('pending','unknown');
CREATE INDEX IF NOT EXISTS cloud_task_egress_tail ON cloud_task_egress_requests(task_id,seq DESC);
