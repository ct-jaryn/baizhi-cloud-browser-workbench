CREATE TABLE IF NOT EXISTS cloud_tasks (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  idempotency_key text NOT NULL,
  title text NOT NULL,
  goal text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('agent', 'external')),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled', 'unknown')),
  profile_id text,
  egress_line_id text,
  summary text,
  worker_id text,
  lease_until timestamptz,
  fence integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (org_id, actor_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS cloud_tasks_org_updated ON cloud_tasks (org_id, updated_at DESC, id);
CREATE INDEX IF NOT EXISTS cloud_tasks_worker_lease ON cloud_tasks (worker_id, lease_until);

CREATE TABLE IF NOT EXISTS cloud_jobs (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES cloud_tasks (id) ON DELETE CASCADE,
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  kind text NOT NULL CHECK (kind IN ('agent', 'tool', 'close')),
  request_id text NOT NULL,
  payload jsonb NOT NULL,
  result jsonb,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (task_id, request_id)
);
CREATE INDEX IF NOT EXISTS cloud_jobs_pending ON cloud_jobs (task_id, seq) WHERE status IN ('queued', 'running');

CREATE TABLE IF NOT EXISTS cloud_task_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES cloud_tasks (id) ON DELETE CASCADE,
  type text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS cloud_events_task_seq ON cloud_task_events (task_id, id);

CREATE TABLE IF NOT EXISTS cloud_browser_runs (
  task_id uuid PRIMARY KEY REFERENCES cloud_tasks (id) ON DELETE RESTRICT,
  slot integer UNIQUE CHECK (slot BETWEEN 1 AND 100),
  status text NOT NULL CHECK (status IN ('starting', 'ready', 'stopping', 'release_pending', 'released', 'failed')),
  create_key uuid NOT NULL UNIQUE,
  max_seconds integer NOT NULL CHECK (max_seconds BETWEEN 1 AND 7000),
  profile_id text,
  egress_line_id text,
  session_id text UNIQUE,
  expires_at timestamptz,
  save_status text,
  billing_status text,
  actual_charge_centipoints integer CHECK (actual_charge_centipoints >= 0),
  create_dispatched boolean NOT NULL DEFAULT false,
  stop_requested boolean NOT NULL DEFAULT false,
  cleanup_managed_by text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((slot IS NULL) = (status IN ('released', 'failed')))
);

-- The first release has one configured upstream credential. A Profile maps
-- to one upstream ID and stays reserved until its browser is proven closed.
CREATE UNIQUE INDEX IF NOT EXISTS cloud_browser_profile_active ON cloud_browser_runs (profile_id)
  WHERE slot IS NOT NULL AND profile_id IS NOT NULL;
