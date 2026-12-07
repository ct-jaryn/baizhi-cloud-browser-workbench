ALTER TABLE cloud_workspace_external_model
  ADD COLUMN IF NOT EXISTS model_id uuid,
  ADD COLUMN IF NOT EXISTS model_revision integer;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_workspace_external_model'::regclass
    AND conname = 'external_model_selection_pair') THEN
    ALTER TABLE cloud_workspace_external_model ADD CONSTRAINT external_model_selection_pair
      CHECK ((model_id IS NULL AND model_revision IS NULL) OR
        (model_id IS NOT NULL AND model_revision IS NOT NULL AND model_revision > 0));
  END IF;
END $$;
