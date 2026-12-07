ALTER TABLE publishing_plan_runs
  ADD COLUMN IF NOT EXISTS scheduled_at timestamptz,
  ADD COLUMN IF NOT EXISTS started_at timestamptz,
  ADD COLUMN IF NOT EXISTS next_dispatch_at timestamptz,
  ADD COLUMN IF NOT EXISTS min_interval_minutes integer NOT NULL DEFAULT 0 CHECK (min_interval_minutes BETWEEN 0 AND 1440);

ALTER TABLE publishing_plan_runs DROP CONSTRAINT IF EXISTS publishing_plan_runs_status_check;
ALTER TABLE publishing_plan_runs ADD CONSTRAINT publishing_plan_runs_status_check
  CHECK (status IN ('scheduled','running','paused','stopping','stopped','completed','blocked','expired'));

UPDATE publishing_plan_runs r SET started_at=r.created_at
  WHERE r.started_at IS NULL AND r.scheduled_at IS NULL
    AND EXISTS(SELECT 1 FROM publishing_plan_run_items i WHERE i.run_id=r.id AND i.task_id IS NOT NULL);
UPDATE publishing_plan_runs r SET next_dispatch_at=r.next_check_at
  WHERE r.next_dispatch_at IS NULL AND r.scheduled_at IS NULL AND r.status IN ('running','paused')
    AND NOT EXISTS(SELECT 1 FROM publishing_plan_run_items i WHERE i.run_id=r.id AND i.status='active');

DROP INDEX IF EXISTS publishing_plan_account_lane;
DROP INDEX IF EXISTS publishing_plan_runs_due;
CREATE UNIQUE INDEX IF NOT EXISTS publishing_plan_open_run ON publishing_plan_runs(plan_id)
  WHERE status IN ('scheduled','running','paused','stopping');
CREATE INDEX IF NOT EXISTS publishing_plan_pending_drafts ON publishing_plan_run_items(draft_id,run_id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS publishing_plan_schedule_due ON publishing_plan_runs(next_check_at,id)
  WHERE status IN ('scheduled','running','paused','stopping');
