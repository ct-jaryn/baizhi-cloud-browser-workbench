ALTER TABLE cloud_schedules ADD COLUMN IF NOT EXISTS variants jsonb;
ALTER TABLE cloud_schedules ADD COLUMN IF NOT EXISTS rotation text;
ALTER TABLE cloud_schedules DROP CONSTRAINT IF EXISTS cloud_schedules_rotation_check;
ALTER TABLE cloud_schedules ADD CONSTRAINT cloud_schedules_rotation_check CHECK (rotation IN ('ordered','random','fanout'));
ALTER TABLE cloud_schedules ADD COLUMN IF NOT EXISTS variant_sequence jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE cloud_schedules ADD COLUMN IF NOT EXISTS last_variant_index integer CHECK (last_variant_index BETWEEN 0 AND 7);
ALTER TABLE cloud_schedule_runs ADD COLUMN IF NOT EXISTS variant_index integer CHECK (variant_index BETWEEN 0 AND 7);
ALTER TABLE cloud_schedule_runs ADD COLUMN IF NOT EXISTS variant_title text;
ALTER TABLE cloud_schedule_runs ADD COLUMN IF NOT EXISTS trigger_slot integer NOT NULL DEFAULT 0 CHECK (trigger_slot BETWEEN 0 AND 7);
ALTER TABLE cloud_schedule_runs ADD COLUMN IF NOT EXISTS batch_id uuid;
ALTER TABLE cloud_schedule_runs ADD COLUMN IF NOT EXISTS batch_size integer CHECK (batch_size BETWEEN 2 AND 8);
CREATE UNIQUE INDEX IF NOT EXISTS cloud_schedule_runs_trigger_members
  ON cloud_schedule_runs (schedule_id, trigger, trigger_key, trigger_slot);
ALTER TABLE cloud_schedule_runs DROP CONSTRAINT IF EXISTS cloud_schedule_runs_schedule_id_trigger_trigger_key_key;
