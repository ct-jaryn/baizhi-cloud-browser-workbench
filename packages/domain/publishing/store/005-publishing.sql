CREATE TABLE IF NOT EXISTS publishing_accounts (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  platform_id text NOT NULL,
  platform_account_id text NOT NULL,
  profile_id text NOT NULL,
  display_name text NOT NULL,
  identity_job_id uuid NOT NULL REFERENCES cloud_jobs (id) ON DELETE RESTRICT,
  verified_at timestamptz NOT NULL,
  archived boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (org_id, platform_id, platform_account_id),
  UNIQUE (org_id, platform_id, profile_id),
  UNIQUE (identity_job_id)
);

CREATE TABLE IF NOT EXISTS publishing_drafts (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  account_id uuid NOT NULL REFERENCES publishing_accounts (id) ON DELETE RESTRICT,
  created_by text NOT NULL,
  create_key text NOT NULL,
  create_hash text NOT NULL,
  content jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','archived','authorized','submitting','unknown','submitted','published','rejected')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (org_id, created_by, create_key)
);
CREATE INDEX IF NOT EXISTS publishing_drafts_org ON publishing_drafts (org_id, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS publishing_plans (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  account_id uuid NOT NULL REFERENCES publishing_accounts (id) ON DELETE RESTRICT,
  created_by text NOT NULL,
  create_key text NOT NULL,
  create_hash text NOT NULL,
  label text NOT NULL,
  draft_ids uuid[] NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','paused','archived')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (org_id, created_by, create_key)
);
CREATE INDEX IF NOT EXISTS publishing_plans_org ON publishing_plans (org_id, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS publishing_submissions (
  id uuid PRIMARY KEY,
  org_id text NOT NULL,
  draft_id uuid NOT NULL REFERENCES publishing_drafts (id) ON DELETE RESTRICT,
  account_id uuid NOT NULL REFERENCES publishing_accounts (id) ON DELETE RESTRICT,
  task_id uuid NOT NULL REFERENCES cloud_tasks (id) ON DELETE RESTRICT,
  content_revision integer NOT NULL CHECK (content_revision > 0),
  authorizing_actor_id text NOT NULL,
  authorize_key text NOT NULL,
  content_snapshot jsonb NOT NULL,
  body_fingerprint text,
  dispatch_fence integer CHECK (dispatch_fence > 0),
  state text NOT NULL DEFAULT 'authorized' CHECK (state IN ('authorized','revoked','dispatching','unknown','submitted','published','rejected')),
  authorized_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  dispatched_at timestamptz,
  dispatch_job_id uuid REFERENCES cloud_jobs (id) ON DELETE RESTRICT,
  verification_task_id uuid REFERENCES cloud_tasks (id) ON DELETE RESTRICT,
  baseline jsonb,
  expected_platform_article_id text,
  receipt jsonb,
  last_observed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (org_id, authorizing_actor_id, authorize_key),
  CHECK ((dispatched_at IS NULL) = (dispatch_job_id IS NULL)),
  CHECK ((dispatched_at IS NULL) = (dispatch_fence IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS publishing_active_intent_draft ON publishing_submissions (draft_id) WHERE state <> 'revoked';
CREATE UNIQUE INDEX IF NOT EXISTS publishing_active_intent_task ON publishing_submissions (task_id) WHERE state <> 'revoked';
CREATE UNIQUE INDEX IF NOT EXISTS publishing_active_verification_task ON publishing_submissions (verification_task_id)
  WHERE verification_task_id IS NOT NULL;
ALTER TABLE publishing_submissions
  ADD COLUMN IF NOT EXISTS manual_reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS manual_review_note text CHECK (length(manual_review_note) BETWEEN 1 AND 500);
CREATE UNIQUE INDEX IF NOT EXISTS publishing_account_unreviewed_dispatch_guard ON publishing_submissions (account_id)
  WHERE state IN ('dispatching','unknown') AND manual_reviewed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS publishing_account_content_guard ON publishing_submissions (account_id, body_fingerprint)
  WHERE dispatched_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS publishing_receipts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  submission_id uuid NOT NULL REFERENCES publishing_submissions (id) ON DELETE RESTRICT,
  account_id uuid NOT NULL REFERENCES publishing_accounts (id) ON DELETE RESTRICT,
  platform_article_id text,
  status text NOT NULL CHECK (status IN ('submitted','published','rejected')),
  projection jsonb NOT NULL,
  observed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (submission_id, status)
);
CREATE INDEX IF NOT EXISTS publishing_receipts_org ON publishing_receipts (org_id, id DESC);

CREATE TABLE IF NOT EXISTS publishing_receipt_ownership (
  account_id uuid NOT NULL REFERENCES publishing_accounts (id) ON DELETE RESTRICT,
  platform_article_id text NOT NULL,
  submission_id uuid NOT NULL REFERENCES publishing_submissions (id) ON DELETE RESTRICT,
  PRIMARY KEY (account_id, platform_article_id),
  UNIQUE (submission_id)
);

CREATE TABLE IF NOT EXISTS publishing_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL,
  entity_id uuid NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS publishing_audit_org ON publishing_audit (org_id, id DESC);
