ALTER TABLE cloud_schedules ADD COLUMN IF NOT EXISTS task_mode_id text CHECK (task_mode_id ~ '^[a-z0-9][a-z0-9-]{0,79}$');
ALTER TABLE cloud_schedules ADD COLUMN IF NOT EXISTS model_id uuid;
ALTER TABLE cloud_schedules ADD COLUMN IF NOT EXISTS model_revision integer CHECK (model_revision > 0);
ALTER TABLE cloud_schedules DROP CONSTRAINT IF EXISTS cloud_schedules_model_binding_check;
ALTER TABLE cloud_schedules ADD CONSTRAINT cloud_schedules_model_binding_check
  CHECK ((model_id IS NULL) = (model_revision IS NULL));
