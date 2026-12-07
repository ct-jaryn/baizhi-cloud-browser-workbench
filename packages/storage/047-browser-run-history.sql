CREATE INDEX IF NOT EXISTS cloud_browser_run_history
  ON cloud_browser_runs (created_at DESC, task_id DESC) WHERE slot IS NULL;
