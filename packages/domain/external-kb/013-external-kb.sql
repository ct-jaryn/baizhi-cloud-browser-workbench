CREATE TABLE IF NOT EXISTS cloud_external_kb_sources (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 320),
  index_url text NOT NULL CHECK (octet_length(index_url) BETWEEN 1 AND 2048),
  media_types text[] NOT NULL CHECK (cardinality(media_types) BETWEEN 1 AND 2 AND media_types <@ ARRAY['image','video']),
  auth_header text,
  auth_encrypted text,
  revision integer NOT NULL DEFAULT 1,
  sync_token uuid,
  sync_until timestamptz,
  last_sync jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, org_id),
  CHECK ((auth_header IS NULL) = (auth_encrypted IS NULL)),
  CHECK ((sync_token IS NULL) = (sync_until IS NULL))
);
CREATE INDEX IF NOT EXISTS cloud_external_kb_sources_org ON cloud_external_kb_sources (org_id, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS cloud_external_kb_items (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  source_id uuid NOT NULL,
  remote_url text NOT NULL CHECK (octet_length(remote_url) BETWEEN 1 AND 2048),
  kind text NOT NULL CHECK (kind IN ('image','video')),
  mime text,
  title text NOT NULL CHECK (octet_length(title) BETWEEN 1 AND 640),
  description text NOT NULL CHECK (octet_length(description) <= 4000),
  tags text[] NOT NULL CHECK (cardinality(tags) <= 16),
  filename text NOT NULL CHECK (octet_length(filename) BETWEEN 1 AND 480),
  declared_size integer CHECK (declared_size > 0 AND declared_size <= 67108864),
  object_id uuid UNIQUE,
  object_mime text,
  object_size integer CHECK (object_size > 0 AND object_size <= 67108864),
  object_sha256 text CHECK (object_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (source_id, org_id) REFERENCES cloud_external_kb_sources (id, org_id) ON DELETE CASCADE,
  UNIQUE (source_id, remote_url),
  CHECK ((object_id IS NULL) = (object_mime IS NULL)
    AND (object_id IS NULL) = (object_size IS NULL)
    AND (object_id IS NULL) = (object_sha256 IS NULL))
);
CREATE INDEX IF NOT EXISTS cloud_external_kb_items_org ON cloud_external_kb_items (org_id, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS cloud_external_kb_garbage (
  id uuid PRIMARY KEY,
  not_before timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS cloud_external_kb_garbage_due ON cloud_external_kb_garbage (not_before, id);
