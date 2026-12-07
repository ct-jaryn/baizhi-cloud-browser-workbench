CREATE TABLE IF NOT EXISTS publishing_plan_runs (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  plan_id uuid NOT NULL REFERENCES publishing_plans(id) ON DELETE RESTRICT,
  account_id uuid NOT NULL REFERENCES publishing_accounts(id) ON DELETE RESTRICT,
  platform_id text NOT NULL CHECK (platform_id IN ('csdn','toutiao','juejin')),
  plan_revision integer NOT NULL CHECK (plan_revision>0),
  start_key text NOT NULL,
  start_hash text NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','paused','stopping','stopped','completed','blocked')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  next_check_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (org_id,actor_id,start_key)
);
CREATE INDEX IF NOT EXISTS publishing_plan_runs_history ON publishing_plan_runs(org_id,plan_id,created_at DESC,id);

CREATE TABLE IF NOT EXISTS publishing_plan_run_items (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES publishing_plan_runs(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 100),
  draft_id uuid NOT NULL REFERENCES publishing_drafts(id) ON DELETE RESTRICT,
  draft_revision integer NOT NULL CHECK (draft_revision>0),
  title text NOT NULL,
  body_fingerprint text NOT NULL,
  tags text[] CHECK (cardinality(tags) BETWEEN 1 AND 5),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','completed','blocked','skipped')),
  task_id uuid UNIQUE REFERENCES cloud_tasks(id) ON DELETE RESTRICT,
  submission_id uuid UNIQUE REFERENCES publishing_submissions(id) ON DELETE RESTRICT,
  failure_code text,
  UNIQUE(run_id,position),
  UNIQUE(run_id,draft_id),
  CHECK (status NOT IN ('active','completed') OR task_id IS NOT NULL),
  CHECK (submission_id IS NULL OR task_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS publishing_plan_one_active_item ON publishing_plan_run_items(run_id) WHERE status='active';

CREATE TABLE IF NOT EXISTS publishing_plan_run_controls (
  run_id uuid NOT NULL REFERENCES publishing_plan_runs(id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  request_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('pause','resume','stop')),
  expected_revision integer NOT NULL,
  PRIMARY KEY(run_id,actor_id,request_id)
);
