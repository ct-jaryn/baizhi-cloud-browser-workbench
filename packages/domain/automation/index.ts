import { createHash, randomInt, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { ClaimedJob, Principal, Task, TaskInput, TaskStatus } from '../../contracts/index.ts';
import { DOUYIN_LOOP_MODE, SCHEDULE_LOOP_MAX_TOKENS, SCHEDULE_LOOP_MIN_TOKENS } from '../../contracts/schedule-loop.ts';
import type { ScheduleLoop } from '../../contracts/schedule-loop.ts';
import { getTaskMode } from '../site-rules/index.ts';
import { nextCronFire, nextIntervalFire, nextRandomPlan, normalizeCadence, normalizeTimezone, withinRandomWindow } from './clock.ts';
import type { Cadence, RandomPlan } from './clock.ts';

export type { Cadence } from './clock.ts';
export type ScheduleRotation = 'ordered' | 'random' | 'fanout';
export type ScheduleModel = { id: string; revision: number };
type ExecutionSelection = { taskModeId?: string | null; model?: ScheduleModel | null };
export interface ScheduleVariant extends ExecutionSelection { title: string; goal: string; profileId?: string; egressLineId?: string }

export interface ScheduleInput extends ExecutionSelection {
  title: string; goal: string; timezone: string; cadence: Cadence;
  enabled?: boolean; profileId?: string; egressLineId?: string;
  variants?: ScheduleVariant[] | null; rotation?: ScheduleRotation;
  loopTokenBudget?: number | null;
}
export interface Schedule extends ScheduleInput {
  id: string; enabled: boolean; revision: number; createdAt: string; updatedAt: string;
  nextRunAt?: string; deletedAt?: string;
}
export interface ScheduleRun {
  id: string; scheduleId: string; trigger: 'automatic' | 'manual'; scheduledAt: string;
  status: 'queued' | 'dispatching' | 'dispatched' | 'cancelled' | 'failed' | 'skipped';
  taskId?: string; taskStatus?: TaskStatus; failureCode?: string; createdAt: string; updatedAt: string;
  variant?: { index: number; title: string };
  batch?: { id: string; size: number };
  taskModeId?: string;
  model?: ScheduleModel;
  loopTokenBudget?: number;
}
export type ScheduleDispatch = (input: TaskInput, principal: Principal, client?: PoolClient) => Promise<{ task: Task }>;

type Settings = ScheduleInput & { enabled: boolean };
type ScheduleRow = {
  id: string; org_id: string; actor_id: string; creation_digest: string; title: string; goal: string;
  timezone: string; cadence: Cadence; enabled: boolean; profile_id: string | null; egress_line_id: string | null;
  task_mode_id: string | null; model_id: string | null; model_revision: number | null;
  loop_token_budget: number | null;
  variants: ScheduleVariant[] | null; rotation: ScheduleRotation | null; variant_sequence: number[]; last_variant_index: number | null;
  random_plan: RandomPlan | null; next_run_at: Date | null; deleted_at: Date | null;
  revision: number; created_at: Date; updated_at: Date;
};
type RunRow = {
  id: string; schedule_id: string; task_id: string | null; trigger: ScheduleRun['trigger'];
  scheduled_at: Date; payload: TaskInput; status: ScheduleRun['status']; failure_code: string | null;
  task_status?: TaskStatus | null; task_failure_code?: string | null; created_at: Date; updated_at: Date;
  stop_requested_at: Date | null;
  variant_index: number | null; variant_title: string | null; batch_id: string | null; batch_size: number | null;
};
type Choice = { index: number; value: ScheduleVariant };
type DispatchRow = RunRow & { dispatch_attempt: number; dispatch_lease: string; org_id: string; actor_id: string };
type ModelValidator = (principal: Principal, model: ScheduleModel, client: PoolClient) => Promise<void>;

const ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const MODE_ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const missing = () => new AppError('schedule_not_found', '计划不存在或无权访问。', 404);
const codeOnly = (code: string) => /^[a-z][a-z_\d]{0,79}$/.test(code) ? code : 'schedule_dispatch_failed';
const conflict = () => new AppError('schedule_changed', '计划已被更新，请刷新后重试。', 409);
const invalidLoop = () => new AppError('schedule_loop_invalid', '仅刷抖音单计划可配置 1 万到 10 亿的循环 Token 预算。', 400);

function admin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '仅工作区管理员可管理自动化计划。', 403);
}

function text(value: string, name: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\u0000')) {
    throw new AppError('invalid_schedule', `${name}须为 1 到 ${max} 字符。`);
  }
  return value.trim();
}

function executionSelection({ taskModeId, model }: ExecutionSelection): ExecutionSelection {
  if (taskModeId != null && (typeof taskModeId !== 'string' || !MODE_ID.test(taskModeId))) {
    throw new AppError('task_mode_invalid', '所选任务模式无效。', 400);
  }
  if (model != null && (typeof model !== 'object' || typeof model.id !== 'string' || !ID.test(model.id) ||
      !Number.isInteger(model.revision) || model.revision < 1 || model.revision > 2147483647)) {
    throw new AppError('model_connection_invalid', '须选择模型连接和对应版本。', 400);
  }
  return { ...(taskModeId === undefined ? {} : { taskModeId }),
    ...(model === undefined ? {} : { model: model === null ? null : { id: model.id.toLowerCase(), revision: model.revision } }) };
}

function storedModel(row: ScheduleRow): ScheduleModel | undefined {
  return row.model_id && row.model_revision ? { id: row.model_id, revision: row.model_revision } : undefined;
}

function variantsOf(variants: ScheduleInput['variants'], rotation: ScheduleInput['rotation']): Pick<Settings, 'variants' | 'rotation'> {
  if (variants == null) {
    if (rotation !== undefined) throw new AppError('invalid_schedule', '请先配置轮换方案。');
    return {};
  }
  if (!Array.isArray(variants) || variants.length < 2 || variants.length > 8 || rotation !== undefined && !['ordered','random','fanout'].includes(rotation)) {
    throw new AppError('invalid_schedule', '组合计划需包含 2 到 8 套方案，并选用顺序轮换、随机轮换或全部派发。');
  }
  const normalized = variants.map((variant, index) => {
    if (!variant || typeof variant !== 'object' || Array.isArray(variant)) throw new AppError('invalid_schedule', '轮换方案内容无效。');
    const name = `第 ${index + 1} 套方案`;
    return { title: text(variant.title, `${name}名称`, 180), goal: text(variant.goal, `${name}目标`, 16000),
      ...(variant.profileId === undefined ? {} : { profileId: text(variant.profileId, `${name}浏览器空间`, 128) }),
      ...(variant.egressLineId === undefined ? {} : { egressLineId: text(variant.egressLineId, `${name}出口线路`, 128) }),
      ...executionSelection(variant) };
  });
  return { variants: normalized, rotation: rotation ?? 'ordered' };
}

function normalize(input: ScheduleInput, enabled = true): Settings {
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new AppError('invalid_schedule', '计划启用状态无效。');
  const { taskModeId, model } = executionSelection(input);
  const loop = input.loopTokenBudget;
  if (loop != null && (taskModeId !== DOUYIN_LOOP_MODE || input.variants != null || !Number.isSafeInteger(loop) ||
      loop < SCHEDULE_LOOP_MIN_TOKENS || loop > SCHEDULE_LOOP_MAX_TOKENS)) throw invalidLoop();
  return { title: text(input.title, '计划名称', 180), goal: text(input.goal, '任务目标', 16_000),
    timezone: normalizeTimezone(input.timezone), cadence: normalizeCadence(input.cadence), enabled: input.enabled ?? enabled,
    ...variantsOf(input.variants, input.rotation),
    ...(input.profileId !== undefined ? { profileId: text(input.profileId, '浏览器空间', 128) } : {}),
    ...(input.egressLineId !== undefined ? { egressLineId: text(input.egressLineId, '出口线路', 128) } : {}),
    ...(taskModeId ? { taskModeId } : {}), ...(model ? { model } : {}), ...(loop == null ? {} : { loopTokenBudget: loop }) };
}

function settingsOf(row: ScheduleRow): Settings {
  const model = storedModel(row);
  return { title: row.title, goal: row.goal, timezone: row.timezone, cadence: row.cadence, enabled: row.enabled,
    ...(row.variants ? { variants: row.variants, rotation: row.rotation ?? 'ordered' } : {}),
    ...(row.profile_id ? { profileId: row.profile_id } : {}), ...(row.egress_line_id ? { egressLineId: row.egress_line_id } : {}),
    ...(row.task_mode_id ? { taskModeId: row.task_mode_id } : {}), ...(model ? { model } : {}),
    ...(row.loop_token_budget == null ? {} : { loopTokenBudget: row.loop_token_budget }) };
}

function scheduleView(row: ScheduleRow): Schedule {
  return { ...settingsOf(row), id: row.id, revision: row.revision, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    ...(row.next_run_at ? { nextRunAt: row.next_run_at.toISOString() } : {}), ...(row.deleted_at ? { deletedAt: row.deleted_at.toISOString() } : {}) };
}

function runView(row: RunRow): ScheduleRun {
  const { taskModeId, modelId, modelRevision, scheduleLoop } = row.payload;
  const failureCode = row.failure_code ?? row.task_failure_code;
  return { id: row.id, scheduleId: row.schedule_id, trigger: row.trigger, status: row.status,
    scheduledAt: row.scheduled_at.toISOString(), createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    ...(typeof row.variant_index === 'number' && typeof row.variant_title === 'string' ? { variant: { index: row.variant_index, title: row.variant_title } } : {}),
    ...(row.batch_id && row.batch_size ? { batch: { id: row.batch_id, size: row.batch_size } } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}), ...(row.task_status ? { taskStatus: row.task_status } : {}),
    ...(failureCode ? { failureCode } : {}),
    ...(taskModeId ? { taskModeId } : {}), ...(modelId && modelRevision ? { model: { id: modelId, revision: modelRevision } } : {}),
    ...(scheduleLoop ? { loopTokenBudget: scheduleLoop.tokenBudget } : {}) };
}

function plan(settings: Settings, now: number, { previous, consume = false, anchor }: { previous?: RandomPlan | null; consume?: boolean; anchor?: Date } = {}) {
  const { cadence, timezone } = settings;
  if (cadence.kind === 'random') {
    const randomPlan = nextRandomPlan(cadence, timezone, now, previous ?? undefined, consume);
    return { next: settings.enabled ? new Date(randomPlan.times[0]) : null, randomPlan };
  }
  const next = cadence.kind === 'cron' ? nextCronFire(cadence.expression, timezone, now) : nextIntervalFire(cadence.minutes, now, anchor?.getTime());
  return { next: settings.enabled ? new Date(next) : null, randomPlan: null };
}

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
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

async function lockSchedule(client: PoolClient, principal: Principal, id: string): Promise<ScheduleRow> {
  admin(principal);
  if (!ID.test(id)) throw missing();
  const result = await client.query<ScheduleRow>('SELECT * FROM cloud_schedules WHERE org_id = $1 AND id = $2 FOR UPDATE', [principal.orgId, id]);
  if (!result.rows[0]) throw missing();
  return result.rows[0];
}

function checkRevision(row: ScheduleRow, revision?: number) {
  if (revision !== undefined && revision !== row.revision) throw conflict();
}

async function cancelQueued(client: PoolClient, scheduleId: string, all = false) {
  await client.query(`UPDATE cloud_schedule_runs SET status = 'cancelled', failure_code = $3, updated_at = clock_timestamp()
    WHERE schedule_id = $1 AND status = 'queued' AND dispatch_attempt = 0 AND ($2::boolean OR trigger = 'automatic')`,
  [scheduleId, all, all ? 'schedule_deleted' : 'schedule_disabled']);
}

async function stopLoopRuns(client: PoolClient, scheduleId: string, code: string) {
  await client.query(`UPDATE cloud_schedule_runs r SET stop_requested_at=clock_timestamp(),updated_at=clock_timestamp(),
    status=CASE WHEN r.status='dispatched' THEN r.status ELSE 'cancelled' END,
    failure_code=CASE WHEN r.status='dispatched' THEN r.failure_code ELSE $2 END,
    dispatch_lease=NULL,dispatch_until=NULL
    WHERE r.schedule_id=$1 AND r.payload ? 'scheduleLoop' AND r.stop_requested_at IS NULL
      AND (r.status IN ('queued','dispatching') OR (r.status='dispatched' AND EXISTS (
        SELECT 1 FROM cloud_tasks t WHERE t.id=r.task_id AND t.status IN ('queued','running')
      )))`, [scheduleId, code]);
}

async function loopIsLive(db: Pool | PoolClient, job: ClaimedJob, loop: ScheduleLoop) {
  if (job.kind !== 'agent' || !ID.test(loop.scheduleId) || !ID.test(loop.runId)) return false;
  const result = await db.query(`SELECT 1 FROM cloud_schedules s JOIN cloud_schedule_runs r ON r.schedule_id=s.id
    JOIN cloud_tasks t ON t.id=r.task_id AND t.org_id=s.org_id AND t.actor_id=s.actor_id
    JOIN cloud_jobs j ON j.task_id=t.id AND j.kind='agent' AND j.request_id='internal:agent' AND j.status='running'
    WHERE s.id=$1 AND s.org_id=$2 AND s.actor_id=$3 AND s.enabled AND s.deleted_at IS NULL
      AND r.id=$4 AND r.trigger=$5 AND r.status='dispatched' AND r.stop_requested_at IS NULL
      AND r.payload->'scheduleLoop'=$6::jsonb AND j.payload->'scheduleLoop'=$6::jsonb
      AND t.id=$7 AND t.status='running' AND t.worker_id=$8 AND t.fence=$9 AND t.lease_until>clock_timestamp() AND j.id=$10
      AND NOT EXISTS (SELECT 1 FROM cloud_jobs closing WHERE closing.task_id=t.id AND closing.kind='close'
        AND closing.status IN ('queued','running'))`,
  [loop.scheduleId, job.orgId, job.actorId, loop.runId, loop.trigger, JSON.stringify(loop), job.taskId, job.workerId, job.fence, job.id]);
  return Boolean(result.rowCount);
}

function sameVariants(before: ScheduleRow, after: Settings) {
  if (!before.variants || !after.variants) return !before.variants && !after.variants;
  const existing = variantsOf(before.variants, before.rotation ?? 'ordered');
  return existing.rotation === after.rotation && JSON.stringify(existing.variants) === JSON.stringify(after.variants);
}

function pickVariant(row: ScheduleRow): (Choice & { remaining: number[] }) | undefined {
  const variants = row.variants;
  if (!variants?.length) return undefined;
  if (row.rotation !== 'random') {
    const index = ((row.last_variant_index ?? -1) + 1) % variants.length;
    return { index, remaining: [], value: variants[index] };
  }
  let remaining = row.variant_sequence.slice();
  if (!remaining.length) {
    remaining = variants.map((_, index) => index);
    for (let i = remaining.length - 1; i > 0; i--) {
      const other = randomInt(i + 1);
      [remaining[other], remaining[i]] = [remaining[i], remaining[other]];
    }
    if (remaining[0] === row.last_variant_index) {
      const other = randomInt(1, remaining.length);
      [remaining[0], remaining[other]] = [remaining[other], remaining[0]];
    }
  }
  const index = remaining.shift()!;
  return { index, remaining, value: variants[index] };
}

async function insertRun(client: PoolClient, row: ScheduleRow, trigger: ScheduleRun['trigger'], scheduledAt: Date, triggerKey: string,
  { missedWindow = false, expectedRevision }: { missedWindow?: boolean; expectedRevision?: number } = {}): Promise<RunRow> {
  const existing = await client.query<RunRow>(`SELECT * FROM cloud_schedule_runs
    WHERE schedule_id = $1 AND trigger = $2 AND trigger_key = $3 AND trigger_slot = 0`,
    [row.id, trigger, triggerKey]);
  if (existing.rows[0]) return existing.rows[0];
  if (row.deleted_at) throw missing();
  checkRevision(row, expectedRevision);
  const busy = await client.query(`SELECT 1 FROM cloud_schedule_runs r LEFT JOIN cloud_tasks t ON t.id = r.task_id AND t.org_id = $2
    WHERE r.schedule_id = $1 AND (r.status IN ('queued','dispatching') OR (r.status = 'dispatched' AND (
      t.status IN ('queued','running') OR (($3::boolean OR r.variant_index IS NOT NULL OR r.payload ? 'scheduleLoop')
        AND EXISTS (SELECT 1 FROM cloud_browser_runs b WHERE b.task_id = t.id AND b.slot IS NOT NULL))
    ))) LIMIT 1`,
  [row.id, row.org_id, Boolean(row.variants)]);
  const failureCode = missedWindow ? 'schedule_window_elapsed' : busy.rowCount ? 'schedule_active' : null;
  const fanout = !failureCode && row.rotation === 'fanout' && row.variants ? row.variants : undefined;
  const choice = !failureCode && !fanout ? pickVariant(row) : undefined;
  const choices: Array<Choice | undefined> = fanout ? fanout.map((value, index) => ({ index, value })) : [choice];
  const firstId = randomUUID();
  const batchId = fanout ? firstId : null;
  const runs = [];
  for (const [slot, selection] of choices.entries()) {
    const id = slot === 0 ? firstId : randomUUID();
    const profileId = selection?.value.profileId ?? row.profile_id;
    const egressLineId = selection?.value.egressLineId ?? row.egress_line_id;
    const taskModeId = selection?.value.taskModeId === undefined ? row.task_mode_id : selection.value.taskModeId;
    const model = selection?.value.model === undefined ? storedModel(row) : selection.value.model;
    const scheduleLoop: ScheduleLoop | undefined = !failureCode && row.enabled && row.loop_token_budget !== null
      ? { scheduleId: row.id, runId: id, tokenBudget: row.loop_token_budget, trigger, revision: row.revision } : undefined;
    const payload: TaskInput = { title: selection?.value.title ?? row.title, goal: selection?.value.goal ?? row.goal,
      mode: 'agent', idempotencyKey: `schedule-run:${id}`, ...(profileId ? { profileId } : {}), ...(egressLineId ? { egressLineId } : {}),
      ...(taskModeId ? { taskModeId } : {}), ...(model ? { modelId: model.id, modelRevision: model.revision } : {}),
      ...(scheduleLoop ? { scheduleLoop } : {}) };
    const stored = await client.query<RunRow>(`INSERT INTO cloud_schedule_runs
      (id, schedule_id, trigger, trigger_key, scheduled_at, payload, status, failure_code, variant_index, variant_title, trigger_slot, batch_id, batch_size)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [id, row.id, trigger, triggerKey, scheduledAt, JSON.stringify(payload), failureCode ? 'skipped' : 'queued', failureCode,
      selection?.index, selection?.value.title, slot, batchId, fanout?.length]);
    runs.push(stored.rows[0]);
  }
  if (choice) await client.query('UPDATE cloud_schedules SET last_variant_index=$2,variant_sequence=$3 WHERE id=$1',
    [row.id, choice.index, JSON.stringify(choice.remaining)]);
  return runs[0];
}

export class AutomationStore {
  private pool: Pool;
  private now: () => number;
  private validateModel?: ModelValidator;

  constructor(pool: Pool, { now = Date.now, validateModel }: { now?: () => number; validateModel?: ModelValidator } = {}) {
    this.pool = pool;
    this.now = now;
    this.validateModel = validateModel;
  }

  private async validateBindings(client: PoolClient, principal: Principal, value: Settings, prior?: Settings) {
    const checkedModels = new Set<string>();
    const selections: { current: ExecutionSelection; previous?: ExecutionSelection }[] = [
      { current: value, previous: prior },
      ...(value.variants ?? []).map((current, index) => ({ current, previous: prior?.variants?.[index] })),
    ];
    for (const { current, previous } of selections) {
      const { taskModeId, model } = current;
      if (taskModeId && taskModeId !== previous?.taskModeId && !getTaskMode(taskModeId)) {
        throw new AppError('task_mode_invalid', '所选任务模式不存在。', 400);
      }
      if (!model || model.id === previous?.model?.id && model.revision === previous?.model?.revision) continue;
      const key = `${model.id}:${model.revision}`;
      if (checkedModels.has(key)) continue;
      if (!this.validateModel) throw new AppError('model_unavailable', '工作区模型连接当前不可用。', 409);
      await this.validateModel(principal, model, client);
      checkedModels.add(key);
    }
  }

  async create(principal: Principal, input: ScheduleInput, requestId?: string): Promise<Schedule> {
    admin(principal);
    const value = normalize(input);
    const key = requestId === undefined ? null : text(requestId, '请求编号', 128);
    const fingerprint = createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const timing = plan(value, this.now());
    return transaction(this.pool, async client => {
      const created = await client.query<ScheduleRow>(`INSERT INTO cloud_schedules
        (id,org_id,actor_id,creation_key,creation_digest,title,goal,timezone,cadence,enabled,profile_id,egress_line_id,random_plan,next_run_at,
          variants,rotation,task_mode_id,model_id,model_revision,loop_token_budget)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
        ON CONFLICT (org_id,actor_id,creation_key) DO NOTHING RETURNING *`,
      [randomUUID(), principal.orgId, principal.actorId, key, fingerprint, value.title, value.goal, value.timezone,
        JSON.stringify(value.cadence), value.enabled, value.profileId, value.egressLineId,
        JSON.stringify(timing.randomPlan), timing.next, value.variants ? JSON.stringify(value.variants) : null, value.rotation,
        value.taskModeId, value.model?.id, value.model?.revision, value.loopTokenBudget]);
      if (created.rows[0]) {
        await this.validateBindings(client, principal, value);
        return scheduleView(created.rows[0]);
      }
      const replay = await client.query<ScheduleRow>('SELECT * FROM cloud_schedules WHERE org_id=$1 AND actor_id=$2 AND creation_key=$3',
        [principal.orgId, principal.actorId, key]);
      if (replay.rows[0]?.creation_digest !== fingerprint) throw new AppError('idempotency_conflict', '请求编号已对应其他计划参数。', 409);
      return scheduleView(replay.rows[0]);
    });
  }

  async list(principal: Principal, { deleted = false }: { deleted?: boolean } = {}): Promise<Schedule[]> {
    admin(principal);
    const result = await this.pool.query<ScheduleRow>(`SELECT * FROM cloud_schedules WHERE org_id = $1 AND (deleted_at IS NOT NULL) = $2
      ORDER BY updated_at DESC, id`, [principal.orgId, deleted]);
    return result.rows.map(scheduleView);
  }

  async get(principal: Principal, id: string): Promise<Schedule | null> {
    admin(principal);
    if (!ID.test(id)) return null;
    const result = await this.pool.query<ScheduleRow>('SELECT * FROM cloud_schedules WHERE org_id = $1 AND id = $2', [principal.orgId, id]);
    return result.rows[0] ? scheduleView(result.rows[0]) : null;
  }

  async update(principal: Principal, id: string, input: ScheduleInput, expectedRevision?: number): Promise<Schedule> {
    return transaction(this.pool, async client => {
      const row = await lockSchedule(client, principal, id);
      if (row.deleted_at) throw missing();
      checkRevision(row, expectedRevision);
      const value = normalize({ ...input,
        ...(input.variants === undefined && row.variants ? { variants: row.variants, rotation: input.rotation ?? row.rotation ?? 'ordered' } : {}),
        taskModeId: input.taskModeId === undefined ? row.task_mode_id : input.taskModeId,
        model: input.model === undefined ? storedModel(row) : input.model,
        loopTokenBudget: input.loopTokenBudget === undefined ? row.loop_token_budget : input.loopTokenBudget,
      }, row.enabled);
      await this.validateBindings(client, principal, value, settingsOf(row));
      const keepSequence = sameVariants(row, value);
      const timingChanged = value.timezone !== row.timezone || JSON.stringify(value.cadence) !== JSON.stringify(normalizeCadence(row.cadence));
      const timing = timingChanged || value.enabled && !row.enabled ? plan(value, this.now(), { previous: row.random_plan })
        : { next: value.enabled ? row.next_run_at : null, randomPlan: row.random_plan };
      const updated = await client.query<ScheduleRow>(`UPDATE cloud_schedules SET title=$2,goal=$3,timezone=$4,cadence=$5,enabled=$6,
        profile_id=$7,egress_line_id=$8,random_plan=$9,next_run_at=$10,variants=$11,rotation=$12,
        variant_sequence=CASE WHEN $13::boolean THEN variant_sequence ELSE '[]'::jsonb END,
        last_variant_index=CASE WHEN $13::boolean THEN last_variant_index ELSE NULL END,revision=revision+1,updated_at=clock_timestamp(),
        task_mode_id=$14,model_id=$15,model_revision=$16,loop_token_budget=$17
        WHERE id=$1 RETURNING *`, [id, value.title, value.goal, value.timezone, JSON.stringify(value.cadence), value.enabled,
        value.profileId, value.egressLineId, JSON.stringify(timing.randomPlan), timing.next,
        value.variants ? JSON.stringify(value.variants) : null, value.rotation, keepSequence,
        value.taskModeId, value.model?.id, value.model?.revision, value.loopTokenBudget]);
      if (row.enabled && !value.enabled) {
        await stopLoopRuns(client, id, 'schedule_disabled');
        await cancelQueued(client, id);
      }
      return scheduleView(updated.rows[0]);
    });
  }

  async toggle(principal: Principal, id: string, enabled: boolean, expectedRevision?: number): Promise<Schedule> {
    if (typeof enabled !== 'boolean') throw new AppError('invalid_schedule', '计划启用状态无效。');
    return transaction(this.pool, async client => {
      const row = await lockSchedule(client, principal, id);
      if (row.deleted_at) throw missing();
      if (row.enabled === enabled) return scheduleView(row);
      checkRevision(row, expectedRevision);
      const timing = enabled ? plan({ ...settingsOf(row), enabled }, this.now(), { previous: row.random_plan }) : { next: null, randomPlan: row.random_plan };
      const updated = await client.query<ScheduleRow>(`UPDATE cloud_schedules SET enabled=$2,next_run_at=$3,random_plan=$4,
        revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [id, enabled, timing.next, JSON.stringify(timing.randomPlan)]);
      if (!enabled) {
        await stopLoopRuns(client, id, 'schedule_disabled');
        await cancelQueued(client, id);
      }
      return scheduleView(updated.rows[0]);
    });
  }

  async remove(principal: Principal, id: string, expectedRevision?: number): Promise<Schedule> {
    return transaction(this.pool, async client => {
      const row = await lockSchedule(client, principal, id);
      if (row.deleted_at) return scheduleView(row);
      checkRevision(row, expectedRevision);
      const deleted = await client.query<ScheduleRow>(`UPDATE cloud_schedules SET deleted_at=clock_timestamp(),next_run_at=NULL,
        revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [id]);
      await stopLoopRuns(client, id, 'schedule_deleted');
      await cancelQueued(client, id, true);
      return scheduleView(deleted.rows[0]);
    });
  }

  async restore(principal: Principal, id: string, expectedRevision?: number): Promise<Schedule> {
    return transaction(this.pool, async client => {
      const row = await lockSchedule(client, principal, id);
      if (!row.deleted_at) return scheduleView(row);
      checkRevision(row, expectedRevision);
      const timing = plan(settingsOf(row), this.now(), { previous: row.random_plan });
      const restored = await client.query<ScheduleRow>(`UPDATE cloud_schedules SET deleted_at=NULL,next_run_at=$2,random_plan=$3,
        revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [id, timing.next, JSON.stringify(timing.randomPlan)]);
      return scheduleView(restored.rows[0]);
    });
  }

  async runNow(principal: Principal, id: string, requestId: string, expectedRevision?: number): Promise<ScheduleRun> {
    const key = text(requestId, '请求编号', 128);
    return transaction(this.pool, async client => {
      const row = await lockSchedule(client, principal, id);
      return runView(await insertRun(client, row, 'manual', new Date(this.now()), key, { expectedRevision }));
    });
  }

  loopActive(job: ClaimedJob, loop: ScheduleLoop): Promise<boolean> {
    return loopIsLive(this.pool, job, loop);
  }

  async pauseIdleLoop(job: ClaimedJob, loop: ScheduleLoop): Promise<boolean> {
    if (job.kind !== 'agent' || !ID.test(loop.scheduleId) || !ID.test(loop.runId)) return false;
    return transaction(this.pool, async client => {
      // Take the plan lock before the original task lock, like the dispatch path.
      const result = await client.query(`SELECT 1 FROM cloud_schedules WHERE id=$1 AND org_id=$2 AND actor_id=$3
        AND revision=$4 AND enabled AND deleted_at IS NULL FOR UPDATE`, [loop.scheduleId, job.orgId, job.actorId, loop.revision]);
      if (!result.rowCount) return false;
      // The separate read below sees a close committed while this lock waited.
      const task = await client.query(`SELECT 1 FROM cloud_tasks WHERE id=$1 AND org_id=$2 AND actor_id=$3 FOR UPDATE`,
        [job.taskId, job.orgId, job.actorId]);
      if (!task.rowCount || !await loopIsLive(client, job, loop)) return false;
      await client.query(`UPDATE cloud_schedules SET enabled=false,next_run_at=NULL,
        revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, [loop.scheduleId]);
      await stopLoopRuns(client, loop.scheduleId, 'schedule_loop_idle');
      await cancelQueued(client, loop.scheduleId);
      return true;
    });
  }

  async listRuns(principal: Principal, id: string, { limit = 100 }: { limit?: number } = {}): Promise<ScheduleRun[]> {
    if (!await this.get(principal, id)) throw missing();
    const length = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 200) : 100;
    const result = await this.pool.query<RunRow>(`SELECT r.*,t.status AS task_status,
      CASE WHEN t.status='failed' THEN (
        SELECT j.result->>'code' FROM cloud_jobs j WHERE j.task_id=t.id AND j.kind='agent' AND j.request_id='internal:agent'
          AND j.result->>'code' IN ('model_unavailable','model_connection_changed','model_connection_not_found','task_mode_invalid')
      ) END AS task_failure_code FROM cloud_schedule_runs r
      JOIN cloud_schedules s ON s.id = r.schedule_id AND s.org_id = $1
      LEFT JOIN cloud_tasks t ON t.id=r.task_id AND t.org_id=s.org_id
      WHERE r.schedule_id = $2 ORDER BY r.scheduled_at DESC,r.created_at DESC,r.id LIMIT $3`, [principal.orgId, id, length]);
    return result.rows.map(runView);
  }

  private async scheduleDue(batchSize: number): Promise<number> {
    const now = this.now();
    return transaction(this.pool, async client => {
      const due = await client.query<ScheduleRow>(`SELECT * FROM cloud_schedules WHERE enabled AND deleted_at IS NULL AND next_run_at <= $1
        ORDER BY next_run_at,id FOR UPDATE SKIP LOCKED LIMIT $2`, [new Date(now), batchSize]);
      for (const row of due.rows) {
        const dueAt = row.next_run_at!;
        const missedWindow = row.cadence.kind === 'random' && !withinRandomWindow(row.cadence, row.timezone, dueAt.getTime(), now);
        const timing = plan(settingsOf(row), now, { previous: row.random_plan, consume: !missedWindow, anchor: dueAt });
        await insertRun(client, row, 'automatic', dueAt, dueAt.toISOString(), { missedWindow });
        await client.query(`UPDATE cloud_schedules SET next_run_at=$2,random_plan=$3,updated_at=clock_timestamp() WHERE id=$1`,
          [row.id, timing.next, JSON.stringify(timing.randomPlan)]);
      }
      return due.rows.length;
    });
  }

  private async takeDispatch(): Promise<DispatchRow | undefined> {
    const lease = randomUUID();
    // Commit the lease before acquiring the schedule lock to keep the write
    // lock order schedule → run consistent with stop and delete.
    const result = await this.pool.query<DispatchRow>(`WITH candidate AS (
      SELECT id FROM cloud_schedule_runs WHERE available_at <= clock_timestamp() AND (
        status = 'queued' OR (status = 'dispatching' AND dispatch_until <= clock_timestamp())
      ) ORDER BY available_at,scheduled_at,id FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE cloud_schedule_runs r SET status='dispatching',dispatch_lease=$1,
      dispatch_until=clock_timestamp()+interval '45 seconds',dispatch_attempt=dispatch_attempt+1,updated_at=clock_timestamp()
      FROM candidate,cloud_schedules s WHERE candidate.id=r.id AND s.id=r.schedule_id
      RETURNING r.*,s.org_id,s.actor_id`, [lease]);
    return result.rows[0];
  }

  private async saveDispatch(db: Pool | PoolClient, run: DispatchRow, taskId: string) {
    const saved = await db.query(`UPDATE cloud_schedule_runs r SET status='dispatched',task_id=t.id,failure_code=NULL,
      dispatch_lease=NULL,dispatch_until=NULL,updated_at=clock_timestamp() FROM cloud_tasks t
      WHERE r.id=$1 AND r.dispatch_lease=$2 AND t.id=$3 AND t.org_id=$4 AND t.actor_id=$5 AND t.idempotency_key=$6`,
    [run.id, run.dispatch_lease, taskId, run.org_id, run.actor_id, run.payload.idempotencyKey]);
    return saved.rowCount ?? 0;
  }

  private async dispatchLoop(run: DispatchRow, dispatch: ScheduleDispatch, principal: Principal) {
    return transaction(this.pool, async client => {
      const schedule = await lockSchedule(client, principal, run.schedule_id);
      const result = await client.query<RunRow>(`SELECT * FROM cloud_schedule_runs WHERE id=$1 AND schedule_id=$2
        AND status='dispatching' AND dispatch_lease=$3 AND dispatch_until>clock_timestamp() AND stop_requested_at IS NULL FOR UPDATE`,
      [run.id, schedule.id, run.dispatch_lease]);
      const frozen = result.rows[0];
      if (!frozen) return 0;
      if (!schedule.enabled || schedule.deleted_at) {
        await stopLoopRuns(client, schedule.id, schedule.deleted_at ? 'schedule_deleted' : 'schedule_disabled');
        return 0;
      }
      const source = frozen.payload.scheduleLoop;
      if (!source || source.scheduleId !== schedule.id || source.runId !== frozen.id || source.trigger !== frozen.trigger ||
          schedule.actor_id !== principal.actorId) throw invalidLoop();
      const { task } = await dispatch(frozen.payload, principal, client);
      if (!await this.saveDispatch(client, { ...run, payload: frozen.payload }, task.id)) {
        throw new AppError('schedule_dispatch_failed', '无法验证循环任务和原计划的关联。', 500);
      }
      return 1;
    });
  }

  async dispatchDue(dispatch: ScheduleDispatch, { batchSize = 10 }: { batchSize?: number } = {}): Promise<{ scheduled: number; dispatched: number }> {
    const limit = Number.isSafeInteger(batchSize) ? Math.min(Math.max(batchSize, 1), 100) : 10;
    const scheduled = await this.scheduleDue(limit);
    let dispatched = 0;
    for (let i = 0; i < limit; i++) {
      const run = await this.takeDispatch();
      if (!run) break;
      let task: Task;
      const principal: Principal = { orgId: run.org_id, actorId: run.actor_id, role: 'admin' };
      try {
        if (run.payload.scheduleLoop) {
          dispatched += await this.dispatchLoop(run, dispatch, principal);
          continue;
        }
        // Ordinary schedules retain the outbox replay behavior.
        ({ task } = await dispatch(run.payload, principal));
      }
      catch (error) {
        const definitive = error instanceof AppError && [400,403,404,409,422].includes(error.status);
        const reason = definitive ? codeOnly(error.code) : 'dispatch_unconfirmed';
        const backoff = Math.min(60, 2 ** Math.min(6, run.dispatch_attempt));
        await this.pool.query(`UPDATE cloud_schedule_runs SET status=$3,failure_code=$4,dispatch_lease=NULL,dispatch_until=NULL,
          available_at=clock_timestamp()+make_interval(secs=>$5::double precision),updated_at=clock_timestamp()
          WHERE id=$1 AND dispatch_lease=$2`, [run.id, run.dispatch_lease, definitive ? 'failed' : 'queued', reason, backoff]);
        continue;
      }
      dispatched += await this.saveDispatch(this.pool, run, task.id);
    }
    return { scheduled, dispatched };
  }
}
