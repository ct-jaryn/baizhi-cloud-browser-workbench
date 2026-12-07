CREATE TABLE IF NOT EXISTS cloud_workspace_model_cost_months (
  org_id text NOT NULL,
  month date NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
  configured_requests bigint NOT NULL CHECK (configured_requests BETWEEN 1 AND 9007199254740991),
  estimated_requests bigint NOT NULL DEFAULT 0 CHECK (estimated_requests BETWEEN 0 AND configured_requests),
  estimated_cost_cny numeric(44,12) NOT NULL DEFAULT 0 CHECK (estimated_cost_cny >= 0),
  PRIMARY KEY (org_id,month)
);

ALTER TABLE cloud_workspace_model_requests
  ADD COLUMN IF NOT EXISTS cost_month date,
  ADD COLUMN IF NOT EXISTS input_cny_per_million numeric(13,6) CHECK (input_cny_per_million BETWEEN 0 AND 1000000),
  ADD COLUMN IF NOT EXISTS output_cny_per_million numeric(13,6) CHECK (output_cny_per_million BETWEEN 0 AND 1000000),
  ADD COLUMN IF NOT EXISTS estimated_cost_cny numeric(28,12);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='cloud_workspace_model_requests'::regclass
    AND conname='cloud_model_requests_cost_month') THEN
    ALTER TABLE cloud_workspace_model_requests
      ADD CONSTRAINT cloud_model_requests_cost_month FOREIGN KEY (org_id,cost_month) REFERENCES cloud_workspace_model_cost_months (org_id,month),
      ADD CONSTRAINT cloud_model_requests_pricing_shape CHECK (
        (cost_month IS NULL) = (input_cny_per_million IS NULL) AND
        (cost_month IS NULL) = (output_cny_per_million IS NULL) AND
        (cost_month IS NULL OR connection_id IS NOT NULL)
      ),
      ADD CONSTRAINT cloud_model_requests_cost_amount CHECK (estimated_cost_cny IS NOT DISTINCT FROM
        (input_cny_per_million*input_tokens + output_cny_per_million*output_tokens)*0.000001::numeric);
  END IF;
END $$;
