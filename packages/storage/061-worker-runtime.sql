CREATE TABLE IF NOT EXISTS cloud_worker_runtime (
  worker_id text PRIMARY KEY CHECK (char_length(worker_id) BETWEEN 1 AND 128),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_heartbeat_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  stopped_at timestamptz,
  connection_limit integer NOT NULL CHECK (connection_limit BETWEEN 1 AND 100),
  active_jobs integer NOT NULL CHECK (active_jobs >= 0),
  browser_configured boolean NOT NULL,
  CHECK (stopped_at IS NULL OR stopped_at >= started_at)
);

CREATE INDEX IF NOT EXISTS cloud_worker_runtime_heartbeat ON cloud_worker_runtime (last_heartbeat_at DESC);
