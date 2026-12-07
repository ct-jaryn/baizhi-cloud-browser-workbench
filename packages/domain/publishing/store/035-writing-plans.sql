-- Keep this check compatible with manual sessions introduced by migration 072:
-- the migration runner replays every file against existing records.
ALTER TABLE cloud_tasks DROP CONSTRAINT IF EXISTS cloud_tasks_purpose_check;
ALTER TABLE cloud_tasks ADD CONSTRAINT cloud_tasks_purpose_check
  CHECK (purpose IS NULL OR (mode = 'external' AND purpose IN (
    'publication', 'publication_receipt', 'publication_prepare', 'publication_writing',
    'knowledge_preview', 'knowledge_analysis', 'memory_tidy', 'manual_session'
  )));

ALTER TABLE cloud_jobs DROP CONSTRAINT IF EXISTS cloud_jobs_kind_check;
ALTER TABLE cloud_jobs ADD CONSTRAINT cloud_jobs_kind_check
  CHECK (kind IN (
    'agent', 'tool', 'close', 'publication', 'publication_verify', 'publication_prepare', 'publication_writing',
    'knowledge_preview', 'knowledge_analysis', 'memory_tidy'
  ));

CREATE TABLE IF NOT EXISTS publishing_writing_plans (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  account_id uuid NOT NULL REFERENCES publishing_accounts(id) ON DELETE RESTRICT,
  create_key text NOT NULL,
  create_hash text NOT NULL,
  settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'stopped', 'completed', 'blocked')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  next_run_at timestamptz,
  next_check_at timestamptz,
  sequence integer NOT NULL DEFAULT 0 CHECK (sequence >= 0),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (org_id, actor_id, create_key)
);
CREATE INDEX IF NOT EXISTS publishing_writing_plans_due ON publishing_writing_plans(next_check_at, id)
  WHERE status IN ('active', 'paused') AND next_check_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS publishing_writing_plans_recent ON publishing_writing_plans(org_id, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS publishing_writing_runs (
  id uuid PRIMARY KEY,
  plan_id uuid NOT NULL REFERENCES publishing_writing_plans(id) ON DELETE CASCADE,
  sequence integer NOT NULL CHECK (sequence > 0),
  launch_day date NOT NULL,
  topic text,
  task_id uuid NOT NULL UNIQUE REFERENCES cloud_tasks(id) ON DELETE RESTRICT,
  started_at timestamptz,
  settled_at timestamptz,
  draft_id uuid UNIQUE REFERENCES publishing_drafts(id) ON DELETE RESTRICT,
  body_hash text,
  title_key text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (plan_id, sequence)
);
CREATE INDEX IF NOT EXISTS publishing_writing_runs_day ON publishing_writing_runs(plan_id, launch_day);
CREATE UNIQUE INDEX IF NOT EXISTS publishing_writing_runs_body ON publishing_writing_runs(plan_id, body_hash)
  WHERE body_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS publishing_writing_runs_body_lookup ON publishing_writing_runs(body_hash, plan_id)
  WHERE body_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS publishing_writing_runs_title ON publishing_writing_runs(plan_id, title_key)
  WHERE title_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS publishing_writing_controls (
  plan_id uuid NOT NULL REFERENCES publishing_writing_plans(id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  request_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('pause', 'resume', 'stop')),
  expected_revision integer NOT NULL CHECK (expected_revision > 0),
  PRIMARY KEY (plan_id, actor_id, request_id)
);
