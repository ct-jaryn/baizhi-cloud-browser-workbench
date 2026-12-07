CREATE TABLE IF NOT EXISTS cloud_workspace_browser_search (
  org_id text PRIMARY KEY,
  enabled boolean NOT NULL,
  engine text NOT NULL CHECK (engine IN ('bing','baidu')),
  revision integer NOT NULL CHECK (revision >= 1),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_operations_audit'::regclass
    AND conname = 'cloud_operations_audit_action_v5_check') THEN
    ALTER TABLE cloud_operations_audit DROP CONSTRAINT cloud_operations_audit_action_v5_check;
    ALTER TABLE cloud_operations_audit ADD CONSTRAINT cloud_operations_audit_action_v6_check
      CHECK (action IN ('backup.exported','backup.dry_run','backup.rejected','backup.applied','browser.capacity.updated',
        'model.budget.updated','browser.budget.updated','browser.search.updated'));
  END IF;
END $$;
