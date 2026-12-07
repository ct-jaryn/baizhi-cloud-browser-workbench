CREATE TABLE IF NOT EXISTS cloud_workspace_external_model (
  org_id text PRIMARY KEY,
  enabled boolean NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_operations_audit'::regclass
    AND conname = 'cloud_operations_audit_action_v6_check') THEN
    ALTER TABLE cloud_operations_audit DROP CONSTRAINT cloud_operations_audit_action_v6_check;
    ALTER TABLE cloud_operations_audit ADD CONSTRAINT cloud_operations_audit_action_v7_check
      CHECK (action IN ('backup.exported','backup.dry_run','backup.rejected','backup.applied','browser.capacity.updated',
        'model.budget.updated','browser.budget.updated','browser.search.updated','external.model.updated'));
  END IF;
END $$;

ALTER TABLE cloud_tasks ADD COLUMN IF NOT EXISTS external_model_delegated boolean NOT NULL DEFAULT false;
