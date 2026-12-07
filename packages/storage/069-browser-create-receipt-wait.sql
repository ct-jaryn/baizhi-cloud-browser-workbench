-- A close without the original session ID cannot query the supplier. Keep its
-- resources reserved and wake the same job when the original receipt is saved.
DO $$
DECLARE
  candidate_task_id uuid;
BEGIN
  FOR candidate_task_id IN
    SELECT t.id FROM cloud_tasks t JOIN cloud_browser_runs b ON b.task_id=t.id
    WHERE b.status='release_pending' AND b.slot IS NOT NULL AND b.create_dispatched AND b.session_id IS NULL
      AND EXISTS (SELECT 1 FROM cloud_jobs j WHERE j.task_id=t.id AND j.kind='close' AND j.status='queued'
        AND j.browser_wait_reason='release_confirmation' AND isfinite(j.available_at))
    ORDER BY t.id FOR UPDATE OF t
  LOOP
    -- A late receipt holds the same task lock. Recheck the browser and job in
    -- a fresh statement after acquiring it, before touching the queued close.
    WITH parked AS (
      UPDATE cloud_jobs j SET available_at='infinity'::timestamptz
      FROM cloud_browser_runs b
      WHERE j.task_id=candidate_task_id AND j.task_id=b.task_id AND j.kind='close' AND j.status='queued'
        AND j.browser_wait_reason='release_confirmation' AND isfinite(j.available_at)
        AND b.status='release_pending' AND b.slot IS NOT NULL AND b.create_dispatched AND b.session_id IS NULL
      RETURNING j.task_id,j.id
    )
    INSERT INTO cloud_task_events (task_id,type,data)
    SELECT task_id,'task.deferred',jsonb_build_object('jobId',id,'reason','release_confirmation','awaitingCreateReceipt',true)
    FROM parked;
  END LOOP;
END
$$;
