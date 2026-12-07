CREATE TABLE IF NOT EXISTS cloud_browser_control_grants (
  task_id uuid PRIMARY KEY REFERENCES cloud_browser_runs(task_id) ON DELETE CASCADE,
  session_id text NOT NULL,
  revision integer NOT NULL CHECK (revision >= 0),
  receipt jsonb NOT NULL CHECK (jsonb_typeof(receipt) = 'object' AND octet_length(receipt::text) <= 2048),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
