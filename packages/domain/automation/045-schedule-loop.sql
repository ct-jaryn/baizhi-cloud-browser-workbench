ALTER TABLE cloud_schedules ADD COLUMN IF NOT EXISTS loop_token_budget integer
  CONSTRAINT cloud_schedules_loop_budget_check CHECK (loop_token_budget IS NULL OR (
    loop_token_budget BETWEEN 10000 AND 1000000000 AND task_mode_id IS NOT DISTINCT FROM 'douyin' AND variants IS NULL
  ));

ALTER TABLE cloud_schedule_runs ADD COLUMN IF NOT EXISTS stop_requested_at timestamptz;
