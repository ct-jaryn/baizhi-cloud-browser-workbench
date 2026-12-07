CREATE TABLE IF NOT EXISTS cloud_workspace_browser_capacity (
  org_id text PRIMARY KEY,
  browser_limit integer NOT NULL CHECK (browser_limit BETWEEN 1 AND 100),
  revision integer NOT NULL CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_operations_audit'::regclass
    AND conname = 'cloud_operations_audit_action_v2_check') THEN
    ALTER TABLE cloud_operations_audit DROP CONSTRAINT cloud_operations_audit_action_v2_check;
    ALTER TABLE cloud_operations_audit ADD CONSTRAINT cloud_operations_audit_action_v3_check
      CHECK (action IN ('backup.exported','backup.dry_run','backup.rejected','backup.applied','browser.capacity.updated'));
  END IF;
END $$;
