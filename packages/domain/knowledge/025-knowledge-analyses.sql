CREATE TABLE IF NOT EXISTS cloud_knowledge_analyses (
  task_id uuid PRIMARY KEY REFERENCES cloud_tasks(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  org_id text NOT NULL,
  group_kind text NOT NULL DEFAULT 'project' CHECK (group_kind='project'),
  input_hash text NOT NULL CHECK (length(input_hash)=64),
  source_text text CHECK (octet_length(source_text) BETWEEN 1 AND 200000),
  model_id uuid,
  model_revision integer CHECK (model_revision>0),
  started_at timestamptz,
  organized_text text CHECK (octet_length(organized_text) BETWEEN 1 AND 200000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '1 hour'),
  FOREIGN KEY (project_id,org_id,group_kind) REFERENCES cloud_knowledge_groups(id,org_id,kind) ON DELETE CASCADE,
  CHECK ((model_id IS NULL)=(model_revision IS NULL)),
  CHECK ((source_text IS NULL)=(started_at IS NOT NULL)),
  CHECK (organized_text IS NULL OR started_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS cloud_knowledge_analyses_expiry ON cloud_knowledge_analyses(expires_at,task_id);
