CREATE TABLE IF NOT EXISTS cloud_workspace_model_budget (
  org_id text PRIMARY KEY,
  token_limit bigint CHECK (token_limit BETWEEN 0 AND 1000000000000),
  revision integer NOT NULL CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS cloud_workspace_model_budget_months (
  org_id text NOT NULL,
  month date NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
  reported_tokens bigint NOT NULL DEFAULT 0 CHECK (reported_tokens BETWEEN 0 AND 9007199254740991),
  reserved_tokens bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (org_id, month)
);

-- A reservation is kept until trusted accounting arrives or the caller proves
-- the request was never sent. The original UTC month remains its accounting period.
CREATE TABLE IF NOT EXISTS cloud_workspace_model_token_reservations (
  org_id text NOT NULL,
  id uuid NOT NULL,
  month date NOT NULL,
  estimated_tokens bigint NOT NULL CHECK (estimated_tokens BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, month) REFERENCES cloud_workspace_model_budget_months (org_id, month)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_operations_audit'::regclass
    AND conname = 'cloud_operations_audit_action_v3_check') THEN
    ALTER TABLE cloud_operations_audit DROP CONSTRAINT cloud_operations_audit_action_v3_check;
    ALTER TABLE cloud_operations_audit ADD CONSTRAINT cloud_operations_audit_action_v4_check
      CHECK (action IN ('backup.exported','backup.dry_run','backup.rejected','backup.applied','browser.capacity.updated','model.budget.updated'));
  END IF;
END $$;
