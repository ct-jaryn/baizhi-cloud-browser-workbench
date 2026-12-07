DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='cloud_jobs'::regclass
      AND conname='cloud_jobs_browser_wait_reason_v2_check'
      AND position('release_confirmation' IN pg_get_constraintdef(oid)) > 0
  ) THEN
    ALTER TABLE cloud_jobs DROP CONSTRAINT IF EXISTS cloud_jobs_browser_wait_reason_v2_check;
    ALTER TABLE cloud_jobs ADD CONSTRAINT cloud_jobs_browser_wait_reason_v2_check CHECK (
      browser_wait_reason IN ('browser_capacity','provider_throttled','session_starting','control_pending','site_busy')
      OR (browser_wait_reason='release_confirmation' AND kind='close')
    );
  END IF;
END $$;
