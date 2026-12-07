import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError, browserToolNames, isTerminal, observationalBrowserTools } from '../../contracts/index.ts';
import type { ClaimedJob, ExecutionControl, ExecutionPhase, JsonObject, Principal, TaskStatus, TaskVerification,
  ToolVerificationAction, ToolVerificationOutcome } from '../../contracts/index.ts';
import { webSearchName } from '../../contracts/internal-browser-search.ts';
import { CheckpointCipher, checkpointCipherScope } from './cipher.ts';
import { assertHandoffNotPending } from './handoff.ts';
import { assertEgressNotPending } from './egress.ts';

export type { ExecutionControl, ExecutionPhase } from '../../contracts/index.ts';
export type ControlInput = { requestId: string; expectedRevision: number };
export type ControlReceipt = { execution: ExecutionControl; replayed: boolean };
type Interruption = { callId: string; tool: string; mutating: boolean };
type VerificationContext = Pick<Interruption, 'callId' | 'tool'> & { sessionId: string; outcome: 'applied' | 'not_applied'; note: string };
export type ExecutionCheckpoint = {
  execution: ExecutionControl;
  hasToolDelivery: boolean;
  checkpoint?: JsonObject;
  interrupted?: Interruption;
  verification?: VerificationContext;
};
export type VerificationInput = ControlInput & { expectedCallId: string; action: ToolVerificationAction; outcome: ToolVerificationOutcome; note?: string };

type Action = 'pause' | 'resume';
type Queryable = Pool | PoolClient;
type TaskRow = { id: string; status: TaskStatus; worker_id: string | null; updated_at: Date };
type ControlRow = { phase: ExecutionPhase; revision: number; reason: ExecutionControl['reason'] | null; updated_at: Date };
type StateRow = ControlRow & { checkpoint_ciphertext: Buffer | null };
type DeliveryRow = { call_id: string; tool: string; mutating: boolean; fence: number; status: 'begun' | 'recorded' | 'replan' | 'uncertain' };
type VerificationDecisionRow = { action: ToolVerificationAction; outcome: ToolVerificationOutcome; note: string | null; actor_id: string;
  expected_revision: number; created_at: Date; call_id: string; session_id: string | null };
type VerificationRow = { call_id: string; tool: string; created_at: Date; job_id: string; parked: boolean; ended_unconfirmed: boolean;
  session_id: string | null; decision: VerificationDecisionRow | null; decision_at: Date | null };

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const requestKey = /^[!-~]{8,128}$/;
const callKey = /^[!-~]{1,192}$/;
const supported = `t.mode='agent' AND t.purpose IS NULL AND NOT EXISTS (
  SELECT 1 FROM cloud_collection_sources s WHERE s.org_id=t.org_id AND (s.workbench_task_id=t.id OR s.task_key=t.idempotency_key)
)`;
const missing = () => new AppError('task_not_found', '未找到任务。', 404);
const leaseLost = () => new AppError('lease_lost', '任务执行租约已变化。', 409);
const stateChanged = () => new AppError('task_execution_changed', '任务执行状态已变化，请刷新后重试。', 409);
const closing = () => new AppError('task_cancelled', '任务已请求收尾。', 409);
const pending = () => new AppError('task_tool_pending', '原工具操作尚待回执。', 409);
const verifierOnly = () => new AppError('permission_denied', '只有工作区管理员可以核对原工具操作。', 403);
const verificationUnavailable = () => new AppError('task_verification_unavailable', '原任务已变化，当前无法记录新核对结果。', 409);

const scopeFor = (job: ClaimedJob) => checkpointCipherScope(job.orgId, job.taskId, job.id);
const view = (row: ControlRow): ExecutionControl => ({ phase: row.phase, revision: row.revision, updatedAt: row.updated_at.toISOString(),
  ...(row.reason ? { reason: row.reason } : {}) });
const controlFor = (task: TaskRow, row?: ControlRow | null) => row ? view(row)
  : { phase: 'active' as const, revision: 0, updatedAt: task.updated_at.toISOString() };

async function transact<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const value = await work(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function owned(client: PoolClient, job: ClaimedJob) {
  if (job.kind !== 'agent') throw leaseLost();
  const { rows: [task] } = await client.query<TaskRow>(`SELECT t.id,t.status,t.worker_id,t.updated_at FROM cloud_tasks t
    WHERE t.id=$1 AND t.org_id=$2 AND t.actor_id=$3 AND t.worker_id=$4 AND t.fence=$5
      AND t.lease_until>clock_timestamp() AND t.status='running' AND ${supported}
      AND EXISTS (SELECT 1 FROM cloud_jobs j WHERE j.task_id=t.id AND j.id=$6 AND j.kind='agent' AND j.status='running')
    FOR UPDATE OF t`, [job.taskId, job.orgId, job.actorId, job.workerId, job.fence, job.id]);
  if (!task) throw leaseLost();
  return task;
}

async function assertNoClose(client: PoolClient, taskId: string) {
  const { rowCount } = await client.query(`SELECT 1 FROM cloud_jobs
    WHERE task_id=$1 AND kind='close' AND status IN ('queued','running') LIMIT 1`, [taskId]);
  if (rowCount) throw closing();
}

async function stateRow(client: PoolClient, taskId: string) {
  await client.query('INSERT INTO cloud_task_execution(task_id) VALUES($1) ON CONFLICT(task_id) DO NOTHING', [taskId]);
  return (await client.query<StateRow>('SELECT * FROM cloud_task_execution WHERE task_id=$1', [taskId])).rows[0];
}

async function changePhase(client: PoolClient, taskId: string, phase: ExecutionPhase, reason?: ExecutionControl['reason']) {
  const { rows: [changed] } = await client.query<ControlRow>(`UPDATE cloud_task_execution
    SET phase=$2,reason=$3,revision=revision+1,updated_at=clock_timestamp() WHERE task_id=$1
    RETURNING phase,revision,reason,updated_at`, [taskId, phase, reason ?? null]);
  const execution = view(changed);
  await client.query(`INSERT INTO cloud_task_events(task_id,type,data) VALUES($1,$2,$3::jsonb)`,
    [taskId, `task.execution.${phase}`, JSON.stringify(execution)]);
  return execution;
}

async function lastDelivery(client: PoolClient, taskId: string) {
  return (await client.query<DeliveryRow>(`SELECT call_id,tool,mutating,fence,status FROM cloud_task_tool_deliveries
    WHERE task_id=$1 ORDER BY seq DESC LIMIT 1`, [taskId])).rows[0];
}

async function verificationRow(db: Queryable, taskId: string, callId?: string) {
  return (await db.query<VerificationRow>(`SELECT d.call_id,d.tool,d.created_at,d.job_id,t.status='unknown' AS ended_unconfirmed,
    (t.status='running' AND t.worker_id IS NULL AND j.status='queued' AND e.phase='verification_required'
      AND NOT EXISTS (SELECT 1 FROM cloud_jobs c WHERE c.task_id=t.id AND c.kind='close' AND c.status IN ('queued','running'))) AS parked,
    CASE WHEN b.status='ready' AND b.slot IS NOT NULL AND NOT b.stop_requested AND b.cleanup_managed_by IS NULL
      AND b.expires_at>clock_timestamp() THEN b.session_id END AS session_id,
    to_jsonb(v) AS decision,v.created_at AS decision_at
    FROM cloud_task_tool_deliveries d
    JOIN cloud_tasks t ON t.id=d.task_id JOIN cloud_jobs j ON j.id=d.job_id
    JOIN cloud_task_execution e ON e.task_id=t.id
    LEFT JOIN cloud_task_tool_verifications v ON v.task_id=t.id AND v.call_id=d.call_id
    LEFT JOIN cloud_browser_runs b ON b.task_id=t.id
    WHERE d.task_id=$1 AND d.status='uncertain' AND ($2::text IS NULL OR d.call_id=$2) ORDER BY d.seq DESC LIMIT 1`,
  [taskId, callId ?? null])).rows[0];
}

function verificationView(row: VerificationRow, revision: number): TaskVerification {
  const decision = row.decision;
  return { callId: row.call_id, tool: row.tool, createdAt: row.created_at.toISOString(),
    revision: decision?.expected_revision ?? revision, canContinue: !decision && row.parked && Boolean(row.session_id),
    canClose: !decision && (row.parked || row.ended_unconfirmed),
    ...(decision && row.decision_at ? { decision: { action: decision.action, outcome: decision.outcome,
      ...(decision.note ? { note: decision.note } : {}), actorId: decision.actor_id, decidedAt: row.decision_at.toISOString() } } : {}) };
}

async function verificationContext(client: PoolClient, job: ClaimedJob) {
  const result = await client.query<VerificationContext>(`SELECT v.session_id AS "sessionId",d.call_id AS "callId",d.tool,v.outcome,v.note
    FROM cloud_task_tool_verifications v JOIN cloud_task_tool_deliveries d USING(task_id,call_id)
    WHERE v.task_id=$1 AND d.job_id=$2 AND v.action='continue_read_only' ORDER BY d.seq DESC LIMIT 1`, [job.taskId, job.id]);
  return result.rows[0];
}

async function endUnacknowledged(client: PoolClient, taskId: string, delivery: DeliveryRow) {
  await client.query('UPDATE cloud_task_tool_deliveries SET status=$3 WHERE task_id=$1 AND call_id=$2',
    [taskId, delivery.call_id, delivery.mutating ? 'uncertain' : 'replan']);
  if (delivery.mutating) return changePhase(client, taskId, 'verification_required', 'unconfirmed_tool');
}

async function writeCheckpoint(client: PoolClient, taskId: string, sealed: Buffer) {
  await client.query('UPDATE cloud_task_execution SET checkpoint_ciphertext=$2 WHERE task_id=$1', [taskId, sealed]);
}

async function scopedTask(db: Queryable, principal: Principal, id: string, lock = false) {
  if (!uuid.test(id)) return undefined;
  const { rows: [row] } = await db.query<TaskRow & {
    supported: boolean; phase: ExecutionPhase | null; revision: number | null;
    publication_preparation: boolean;
    execution_reason: ExecutionControl['reason'] | null; execution_updated_at: Date | null;
  }>(`SELECT t.id,t.status,t.worker_id,t.updated_at,${supported} AS supported,
    (t.mode='external' AND t.purpose IS NOT DISTINCT FROM 'publication_prepare') AS publication_preparation,
    e.phase,e.revision,e.reason AS execution_reason,e.updated_at AS execution_updated_at FROM cloud_tasks t
    LEFT JOIN cloud_task_execution e ON e.task_id=t.id
    WHERE t.id=$1 AND t.org_id=$2 AND ($3::boolean OR t.actor_id=$4)${lock ? ' FOR UPDATE OF t' : ''}`,
  [id, principal.orgId, principal.role === 'admin', principal.actorId]);
  return row;
}

export class TaskExecutionStore {
  readonly #pool: Pool;
  readonly #cipher: CheckpointCipher;

  constructor(pool: Pool, { encryptionKey }: { encryptionKey?: string } = {}) {
    this.#pool = pool;
    this.#cipher = new CheckpointCipher(encryptionKey);
  }

  async get(principal: Principal, taskId: string): Promise<ExecutionControl | null> {
    const row = await scopedTask(this.#pool, principal, taskId);
    if (!row || isTerminal(row.status) || !(row.supported || row.publication_preparation && row.phase === 'paused')) return null;
    const stored = row.phase && row.revision !== null && row.execution_updated_at
      ? { phase: row.phase, revision: row.revision, reason: row.execution_reason, updated_at: row.execution_updated_at } : null;
    return controlFor(row, stored);
  }

  async assertContinuationAvailable(principal: Principal, taskId: string): Promise<void> {
    if (principal.role !== 'admin') throw verifierOnly();
    if (!uuid.test(taskId)) throw missing();
    await transact(this.#pool, async client => {
      const source = await this.#continuationSource(client, principal, taskId);
      if (!source) throw verificationUnavailable();
      this.#cipher.decrypt(checkpointCipherScope(source.org_id, source.task_id, source.agent_job_id), source.checkpoint_ciphertext);
    });
  }

  async #continuationSource(client: PoolClient, principal: Principal, taskId: string) {
    const { rows: [source] } = await client.query<{
      org_id: string; actor_id: string; task_id: string; status: TaskStatus; agent_job_id: string;
      payload: JsonObject; checkpoint_ciphertext: Buffer;
    }>(`SELECT t.org_id,t.actor_id,t.id AS task_id,t.status,j.id AS agent_job_id,j.payload,e.checkpoint_ciphertext
      FROM cloud_tasks t
      JOIN cloud_jobs j ON j.task_id=t.id AND j.kind='agent' AND j.request_id='internal:agent' AND j.status IN ('done','failed')
      JOIN cloud_task_execution e ON e.task_id=t.id AND e.phase IN ('active','paused') AND e.checkpoint_ciphertext IS NOT NULL
      LEFT JOIN cloud_browser_runs b ON b.task_id=t.id
      WHERE t.id=$1 AND t.org_id=$2 AND ($3::boolean OR t.actor_id=$4)
        AND t.mode='agent' AND t.purpose IS NULL AND t.status IN ('done','failed','cancelled')
        AND NOT (j.payload ? 'scheduleLoop')
        AND (b.task_id IS NULL OR b.slot IS NULL AND (
          b.status='released' AND b.session_id IS NOT NULL AND b.create_dispatched OR
          b.status='failed' AND (b.session_id IS NOT NULL AND b.create_dispatched OR b.session_id IS NULL AND NOT b.create_dispatched)
        ))
        AND NOT EXISTS (SELECT 1 FROM cloud_jobs c WHERE c.task_id=t.id AND c.kind='close' AND c.status IN ('queued','running'))
        AND NOT EXISTS (SELECT 1 FROM cloud_task_tool_deliveries d WHERE d.task_id=t.id AND d.status IN ('begun','uncertain'))
        AND NOT EXISTS (SELECT 1 FROM cloud_task_tool_verifications v WHERE v.task_id=t.id AND v.action='continue_read_only')
      ORDER BY j.seq DESC LIMIT 1`, [taskId, principal.orgId, principal.role === 'admin', principal.actorId]);
    if (!source) return null;
    return source;
  }

  async loadContinuation(job: ClaimedJob, sourceTaskId: string): Promise<ExecutionCheckpoint> {
    if (!uuid.test(sourceTaskId) || sourceTaskId === job.taskId || job.kind !== 'agent') throw verificationUnavailable();
    return transact(this.#pool, async client => {
      await owned(client, job);
      await assertNoClose(client, job.taskId);
      const relation = await client.query<{ continuation_of: string | null }>(
        'SELECT continuation_of FROM cloud_tasks WHERE id=$1 AND org_id=$2 AND actor_id=$3',
        [job.taskId, job.orgId, job.actorId]);
      if (relation.rows[0]?.continuation_of !== sourceTaskId) throw verificationUnavailable();
      const state = await stateRow(client, job.taskId);
      if (state.phase === 'paused') throw stateChanged();
      const last = await lastDelivery(client, job.taskId);
      let execution = view(state);
      if (last?.status === 'begun' && last.fence !== job.fence) {
        execution = await endUnacknowledged(client, job.taskId, last) ?? execution;
        last.status = last.mutating ? 'uncertain' : 'replan';
      }
      if (!state.checkpoint_ciphertext) {
        const source = await this.#continuationSource(client, { orgId: job.orgId, actorId: job.actorId, role: 'admin' }, sourceTaskId);
        if (!source || source.org_id !== job.orgId || source.actor_id !== job.actorId) throw verificationUnavailable();
        const checkpoint = this.#cipher.decrypt(checkpointCipherScope(source.org_id, source.task_id, source.agent_job_id), source.checkpoint_ciphertext);
        const sealed = this.#cipher.encrypt(scopeFor(job), checkpoint);
        await writeCheckpoint(client, job.taskId, sealed);
        state.checkpoint_ciphertext = sealed;
      }
      const checkpoint = execution.phase !== 'verification_required' && state.checkpoint_ciphertext
        ? this.#cipher.decrypt(scopeFor(job), state.checkpoint_ciphertext) : undefined;
      const interrupted = last?.status === 'uncertain' || last?.status === 'replan'
        ? { callId: last.call_id, tool: last.tool, mutating: last.mutating } : undefined;
      const verification = await verificationContext(client, job);
      return { execution, hasToolDelivery: Boolean(last), ...(checkpoint ? { checkpoint } : {}),
        ...(interrupted ? { interrupted } : {}), ...(verification ? { verification } : {}) };
    });
  }

  async getVerification(principal: Principal, taskId: string): Promise<TaskVerification | null> {
    if (principal.role !== 'admin') throw verifierOnly();
    const task = await scopedTask(this.#pool, principal, taskId);
    if (!task) throw missing();
    if (!task.supported || task.revision === null) return null;
    const original = await verificationRow(this.#pool, taskId);
    return original ? verificationView(original, task.revision) : null;
  }

  async resolveVerification(principal: Principal, taskId: string, input: VerificationInput) {
    if (principal.role !== 'admin') throw verifierOnly();
    if (!input || typeof input.requestId !== 'string' || !requestKey.test(input.requestId) ||
        typeof input.expectedCallId !== 'string' || !callKey.test(input.expectedCallId) ||
        !Number.isInteger(input.expectedRevision) || input.expectedRevision < 0 || input.expectedRevision >= 2 ** 31 - 1 ||
        !['applied', 'not_applied', 'unresolved'].includes(input.outcome) ||
        !['continue_read_only', 'close'].includes(input.action) ||
        input.action === 'continue_read_only' && input.outcome === 'unresolved' ||
        input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 500 || input.note.includes('\0'))) {
      throw new AppError('invalid_args', '请提供有效的原操作编号、执行版本和人工核对结果。');
    }
    const note = input.note?.trim() || null;
    if (input.outcome !== 'unresolved' && note === null) throw new AppError('invalid_args', '请记录确认原操作结果的依据。');
    return transact(this.#pool, async client => {
      const task = await scopedTask(client, principal, taskId, true);
      if (!task) throw missing();
      if (!task.supported) throw verificationUnavailable();
      const old = (await client.query<VerificationDecisionRow>(`SELECT * FROM cloud_task_tool_verifications
        WHERE task_id=$1 AND actor_id=$2 AND request_id=$3`, [taskId, principal.actorId, input.requestId])).rows[0];
      if (old) {
        if (old.call_id !== input.expectedCallId || old.expected_revision !== input.expectedRevision ||
            old.action !== input.action || old.outcome !== input.outcome || old.note !== note) {
          throw new AppError('idempotency_conflict', '原请求编号已用于其他核对结果。', 409);
        }
        const original = await verificationRow(client, taskId, old.call_id);
        if (!original) throw verificationUnavailable();
        return { verification: verificationView(original, old.expected_revision), replayed: true };
      }
      const original = await verificationRow(client, taskId);
      const continueReadOnly = input.action === 'continue_read_only';
      if (!original || original.decision || !(original.parked || original.ended_unconfirmed && !continueReadOnly)) {
        throw verificationUnavailable();
      }
      if (task.revision !== input.expectedRevision || original.call_id !== input.expectedCallId) throw stateChanged();
      if (original.parked) {
        await assertHandoffNotPending(client, taskId);
        await assertEgressNotPending(client, taskId, { allowUnknown: !continueReadOnly });
      }
      if (continueReadOnly && !original.session_id) {
        throw new AppError('cloud_browser_not_ready', '原浏览器会话已不可用，可记录核对结果并结束任务。', 409);
      }
      await client.query(`INSERT INTO cloud_task_tool_verifications
        (task_id,call_id,actor_id,request_id,expected_revision,action,outcome,note,session_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [taskId, original.call_id, principal.actorId, input.requestId, input.expectedRevision, input.action, input.outcome, note,
        continueReadOnly ? original.session_id : null]);
      if (continueReadOnly) {
        await changePhase(client, taskId, 'resuming', 'user');
        await client.query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [original.job_id]);
      } else if (original.parked) {
        const jobId = randomUUID();
        await client.query(`INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload)
          VALUES($1,$2,'close','internal:verification-close','{"status":"unknown"}'::jsonb)`, [jobId, taskId]);
        await client.query(`INSERT INTO cloud_task_events(task_id,type,data)
          VALUES($1,'job.queued',jsonb_build_object('jobId',$2::uuid,'kind','close'))`, [taskId, jobId]);
      }
      await client.query(`INSERT INTO cloud_task_events(task_id,type,data) VALUES($1,'task.verification.recorded',$2::jsonb)`,
        [taskId, JSON.stringify({ actorId: principal.actorId, action: input.action, outcome: input.outcome, name: original.tool, callId: original.call_id })]);
      const recorded = await verificationRow(client, taskId, original.call_id);
      if (!recorded) throw verificationUnavailable();
      return { verification: verificationView(recorded, input.expectedRevision), replayed: false };
    });
  }

  requestPause(principal: Principal, taskId: string, input: ControlInput) { return this.#request(principal, taskId, 'pause', input); }
  requestResume(principal: Principal, taskId: string, input: ControlInput) { return this.#request(principal, taskId, 'resume', input); }

  async #request(principal: Principal, taskId: string, action: Action, input: ControlInput): Promise<ControlReceipt> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '只有工作区管理员可以暂停或恢复智能任务。', 403);
    if (!input || typeof input.requestId !== 'string' || !requestKey.test(input.requestId) ||
      !Number.isInteger(input.expectedRevision) || input.expectedRevision < 0 || input.expectedRevision >= 2 ** 31 - 1) {
      throw new AppError('invalid_args', '请提供有效请求编号和任务执行版本。');
    }
    return transact(this.#pool, async client => {
      const task = await scopedTask(client, principal, taskId, true);
      if (!task) throw missing();
      if (!task.supported) throw new AppError('task_control_unavailable', '此任务不支持智能执行暂停或恢复。', 409);
      const old = (await client.query<{ action: Action; expected_revision: number; receipt: ExecutionControl }>(`SELECT action,expected_revision,receipt
        FROM cloud_task_control_requests WHERE task_id=$1 AND actor_id=$2 AND request_id=$3`, [taskId, principal.actorId, input.requestId])).rows[0];
      if (old) {
        if (old.action !== action || old.expected_revision !== input.expectedRevision) throw new AppError('idempotency_conflict', '原请求编号已用于其他操作。', 409);
        return { execution: old.receipt, replayed: true };
      }
      if (isTerminal(task.status)) throw new AppError('task_closed', '原任务已经结束。', 409);
      await assertNoClose(client, taskId);
      if (action === 'resume') {
        await assertHandoffNotPending(client, taskId);
        await assertEgressNotPending(client, taskId);
      }
      const state = await stateRow(client, taskId);
      if (state.revision !== input.expectedRevision) throw stateChanged();
      if (action === 'resume' && state.phase === 'verification_required') {
        throw new AppError('task_verification_required', '原工具回执待核对。', 409);
      }
      const next = action === 'pause'
        ? state.phase === 'active' && (task.worker_id === null ? 'paused' : 'pausing')
        : state.phase === 'paused' && 'resuming';
      if (!next) throw stateChanged();
      const execution = await changePhase(client, taskId, next, 'user');
      await client.query(`UPDATE cloud_jobs SET available_at=clock_timestamp(),browser_wait_reason=NULL
        WHERE task_id=$1 AND kind='agent' AND status='queued'`, [taskId]);
      await client.query(`INSERT INTO cloud_task_control_requests (task_id,actor_id,request_id,action,expected_revision,receipt)
        VALUES ($1,$2,$3,$4,$5,$6::jsonb)`, [taskId, principal.actorId, input.requestId, action, input.expectedRevision, JSON.stringify(execution)]);
      return { execution, replayed: false };
    });
  }

  async load(job: ClaimedJob): Promise<ExecutionCheckpoint> {
    return transact(this.#pool, async client => {
      await owned(client, job);
      await assertNoClose(client, job.taskId);
      const state = await stateRow(client, job.taskId);
      if (state.phase === 'paused') throw stateChanged();
      const last = await lastDelivery(client, job.taskId);
      let execution = view(state);
      if (last?.status === 'begun' && last.fence !== job.fence) {
        execution = await endUnacknowledged(client, job.taskId, last) ?? execution;
        last.status = last.mutating ? 'uncertain' : 'replan';
      }
      // Verification can be parked even if the checkpoint key is temporarily
      // unavailable. A prior ambiguous write must never look safe to replay.
      const checkpoint = execution.phase !== 'verification_required' && state.checkpoint_ciphertext
        ? this.#cipher.decrypt(scopeFor(job), state.checkpoint_ciphertext) : undefined;
      const interrupted = last?.status === 'uncertain' || last?.status === 'replan'
        ? { callId: last.call_id, tool: last.tool, mutating: last.mutating } : undefined;
      const verification = await verificationContext(client, job);
      return { execution, hasToolDelivery: Boolean(last), ...(checkpoint ? { checkpoint } : {}),
        ...(interrupted ? { interrupted } : {}), ...(verification ? { verification } : {}) };
    });
  }

  async checkpoint(job: ClaimedJob, checkpoint: JsonObject): Promise<ExecutionControl> {
    return transact(this.#pool, async client => {
      await owned(client, job);
      await assertNoClose(client, job.taskId);
      const state = await stateRow(client, job.taskId);
      if (state.phase === 'paused' || state.phase === 'verification_required') throw stateChanged();
      if ((await lastDelivery(client, job.taskId))?.status === 'begun') throw pending();
      await writeCheckpoint(client, job.taskId, this.#cipher.encrypt(scopeFor(job), checkpoint));
      return view(state);
    });
  }

  async beginTool(job: ClaimedJob, callId: string, tool: string, mutating: boolean): Promise<void> {
    const search = tool === webSearchName;
    if (typeof callId !== 'string' || !callKey.test(callId) ||
        (!browserToolNames.has(tool) && (!search || mutating)) || typeof mutating !== 'boolean') {
      throw new AppError('invalid_args', '工具调用标识或类型无效。');
    }
    await transact(this.#pool, async client => {
      await owned(client, job);
      await assertNoClose(client, job.taskId);
      const state = await stateRow(client, job.taskId);
      if (state.phase !== 'active') throw stateChanged();
      if (!state.checkpoint_ciphertext) throw new AppError('task_checkpoint_required', '执行工具前必须保存任务检查点。', 409);
      const writes = mutating || (!search && !observationalBrowserTools.has(tool));
      if ((writes || search) && await verificationContext(client, job)) {
        throw new AppError('task_verification_read_only', '核对后的原任务仅执行只读浏览器操作。', 409);
      }
      const last = await lastDelivery(client, job.taskId);
      if (last?.status === 'begun') throw pending();
      const insert = await client.query(`INSERT INTO cloud_task_tool_deliveries(task_id,job_id,call_id,tool,mutating,fence)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(task_id,call_id) DO NOTHING`, [job.taskId, job.id, callId, tool, writes, job.fence]);
      if (!insert.rowCount) throw new AppError('task_tool_already_recorded', '原工具调用已登记，请读取任务检查点。', 409);
    });
  }

  async finishTool(job: ClaimedJob, callId: string, checkpoint: JsonObject, { uncertain = false }: { uncertain?: boolean } = {}): Promise<ExecutionControl> {
    return transact(this.#pool, async client => {
      await owned(client, job);
      const state = await stateRow(client, job.taskId);
      const last = await lastDelivery(client, job.taskId);
      if (last?.status !== 'begun' || last.call_id !== callId || last.fence !== job.fence) throw stateChanged();
      await writeCheckpoint(client, job.taskId, this.#cipher.encrypt(scopeFor(job), checkpoint));
      if (uncertain) return await endUnacknowledged(client, job.taskId, last) ?? view(state);
      await client.query("UPDATE cloud_task_tool_deliveries SET status='recorded' WHERE task_id=$1 AND call_id=$2", [job.taskId, callId]);
      return view(state);
    });
  }

  async activate(job: ClaimedJob): Promise<ExecutionControl> {
    return transact(this.#pool, async client => {
      await owned(client, job);
      await assertNoClose(client, job.taskId);
      if ((await stateRow(client, job.taskId)).phase !== 'resuming') throw stateChanged();
      return changePhase(client, job.taskId, 'active');
    });
  }

  async pauseForHuman(job: ClaimedJob): Promise<ExecutionControl> {
    return transact(this.#pool, async client => {
      await owned(client, job);
      await assertNoClose(client, job.taskId);
      const state = await stateRow(client, job.taskId);
      if (state.phase !== 'active' && state.phase !== 'resuming') return view(state);
      return changePhase(client, job.taskId, 'pausing', 'user');
    });
  }

  async reconcileDelivery(job: ClaimedJob): Promise<ExecutionControl> {
    return transact(this.#pool, async client => {
      await owned(client, job);
      const state = await stateRow(client, job.taskId);
      const last = await lastDelivery(client, job.taskId);
      return (last?.status === 'begun' ? await endUnacknowledged(client, job.taskId, last) : undefined) ?? view(state);
    });
  }

  /** The worker has already ceased driving the page and closed its own socket. */
  async park(job: ClaimedJob): Promise<ExecutionControl> {
    return transact(this.#pool, async client => {
      await owned(client, job);
      await assertNoClose(client, job.taskId);
      const state = await stateRow(client, job.taskId);
      if (state.phase !== 'pausing' && state.phase !== 'verification_required') throw stateChanged();
      const last = await lastDelivery(client, job.taskId);
      const interrupted = last?.status === 'begun' ? await endUnacknowledged(client, job.taskId, last) : undefined;
      const execution = interrupted ?? (state.phase === 'pausing' ? await changePhase(client, job.taskId, 'paused', 'user') : view(state));
      await client.query("UPDATE cloud_jobs SET status='queued',available_at=clock_timestamp(),browser_wait_reason=NULL WHERE id=$1", [job.id]);
      const { rows: [unused] } = await client.query<{ released: boolean }>(`WITH discarded AS (
        DELETE FROM cloud_browser_runs WHERE task_id=$1 AND status='starting' AND session_id IS NULL
          AND NOT create_dispatched AND NOT create_request_frozen RETURNING 1
      ), retained AS (
        UPDATE cloud_browser_runs SET slot=NULL,create_checks=0 WHERE task_id=$1 AND status='starting' AND session_id IS NULL
          AND NOT create_dispatched AND create_request_frozen AND slot IS NOT NULL
          AND NOT stop_requested AND cleanup_managed_by IS NULL RETURNING 1
      ) SELECT EXISTS (SELECT 1 FROM discarded UNION ALL SELECT 1 FROM retained) AS released`, [job.taskId]);
      if (unused.released) await client.query(`INSERT INTO cloud_task_events(task_id,type,data)
        VALUES($1,'browser.reservation_released','{}'::jsonb)`, [job.taskId]);
      await client.query(`UPDATE cloud_tasks SET worker_id=NULL,lease_until=NULL,fence=fence+1,updated_at=clock_timestamp()
        WHERE id=$1`, [job.taskId]);
      if (execution.phase === 'verification_required') {
        await client.query(`INSERT INTO cloud_task_events(task_id,type,data)
          VALUES($1,'task.verification.ready',jsonb_build_object('revision',$2::integer))`, [job.taskId, execution.revision]);
      }
      return execution;
    });
  }
}
