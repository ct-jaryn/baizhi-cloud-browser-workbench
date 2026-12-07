DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_operations_audit'::regclass AND conname = 'cloud_operations_audit_action_check') THEN
    ALTER TABLE cloud_operations_audit DROP CONSTRAINT cloud_operations_audit_action_check;
    ALTER TABLE cloud_operations_audit ADD CONSTRAINT cloud_operations_audit_action_v2_check
      CHECK (action IN ('backup.exported','backup.dry_run','backup.rejected','backup.applied'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS cloud_operations_dry_run_digest
  ON cloud_operations_audit(org_id,actor_id,(detail->>'digest'),created_at DESC) WHERE action='backup.dry_run';

CREATE TABLE IF NOT EXISTS cloud_config_import_sections (
  org_id text NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  section text NOT NULL CHECK (section IN ('schedules','collectionConfig')),
  actor_id text NOT NULL,
  mapping jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,digest,section)
);

CREATE TABLE IF NOT EXISTS cloud_config_import_requests (
  org_id text NOT NULL,
  actor_id text NOT NULL,
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 8 AND 128),
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  sections text[] NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(org_id,actor_id,request_id)
);
