CREATE TABLE IF NOT EXISTS cloud_collection_datasets (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  name text NOT NULL,
  description text NOT NULL,
  dedupe_fields jsonb NOT NULL,
  current_schema_version integer NOT NULL DEFAULT 0,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(org_id,id)
);

CREATE TABLE IF NOT EXISTS cloud_collection_schemas (
  org_id text NOT NULL,
  dataset_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  fields jsonb NOT NULL,
  schema_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id,dataset_id,version),
  FOREIGN KEY (org_id,dataset_id) REFERENCES cloud_collection_datasets(org_id,id)
);

CREATE TABLE IF NOT EXISTS cloud_collection_tasks (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  dataset_id uuid NOT NULL,
  schema_version integer NOT NULL,
  config jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(org_id,id),
  FOREIGN KEY (org_id,dataset_id,schema_version) REFERENCES cloud_collection_schemas(org_id,dataset_id,version)
);
CREATE INDEX IF NOT EXISTS cloud_collection_tasks_org ON cloud_collection_tasks(org_id,updated_at DESC,id);

CREATE TABLE IF NOT EXISTS cloud_collection_runs (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  task_id uuid NOT NULL,
  dataset_id uuid NOT NULL,
  schema_version integer NOT NULL,
  idempotency_key text NOT NULL,
  task_snapshot jsonb NOT NULL,
  schema_snapshot jsonb NOT NULL,
  dedupe_fields jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','stopping','completed','partial','failed','recoverable','stopped')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  UNIQUE(org_id,id),
  UNIQUE(org_id,task_id,idempotency_key),
  FOREIGN KEY (org_id,task_id) REFERENCES cloud_collection_tasks(org_id,id),
  FOREIGN KEY (org_id,dataset_id,schema_version) REFERENCES cloud_collection_schemas(org_id,dataset_id,version)
);
CREATE UNIQUE INDEX IF NOT EXISTS cloud_collection_runs_active ON cloud_collection_runs(org_id,task_id)
  WHERE status IN ('pending','running','stopping');
CREATE INDEX IF NOT EXISTS cloud_collection_runs_history ON cloud_collection_runs(org_id,updated_at DESC,id);

CREATE TABLE IF NOT EXISTS cloud_collection_sources (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  run_id uuid NOT NULL,
  source_index integer NOT NULL CHECK (source_index >= 0),
  source_url text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','dispatching','running','completed','failed','stopped')),
  attempt integer NOT NULL DEFAULT 1,
  task_key text NOT NULL UNIQUE,
  workbench_task_id uuid UNIQUE REFERENCES cloud_tasks(id),
  dispatch_lease uuid,
  dispatch_until timestamptz,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  failure_code text,
  counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  ended_at timestamptz,
  UNIQUE (run_id,source_index),
  FOREIGN KEY (org_id,run_id) REFERENCES cloud_collection_runs(org_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS cloud_collection_sources_running ON cloud_collection_sources(run_id)
  WHERE status IN ('dispatching','running');
CREATE INDEX IF NOT EXISTS cloud_collection_sources_due ON cloud_collection_sources(available_at,created_at,id)
  WHERE status IN ('pending','dispatching','running');

CREATE TABLE IF NOT EXISTS cloud_collection_records (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  dataset_id uuid NOT NULL,
  schema_version integer NOT NULL,
  identity_key text,
  content_hash text NOT NULL,
  data jsonb NOT NULL,
  source_url text NOT NULL,
  first_seen_run_id uuid NOT NULL,
  last_seen_run_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deleted_at timestamptz,
  FOREIGN KEY (org_id,dataset_id,schema_version) REFERENCES cloud_collection_schemas(org_id,dataset_id,version),
  FOREIGN KEY (org_id,first_seen_run_id) REFERENCES cloud_collection_runs(org_id,id),
  FOREIGN KEY (org_id,last_seen_run_id) REFERENCES cloud_collection_runs(org_id,id),
  UNIQUE (org_id,dataset_id,identity_key)
);
CREATE INDEX IF NOT EXISTS cloud_collection_records_page ON cloud_collection_records(org_id,dataset_id,created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS cloud_collection_unique_values (
  org_id text NOT NULL,
  dataset_id uuid NOT NULL,
  field_name text NOT NULL,
  value_hash text NOT NULL,
  record_id uuid NOT NULL REFERENCES cloud_collection_records(id),
  PRIMARY KEY (org_id,dataset_id,field_name,value_hash),
  UNIQUE(record_id,field_name),
  FOREIGN KEY (org_id,dataset_id) REFERENCES cloud_collection_datasets(org_id,id)
);

CREATE TABLE IF NOT EXISTS cloud_collection_sightings (
  run_id uuid NOT NULL,
  source_index integer NOT NULL,
  row_index integer NOT NULL,
  record_id uuid NOT NULL REFERENCES cloud_collection_records(id),
  outcome text NOT NULL CHECK (outcome IN ('inserted','updated','duplicate')),
  PRIMARY KEY(run_id,source_index,row_index),
  FOREIGN KEY (run_id,source_index) REFERENCES cloud_collection_sources(run_id,source_index)
);
CREATE INDEX IF NOT EXISTS cloud_collection_sightings_record ON cloud_collection_sightings(record_id,run_id);
