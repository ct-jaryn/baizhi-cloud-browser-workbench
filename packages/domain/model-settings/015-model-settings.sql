CREATE TABLE IF NOT EXISTS cloud_model_connections (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 480),
  endpoint text NOT NULL CHECK (octet_length(endpoint) BETWEEN 1 AND 2048),
  model text NOT NULL CHECK (octet_length(model) BETWEEN 1 AND 1024),
  api_key_encrypted text,
  vision boolean NOT NULL DEFAULT false,
  max_context_tokens integer NOT NULL DEFAULT 128000 CHECK (max_context_tokens BETWEEN 1024 AND 1000000),
  token_budget integer NOT NULL DEFAULT 30000 CHECK (token_budget BETWEEN 1000 AND 500000),
  request_max_tokens integer NOT NULL DEFAULT 1600 CHECK (request_max_tokens BETWEEN 1 AND 1600),
  archived boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (request_max_tokens < max_context_tokens AND request_max_tokens <= token_budget)
);
CREATE INDEX IF NOT EXISTS cloud_model_connections_org
  ON cloud_model_connections (org_id, archived, updated_at DESC, id);
