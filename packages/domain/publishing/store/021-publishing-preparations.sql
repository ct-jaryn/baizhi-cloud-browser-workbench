CREATE TABLE IF NOT EXISTS publishing_preparations (
  task_id uuid PRIMARY KEY REFERENCES cloud_tasks(id) ON DELETE CASCADE,
  org_id text NOT NULL,
  draft_id uuid NOT NULL REFERENCES publishing_drafts(id) ON DELETE RESTRICT,
  content_revision integer NOT NULL CHECK (content_revision > 0),
  state text NOT NULL DEFAULT 'opening' CHECK (state IN ('opening','ready','submitted')),
  editor_target_id text CHECK (editor_target_id ~ '^[A-Za-z0-9_-]{1,160}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((state = 'opening') = (editor_target_id IS NULL))
);

CREATE INDEX IF NOT EXISTS publishing_preparations_draft
  ON publishing_preparations(org_id,draft_id,created_at DESC,task_id);
ALTER TABLE publishing_preparations
  ADD COLUMN IF NOT EXISTS platform_draft_id text CHECK (platform_draft_id ~ '^[1-9][0-9]{0,24}$');
