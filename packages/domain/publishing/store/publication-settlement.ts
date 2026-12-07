import type { PoolClient } from 'pg';

type PublicationSettlement = {
  task_status: string; job_pending: boolean; browser_status: string | null; browser_slot: number | null;
  session_id: string | null; create_dispatched: boolean | null; submission_state: string | null; formal_receipt: boolean | null;
  manual_reviewed: boolean; error_code: string | null;
};

export async function readPublicationSettlement(db: PoolClient, orgId: string, taskId: string, submissionId: string | null, draftId: string) {
  const { rows: [child] } = await db.query<PublicationSettlement>(`SELECT t.status AS task_status,b.status AS browser_status,b.slot AS browser_slot,
    b.session_id,b.create_dispatched,s.state AS submission_state,s.manual_reviewed_at IS NOT NULL AS manual_reviewed,
    s.dispatched_at IS NOT NULL AND s.receipt->>'simulated'='false' AND s.receipt->>'status'=s.state AS formal_receipt,
    EXISTS(SELECT 1 FROM cloud_jobs j WHERE j.task_id=t.id AND j.status IN ('queued','running')) AS job_pending,
    (SELECT j.result->>'code' FROM cloud_jobs j WHERE j.task_id=t.id AND j.kind IN ('publication','publication_prepare')
      AND j.status='failed' ORDER BY j.seq DESC LIMIT 1) AS error_code
    FROM cloud_tasks t LEFT JOIN cloud_browser_runs b ON b.task_id=t.id
    LEFT JOIN publishing_submissions s ON s.id=$3 AND s.task_id=t.id AND s.org_id=t.org_id AND s.draft_id=$4
    WHERE t.org_id=$1 AND t.id=$2 FOR SHARE OF t`, [orgId, taskId, submissionId, draftId]);
  return child;
}

export function safelyClosedPublication(child: PublicationSettlement) {
  return child.browser_slot === null && (child.browser_status === null ||
    child.browser_status === 'released' && Boolean(child.session_id) ||
    child.browser_status === 'failed' && (Boolean(child.session_id) || child.create_dispatched === false));
}

export function acceptedAndReleased(child: PublicationSettlement) {
  return child.task_status === 'done' && child.browser_status === 'released' && Boolean(child.formal_receipt) &&
    (child.submission_state === 'submitted' || child.submission_state === 'published');
}
