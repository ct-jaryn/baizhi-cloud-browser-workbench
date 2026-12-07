-- 云浏览器凭据由页面保存时，把变更写入工作区审计。
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_operations_audit'::regclass
      AND conname = 'cloud_operations_audit_action_v7_check'
  ) THEN
    ALTER TABLE cloud_operations_audit DROP CONSTRAINT cloud_operations_audit_action_v7_check;
    ALTER TABLE cloud_operations_audit ADD CONSTRAINT cloud_operations_audit_action_v8_check
      CHECK (action IN ('backup.exported','backup.dry_run','backup.rejected','backup.applied','browser.capacity.updated',
        'model.budget.updated','browser.budget.updated','browser.search.updated','external.model.updated',
        'browser.credential.saved','browser.credential.cleared'));
  END IF;
END $$;
