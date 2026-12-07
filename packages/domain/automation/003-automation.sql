CREATE TABLE IF NOT EXISTS cloud_schedules (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  creation_key text,
  creation_digest text NOT NULL,
  title text NOT NULL,
  goal text NOT NULL,
  timezone text NOT NULL,
  cadence jsonb NOT NULL,
  enabled boolean NOT NULL,
  profile_id text,
  egress_line_id text,
  random_plan jsonb,
  next_run_at timestamptz,
  deleted_at timestamptz,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (org_id, actor_id, creation_key),
  CHECK (next_run_at IS NULL OR (enabled AND deleted_at IS NULL))
);
CREATE INDEX IF NOT EXISTS cloud_schedules_due ON cloud_schedules (next_run_at, id) WHERE enabled AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS cloud_schedules_org ON cloud_schedules (org_id, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS cloud_schedule_runs (
  id uuid PRIMARY KEY,
  schedule_id uuid NOT NULL REFERENCES cloud_schedules (id) ON DELETE RESTRICT,
  task_id uuid REFERENCES cloud_tasks (id) ON DELETE SET NULL,
  trigger text NOT NULL CHECK (trigger IN ('automatic','manual')),
  trigger_key text NOT NULL,
  scheduled_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','dispatching','dispatched','cancelled','failed','skipped')),
  failure_code text,
  dispatch_attempt integer NOT NULL DEFAULT 0,
  dispatch_lease uuid,
  dispatch_until timestamptz,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (schedule_id, trigger, trigger_key)
);
CREATE INDEX IF NOT EXISTS cloud_schedule_runs_history ON cloud_schedule_runs (schedule_id, scheduled_at DESC, id);
CREATE INDEX IF NOT EXISTS cloud_schedule_runs_pending ON cloud_schedule_runs (available_at, scheduled_at, id)
  WHERE status IN ('queued','dispatching');
