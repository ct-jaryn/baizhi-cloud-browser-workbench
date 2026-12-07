CREATE TABLE IF NOT EXISTS cloud_automation_goal_polishes (
  org_id text NOT NULL,
  actor_id text NOT NULL,
  id uuid NOT NULL,
  input_digest text NOT NULL CHECK (length(input_digest) = 64),
  goal text CHECK (char_length(goal) BETWEEN 1 AND 16000),
  model_id uuid,
  model_revision integer CHECK (model_revision > 0),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed','unknown')),
  worker_id text,
  suggestion text CHECK (char_length(suggestion) BETWEEN 1 AND 16000),
  code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '90 seconds',
  retain_until timestamptz NOT NULL DEFAULT clock_timestamp() + interval '30 minutes',
  PRIMARY KEY (org_id, actor_id, id),
  CHECK ((model_id IS NULL) = (model_revision IS NULL)),
  CHECK ((status IN ('queued','running')) = (goal IS NOT NULL)),
  CHECK ((status = 'running') = (worker_id IS NOT NULL)),
  CHECK ((status = 'done') = (suggestion IS NOT NULL)),
  CHECK ((status IN ('failed','unknown')) = (code IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS cloud_automation_goal_polish_dispatch
  ON cloud_automation_goal_polishes (created_at, id) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS cloud_automation_goal_polish_workspace_active
  ON cloud_automation_goal_polishes (org_id, deadline_at) WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS cloud_automation_goal_polish_retention
  ON cloud_automation_goal_polishes (retain_until);
