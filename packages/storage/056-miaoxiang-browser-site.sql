ALTER TABLE cloud_browser_runs ADD COLUMN IF NOT EXISTS exclusive_site text CHECK (exclusive_site = 'miaoxiang');
ALTER TABLE cloud_jobs ADD COLUMN IF NOT EXISTS browser_site text CHECK (browser_site = 'miaoxiang');

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='cloud_jobs'::regclass
    AND conname='cloud_jobs_browser_wait_reason_v2_check') THEN
    ALTER TABLE cloud_jobs DROP CONSTRAINT IF EXISTS cloud_jobs_browser_wait_reason_check;
    ALTER TABLE cloud_jobs ADD CONSTRAINT cloud_jobs_browser_wait_reason_v2_check
      CHECK (browser_wait_reason IN ('browser_capacity', 'provider_throttled', 'session_starting', 'control_pending', 'site_busy'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS cloud_jobs_browser_site_queue ON cloud_jobs (browser_site, seq)
  WHERE browser_site IS NOT NULL AND status IN ('queued', 'running');

-- Existing occupied runs keep their scope through upgrades and Worker changes.
UPDATE cloud_browser_runs b SET exclusive_site='miaoxiang'
WHERE b.slot IS NOT NULL AND b.exclusive_site IS NULL AND (
  EXISTS (
    SELECT 1 FROM cloud_jobs j WHERE j.task_id=b.task_id AND j.status IN ('running','done') AND (
      (j.kind='agent' AND j.payload->>'taskModeId'='douyin-music') OR (j.kind='tool' AND (
        j.payload->>'name' IN ('miaoxiang_generate','miaoxiang_song_status') OR
        (j.payload->>'name' IN ('tabs_create','navigate') AND
          j.payload->'args'->>'url' ~* '^https://music[.]douyin[.]com(:443)?([/?#]|$)')
      ))
    )
  ) OR EXISTS (SELECT 1 FROM cloud_task_events e WHERE e.task_id=b.task_id AND
    e.type='agent.mode' AND e.data->>'taskModeId'='douyin-music')
);

UPDATE cloud_jobs j SET browser_site='miaoxiang'
WHERE j.browser_site IS NULL AND j.status IN ('queued','running') AND (
  (j.kind='agent' AND j.payload->>'taskModeId'='douyin-music') OR
  (j.kind='tool' AND (
    j.payload->>'name' IN ('miaoxiang_generate','miaoxiang_song_status') OR
    (j.payload->>'name' IN ('tabs_create','navigate') AND j.payload->'args'->>'url' ~* '^https://music[.]douyin[.]com(:443)?([/?#]|$)')
  ))
);
