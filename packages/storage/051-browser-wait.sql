ALTER TABLE cloud_jobs ADD COLUMN IF NOT EXISTS browser_wait_reason text
  CHECK (browser_wait_reason IN ('browser_capacity', 'provider_throttled', 'session_starting', 'control_pending'));
