ALTER TABLE cloud_browser_runs ADD COLUMN IF NOT EXISTS create_checks integer NOT NULL DEFAULT 0 CHECK (create_checks >= 0);
ALTER TABLE cloud_browser_runs ADD COLUMN IF NOT EXISTS next_billing_check_at timestamptz;
CREATE INDEX IF NOT EXISTS cloud_browser_billing_due ON cloud_browser_runs (next_billing_check_at)
  WHERE next_billing_check_at IS NOT NULL AND status = 'released';
