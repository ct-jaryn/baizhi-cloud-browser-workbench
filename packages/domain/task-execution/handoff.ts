import type { Pool, PoolClient } from 'pg';
import { CapyBrowserError } from '../../browser/capybrowser.ts';
import type { createHumanControl, HumanActionStatus, HumanControlView, IssuedHandoff } from '../../browser/human-control.ts';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import { assertEgressNotPending } from './egress.ts';
import { isPlanStopping } from '../publishing/store/plan-lane.ts';

type Provider = ReturnType<typeof createHumanControl>;
export type HandoffAction = 'begin' | 'reissue' | 'cancel' | 'revoke';
type IdleStatus = Exclude<HumanActionStatus, 'waiting' | 'in_progress'>;
export type HandoffInput = {
  action: HandoffAction; requestId: string; expectedRevision: number; expectedStatus: HumanActionStatus;
  expectedExpiresAt?: number; userRequested?: boolean;
};
type Result = Pick<IssuedHandoff, 'status' | 'controlState' | 'expiresAt'> |
  { status: 'cancelled' | 'revoked'; controlState: 'agent'; expiresAt?: undefined };
type Outcome = 'pending' | 'applied' | 'rejected' | 'unknown';
export type HandoffOperation = {
  requestId: string; action: HandoffAction; status: Outcome; updatedAt: string;
  resultStatus?: Result['status']; controlState?: Result['controlState']; expiresAt?: number; failureCode?: string;
};
export type HandoffRead = {
  taskId: string; revision: number | null; available: boolean; closing: boolean;
  handoff: Omit<HumanControlView, 'sessionId'> | null; operation: HandoffOperation | null;
};
export type HandoffReceipt = { operation: HandoffOperation; replayed: boolean; url?: string };

type TaskContext = { revision: number | null; session_id: string | null; eligible: boolean; can_issue: boolean; closing: boolean };
type RequestRow = {
  seq: string; request_id: string; actor_id: string; session_id: string; action: HandoffAction;
  expected_revision: number; expected_status: HumanActionStatus; expected_expires_at: string | null;
  user_requested: boolean; status: Outcome; result_status: Result['status'] | null;
  result_control_state: Result['controlState'] | null; result_expires_at: string | null;
  failure_code: string | null; deadline_at: Date; updated_at: Date;
};

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const sessionKey = /^[A-Za-z0-9_-]{1,160}$/;
const requestKey = /^[A-Za-z0-9_-]{8,128}$/;
const idle = new Set<HumanActionStatus>(['none', 'completed', 'cancelled', 'expired', 'revoked']);
// A terminal action can read the provider before and after its mutation.
// Bound all three calls while leaving time to persist the result.
const dispatchBudgetMs = 25_000;
const reservationSeconds = 29;
const mutationReceiptFailures = new Set([
  'cloud_browser_provider_unreachable', 'cloud_browser_provider_error', 'cloud_browser_invalid_response',
]);
const providerCodes = new Set([
  'cancelled', 'invalid_args', 'unauthorized', 'forbidden', 'not_found', 'human_control_active', 'handoff_state_changed',
  'session_not_ready', 'runtime_unavailable', ...mutationReceiptFailures,
]);
const issue = (code: string, text: string, status = 409) => new AppError(code, text, status);
const missing = () => issue('task_not_found', '未找到任务。', 404);
const blocked = () => issue('task_handoff_pending', '原人工处理请求正在核对，请刷新后继续。');
const invalid = () => issue('invalid_args', '请提供有效的人工处理动作、请求编号和原任务版本。', 400);

function admin(principal: Principal) {
  if (principal.role !== 'admin') throw issue('permission_denied', '只有工作区管理员可以处理云浏览器交还。', 403);
}

function validate(input: HandoffInput) {
  if (!input || typeof input.requestId !== 'string' || !requestKey.test(input.requestId) ||
      !Number.isInteger(input.expectedRevision) || input.expectedRevision < 0 || input.expectedRevision >= 2 ** 31 - 1 ||
      input.expectedExpiresAt !== undefined && (!Number.isSafeInteger(input.expectedExpiresAt) || input.expectedExpiresAt <= 0) ||
      input.userRequested !== undefined && typeof input.userRequested !== 'boolean') throw invalid();
  switch (input.action) {
    case 'begin':
      if (idle.has(input.expectedStatus) && input.expectedExpiresAt === undefined && !input.userRequested) return;
      break;
    case 'reissue':
    case 'cancel':
      if (input.expectedStatus === 'waiting' && input.expectedExpiresAt !== undefined && !input.userRequested) return;
      break;
    case 'revoke':
      if (input.expectedStatus === 'in_progress' && input.expectedExpiresAt !== undefined && input.userRequested === true) return;
      break;
  }
  throw invalid();
}

function operation(row: RequestRow): HandoffOperation {
  return { requestId: row.request_id, action: row.action, status: row.status, updatedAt: row.updated_at.toISOString(),
    ...(row.result_status ? { resultStatus: row.result_status } : {}),
    ...(row.result_control_state ? { controlState: row.result_control_state } : {}),
    ...(row.result_expires_at === null ? {} : { expiresAt: Number(row.result_expires_at) }),
    ...(row.failure_code ? { failureCode: row.failure_code } : {}) };
}

async function transact<T>(pool: Pool, build: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const value = await build(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function lockTask(client: PoolClient, principal: Principal, taskId: string) {
  if (!uuid.test(taskId)) throw missing();
  const task = await client.query(`SELECT id FROM cloud_tasks WHERE id=$1 AND org_id=$2
    AND (purpose IS DISTINCT FROM 'publication_prepare' OR actor_id=$3) FOR UPDATE`, [taskId, principal.orgId, principal.actorId]);
  if (!task.rowCount) throw missing();
}

async function context(client: PoolClient, taskId: string) {
  // Read the other tables after locking the task so the snapshot includes any
  // concurrent phase/close changes committed while the lock was queued.
  return (await client.query<TaskContext>(`SELECT e.revision,b.session_id,(c.queued OR c.running) AS closing,
    coalesce((t.mode='agent' AND t.purpose IS NULL OR
      t.mode='external' AND t.purpose='publication_prepare' AND p.state='ready') AND t.status IN ('queued','running')
      AND e.phase='paused' AND b.session_id IS NOT NULL AND b.slot IS NOT NULL
      AND NOT c.running AND (c.queued AND b.status IN ('ready','release_pending') OR
        NOT c.queued AND t.worker_id IS NULL AND b.status='ready')
      AND NOT b.stop_requested AND b.cleanup_managed_by IS NULL
      AND (b.expires_at IS NULL OR b.expires_at>clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM cloud_collection_sources s WHERE s.org_id=t.org_id AND (s.workbench_task_id=t.id OR s.task_key=t.idempotency_key))
      AND NOT EXISTS(SELECT 1 FROM cloud_task_tool_deliveries d WHERE d.task_id=t.id AND d.status='begun'),false) AS eligible,
    coalesce(t.mode='agent' AND t.purpose IS NULL OR
      p.content_revision=draft.revision AND draft.state <> 'archived' AND NOT account.archived,false) AS can_issue
    FROM cloud_tasks t LEFT JOIN cloud_task_execution e ON e.task_id=t.id
    LEFT JOIN cloud_browser_runs b ON b.task_id=t.id
    LEFT JOIN publishing_preparations p ON p.task_id=t.id AND p.org_id=t.org_id
    LEFT JOIN publishing_drafts draft ON draft.id=p.draft_id AND draft.org_id=t.org_id
    LEFT JOIN publishing_accounts account ON account.id=draft.account_id AND account.org_id=t.org_id
    CROSS JOIN LATERAL (SELECT
      coalesce(bool_or(j.status='queued'),false) AS queued,coalesce(bool_or(j.status='running'),false) AS running
      FROM cloud_jobs j WHERE j.task_id=t.id AND j.kind='close' AND j.status IN ('queued','running')
    ) c WHERE t.id=$1`, [taskId])).rows[0];
}

async function latest(client: PoolClient, taskId: string) {
  return (await client.query<RequestRow>('SELECT * FROM cloud_task_handoff_requests WHERE task_id=$1 ORDER BY seq DESC LIMIT 1', [taskId])).rows[0];
}

async function expirePending(client: PoolClient, taskId: string, seq?: string) {
  const { rows: [expired] } = await client.query<Pick<RequestRow, 'action'>>(`UPDATE cloud_task_handoff_requests
    SET status='unknown',failure_code='task_handoff_unconfirmed',updated_at=clock_timestamp()
    WHERE task_id=$1 AND status='pending' AND deadline_at<=clock_timestamp() AND ($2::bigint IS NULL OR seq=$2)
    RETURNING action`, [taskId, seq ?? null]);
  if (expired) await event(client, taskId, expired.action, 'unknown');
}

/** Call within the task locker transaction before accepting resume or close. */
export async function assertHandoffNotPending(client: PoolClient, taskId: string) {
  await expirePending(client, taskId);
  if ((await client.query("SELECT 1 FROM cloud_task_handoff_requests WHERE task_id=$1 AND status='pending'", [taskId])).rowCount) throw blocked();
}

async function event(client: PoolClient, taskId: string, action: HandoffAction, status: Outcome) {
  await client.query('INSERT INTO cloud_task_events(task_id,type,data) VALUES($1,$2,$3::jsonb)',
    [taskId, 'task.handoff.' + status, JSON.stringify({ action, status })]);
}

function validSession(value: string | null): value is string {
  return value !== null && sessionKey.test(value);
}

function recoveredOperation(row: RequestRow, observed: HumanControlView): Result | undefined {
  // An expired reservation can become unknown before it ever reaches the provider.
  if (row.status !== 'unknown' || !row.failure_code || !mutationReceiptFailures.has(row.failure_code) ||
      !row.expected_expires_at || observed.sessionId !== row.session_id ||
      observed.sessionStatus !== 'ready' || observed.sessionExpiresAt === null || observed.sessionExpiresAt <= Date.now() ||
      observed.controlState !== 'agent') return undefined;
  if (row.action === 'cancel' && row.expected_status === 'waiting' && observed.status === 'cancelled') {
    return { status: 'cancelled', controlState: 'agent' };
  }
  if (row.action === 'revoke' && row.expected_status === 'in_progress' && row.user_requested && observed.status === 'revoked') {
    return { status: 'revoked', controlState: 'agent' };
  }
  return undefined;
}

export class TaskHandoffStore {
  readonly #pool: Pool;
  readonly #provider: Provider;

  constructor(pool: Pool, provider: Provider) { this.#pool = pool; this.#provider = provider; }

  async read(principal: Principal, taskId: string, signal?: AbortSignal): Promise<HandoffRead> {
    admin(principal);
    const before = await transact(this.#pool, async client => {
      await lockTask(client, principal, taskId);
      return { scope: await context(client, taskId), row: await latest(client, taskId) };
    });
    let observed: HumanControlView | undefined;
    const expired = before.row?.status === 'pending' && before.row.deadline_at.getTime() <= Date.now();
    if (!signal?.aborted && validSession(before.scope.session_id) && (before.scope.eligible || Boolean(before.row)) &&
        (before.row?.status !== 'pending' || expired)) {
      try { observed = await this.#provider.read(before.scope.session_id, signal); }
      catch { /* Preserve uncertainty and keep the request state queryable during outages. */ }
    }
    return transact(this.#pool, async client => {
      await lockTask(client, principal, taskId);
      if (expired) await expirePending(client, taskId, before.row.seq);
      const scope = await context(client, taskId);
      let row = await latest(client, taskId);
      const unchanged = row?.seq === before.row?.seq && (row?.status === before.row?.status ||
        before.row?.status === 'pending' && row?.status === 'unknown');
      const handoff = observed?.sessionId === scope.session_id && unchanged && observed ? {
        sessionStatus: observed.sessionStatus, sessionExpiresAt: observed.sessionExpiresAt,
        status: observed.status, controlState: observed.controlState, expiresAt: observed.expiresAt,
        ...(observed.expiryKind ? { expiryKind: observed.expiryKind } : {}), ...(observed.viewer ? { viewer: observed.viewer } : {}),
      } : null;
      if (unchanged && before.row && row && scope.eligible && scope.session_id === before.scope.session_id &&
          row.session_id === scope.session_id && observed) {
        const result = recoveredOperation(row, observed);
        if (result) {
          const settled = await client.query<RequestRow>(`UPDATE cloud_task_handoff_requests SET status='applied',result_status=$3,
            result_control_state='agent',result_expires_at=NULL,failure_code=NULL,updated_at=clock_timestamp()
            WHERE task_id=$1 AND seq=$2 AND session_id=$4 AND status='unknown'
              AND NOT EXISTS (SELECT 1 FROM cloud_task_handoff_requests newer WHERE newer.task_id=$1 AND newer.seq>$2)
              AND ((action='cancel' AND expected_status='waiting' AND $3='cancelled') OR
                   (action='revoke' AND expected_status='in_progress' AND user_requested AND $3='revoked'))
            RETURNING *`, [taskId, row.seq, result.status, scope.session_id]);
          if (settled.rows[0]) {
            row = settled.rows[0];
            await event(client, taskId, row.action, 'applied');
          }
        }
      }
      return { taskId, revision: scope.revision, available: scope.eligible && row?.status !== 'pending', closing: scope.closing,
        handoff, operation: row ? operation(row) : null };
    });
  }

  async mutate(principal: Principal, taskId: string, input: HandoffInput, signal?: AbortSignal): Promise<HandoffReceipt> {
    admin(principal);
    validate(input);
    if (signal?.aborted) throw issue('cancelled', '人工处理请求已取消。', 400);
    const reservation = await transact(this.#pool, async client => {
      await lockTask(client, principal, taskId);
      const existing = (await client.query<RequestRow>('SELECT * FROM cloud_task_handoff_requests WHERE task_id=$1 AND request_id=$2',
        [taskId, input.requestId])).rows[0];
      if (existing) {
        if (existing.actor_id !== principal.actorId || existing.action !== input.action || existing.expected_revision !== input.expectedRevision ||
            existing.expected_status !== input.expectedStatus || existing.user_requested !== (input.userRequested === true) ||
            existing.expected_expires_at !== (input.expectedExpiresAt === undefined ? null : String(input.expectedExpiresAt))) {
          throw issue('idempotency_conflict', '原请求编号已对应不同的人工处理操作。');
        }
        return { row: existing, replayed: true };
      }
      const scope = await context(client, taskId);
      if (scope.revision !== input.expectedRevision) throw issue('task_execution_changed', '原任务执行版本已变化。');
      if (!scope.eligible || !validSession(scope.session_id)) throw issue('task_handoff_unavailable', '需暂停原任务并保留已就绪的云浏览器。');
      if (input.action === 'begin' || input.action === 'reissue') {
        if (scope.closing || await isPlanStopping(client, principal.orgId, taskId)) {
          throw issue('task_closing', '任务正在收尾，当前只能取消等待或撤销人工接管。');
        }
        if (!scope.can_issue) {
          throw issue('publishing_preparation_unavailable', '原稿版本或发布账号已变化，当前只能取消等待或撤销人工接管。');
        }
      }
      await assertHandoffNotPending(client, taskId);
      await assertEgressNotPending(client, taskId);
      if (input.action === 'begin' && (await client.query(`SELECT 1 FROM cloud_task_handoff_requests h
        WHERE h.task_id=$1 AND h.session_id=$2 AND h.status='unknown' AND h.action='begin' AND h.expected_status=$3
          AND NOT EXISTS (SELECT 1 FROM cloud_task_handoff_requests n WHERE n.task_id=h.task_id AND n.seq>h.seq AND n.status='applied') LIMIT 1`,
      [taskId, scope.session_id, input.expectedStatus])).rowCount) {
        throw issue('task_handoff_unconfirmed', '原签发结果待核对。请刷新原会话，并在确认等待进入时显式换发。');
      }
      const { rows: [row] } = await client.query<RequestRow>(`INSERT INTO cloud_task_handoff_requests
        (task_id,request_id,actor_id,session_id,action,expected_revision,expected_status,expected_expires_at,user_requested,deadline_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp()+make_interval(secs=>$10)) RETURNING *`,
      [taskId, input.requestId, principal.actorId, scope.session_id, input.action, input.expectedRevision, input.expectedStatus,
        input.expectedExpiresAt ?? null, input.userRequested === true, reservationSeconds]);
      await event(client, taskId, row.action, 'pending');
      return { row, replayed: false };
    });
    if (reservation.replayed) return { operation: operation(reservation.row), replayed: true };

    const row = reservation.row;
    const budget = Math.min(dispatchBudgetMs, row.deadline_at.getTime() - Date.now());
    let settlement: { status: 'applied'; result: Result; url?: string } |
      { status: 'rejected' | 'unknown'; failureCode: string };
    if (signal?.aborted || budget <= 0) settlement = { status: 'rejected', failureCode: 'cancelled' };
    else {
      const deadline = AbortSignal.timeout(budget);
      const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
      try {
        const result = await this.#dispatch(row, input, bounded);
        settlement = { status: 'applied', result, ...('url' in result ? { url: result.url } : {}) };
      } catch (error) {
        const known = error instanceof CapyBrowserError;
        settlement = { status: known && !error.uncertain ? 'rejected' : 'unknown',
          failureCode: known && providerCodes.has(error.code) ? error.code : 'task_handoff_unconfirmed' };
      }
    }
    return transact(this.#pool, async client => {
      await lockTask(client, principal, taskId);
      const result = settlement.status === 'applied' ? settlement.result : null;
      const settled = (await client.query<RequestRow>(`UPDATE cloud_task_handoff_requests SET status=$3,result_status=$4,
        result_control_state=$5,result_expires_at=$6,failure_code=$7,updated_at=clock_timestamp()
        WHERE task_id=$1 AND seq=$2 AND status='pending' RETURNING *`,
      [taskId, row.seq, settlement.status, result?.status ?? null, result?.controlState ?? null, result?.expiresAt ?? null,
        settlement.status === 'applied' ? null : settlement.failureCode])).rows[0];
      if (!settled) {
        const current = (await client.query<RequestRow>('SELECT * FROM cloud_task_handoff_requests WHERE task_id=$1 AND seq=$2', [taskId, row.seq])).rows[0];
        if (!current) throw missing();
        return { operation: operation(current), replayed: false };
      }
      await event(client, taskId, row.action, settled.status);
      return { operation: operation(settled), replayed: false,
        ...(settlement.status === 'applied' && settlement.url && !signal?.aborted ? { url: settlement.url } : {}) };
    });
  }

  #dispatch(row: RequestRow, input: HandoffInput, signal: AbortSignal) {
    const sessionId = row.session_id, expectedExpiresAt = input.expectedExpiresAt;
    switch (row.action) {
      case 'begin': return this.#provider.begin({ sessionId, expectedStatus: input.expectedStatus as IdleStatus }, signal);
      case 'reissue': return this.#provider.reissue({ sessionId, expectedStatus: 'waiting', expectedExpiresAt }, signal);
      case 'cancel': return this.#provider.cancel({ sessionId, expectedStatus: 'waiting', expectedExpiresAt }, signal);
      case 'revoke': return this.#provider.revoke({ sessionId, expectedStatus: 'in_progress', expectedExpiresAt, userRequested: true }, signal);
    }
  }
}
