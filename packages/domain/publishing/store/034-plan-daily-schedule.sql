ALTER TABLE publishing_plan_runs
  ADD COLUMN IF NOT EXISTS daily_schedule jsonb CHECK (jsonb_typeof(daily_schedule)='object'),
  ADD COLUMN IF NOT EXISTS wait_reason text CHECK (wait_reason IN ('daily_window','daily_cap'));

ALTER TABLE publishing_plan_run_items ADD COLUMN IF NOT EXISTS launch_day date;

DROP INDEX IF EXISTS publishing_plan_running_account_lane;
DROP INDEX IF EXISTS publishing_plan_scheduled_account;
CREATE UNIQUE INDEX IF NOT EXISTS publishing_plan_active_account_lane ON publishing_plan_runs(account_id)
  WHERE status IN ('running','stopping') OR status='paused'
    AND (started_at IS NOT NULL OR scheduled_at IS NULL AND daily_schedule IS NULL);

CREATE INDEX IF NOT EXISTS publishing_plan_daily_launches ON publishing_plan_run_items(run_id,launch_day)
  WHERE launch_day IS NOT NULL;
