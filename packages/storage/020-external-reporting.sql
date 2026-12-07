CREATE INDEX IF NOT EXISTS cloud_tasks_external_actor_history
  ON cloud_tasks(org_id,actor_id,created_at DESC,id DESC)
  WHERE mode='external' AND purpose IS NULL;
