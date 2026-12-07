-- Bound stored bytes independently of cluster encoding. The repository also enforces Unicode character limits.
CREATE TABLE IF NOT EXISTS cloud_knowledge_groups (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('project', 'memory')),
  name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 320),
  description text NOT NULL DEFAULT '' CHECK (octet_length(description) <= 2000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, org_id, kind)
);
CREATE INDEX IF NOT EXISTS cloud_knowledge_group_scope
  ON cloud_knowledge_groups (org_id, kind, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS cloud_knowledge_items (
  id uuid PRIMARY KEY,
  group_id uuid NOT NULL,
  org_id text NOT NULL,
  kind text NOT NULL,
  title text NOT NULL CHECK (octet_length(title) BETWEEN 1 AND 640),
  content text NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 400000 AND (kind <> 'memory' OR octet_length(content) <= 48000)),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (group_id, org_id, kind) REFERENCES cloud_knowledge_groups (id, org_id, kind) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cloud_knowledge_item_group
  ON cloud_knowledge_items (group_id, updated_at DESC, id);
ALTER TABLE cloud_knowledge_items ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1 CHECK (revision>0);
