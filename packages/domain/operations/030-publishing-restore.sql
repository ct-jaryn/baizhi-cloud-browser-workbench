CREATE TABLE IF NOT EXISTS publishing_backup_archives (
  org_id text NOT NULL,
  id uuid NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object'),
  counts jsonb NOT NULL CHECK (jsonb_typeof(counts)='object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id,id),
  UNIQUE (org_id,digest)
);
CREATE INDEX IF NOT EXISTS publishing_backup_archives_by_date
  ON publishing_backup_archives(org_id,created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS publishing_backup_previews (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  operation text NOT NULL CHECK (operation IN ('import','restore')),
  scope_digest text NOT NULL CHECK (scope_digest ~ '^[a-f0-9]{64}$'),
  target_digest text CHECK (target_digest ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS publishing_backup_previews_scope
  ON publishing_backup_previews(org_id,actor_id,expires_at DESC,id);
CREATE INDEX IF NOT EXISTS publishing_backup_previews_expiry ON publishing_backup_previews(expires_at);

CREATE TABLE IF NOT EXISTS publishing_backup_requests (
  org_id text NOT NULL,
  actor_id text NOT NULL,
  operation text NOT NULL CHECK (operation IN ('import','restore')),
  request_id uuid NOT NULL,
  preview_id uuid NOT NULL,
  scope_digest text NOT NULL CHECK (scope_digest ~ '^[a-f0-9]{64}$'),
  receipt jsonb NOT NULL CHECK (jsonb_typeof(receipt)='object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id,actor_id,operation,request_id)
);

-- Separate exports of the same source revision or a later one must not
-- replace edits or create a second working copy of the same source entity.
CREATE TABLE IF NOT EXISTS publishing_backup_mappings (
  org_id text NOT NULL,
  account_id uuid NOT NULL REFERENCES publishing_accounts(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('draft','plan')),
  source_id uuid NOT NULL,
  target_id uuid NOT NULL,
  PRIMARY KEY (org_id,account_id,kind,source_id)
);

CREATE INDEX IF NOT EXISTS cloud_asset_restore_requests_by_source
  ON cloud_asset_restore_requests(org_id,source_asset_id,sha256,generation DESC) INCLUDE (asset_id);
