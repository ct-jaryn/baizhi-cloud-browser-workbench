import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { CapyBrowserError } from '../../browser/capybrowser.ts';
import type { CapyBrowser, RunStatus } from '../../browser/capybrowser.ts';
import { createHumanControl } from '../../browser/human-control.ts';
import type { HumanControlView } from '../../browser/human-control.ts';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import { assertFreeBrowserEgressSwitch } from '../browser-budget/index.ts';
import { assertHandoffNotPending } from './handoff.ts';

const resourceId = /^[A-Za-z0-9_-]{1,160}$/;
const requestKey = /^[A-Za-z0-9_-]{8,128}$/;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const readiness = ['starting', 'ready', 'stopping', 'ending_review_required', 'released', 'failed'] as const satisfies readonly RunStatus[];
const routeStatuses = ['confirmed', 'unknown', 'ended', 'unsupported'] as const;
const providerStatuses = ['preparing', 'switching', 'unknown', 'succeeded', 'failed'] as const;
const activeHandoff = ['waiting', 'in_progress', 'unknown'];
const activeProviderOperation = ['preparing', 'switching', 'unknown'];
const providerCodes = new Set(['cancelled', 'invalid_args', 'unauthorized', 'forbidden', 'not_found', 'egress_capacity_exceeded',
  'egress_line_unavailable', 'egress_version_conflict', 'idempotency_conflict', 'human_control_active', 'session_not_ready',
  'cloud_browser_provider_error', 'cloud_browser_provider_unreachable', 'cloud_browser_invalid_response', 'egress_switch_unsupported', 'proxy_changed']);
const localCodes = new Set(['egress_switch_unconfirmed', 'egress_already_selected', 'task_egress_unavailable', 'task_handoff_pending',
  'egress_session_ended', 'workspace_browser_budget_egress_unpriced']);
const issue = (code: string, text: string, status = 409) => new AppError(code, text, status);
const missing = () => issue('task_not_found', '未找到任务。', 404);
const unavailable = () => issue('task_egress_unavailable', '请暂停原任务并保留已就绪的云会话。');
const dispatchBudgetMs = 21_000;
const quoteTimeoutMs = 5_000;
const reservationSeconds = 26;

export type EgressSelection = { lineId: string; version: number; additionalFeeCentipoints: number | null };
export type EgressSnapshot = {
  sessionStatus: RunStatus;
  status: typeof routeStatuses[number];
  lastConfirmed: EgressSelection | null;
  creation: EgressSelection | null;
  operation: { id: string; status: typeof providerStatuses[number]; targetLineId: string; expectedVersion: number } | null;
};
type Outcome = 'pending' | 'unknown' | 'applied' | 'rejected';
export type EgressOperation = {
  requestId: string; status: Outcome; targetLineId: string; expectedVersion: number;
  previous: EgressSelection | null; confirmed: EgressSelection | null; updatedAt: string; failureCode?: string;
};
export type EgressSwitchInput = { requestId: string; expectedRevision: number; expectedVersion: number; egressLineId: string };
export type EgressRead = {
  taskId: string; revision: number | null; available: boolean; egress: EgressSnapshot | null; operation: EgressOperation | null;
};
export type EgressReceipt = { operation: EgressOperation; replayed: boolean; egress: EgressSnapshot | null };

type Provider = Pick<CapyBrowser, 'getRunEgress' | 'switchRunEgress' | 'getRunDetails' | 'beginHandoff' | 'reissueHandoff' | 'cancelHandoff' | 'revokeHandoff'>;
type EgressQuote = { additionalFeeCentipoints: number; pricingVersion: string };
type EgressOptions = { quoteEgress?: (egressLineId: string, signal?: AbortSignal) => Promise<EgressQuote | undefined> };
type RequestRow = {
  seq: string; session_id: string; request_id: string; actor_id: string; provider_key: string; expected_revision: number; expected_version: string;
  target_line_id: string; status: Outcome; previous_line_id: string | null; previous_fee: string | null; previous_operation_id: string | null;
  provider_operation_id: string | null; confirmed_line_id: string | null; confirmed_version: string | null; confirmed_fee: string | null;
  failure_code: string | null; updated_at: Date; deadline_at: Date;
};
type Scope = { revision: number | null; session_id: string | null; eligible: boolean };
type Settlement = { status: 'applied' | 'rejected' | 'unknown'; failureCode?: string; providerOperationId?: string; confirmed?: EgressSelection };

function oneOf<const T extends readonly string[]>(value: unknown, set: T): value is T[number] {
  return typeof value === 'string' && set.includes(value);
}

function id(value: unknown): value is string { return typeof value === 'string' && resourceId.test(value); }
function version(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0; }
function fee(value: unknown) { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null; }
function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function selection(value: unknown): EgressSelection | null {
  const selected = object(value);
  return selected && id(selected.line_id) && version(selected.version)
    ? { lineId: selected.line_id, version: selected.version, additionalFeeCentipoints: fee(selected.additional_fee_centipoints) } : null;
}

function parse(raw: unknown, session: string, mutates = false): EgressSnapshot {
  const data = object(raw);
  const lastConfirmed = selection(data?.last_confirmed);
  if (!data || data.session_id !== session || !oneOf(data.session_status, readiness) || !oneOf(data.status, routeStatuses) ||
      data.status === 'confirmed' && !lastConfirmed) {
    throw new CapyBrowserError('cloud_browser_invalid_response', '百智云返回的原会话线路状态无效', { uncertain: mutates });
  }
  const current = object(data.operation);
  const operation = current && id(current.id) && oneOf(current.status, providerStatuses) && id(current.target_line_id) && version(current.expected_version)
    ? { id: current.id, status: current.status, targetLineId: current.target_line_id, expectedVersion: current.expected_version } : null;
  if (data.operation != null && !operation) {
    throw new CapyBrowserError('cloud_browser_invalid_response', '百智云返回的线路操作状态无效', { uncertain: mutates });
  }
  return { sessionStatus: data.session_status, status: data.status, lastConfirmed, creation: selection(data.creation), operation };
}

function project(row: RequestRow): EgressOperation {
  const before = row.previous_line_id, after = row.confirmed_line_id;
  return { requestId: row.request_id, status: row.status, targetLineId: row.target_line_id, expectedVersion: Number(row.expected_version),
    previous: before ? { lineId: before, version: Number(row.expected_version), additionalFeeCentipoints: row.previous_fee === null ? null : Number(row.previous_fee) } : null,
    confirmed: after ? { lineId: after, version: Number(row.confirmed_version), additionalFeeCentipoints: row.confirmed_fee === null ? null : Number(row.confirmed_fee) } : null,
    updatedAt: row.updated_at.toISOString(), ...(row.failure_code ? { failureCode: row.failure_code } : {}) };
}

function agentReady(view?: HumanControlView) {
  return view?.sessionStatus === 'ready' && view.sessionExpiresAt !== null && view.sessionExpiresAt > Date.now() &&
    ['agent', 'none'].includes(view.controlState) && !activeHandoff.includes(view.status);
}

function remoteReady(egress: EgressSnapshot | null): egress is EgressSnapshot & { lastConfirmed: EgressSelection } {
  return egress?.sessionStatus === 'ready' && egress.status === 'confirmed' && egress.lastConfirmed !== null &&
    (!egress.operation || !activeProviderOperation.includes(egress.operation.status));
}

function sessionEnded(egress: EgressSnapshot) {
  return egress.status === 'ended' && egress.sessionStatus !== 'ready';
}

function interpret(row: RequestRow, egress: EgressSnapshot): Settlement {
  const expected = Number(row.expected_version), after = egress.lastConfirmed, current = egress.operation;
  const ended = sessionEnded(egress);
  const matches = current && current.targetLineId === row.target_line_id && current.expectedVersion === expected &&
    current.id !== row.previous_operation_id &&
    (row.provider_operation_id ? current.id === row.provider_operation_id : !ended);
  const providerOperationId = matches ? current.id : undefined;
  if (egress.status === 'unsupported') return { status: 'rejected', failureCode: 'egress_switch_unsupported', providerOperationId };
  const live = egress.status === 'confirmed' && egress.sessionStatus === 'ready';
  if ((live || ended) && after) {
    if (matches && current.status === 'succeeded' && after.lineId === row.target_line_id && after.version > expected) {
      return { status: 'applied', providerOperationId, confirmed: after };
    }
    if ((matches && current.status === 'failed' && after.version === expected && after.lineId === row.previous_line_id) ||
        (live && after.version > expected && !matches)) {
      return { status: 'rejected', failureCode: matches ? 'egress_switch_failed' : 'egress_version_conflict', providerOperationId, confirmed: after };
    }
  }
  return { status: 'unknown', failureCode: 'egress_switch_unconfirmed', providerOperationId };
}

function admin(principal: Principal) {
  if (principal.role !== 'admin') throw issue('permission_denied', '只有工作区管理员可以管理原会话线路。', 403);
}

async function transact<T>(pool: Pool, work: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function lockTask(client: PoolClient, principal: Principal, taskId: string) {
  if (!uuid.test(taskId) || !(await client.query('SELECT id FROM cloud_tasks WHERE id=$1 AND org_id=$2 FOR UPDATE', [taskId, principal.orgId])).rowCount) {
    throw missing();
  }
}

// The caller already holds the task row. Separate statements see phase/close
// and competing control changes committed while the task lock was queued.
async function scope(client: PoolClient, taskId: string) {
  return (await client.query<Scope>(`SELECT e.revision,b.session_id,
    coalesce(t.mode='agent' AND t.purpose IS NULL AND t.status IN ('queued','running') AND t.worker_id IS NULL
      AND e.phase='paused' AND b.session_id IS NOT NULL AND b.slot IS NOT NULL AND b.status='ready'
      AND NOT b.stop_requested AND b.cleanup_managed_by IS NULL AND (b.expires_at IS NULL OR b.expires_at>clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM cloud_collection_sources s WHERE s.org_id=t.org_id AND (s.workbench_task_id=t.id OR s.task_key=t.idempotency_key))
      AND NOT EXISTS(SELECT 1 FROM cloud_jobs j WHERE j.task_id=t.id AND j.kind='close' AND j.status IN ('queued','running'))
      AND NOT EXISTS(SELECT 1 FROM cloud_task_tool_deliveries d WHERE d.task_id=t.id AND d.status='begun'),false) AS eligible
    FROM cloud_tasks t LEFT JOIN cloud_task_execution e ON e.task_id=t.id
    LEFT JOIN cloud_browser_runs b ON b.task_id=t.id WHERE t.id=$1`, [taskId])).rows[0];
}

async function latest(client: PoolClient, taskId: string) {
  return (await client.query<RequestRow>('SELECT * FROM cloud_task_egress_requests WHERE task_id=$1 ORDER BY seq DESC LIMIT 1', [taskId])).rows[0];
}

async function unsettled(client: PoolClient, taskId: string) {
  return (await client.query<{ dispatching: boolean }>(`SELECT status='pending' AND deadline_at>clock_timestamp() AS dispatching
    FROM cloud_task_egress_requests WHERE task_id=$1 AND status IN ('pending','unknown')`, [taskId])).rows[0];
}

export async function hasActiveEgressMutation(client: PoolClient, taskId: string) {
  return (await unsettled(client, taskId))?.dispatching === true;
}

/** Call after locking cloud_tasks. Close may proceed once the dispatch window ends. */
export async function assertEgressNotPending(client: PoolClient, taskId: string, { allowUnknown = false }: { allowUnknown?: boolean } = {}) {
  const active = await unsettled(client, taskId);
  if (active?.dispatching) throw issue('task_egress_pending', '正在切换原会话的线路，请稍后查询结果。');
  if (active && !allowUnknown) throw issue('task_egress_unconfirmed', '原线路切换结果待确认，请先查询同一会话。');
}

async function event(client: PoolClient, taskId: string, status: Outcome) {
  await client.query('INSERT INTO cloud_task_events(task_id,type,data) VALUES($1,$2,$3::jsonb)',
    [taskId, 'task.egress.' + status, JSON.stringify({ status })]);
}

async function settle(client: PoolClient, taskId: string, row: RequestRow, result: Settlement, requireExpired = false) {
  const { rows: [changed] } = await client.query<RequestRow>(`UPDATE cloud_task_egress_requests SET
    status=$3, failure_code=$4, provider_operation_id=coalesce($5,provider_operation_id), confirmed_line_id=$6, confirmed_version=$7,
    confirmed_fee=$8,updated_at=clock_timestamp() WHERE task_id=$1 AND seq=$2 AND status=$9
      AND (NOT $10::boolean OR deadline_at<=clock_timestamp()) RETURNING *`,
  [taskId, row.seq, result.status, result.failureCode ?? null, result.providerOperationId ?? null,
    result.confirmed?.lineId ?? null, result.confirmed?.version ?? null, result.confirmed?.additionalFeeCentipoints ?? null, row.status, requireExpired]);
  if (changed && changed.status !== row.status) await event(client, taskId, changed.status);
  return changed;
}

export class TaskEgressStore {
  readonly #pool: Pool;
  readonly #provider: Provider;
  readonly #human: ReturnType<typeof createHumanControl>;
  readonly #quoteEgress?: EgressOptions['quoteEgress'];
  constructor(pool: Pool, provider: Provider, { quoteEgress }: EgressOptions = {}) {
    this.#pool = pool;
    this.#provider = provider;
    this.#human = createHumanControl(provider);
    this.#quoteEgress = quoteEgress;
  }

  async read(principal: Principal, taskId: string, signal?: AbortSignal): Promise<EgressRead> {
    admin(principal);
    const before = await transact(this.#pool, async client => {
      await lockTask(client, principal, taskId);
      return { task: await scope(client, taskId), row: await latest(client, taskId) };
    });
    let remote: EgressSnapshot | null = null, human: HumanControlView | undefined;
    const sessionId = before.task.session_id;
    if (id(sessionId) && !signal?.aborted) {
      const [observed, control] = await Promise.allSettled([
        this.#provider.getRunEgress(sessionId, signal).then(raw => parse(raw, sessionId)),
        before.task.eligible ? this.#human.read(sessionId, signal) : Promise.resolve(undefined),
      ]);
      if (observed.status === 'fulfilled') remote = observed.value;
      if (control.status === 'fulfilled') human = control.value;
    }
    return transact(this.#pool, async client => {
      await lockTask(client, principal, taskId);
      const task = await scope(client, taskId);
      let row = await latest(client, taskId);
      const current = before.row?.seq === row?.seq && row?.status === before.row?.status && sessionId === task.session_id;
      if (!current) remote = null;
      if (current && row && row.session_id === sessionId) {
        const expired = row.status === 'pending' && row.deadline_at.getTime() <= Date.now();
        if (expired || row.status === 'unknown' && remote) {
          const result: Settlement = !row.previous_line_id ? { status: 'rejected', failureCode: 'egress_switch_unsent' } :
            remote ? interpret(row, remote) : { status: 'unknown', failureCode: 'egress_switch_unconfirmed' };
          if (result.status !== row.status || result.providerOperationId && result.providerOperationId !== row.provider_operation_id) {
            row = await settle(client, taskId, row, result, expired) ?? row;
          }
        }
      }
      const handoffPending = task.eligible && (await client.query("SELECT 1 FROM cloud_task_handoff_requests WHERE task_id=$1 AND status='pending'", [taskId])).rowCount;
      return { taskId, revision: task.revision, available: task.eligible && !handoffPending && agentReady(human) && remoteReady(remote) &&
        row?.status !== 'pending' && row?.status !== 'unknown', egress: remote, operation: row ? project(row) : null };
    });
  }

  async switch(principal: Principal, taskId: string, input: EgressSwitchInput, signal?: AbortSignal): Promise<EgressReceipt> {
    admin(principal);
    if (!input || typeof input.requestId !== 'string' || !requestKey.test(input.requestId) || !id(input.egressLineId) || !version(input.expectedVersion) ||
        !Number.isInteger(input.expectedRevision) || input.expectedRevision < 0 || input.expectedRevision >= 2 ** 31 - 1) {
      throw issue('invalid_args', '请提供有效的请求编号、任务执行版本及原线路版本。', 400);
    }
    if (signal?.aborted) throw issue('cancelled', '线路切换请求已取消。', 400);
    const reservation = await transact(this.#pool, async client => {
      await lockTask(client, principal, taskId);
      const existing = (await client.query<RequestRow>('SELECT * FROM cloud_task_egress_requests WHERE task_id=$1 AND request_id=$2',
        [taskId, input.requestId])).rows[0];
      if (existing) {
        if (existing.actor_id !== principal.actorId || existing.expected_revision !== input.expectedRevision ||
            existing.expected_version !== String(input.expectedVersion) || existing.target_line_id !== input.egressLineId) {
          throw issue('idempotency_conflict', '此请求编号已关联其他线路切换。');
        }
        return { row: existing, replayed: true };
      }
      const task = await scope(client, taskId);
      if (task.revision !== input.expectedRevision) throw issue('task_execution_changed', '原任务执行版本已变化。');
      if (!task.eligible || !id(task.session_id)) throw unavailable();
      await assertHandoffNotPending(client, taskId);
      await assertEgressNotPending(client, taskId);
      const { rows: [row] } = await client.query<RequestRow>(`INSERT INTO cloud_task_egress_requests
        (task_id,request_id,actor_id,session_id,provider_key,expected_revision,expected_version,target_line_id,deadline_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+make_interval(secs=>$9)) RETURNING *`,
      [taskId, input.requestId, principal.actorId, task.session_id, randomUUID(), input.expectedRevision, input.expectedVersion, input.egressLineId, reservationSeconds]);
      await event(client, taskId, 'pending');
      return { row, replayed: false };
    });
    if (reservation.replayed) return { operation: project(reservation.row), replayed: true, egress: null };

    let row = reservation.row, remote: EgressSnapshot | null = null, dispatched = false;
    let outcome: Settlement;
    try {
      const remaining = Math.min(dispatchBudgetMs, row.deadline_at.getTime() - Date.now());
      if (signal?.aborted || remaining <= 0) throw new CapyBrowserError('cancelled', '请求已在发送前取消');
      const deadline = AbortSignal.timeout(remaining);
      const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const quoteSignal = AbortSignal.any([bounded, AbortSignal.timeout(quoteTimeoutMs)]);
      const sessionId = row.session_id;
      const [raw, human, quote] = await Promise.all([
        this.#provider.getRunEgress(sessionId, bounded),
        this.#human.read(sessionId, bounded),
        Promise.resolve().then(() => this.#quoteEgress?.(input.egressLineId, quoteSignal))
          .then(result => quoteSignal.aborted ? undefined : result, () => undefined),
      ]);
      remote = parse(raw, sessionId);
      if (sessionEnded(remote)) throw new CapyBrowserError('egress_session_ended', '原会话已结束，无法发起线路切换');
      if (!agentReady(human)) throw new CapyBrowserError('human_control_active', '原会话尚无可用的自动化控制权');
      if (!remoteReady(remote)) throw new CapyBrowserError(remote.status === 'unsupported' ? 'egress_switch_unsupported' : 'egress_switch_unconfirmed', '原会话线路尚未确认');
      const before = remote.lastConfirmed, previousOperation = remote.operation?.id ?? null;
      if (before.version !== input.expectedVersion) throw new CapyBrowserError('egress_version_conflict', '原运行线路版本已变化');
      if (before.lineId === input.egressLineId) throw new CapyBrowserError('egress_already_selected', '原会话已经使用该线路');
      const quotedFee = quote && typeof quote.pricingVersion === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(quote.pricingVersion)
        ? fee(quote.additionalFeeCentipoints) ?? undefined : undefined;
      row = await transact(this.#pool, async client => {
        await lockTask(client, principal, taskId);
        const task = await scope(client, taskId);
        if (!task.eligible || task.session_id !== sessionId || task.revision !== input.expectedRevision) throw unavailable();
        await assertHandoffNotPending(client, taskId);
        await assertFreeBrowserEgressSwitch(client, principal.orgId, quotedFee);
        if (bounded.aborted) throw new CapyBrowserError('cancelled', '请求已在发送前取消');
        const changed = (await client.query<RequestRow>(`UPDATE cloud_task_egress_requests
          SET previous_line_id=$3,previous_fee=$4,previous_operation_id=$5,updated_at=clock_timestamp()
          WHERE task_id=$1 AND seq=$2 AND status='pending' AND deadline_at>clock_timestamp() RETURNING *`,
        [taskId, row.seq, before.lineId, before.additionalFeeCentipoints, previousOperation])).rows[0];
        if (!changed) throw unavailable();
        return changed;
      });
      if (bounded.aborted) throw new CapyBrowserError('cancelled', '请求已在发送前取消');
      dispatched = true;
      remote = null;
      remote = parse(await this.#provider.switchRunEgress(sessionId, {
        idempotencyKey: row.provider_key, egressLineId: row.target_line_id, expectedVersion: input.expectedVersion,
      }, bounded), sessionId, true);
      outcome = interpret(row, remote);
    } catch (error) {
      const code = error instanceof CapyBrowserError ? error.code : error instanceof AppError ? error.code : '';
      const known = providerCodes.has(code) || localCodes.has(code);
      outcome = { status: dispatched && (!(error instanceof CapyBrowserError) || error.uncertain) ? 'unknown' : 'rejected',
        failureCode: known ? code : dispatched ? 'egress_switch_unconfirmed' : 'egress_switch_unsent',
        ...(!dispatched && remoteReady(remote) ? { confirmed: remote.lastConfirmed } : {}) };
    }
    return transact(this.#pool, async client => {
      await lockTask(client, principal, taskId);
      const settled = await settle(client, taskId, row, outcome);
      if (settled) return { operation: project(settled), replayed: false, egress: remote };
      const current = (await client.query<RequestRow>('SELECT * FROM cloud_task_egress_requests WHERE task_id=$1 AND seq=$2', [taskId, row.seq])).rows[0];
      if (!current) throw missing();
      return { operation: project(current), replayed: false, egress: null };
    });
  }
}
