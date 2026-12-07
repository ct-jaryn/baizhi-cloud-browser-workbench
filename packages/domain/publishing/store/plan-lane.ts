import type { PoolClient } from 'pg';
import { AppError } from '../../../contracts/index.ts';
import { PLAN_START_GRACE_MS, planWriteWindowError } from './schedule-window.ts';

type LaneRow = { run_status: string; platform_id: string; item_id: string | null; item_status: string | null;
  draft_id: string | null; draft_revision: number | null; task_id: string | null };
const busy = () => new AppError('publishing_plan_account_busy', '此发布账号已有活动工作，请在原稿或稿件计划中继续。', 409);
const unsettledSubmission = `(s.state IN ('authorized','dispatching') OR s.state='unknown' AND s.manual_reviewed_at IS NULL
  OR t.status IN ('queued','running') OR b.slot IS NOT NULL
  OR EXISTS (SELECT 1 FROM cloud_jobs pending WHERE pending.task_id=t.id AND pending.status IN ('queued','running'))
  OR b.status='failed' AND b.session_id IS NULL AND b.create_dispatched
  OR b.session_id IS NOT NULL AND b.status NOT IN ('released','failed'))`;
export const linkedAutomaticSubmission = `EXISTS (
  SELECT 1 FROM publishing_writing_runs w JOIN publishing_writing_plans p ON p.id=w.plan_id
  WHERE w.publication_submission_id=s.id AND w.publication_task_id=s.task_id AND w.draft_id=s.draft_id
    AND w.draft_revision=s.content_revision AND p.org_id=s.org_id AND p.account_id=s.account_id
)`;
export const activePlanAccountLane = `(r.status IN ('running','stopping') OR r.status='paused'
  AND (r.started_at IS NOT NULL OR r.scheduled_at IS NULL AND r.daily_schedule IS NULL AND r.wait_reason IS DISTINCT FROM 'medium_cooldown'))`;

export async function hasDraftReservation(client: PoolClient, orgId: string, draftIds: string[]) {
  const row = await client.query(`SELECT 1 FROM publishing_plan_run_items i JOIN publishing_plan_runs r ON r.id=i.run_id
    WHERE r.org_id=$1 AND i.draft_id=ANY($2::uuid[]) AND i.status='pending'
      AND (r.status='scheduled' OR r.status='paused'
        AND (r.scheduled_at IS NOT NULL OR r.daily_schedule IS NOT NULL OR r.wait_reason='medium_cooldown') AND r.started_at IS NULL) LIMIT 1`, [orgId, draftIds]);
  return Boolean(row.rowCount);
}

/** The caller holds the common organization publishing lock. */
export async function assertPlanWrite(client: PoolClient, orgId: string, accountId: string,
  target: { draftId: string; revision: number; itemId?: string; preparationTaskId?: string }) {
  const automatic = await client.query(`SELECT 1 FROM publishing_writing_runs w JOIN publishing_writing_plans p ON p.id=w.plan_id
    JOIN publishing_submissions s ON s.id=w.publication_submission_id AND s.task_id=w.publication_task_id AND s.org_id=p.org_id
    JOIN cloud_tasks t ON t.id=s.task_id LEFT JOIN cloud_browser_runs b ON b.task_id=t.id
    WHERE p.org_id=$1 AND (p.account_id=$2 OR s.account_id=$2) AND ${unsettledSubmission} LIMIT 1`, [orgId, accountId]);
  if (automatic.rowCount) throw busy();
  const { rows: [lane] } = await client.query<LaneRow>(`SELECT r.status AS run_status,r.platform_id,i.id AS item_id,i.status AS item_status,
    i.draft_id,i.draft_revision,i.task_id FROM publishing_plan_runs r LEFT JOIN LATERAL (
      SELECT id,status,draft_id,draft_revision,task_id FROM publishing_plan_run_items WHERE run_id=r.id
        AND status IN ('pending','active') ORDER BY position LIMIT 1
    ) i ON true WHERE r.org_id=$1 AND r.account_id=$2 AND ${activePlanAccountLane}`, [orgId, accountId]);
  if (!lane && !target.itemId && !await hasDraftReservation(client, orgId, [target.draftId])) return;
  if (!lane || lane.draft_id !== target.draftId || lane.draft_revision !== target.revision) throw busy();
  if (target.itemId && lane.run_status === 'running' && lane.item_id === target.itemId && lane.item_status === 'pending' && !lane.task_id) return;
  if (!target.itemId && target.preparationTaskId && ['toutiao', 'juejin', 'medium', 'baijiahao', 'dayu', 'bilibili'].includes(lane.platform_id) && lane.run_status === 'running' &&
      lane.item_status === 'active' && lane.task_id === target.preparationTaskId) return;
  throw busy();
}

export async function attachPlanSubmission(client: PoolClient, taskId: string, submissionId: string) {
  await client.query(`UPDATE publishing_plan_run_items SET submission_id=$2 WHERE task_id=$1 AND status='active' AND submission_id IS NULL`,
    [taskId, submissionId]);
}

export async function isPlanStopping(client: PoolClient, orgId: string, taskId: string) {
  const row = await client.query(`SELECT 1 FROM publishing_plan_run_items i JOIN publishing_plan_runs r ON r.id=i.run_id
    WHERE r.org_id=$1 AND i.task_id=$2 AND r.status IN ('stopping','stopped')
    UNION ALL
    SELECT 1 FROM publishing_writing_runs w JOIN publishing_writing_plans p ON p.id=w.plan_id
    WHERE p.org_id=$1 AND w.publication_task_id=$2 AND p.status='stopped' LIMIT 1`, [orgId, taskId]);
  return Boolean(row.rowCount);
}

export async function assertAutoPublicationAuthority(client: PoolClient, scope: {
  orgId: string; taskId: string; submissionId: string; draftId: string; draftRevision: number; tags: unknown;
  account: { id: string; platform_id: string; revision: number; archived: boolean };
}) {
  const { orgId, taskId, submissionId, draftId, draftRevision, account } = scope;
  const { rows } = await client.query<{ org_id: string; account_id: string; draft_id: string | null; draft_revision: number | null;
    publication_task_id: string | null; publication_submission_id: string | null; authorization: unknown }>(`
    SELECT p.org_id,p.account_id,w.draft_id,w.draft_revision,w.publication_task_id,w.publication_submission_id,p.settings->'autoPublish' AS authorization
    FROM publishing_writing_runs w JOIN publishing_writing_plans p ON p.id=w.plan_id
    WHERE w.publication_task_id=$1 OR w.publication_submission_id=$2`, [taskId, submissionId]);
  if (!rows.length) return;
  const [bound] = rows;
  const authorization = bound.authorization as { confirmed?: unknown; expectedAccountRevision?: unknown; tags?: unknown } | null;
  const approved = authorization?.tags;
  if (rows.length !== 1 || bound.org_id !== orgId || bound.account_id !== account.id || bound.draft_id !== draftId || bound.draft_revision !== draftRevision ||
      bound.publication_task_id !== taskId || bound.publication_submission_id !== submissionId || authorization?.confirmed !== true ||
      typeof authorization.expectedAccountRevision !== 'number' || !Number.isSafeInteger(authorization.expectedAccountRevision) ||
      !Array.isArray(approved) || !approved.length || approved.some(tag => typeof tag !== 'string') ||
      JSON.stringify(approved) !== JSON.stringify(scope.tags)) {
    throw new AppError('publishing_writing_publish_unbound', '找不到与当前稿件匹配的自动发布授权。', 409);
  }
  if (account.archived || account.platform_id !== 'csdn' || account.revision !== authorization.expectedAccountRevision) {
    throw new AppError('publishing_writing_account_changed', '自动发布使用的原 CSDN 账号已变化。', 409);
  }
}

/** Fence a queued first job too, for example after a worker outage or capacity wait. */
export async function assertPlanFirstWriteWindow(client: PoolClient, orgId: string, taskId: string, platform?: string): Promise<number | undefined> {
  const { rows: [window] } = await client.query<{ remaining_ms: number }>(`SELECT
    floor(extract(epoch FROM r.scheduled_at+make_interval(secs=>$4)-clock_timestamp())*1000)::double precision AS remaining_ms
    FROM publishing_plan_run_items i JOIN publishing_plan_runs r ON r.id=i.run_id
    WHERE r.org_id=$1 AND i.task_id=$2 AND i.position=1 AND r.scheduled_at IS NOT NULL
      AND ($3::text IS NULL OR r.platform_id=$3)`,
  [orgId, taskId, platform ?? null, PLAN_START_GRACE_MS / 1000]);
  if (window && window.remaining_ms <= 0) throw planWriteWindowError();
  return window?.remaining_ms;
}

export async function assertDraftsAvailableForScheduling(client: PoolClient, orgId: string, draftIds: string[]) {
  const result = await client.query(`SELECT 1 FROM publishing_preparations p JOIN cloud_tasks t ON t.id=p.task_id
    LEFT JOIN cloud_browser_runs b ON b.task_id=t.id WHERE p.org_id=$1 AND p.draft_id=ANY($2::uuid[])
    AND p.state IN ('opening','ready')
    AND (t.status IN ('queued','running') OR b.slot IS NOT NULL OR b.status='failed' AND b.session_id IS NULL AND b.create_dispatched
      OR b.session_id IS NOT NULL AND b.status NOT IN ('released','failed')) LIMIT 1`, [orgId, draftIds]);
  if (result.rowCount) throw busy();
}

export async function assertPlanAccountIdle(client: PoolClient, orgId: string, accountId: string) {
  const { rows: [result] } = await client.query<{ busy: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM publishing_submissions s JOIN cloud_tasks t ON t.id=s.task_id
      LEFT JOIN cloud_browser_runs b ON b.task_id=t.id WHERE s.org_id=$1 AND s.account_id=$2
      AND ${unsettledSubmission}
    UNION ALL
    SELECT 1 FROM publishing_preparations p JOIN publishing_drafts d ON d.id=p.draft_id
      JOIN cloud_tasks t ON t.id=p.task_id LEFT JOIN cloud_browser_runs b ON b.task_id=t.id
    WHERE p.org_id=$1 AND d.org_id=$1 AND d.account_id=$2 AND p.state IN ('opening','ready')
      AND (t.status IN ('queued','running') OR b.slot IS NOT NULL
        OR b.status='failed' AND b.session_id IS NULL AND b.create_dispatched
        OR b.session_id IS NOT NULL AND b.status NOT IN ('released','failed'))
  ) AS busy`, [orgId, accountId]);
  if (result.busy) throw busy();
}
