ALTER TABLE cloud_model_connections
  ADD COLUMN IF NOT EXISTS input_cny_per_million numeric(13,6),
  ADD COLUMN IF NOT EXISTS output_cny_per_million numeric(13,6);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_model_connections'::regclass
    AND conname = 'cloud_model_connections_pricing_check') THEN
    ALTER TABLE cloud_model_connections ADD CONSTRAINT cloud_model_connections_pricing_check CHECK (
      (input_cny_per_million IS NULL AND output_cny_per_million IS NULL) OR
      (input_cny_per_million IS NOT NULL AND output_cny_per_million IS NOT NULL AND
        input_cny_per_million BETWEEN 0 AND 1000000 AND output_cny_per_million BETWEEN 0 AND 1000000)
    );
  END IF;
END $$;
