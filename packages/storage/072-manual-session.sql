-- 管理员手动打开的云浏览器会话：仍是 external 模式任务，用独立 purpose 区分，
-- 便于巡检跳过空闲计时、任务列表识别以及接口按范围授权。
ALTER TABLE cloud_tasks DROP CONSTRAINT IF EXISTS cloud_tasks_purpose_check;
ALTER TABLE cloud_tasks ADD CONSTRAINT cloud_tasks_purpose_check
  CHECK (purpose IS NULL OR (mode = 'external' AND purpose IN (
    'publication', 'publication_receipt', 'publication_prepare', 'publication_writing',
    'knowledge_preview', 'knowledge_analysis', 'memory_tidy', 'manual_session'
  )));
