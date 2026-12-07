ALTER TABLE cloud_tasks ADD COLUMN IF NOT EXISTS browser_search_attempts integer NOT NULL DEFAULT 0 CHECK (browser_search_attempts BETWEEN 0 AND 2);
ALTER TABLE cloud_tasks ADD COLUMN IF NOT EXISTS browser_search_blocked boolean NOT NULL DEFAULT false;
ALTER TABLE cloud_tasks ADD COLUMN IF NOT EXISTS browser_search_in_flight boolean NOT NULL DEFAULT false;
