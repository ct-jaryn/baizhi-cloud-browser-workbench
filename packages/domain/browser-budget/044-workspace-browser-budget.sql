CREATE TABLE IF NOT EXISTS cloud_workspace_browser_budget (
  org_id text PRIMARY KEY,
  centipoint_limit bigint CHECK (centipoint_limit BETWEEN 0 AND 1000000000000),
  revision integer NOT NULL CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS cloud_workspace_browser_budget_months (
  org_id text NOT NULL,
  month date NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
  settled_centipoints bigint NOT NULL DEFAULT 0 CHECK (settled_centipoints BETWEEN 0 AND 9007199254740991),
  reserved_centipoints bigint NOT NULL DEFAULT 0 CHECK (reserved_centipoints BETWEEN 0 AND 9007199254740991),
  unpriced_runs integer NOT NULL DEFAULT 0 CHECK (unpriced_runs >= 0),
  PRIMARY KEY (org_id, month)
);

CREATE TABLE IF NOT EXISTS cloud_workspace_browser_budget_runs (
  create_key uuid PRIMARY KEY,
  org_id text NOT NULL,
  month date NOT NULL,
  estimate_centipoints bigint CHECK (estimate_centipoints BETWEEN 0 AND 9007199254740991),
  settled_centipoints bigint CHECK (settled_centipoints BETWEEN 0 AND 9007199254740991),
  egress_line_id text,
  pricing_version text,
  egress_pricing_version text,
  FOREIGN KEY (org_id, month) REFERENCES cloud_workspace_browser_budget_months (org_id, month)
);

DO $$
DECLARE
  restored boolean := false;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_operations_audit'::regclass
    AND conname = 'cloud_operations_audit_action_v4_check') THEN
    ALTER TABLE cloud_operations_audit DROP CONSTRAINT cloud_operations_audit_action_v4_check;
    ALTER TABLE cloud_operations_audit ADD CONSTRAINT cloud_operations_audit_action_v5_check
      CHECK (action IN ('backup.exported','backup.dry_run','backup.rejected','backup.applied','browser.capacity.updated',
        'model.budget.updated','browser.budget.updated'));

    ALTER TABLE cloud_browser_runs ALTER COLUMN actual_charge_centipoints TYPE bigint;
    ALTER TABLE cloud_browser_runs ADD CONSTRAINT cloud_browser_charge_safe_integer
      CHECK (actual_charge_centipoints <= 9007199254740991);

    WITH historical AS MATERIALIZED (
      SELECT b.create_key,t.org_id,date_trunc('month',b.created_at AT TIME ZONE 'UTC')::date AS month,b.egress_line_id,
        CASE WHEN b.session_id IS NOT NULL AND b.status IN ('released','failed') THEN
          CASE WHEN b.billing_status='settled' THEN b.actual_charge_centipoints
            WHEN b.billing_status='waived' AND coalesce(b.actual_charge_centipoints,0)=0 THEN 0 END
        END AS settled
      FROM cloud_browser_runs b JOIN cloud_tasks t ON t.id=b.task_id
      WHERE b.create_dispatched OR b.session_id IS NOT NULL
    ), totals AS (
      INSERT INTO cloud_workspace_browser_budget_months (org_id,month,settled_centipoints,unpriced_runs)
      SELECT org_id,month,coalesce(sum(settled),0),count(*) FILTER (WHERE settled IS NULL)
      FROM historical GROUP BY org_id,month
      RETURNING org_id,month
    )
    INSERT INTO cloud_workspace_browser_budget_runs (create_key,org_id,month,settled_centipoints,egress_line_id)
    SELECT h.create_key,h.org_id,h.month,h.settled,h.egress_line_id FROM historical h JOIN totals USING (org_id,month);

    -- Offline restore deliberately detaches all original-provider polling.
    IF to_regclass('jaryn_recovery.restore_state') IS NOT NULL THEN
      SELECT EXISTS (SELECT 1 FROM jaryn_recovery.restore_state WHERE schema_name=current_schema()) INTO restored;
    END IF;
    IF NOT restored THEN
      UPDATE cloud_browser_runs b SET next_billing_check_at=clock_timestamp()+interval '5 seconds'
      FROM cloud_workspace_browser_budget_runs budget
      WHERE budget.create_key=b.create_key AND b.status IN ('released','failed') AND b.session_id IS NOT NULL
        AND budget.settled_centipoints IS NULL AND b.next_billing_check_at IS NULL;
    END IF;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS cloud_browser_billing_terminal_due ON cloud_browser_runs (next_billing_check_at)
  WHERE next_billing_check_at IS NOT NULL AND status IN ('released','failed');
