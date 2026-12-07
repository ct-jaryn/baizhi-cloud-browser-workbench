ALTER TABLE cloud_browser_runs
  ADD COLUMN IF NOT EXISTS create_request_frozen boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS create_request_egress_line_id text,
  ADD COLUMN IF NOT EXISTS create_retry_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'cloud_browser_runs'::regclass
    AND conname = 'cloud_browser_runs_slot_lifecycle_check') THEN
    -- A legacy startup event was committed in the same transaction as the outgoing line selection.
    UPDATE cloud_browser_runs b SET create_request_frozen=true,create_request_egress_line_id=b.egress_line_id
      WHERE b.status='starting' AND b.session_id IS NULL AND NOT b.create_request_frozen
        AND EXISTS (SELECT 1 FROM cloud_task_events e WHERE e.task_id=b.task_id AND e.type='browser.create_dispatched');
    ALTER TABLE cloud_browser_runs DROP CONSTRAINT IF EXISTS cloud_browser_runs_check;
    ALTER TABLE cloud_browser_runs ADD CONSTRAINT cloud_browser_runs_slot_lifecycle_check CHECK (
      (slot IS NULL) = (status IN ('released','failed')) OR
      (slot IS NULL AND status='starting' AND create_request_frozen AND session_id IS NULL
        AND NOT create_dispatched AND create_checks=0 AND NOT stop_requested AND cleanup_managed_by IS NULL)
    );
  END IF;
END
$$;
