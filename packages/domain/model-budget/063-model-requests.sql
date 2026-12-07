CREATE TABLE IF NOT EXISTS cloud_workspace_model_requests (
  org_id text NOT NULL,
  id uuid NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  source text NOT NULL CHECK (source IN ('agent','collection','goal_polish','knowledge_analysis','memory_tidy','publication_writing','connection_test')),
  model text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 512),
  connection_id uuid,
  connection_revision integer CHECK (connection_revision > 0),
  connection_name text CHECK (char_length(connection_name) BETWEEN 1 AND 240),
  task_id uuid,
  estimated_tokens bigint NOT NULL CHECK (estimated_tokens BETWEEN 1 AND 9007199254740991),
  outcome text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending','completed','incomplete','failed','rate_limited','unconfirmed','not_sent')),
  duration_ms integer CHECK (duration_ms >= 0),
  http_status integer CHECK (http_status BETWEEN 100 AND 599),
  reason text CHECK (reason IN ('model_output_length','model_output_filtered','model_calls_incomplete','model_finish_unconfirmed',
    'model_response_invalid','model_response_interrupted','model_rate_limited','model_unreachable','model_request_failed','model_request_not_sent')),
  total_tokens bigint CHECK (total_tokens BETWEEN 1 AND 9007199254740991),
  input_tokens bigint CHECK (input_tokens BETWEEN 0 AND total_tokens),
  output_tokens bigint CHECK (output_tokens BETWEEN 0 AND total_tokens),
  CHECK ((connection_id IS NULL) = (connection_revision IS NULL) AND (connection_id IS NOT NULL OR connection_name IS NULL)),
  CHECK ((outcome='pending') = (duration_ms IS NULL)),
  CHECK (total_tokens IS NOT NULL OR (input_tokens IS NULL AND output_tokens IS NULL)),
  CHECK (input_tokens IS NULL OR output_tokens IS NULL OR input_tokens+output_tokens=total_tokens),
  PRIMARY KEY (org_id,id)
);

CREATE UNIQUE INDEX IF NOT EXISTS cloud_model_requests_recent ON cloud_workspace_model_requests (org_id,seq DESC);
CREATE INDEX IF NOT EXISTS cloud_model_requests_by_model ON cloud_workspace_model_requests (org_id,model,seq DESC);
CREATE INDEX IF NOT EXISTS cloud_model_requests_by_source ON cloud_workspace_model_requests (org_id,source,seq DESC);
CREATE INDEX IF NOT EXISTS cloud_model_requests_by_outcome ON cloud_workspace_model_requests (org_id,outcome,seq DESC);
