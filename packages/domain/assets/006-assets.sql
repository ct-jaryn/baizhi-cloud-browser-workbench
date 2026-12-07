CREATE TABLE IF NOT EXISTS cloud_asset_libraries (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS cloud_assets_libraries_scope
  ON cloud_asset_libraries (org_id, actor_id, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS cloud_asset_items (
  id uuid PRIMARY KEY,
  library_id uuid NOT NULL REFERENCES cloud_asset_libraries (id) ON DELETE CASCADE,
  filename text NOT NULL CHECK (length(filename) BETWEEN 1 AND 120),
  mime text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp')),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 8388608),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (library_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS cloud_assets_items_library
  ON cloud_asset_items (library_id, created_at DESC, id);

-- Each upload reserves this ID before writing bytes and removes the reservation
-- in the transaction that makes its metadata visible. Deletion records the same
-- intent with the metadata removal. The janitor is safe to retry after a crash.
CREATE TABLE IF NOT EXISTS cloud_asset_garbage (
  id uuid PRIMARY KEY,
  not_before timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS cloud_asset_garbage_due ON cloud_asset_garbage (not_before, id);
