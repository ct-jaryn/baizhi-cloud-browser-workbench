ALTER TABLE cloud_tasks
  ADD COLUMN IF NOT EXISTS browser_search_session_id text,
  ADD COLUMN IF NOT EXISTS browser_search_target_id text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_tasks'::regclass AND conname = 'cloud_tasks_browser_search_target_pair_check') THEN
    ALTER TABLE cloud_tasks ADD CONSTRAINT cloud_tasks_browser_search_target_pair_check
      CHECK ((browser_search_session_id IS NULL) = (browser_search_target_id IS NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_tasks'::regclass AND conname = 'cloud_tasks_browser_search_target_format_check') THEN
    ALTER TABLE cloud_tasks ADD CONSTRAINT cloud_tasks_browser_search_target_format_check
      CHECK (browser_search_target_id IS NULL OR browser_search_target_id ~ '^[A-Za-z0-9_-]{1,160}$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_tasks'::regclass AND conname = 'cloud_tasks_browser_search_target_pending_check') THEN
    ALTER TABLE cloud_tasks ADD CONSTRAINT cloud_tasks_browser_search_target_pending_check
      CHECK (browser_search_in_flight OR browser_search_target_id IS NULL);
  END IF;
END $$;
