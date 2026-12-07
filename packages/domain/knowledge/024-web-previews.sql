CREATE TABLE IF NOT EXISTS cloud_knowledge_web_previews (
  task_id uuid PRIMARY KEY REFERENCES cloud_tasks(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  org_id text NOT NULL,
  group_kind text NOT NULL DEFAULT 'project' CHECK (group_kind='project'),
  input_url text NOT NULL CHECK (octet_length(input_url) BETWEEN 1 AND 2048),
  started_at timestamptz,
  captured_at timestamptz,
  title text CHECK (octet_length(title) BETWEEN 1 AND 640),
  body text CHECK (octet_length(body) BETWEEN 1 AND 400000),
  source_url text CHECK (octet_length(source_url) BETWEEN 1 AND 2048),
  truncated boolean,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '1 hour'),
  FOREIGN KEY (project_id,org_id,group_kind) REFERENCES cloud_knowledge_groups(id,org_id,kind) ON DELETE CASCADE,
  CHECK (
    (captured_at IS NULL AND title IS NULL AND body IS NULL AND source_url IS NULL AND truncated IS NULL)
    OR (captured_at IS NOT NULL AND started_at IS NOT NULL AND title IS NOT NULL AND body IS NOT NULL AND source_url IS NOT NULL AND truncated IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS cloud_knowledge_web_previews_expiry
  ON cloud_knowledge_web_previews(expires_at,task_id);
