-- Bootstrap replays this list on every start. Install only the latest platform
-- constraint so earlier allowlists cannot reject existing batches.
ALTER TABLE publishing_plan_runs DROP CONSTRAINT IF EXISTS publishing_plan_runs_platform_id_check;
ALTER TABLE publishing_plan_runs ADD CONSTRAINT publishing_plan_runs_platform_id_check
  CHECK (platform_id IN ('csdn','toutiao','juejin','weibo','cnblogs','medium','baijiahao','dayu','bilibili'));
