CREATE TABLE IF NOT EXISTS cloud_enrollment_keys (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  label text NOT NULL,
  key_digest text NOT NULL UNIQUE CHECK (key_digest ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS cloud_enrollment_keys_org ON cloud_enrollment_keys (org_id, created_at DESC, id);

CREATE TABLE IF NOT EXISTS cloud_access_requests (
  id uuid PRIMARY KEY,
  key_id uuid NOT NULL REFERENCES cloud_enrollment_keys (id) ON DELETE RESTRICT,
  name text NOT NULL,
  token_digest text NOT NULL UNIQUE CHECK (token_digest ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','revoked')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  request_expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '10 minutes'),
  decided_at timestamptz,
  access_expires_at timestamptz,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  CHECK (status <> 'approved' OR (decided_at IS NOT NULL AND access_expires_at IS NOT NULL)),
  CHECK (status <> 'revoked' OR revoked_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS cloud_access_requests_key ON cloud_access_requests (key_id, created_at DESC, id);

CREATE TABLE IF NOT EXISTS cloud_access_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('key.created','key.revoked','connection.requested','connection.approved','connection.rejected','connection.revoked')),
  key_id uuid NOT NULL,
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS cloud_access_audit_org ON cloud_access_audit (org_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS cloud_access_audit_expiry ON cloud_access_audit (created_at);
