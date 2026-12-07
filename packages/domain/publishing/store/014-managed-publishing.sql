ALTER TABLE cloud_tasks ADD COLUMN IF NOT EXISTS purpose text;
ALTER TABLE cloud_tasks DROP CONSTRAINT IF EXISTS cloud_tasks_check;
-- Migration 035 defines the current purpose and kind constraints. The runner
-- replays earlier migrations, so restoring obsolete checks here rejects newer rows.
