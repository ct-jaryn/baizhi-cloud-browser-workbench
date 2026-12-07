CREATE TABLE IF NOT EXISTS cloud_memory_tidy_plans (
  task_id uuid PRIMARY KEY REFERENCES cloud_tasks(id) ON DELETE CASCADE,
  group_id uuid NOT NULL,
  org_id text NOT NULL,
  group_kind text NOT NULL DEFAULT 'memory' CHECK (group_kind='memory'),
  request_hash text NOT NULL CHECK (length(request_hash)=64),
  item_ids uuid[],
  scope_size integer NOT NULL CHECK (scope_size BETWEEN 1 AND 100),
  model_id uuid,
  model_revision integer CHECK (model_revision>0),
  source jsonb CHECK (jsonb_typeof(source)='array'),
  receipt jsonb CHECK (jsonb_typeof(receipt)='object'),
  change_count integer NOT NULL DEFAULT 0 CHECK (change_count BETWEEN 0 AND 200),
  started_at timestamptz,
  prepared_at timestamptz,
  applied_at timestamptz,
  undone_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '24 hours'),
  FOREIGN KEY (group_id,org_id,group_kind) REFERENCES cloud_knowledge_groups(id,org_id,kind) ON DELETE CASCADE,
  CHECK ((model_id IS NULL)=(model_revision IS NULL)),
  CHECK (item_ids IS NULL OR cardinality(item_ids)=scope_size),
  CHECK (prepared_at IS NULL OR (started_at IS NOT NULL AND source IS NULL)),
  CHECK (applied_at IS NULL OR (prepared_at IS NOT NULL AND receipt IS NOT NULL)),
  CHECK (undone_at IS NULL OR applied_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS cloud_memory_tidy_history ON cloud_memory_tidy_plans(org_id,group_id,created_at DESC,task_id DESC);
CREATE INDEX IF NOT EXISTS cloud_memory_tidy_expiry ON cloud_memory_tidy_plans(expires_at,task_id) WHERE source IS NOT NULL OR receipt IS NOT NULL;
