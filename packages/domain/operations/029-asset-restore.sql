CREATE TABLE IF NOT EXISTS cloud_asset_restore_previews (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  library_id uuid NOT NULL REFERENCES cloud_asset_libraries(id) ON DELETE CASCADE,
  expected_asset_id uuid,
  last_restored_asset_id uuid,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS cloud_asset_restore_previews_scope
  ON cloud_asset_restore_previews(org_id,actor_id,expires_at DESC,id);
CREATE INDEX IF NOT EXISTS cloud_asset_restore_previews_expiry ON cloud_asset_restore_previews(expires_at);
CREATE INDEX IF NOT EXISTS cloud_asset_restore_previews_library ON cloud_asset_restore_previews(library_id);

-- Keep the receipt even if its target is removed. Retrying a prior request
-- must report its original outcome; a new preview can restore deleted data.
CREATE TABLE IF NOT EXISTS cloud_asset_restore_requests (
  org_id text NOT NULL,
  actor_id text NOT NULL,
  request_id uuid NOT NULL,
  preview_id uuid NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  library_id uuid NOT NULL,
  source_asset_id uuid NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  asset_id uuid NOT NULL,
  reused boolean NOT NULL,
  generation bigint GENERATED ALWAYS AS IDENTITY,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,actor_id,request_id)
);
CREATE INDEX IF NOT EXISTS cloud_asset_restore_requests_generation
  ON cloud_asset_restore_requests(org_id,library_id,digest,generation DESC) INCLUDE (asset_id);
