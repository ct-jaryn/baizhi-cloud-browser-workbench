CREATE TABLE IF NOT EXISTS cloud_operations_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('backup.exported','backup.dry_run','backup.rejected')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS cloud_operations_audit_org ON cloud_operations_audit (org_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS cloud_operations_audit_expiry ON cloud_operations_audit (created_at);
