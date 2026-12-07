ALTER TABLE cloud_config_import_sections DROP CONSTRAINT IF EXISTS cloud_config_import_sections_section_check;
ALTER TABLE cloud_config_import_sections ADD CONSTRAINT cloud_config_import_sections_section_check
  CHECK (section IN ('schedules','collectionConfig','collectionData'));

ALTER TABLE cloud_collection_tasks ADD COLUMN IF NOT EXISTS history_only boolean NOT NULL DEFAULT false;
ALTER TABLE cloud_collection_tasks DROP CONSTRAINT IF EXISTS cloud_collection_tasks_history_only_check;
ALTER TABLE cloud_collection_tasks ADD CONSTRAINT cloud_collection_tasks_history_only_check
  CHECK (NOT history_only OR (config->>'enabled' IS NOT DISTINCT FROM 'false' AND NOT (config ?| ARRAY['profileId','egressLineId'])));

ALTER TABLE cloud_collection_runs ADD COLUMN IF NOT EXISTS history_only boolean NOT NULL DEFAULT false;
ALTER TABLE cloud_collection_runs DROP CONSTRAINT IF EXISTS cloud_collection_runs_history_only_check;
ALTER TABLE cloud_collection_runs ADD CONSTRAINT cloud_collection_runs_history_only_check
  CHECK (NOT history_only OR status IN ('completed','partial','failed','stopped'));

ALTER TABLE cloud_collection_records ALTER COLUMN source_url DROP NOT NULL;
