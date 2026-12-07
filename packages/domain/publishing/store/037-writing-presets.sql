CREATE TABLE IF NOT EXISTS publishing_writing_preset_configs (
  org_id text PRIMARY KEY,
  revision integer NOT NULL CHECK (revision > 0),
  rules jsonb NOT NULL CHECK (jsonb_typeof(rules) = 'object'),
  platform_defaults jsonb NOT NULL CHECK (jsonb_typeof(platform_defaults) = 'object'),
  account_defaults jsonb NOT NULL CHECK (jsonb_typeof(account_defaults) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS publishing_writing_preset_requests (
  org_id text NOT NULL REFERENCES publishing_writing_preset_configs(org_id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  request_id text NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, actor_id, request_id)
);
