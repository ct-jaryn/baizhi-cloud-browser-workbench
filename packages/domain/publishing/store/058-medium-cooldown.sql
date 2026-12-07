ALTER TABLE publishing_accounts ADD COLUMN IF NOT EXISTS medium_cooldown_until timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='publishing_plan_runs'::regclass
      AND conname='publishing_plan_runs_wait_reason_check'
      AND position('medium_cooldown' IN pg_get_constraintdef(oid)) > 0
  ) THEN
    ALTER TABLE publishing_plan_runs DROP CONSTRAINT IF EXISTS publishing_plan_runs_wait_reason_check;
    ALTER TABLE publishing_plan_runs ADD CONSTRAINT publishing_plan_runs_wait_reason_check
      CHECK (wait_reason IN ('daily_window','daily_cap','medium_cooldown'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('publishing_plan_active_account_lane')
      AND position('medium_cooldown' IN pg_get_expr(indpred,indrelid)) > 0
  ) THEN
    DROP INDEX IF EXISTS publishing_plan_active_account_lane;
    CREATE UNIQUE INDEX publishing_plan_active_account_lane ON publishing_plan_runs(account_id)
      WHERE status IN ('running','stopping') OR status='paused' AND
        (started_at IS NOT NULL OR scheduled_at IS NULL AND daily_schedule IS NULL AND wait_reason IS DISTINCT FROM 'medium_cooldown');
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS publishing_medium_limit_per_job
  ON publishing_audit(org_id,(detail->>'jobId')) WHERE action='account.medium_rate_limit';
