ALTER TABLE cloud_tasks ADD COLUMN IF NOT EXISTS miaoxiang_batch jsonb;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='cloud_tasks'::regclass
      AND conname='cloud_tasks_miaoxiang_batch_check') THEN
    ALTER TABLE cloud_tasks ADD CONSTRAINT cloud_tasks_miaoxiang_batch_check
      CHECK (CASE jsonb_typeof(miaoxiang_batch)
        WHEN 'array' THEN mode='external' AND jsonb_array_length(miaoxiang_batch) BETWEEN 1 AND 10
        ELSE miaoxiang_batch IS NULL
      END);
  END IF;
END $$;
