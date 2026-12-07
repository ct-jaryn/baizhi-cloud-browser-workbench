CREATE TABLE IF NOT EXISTS cloud_library_restore_sections (
  org_id text NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  section text NOT NULL CHECK (section IN ('projects','memoryGroups')),
  mapping jsonb NOT NULL CHECK (jsonb_typeof(mapping)='object'),
  PRIMARY KEY(org_id,digest,section)
);

CREATE TABLE IF NOT EXISTS cloud_library_restore_requests (
  org_id text NOT NULL,
  actor_id text NOT NULL,
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 8 AND 128),
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  sections text[] NOT NULL,
  result jsonb NOT NULL CHECK (jsonb_typeof(result)='object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,actor_id,request_id)
);
