-- 部署级云浏览器凭据。环境变量 CAPYBROWSER_API_KEY 仍然可用；
-- 管理员在「运行配置 → 云浏览器连接」保存后，这一行优先，
-- API 与 Worker 会在数秒内切换到新凭据，不需要重启进程。
CREATE TABLE IF NOT EXISTS cloud_browser_credentials (
  id text PRIMARY KEY CHECK (id = 'default'),
  api_key_encrypted text NOT NULL,
  verified_at timestamptz,
  verified_account text,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0)
);
