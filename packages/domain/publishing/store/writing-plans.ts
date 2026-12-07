import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob, Principal, TaskStatus } from '../../../contracts/index.ts';
import { dailyWindowAt } from '../../automation/clock.ts';
import { publicationBodyFingerprint } from '../evidence.ts';
import type { PublicationDraft } from '../submission.ts';
import type { WritingPresetSnapshot } from '../writing-presets.ts';
import { assertPlanAccountIdle } from './plan-lane.ts';
import { acceptedAndReleased, readPublicationSettlement, safelyClosedPublication } from './publication-settlement.ts';
import { dailyPlanScheduleInput, normalizeDailyPlanSchedule } from './schedule-window.ts';
import { assertManagedPlanDraft, authorizeManagerWrite, managedSubmissionInput } from './store.ts';
import type { PublishingStore } from './store.ts';
import { PublishingWritingPresets, writingPresetChoice } from './writing-presets.ts';

const id = z.uuid().transform(value => value.toLowerCase());
const revision = z.number().int().min(1).max(2147483646);
const key = z.string().min(8).max(128).regex(/^[!-~]+$/);
const text = (max: number) => z.string().trim().min(1).max(max).refine(value => value.isWellFormed() && !value.includes('\0'));
const writingSettings = z.strictObject({
  label: text(180), brief: text(4000), topics: z.array(text(1000)).max(100).default([]),
  limit: z.number().int().min(1).max(100).nullable(),
  intervalMinutes: z.number().int().min(1).max(10080), dailySchedule: dailyPlanScheduleInput,
  wordMin: z.number().int().min(20).max(12000), wordMax: z.number().int().min(20).max(12000),
  tokenBudget: z.number().int().min(1000).max(30000),
  model: z.strictObject({ id, revision }).optional(),
  autoPublish: z.strictObject({
    tags: managedSubmissionInput.shape.tags.unwrap().min(1), expectedAccountRevision: revision, confirmed: z.literal(true),
  }).optional(),
});
export const createWritingPlanInput = writingSettings.extend({
  accountId: id, idempotencyKey: key, confirmed: z.literal(true), preset: writingPresetChoice,
});
export const controlWritingPlanInput = z.strictObject({
  action: z.enum(['pause','resume','stop']), expectedRevision: revision, idempotencyKey: key,
});

type Settings = z.infer<typeof writingSettings> & { writingPreset?: WritingPresetSnapshot };
type PlanStatus = 'active' | 'paused' | 'blocked' | 'stopped' | 'completed';
type Plan = {
  id: string; org_id: string; actor_id: string; account_id: string; settings: Settings; create_hash: string;
  status: PlanStatus; revision: number; sequence: number; last_error: string | null;
  next_run_at: Date | null; next_publish_at: Date | null; next_check_at: Date | null; created_at: Date; updated_at: Date;
};
type Run = {
  id: string; sequence: number; topic: string | null; task_id: string; draft_id: string | null; title: string | null;
  task_status: TaskStatus; error_code: string | null; created_at: Date; completed_at: Date; settled_at: Date | null;
  draft_revision: number | null; body_hash: string | null; publication_task_id: string | null;
  publication_submission_id: string | null; publish_error: string | null;
  publication_task_status: TaskStatus | null; submission_state: string | null; publication_browser_status: string | null;
  publication_error_code: string | null;
};
type Work = {
  id: string; plan_id: string; account_id: string; settings: Settings; plan_status: PlanStatus; topic: string | null;
  started_at: Date | null; draft_id: string | null;
};
type Account = { platform_id: string; platform_account_id: string; revision: number };
type ModelValidator = (principal: Principal, model: Settings['model'], client: PoolClient) => Promise<void>;

const platforms = new Set(['csdn','toutiao','juejin']);
const invalid = (code: string, message: string) => new AppError(code, message, 409);
const notFound = () => new AppError('publishing_writing_not_found', '未找到写作计划。', 404);
const accountUnavailable = () => invalid('publishing_writing_account_unavailable', '写作计划的发布账号已失效。');
const accountChanged = () => invalid('publishing_writing_account_changed', '自动发布授权所绑定的账号版本已变化。');
const browserUnavailable = () => new AppError('cloud_browser_unavailable', '自动发布需要配置百智云浏览器。', 503);
const leaseLost = () => invalid('lease_lost', '当前写作任务的执行租约已变化。');
const duplicate = () => invalid('publishing_writing_duplicate', '模型生成的标题或正文与已有稿件重复。');
const unconfirmed = () => invalid('publishing_writing_unconfirmed', '原写作结果待核对。');
const cancelled = () => invalid('task_cancelled', '写作计划或原任务已请求停止。');
const wordRange = () => invalid('publishing_writing_settings_invalid', '请核对目标字数、逐篇选题和计划篇数。');
const safeCode = (value: string | null) => value && /^[a-z][a-z0-9_]{1,79}$/.test(value) ? value : null;
const contentKey = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const minute = 60_000;
const runningCheckMs = 5000;
const isLive = (status: string | null) => status === 'queued' || status === 'running';
const principalFor = (plan: Pick<Plan, 'org_id' | 'actor_id'>): Principal => ({ orgId: plan.org_id, actorId: plan.actor_id, role: 'admin' });

function assertAdmin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '写作计划由工作区管理员操作。', 403);
}

function view(row: Plan) {
  return { ...row.settings, id: row.id, accountId: row.account_id, status: row.status, revision: row.revision,
    nextRunAt: row.next_run_at?.toISOString() ?? null, nextPublishAt: row.next_publish_at?.toISOString() ?? null,
    sequence: row.sequence, lastError: safeCode(row.last_error),
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() };
}

function publicationView(row: Run, plan: Plan) {
  if (!plan.settings.autoPublish || !row.draft_id) return undefined;
  const submission = row.submission_state, task = row.publication_task_status;
  const status = submission === 'submitted' || submission === 'published' || submission === 'rejected' || submission === 'unknown' ? submission
    : task === 'queued' || task === 'running' || task === 'failed' || task === 'cancelled' || task === 'unknown' ? task
    : task === 'done' ? 'unknown' : row.publish_error ? 'failed' : plan.status === 'stopped' ? 'cancelled' : 'waiting';
  return { taskId: row.publication_task_id, submissionId: row.publication_submission_id, status,
    browserStatus: row.publication_browser_status, errorCode: safeCode(row.publish_error ?? row.publication_error_code) };
}

function runView(row: Run, plan: Plan) {
  const status = row.draft_id ? 'ready' as const : row.task_status === 'done' ? 'unknown' as const : row.task_status;
  return { id: row.id, sequence: row.sequence, topic: row.topic, taskId: row.task_id, draftId: row.draft_id, title: row.title,
    status, errorCode: safeCode(row.error_code), createdAt: row.created_at.toISOString(), publication: publicationView(row, plan) };
}

const runsQuery = `SELECT r.*,t.status AS task_status,t.updated_at AS completed_at,d.content->>'title' AS title,j.result->>'code' AS error_code,
  pt.status AS publication_task_status,s.state AS submission_state,b.status AS publication_browser_status,pj.result->>'code' AS publication_error_code
  FROM publishing_writing_runs r JOIN cloud_tasks t ON t.id=r.task_id
  JOIN cloud_jobs j ON j.task_id=t.id AND j.kind='publication_writing'
  LEFT JOIN publishing_drafts d ON d.id=r.draft_id
  LEFT JOIN cloud_tasks pt ON pt.id=r.publication_task_id AND pt.org_id=t.org_id
  LEFT JOIN publishing_submissions s ON s.id=r.publication_submission_id AND s.task_id=pt.id AND s.draft_id=r.draft_id AND s.org_id=t.org_id
  LEFT JOIN cloud_jobs pj ON pj.task_id=pt.id AND pj.kind='publication' AND pj.payload->>'submissionId'=s.id::text
  LEFT JOIN cloud_browser_runs b ON b.task_id=pt.id`;

async function accountFor(client: PoolClient, org: string, accountId: string) {
  const { rows: [account] } = await client.query<Account>(`SELECT platform_id,platform_account_id,revision FROM publishing_accounts
    WHERE id=$1 AND org_id=$2 AND NOT archived FOR SHARE`, [accountId, org]);
  if (!account || !platforms.has(account.platform_id)) throw accountUnavailable();
  return account;
}

function requireAutoAccount(grant: NonNullable<Settings['autoPublish']>, account: Account) {
  if (account.platform_id !== 'csdn') throw invalid('publishing_writing_publish_unsupported', '自动发布目前适用于 CSDN。');
  if (account.revision !== grant.expectedAccountRevision) throw accountChanged();
}

async function loadPlan(client: Pool | PoolClient, org: string, planId: string, lock = false) {
  const { rows: [plan] } = await client.query<Plan>(`SELECT * FROM publishing_writing_plans
    WHERE org_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`, [org, planId]);
  if (!plan) throw notFound();
  return plan;
}

async function previousRun(db: PoolClient, plan: Plan) {
  if (!plan.sequence) return undefined;
  const { rows: [run] } = await db.query<Run>(`${runsQuery} WHERE r.plan_id=$1 AND r.sequence=$2`, [plan.id, plan.sequence]);
  return run;
}

async function audit(db: PoolClient, principal: Principal, planId: string, action: string, detail?: object) {
  await db.query(`INSERT INTO publishing_audit(org_id,actor_id,action,entity_id,detail)
    VALUES ($1,$2,$3,$4,$5)`, [principal.orgId, principal.actorId, 'writing_plan.' + action, planId, detail ?? {}]);
}

async function dbNow(db: PoolClient) {
  return (await db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
}

const firstWindow = (settings: Settings['dailySchedule'], at: number) =>
  dailyWindowAt(settings.timezone, settings.start, settings.end, at);

async function eligible(db: PoolClient, plan: Plan, at: Date, kind: 'writing' | 'publication' = 'writing') {
  const window = firstWindow(plan.settings.dailySchedule, at.getTime());
  if (window.openAt !== at.getTime()) return { next: new Date(window.openAt), day: null };
  const dayColumn = kind === 'publication' ? 'publication_day' : 'launch_day';
  const used = await db.query(`SELECT 1 FROM publishing_writing_runs WHERE plan_id=$1 AND ${dayColumn}=$2::date LIMIT $3`,
    [plan.id, window.day, plan.settings.dailySchedule.dailyCap]);
  return (used.rowCount ?? 0) < plan.settings.dailySchedule.dailyCap ? { next: at, day: window.day } : {
    next: new Date(firstWindow(plan.settings.dailySchedule, window.nextDayAt).openAt), day: null,
  };
}

async function saveTiming(db: PoolClient, plan: Plan, status: PlanStatus, next: Date | null, check: Date | null,
  lastError: string | null = null, nextPublish: Date | null = null) {
  const { rows: [updated] } = await db.query<Plan>(`UPDATE publishing_writing_plans SET status=$2,next_run_at=$3,next_check_at=$4,
    last_error=$5,next_publish_at=$6,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
  [plan.id, status, next, check, lastError, nextPublish]);
  return updated;
}

async function completedDrafts(db: PoolClient, planId: string) {
  return (await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM publishing_writing_runs WHERE plan_id=$1 AND draft_id IS NOT NULL`,
    [planId])).rows[0].count;
}

async function workerRow(db: Pool | PoolClient, job: ClaimedJob, lock = false) {
  if (job.kind !== 'publication_writing' || job.task.purpose !== 'publication_writing') throw leaseLost();
  const { rows: [row] } = await db.query<Work>(`SELECT r.id,r.plan_id,p.account_id,p.settings,p.status AS plan_status,r.topic,r.started_at,r.draft_id
    FROM publishing_writing_runs r JOIN publishing_writing_plans p ON p.id=r.plan_id
    JOIN cloud_tasks t ON t.id=r.task_id AND t.org_id=p.org_id AND t.actor_id=p.actor_id
    JOIN cloud_jobs j ON j.task_id=t.id AND j.kind='publication_writing' AND j.status='running'
    WHERE t.id=$1 AND p.org_id=$2 AND p.actor_id=$3 AND t.worker_id=$4 AND t.fence=$5 AND j.id=$6
      AND t.purpose='publication_writing' AND t.status='running' AND t.lease_until>clock_timestamp()
    ${lock ? 'FOR UPDATE OF t,r' : ''}`, [job.taskId, job.orgId, job.actorId, job.workerId, job.fence, job.id]);
  if (!row) throw leaseLost();
  return row;
}

async function assertWorking(db: PoolClient, row: Work, job: ClaimedJob) {
  if (row.plan_status === 'stopped' || (await db.query(`SELECT 1 FROM cloud_jobs WHERE task_id=$1 AND kind='close' AND status IN ('queued','running')`,
    [job.taskId])).rowCount) throw cancelled();
}

async function requestStop(db: PoolClient, taskId: string) {
  await db.query('SELECT id FROM cloud_tasks WHERE id=$1 FOR UPDATE', [taskId]);
  await db.query(`INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload)
    SELECT $1,t.id,'close','internal:writing-plan-stop','{"status":"cancelled","summary":"写作计划已停止。"}'::jsonb
    FROM cloud_tasks t WHERE t.id=$2 AND t.status IN ('queued','running')
    AND NOT EXISTS(SELECT 1 FROM cloud_jobs j WHERE j.task_id=t.id AND j.kind='close' AND j.status IN ('queued','running'))
    ON CONFLICT(task_id,request_id) DO NOTHING`, [randomUUID(),taskId]);
}

export class PublishingWritingPlans {
  private readonly pool: Pool;
  private readonly publishing: Pick<PublishingStore, 'createDraft' | 'startManagedSubmission'>;
  private readonly validateModel?: ModelValidator;
  readonly #browserConfigured: () => boolean;
  private readonly presets: PublishingWritingPresets;
  constructor(pool: Pool, publishing: Pick<PublishingStore, 'createDraft' | 'startManagedSubmission'>,
    { validateModel, browserConfigured = false, presets = new PublishingWritingPresets(pool) }:
    { validateModel?: ModelValidator; browserConfigured?: boolean | (() => boolean); presets?: PublishingWritingPresets } = {}) {
    this.pool = pool;
    this.publishing = publishing;
    this.validateModel = validateModel;
    this.#browserConfigured = typeof browserConfigured === 'function' ? browserConfigured : () => browserConfigured;
    this.presets = presets;
  }

  private async transaction<T>(principal: Principal, fn: (db: PoolClient) => Promise<T>) {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await authorizeManagerWrite(db, principal);
      const value = await fn(db);
      await db.query('COMMIT');
      return value;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
  }

  async list(principal: Principal) {
    assertAdmin(principal);
    const { rows } = await this.pool.query<Plan>(`SELECT * FROM publishing_writing_plans
      WHERE org_id=$1 ORDER BY updated_at DESC,id DESC LIMIT 100`, [principal.orgId]);
    return rows.map(view);
  }

  async detail(principal: Principal, rawId: string) {
    assertAdmin(principal);
    const plan = await loadPlan(this.pool, principal.orgId, id.parse(rawId));
    const { rows } = await this.pool.query<Run>(`${runsQuery} WHERE r.plan_id=$1 AND r.sequence<=$2
      ORDER BY r.sequence DESC LIMIT 50`, [plan.id, plan.sequence]);
    return { plan: view(plan), runs: rows.map(row => runView(row, plan)) };
  }

  async create(principal: Principal, input: z.input<typeof createWritingPlanInput>) {
    assertAdmin(principal);
    const { accountId, idempotencyKey, confirmed: _confirmed, preset, ...raw } = createWritingPlanInput.parse(input);
    if (raw.wordMin > raw.wordMax || raw.limit !== null && raw.topics.length > raw.limit ||
        raw.topics.reduce((total, topic) => total + topic.length, 0) > 20000 ||
        new Set(raw.topics.map(contentKey)).size !== raw.topics.length) throw wordRange();
    const settings = { ...raw, dailySchedule: normalizeDailyPlanSchedule(raw.dailySchedule)! };
    // Omission preserves the original request hash used by existing writing plans.
    const request = preset === undefined ? [accountId, settings] : [accountId, settings, preset];
    const digest = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    return this.transaction(principal, async db => {
      const { rows: [prior] } = await db.query<Plan>(`SELECT * FROM publishing_writing_plans
        WHERE org_id=$1 AND actor_id=$2 AND create_key=$3`, [principal.orgId, principal.actorId, idempotencyKey]);
      if (prior) {
        if (prior.create_hash !== digest) throw invalid('idempotency_conflict', '此请求已用于其他写作设置。');
        return { plan: view(prior), created: false };
      }
      const account = await accountFor(db, principal.orgId, accountId);
      if (settings.autoPublish) {
        requireAutoAccount(settings.autoPublish, account);
        if (!this.#browserConfigured()) throw browserUnavailable();
      }
      await this.validateModel?.(principal, settings.model, db);
      const writingPreset = await this.presets.resolve(principal, { accountId, platformId: account.platform_id, choice: preset }, db);
      const next = new Date(firstWindow(settings.dailySchedule, (await dbNow(db)).getTime()).openAt);
      const { rows: [plan] } = await db.query<Plan>(`INSERT INTO publishing_writing_plans
        (id,org_id,actor_id,account_id,create_key,create_hash,settings,status,next_run_at,next_check_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,'active',$8,$8) RETURNING *`,
      [randomUUID(),principal.orgId,principal.actorId,accountId,idempotencyKey,digest,{ ...settings, writingPreset },next]);
      await audit(db, principal, plan.id, 'created', writingPreset ? { presetId: writingPreset.id, presetRevision: writingPreset.revision } : undefined);
      return { plan: view(plan), created: true };
    });
  }

  async control(principal: Principal, rawId: string, input: z.infer<typeof controlWritingPlanInput>) {
    assertAdmin(principal);
    const planId = id.parse(rawId), request = controlWritingPlanInput.parse(input);
    return this.transaction(principal, async db => {
      const plan = await loadPlan(db, principal.orgId, planId, true);
      const { rows: [prior] } = await db.query<{ action: string; expected_revision: number }>(`SELECT action,expected_revision
        FROM publishing_writing_controls WHERE plan_id=$1 AND actor_id=$2 AND request_id=$3`,
      [plan.id, principal.actorId, request.idempotencyKey]);
      if (prior) {
        if (prior.action !== request.action || prior.expected_revision !== request.expectedRevision) {
          throw invalid('idempotency_conflict', '此请求已用于其他计划操作或版本。');
        }
        return view(plan);
      }
      if (plan.revision !== request.expectedRevision) throw invalid('publishing_writing_changed', '写作计划已变化，请刷新。');
      const latest = await previousRun(db, plan);
      const unobserved = latest && !latest.settled_at;
      const now = await dbNow(db);
      let next: Plan;
      if (request.action === 'pause' && plan.status === 'active') {
        next = await saveTiming(db, plan, 'paused', plan.next_run_at, unobserved ? now : null, null, plan.next_publish_at);
      } else if (request.action === 'resume' && (plan.status === 'paused' || plan.status === 'blocked')) {
        const account = await accountFor(db, plan.org_id, plan.account_id);
        if (plan.settings.autoPublish) {
          requireAutoAccount(plan.settings.autoPublish, account);
          if (!this.#browserConfigured()) throw browserUnavailable();
          if (plan.status === 'blocked' && latest?.publication_task_id) await this.requireReviewed(db, plan, latest);
        }
        await this.validateModel?.(principal, plan.settings.model, db);
        const timing = unobserved ? null : await eligible(db, plan, new Date(Math.max(now.getTime(), plan.next_run_at?.getTime() ?? 0)));
        next = await saveTiming(db, plan, 'active', timing?.next ?? null, timing?.next ?? now, null, plan.next_publish_at);
      } else if (request.action === 'stop' && ['active','paused','blocked'].includes(plan.status)) {
        if (latest && !latest.draft_id && isLive(latest.task_status)) await requestStop(db, latest.task_id);
        if (latest?.publication_task_id && isLive(latest.publication_task_status)) await requestStop(db, latest.publication_task_id);
        next = await saveTiming(db, plan, 'stopped', null, null);
      } else throw invalid('publishing_writing_inactive', '写作计划当前状态无法执行此操作。');
      await db.query(`INSERT INTO publishing_writing_controls(plan_id,actor_id,request_id,action,expected_revision)
        VALUES ($1,$2,$3,$4,$5)`, [plan.id,principal.actorId,request.idempotencyKey,request.action,request.expectedRevision]);
      await audit(db, principal, plan.id, request.action, { status: next.status });
      return view(next);
    });
  }

  private async requireReviewed(db: PoolClient, plan: Plan, run: Run) {
    const child = await readPublicationSettlement(db, plan.org_id, run.publication_task_id!, run.publication_submission_id, run.draft_id!);
    if (!child || !child.submission_state || !safelyClosedPublication(child) || child.job_pending ||
        child.submission_state === 'dispatching' || child.submission_state === 'unknown' && !child.manual_reviewed) {
      throw invalid('publishing_writing_publish_unreviewed', '请核对原提交和原浏览器的释放，再继续下一篇。');
    }
  }

  async maintain(limit = 24) {
    const { rows } = await this.pool.query<Pick<Plan, 'id' | 'org_id' | 'actor_id'>>(`SELECT id,org_id,actor_id FROM publishing_writing_plans
      WHERE status IN ('active','paused') AND next_check_at<=clock_timestamp()
      ORDER BY next_check_at,id LIMIT $1`, [limit]);
    for (const row of rows) {
      const principal = principalFor(row);
      await this.transaction(principal, async db => {
        const plan = await loadPlan(db, row.org_id, row.id, true);
        const now = await dbNow(db);
        if (plan.next_check_at === null || plan.next_check_at > now || !['active','paused'].includes(plan.status)) return;
        const latest = await previousRun(db, plan);
        if (latest && !latest.settled_at) {
          await this.observe(db, plan, latest, now);
          return;
        }
        if (plan.status !== 'active' || plan.next_run_at === null) return;
        if (plan.next_run_at > now) {
          await db.query('UPDATE publishing_writing_plans SET next_check_at=next_run_at WHERE id=$1', [plan.id]);
          return;
        }
        if (plan.settings.autoPublish && !this.#browserConfigured()) {
          await this.pollAgain(db, plan, now);
          return;
        }
        const timing = await eligible(db, plan, now);
        if (!timing.day) { await saveTiming(db, plan, 'active', timing.next, timing.next); return; }
        try {
          const account = await accountFor(db, plan.org_id, plan.account_id);
          if (plan.settings.autoPublish) requireAutoAccount(plan.settings.autoPublish, account);
        }
        catch (error) {
          if (!(error instanceof AppError) || !['publishing_writing_account_unavailable','publishing_writing_account_changed',
            'publishing_writing_publish_unsupported'].includes(error.code)) throw error;
          await saveTiming(db, plan, 'blocked', null, null, error.code);
          return;
        }
        const completed = await completedDrafts(db, plan.id);
        if (plan.settings.limit !== null && completed >= plan.settings.limit) {
          await saveTiming(db, plan, 'completed', null, null);
          return;
        }
        await this.queue(db, plan, completed);
      });
    }
  }

  private async observe(db: PoolClient, plan: Plan, run: Run, now: Date) {
    if (isLive(run.task_status)) {
      await this.pollAgain(db, plan, now);
      return;
    }
    if (!run.draft_id) {
      const code = safeCode(run.error_code) ?? (run.task_status === 'cancelled' ? 'task_cancelled' : 'publishing_writing_unconfirmed');
      await db.query('UPDATE publishing_writing_runs SET settled_at=clock_timestamp() WHERE id=$1', [run.id]);
      await saveTiming(db, plan, 'blocked', null, null, code);
      return;
    }
    if (run.publication_task_id) { await this.observePublication(db, plan, run, now); return; }
    if (plan.settings.autoPublish) {
      if (plan.status === 'paused') {
        await db.query('UPDATE publishing_writing_plans SET next_check_at=NULL WHERE id=$1', [plan.id]);
        return;
      }
      await this.queuePublication(db, plan, run, now, plan.settings.autoPublish);
      return;
    }
    await this.finishRun(db, plan, run, now, run.completed_at);
  }

  private async finishRun(db: PoolClient, plan: Plan, run: Run, now: Date, finishedAt: Date) {
    await db.query('UPDATE publishing_writing_runs SET settled_at=clock_timestamp() WHERE id=$1', [run.id]);
    if (plan.settings.limit !== null && await completedDrafts(db, plan.id) >= plan.settings.limit) {
      await saveTiming(db, plan, 'completed', null, null);
      return;
    }
    const earliest = new Date(Math.max(now.getTime(), finishedAt.getTime() + plan.settings.intervalMinutes * minute));
    const timing = await eligible(db, plan, earliest);
    await saveTiming(db, plan, plan.status, timing.next, plan.status === 'active' ? timing.next : null);
  }

  private async pollAgain(db: PoolClient, plan: Plan, now: Date) {
    await db.query('UPDATE publishing_writing_plans SET next_check_at=$2 WHERE id=$1', [plan.id, new Date(now.getTime() + runningCheckMs)]);
  }

  private async waitToPublish(db: PoolClient, plan: Plan, next: Date, error: string | null = null) {
    await db.query(`UPDATE publishing_writing_plans SET next_publish_at=$2,next_check_at=$2,last_error=$3 WHERE id=$1`,
      [plan.id,next,error]);
  }

  private async blockPublication(db: PoolClient, plan: Plan, run: Run, code: string) {
    await db.query('UPDATE publishing_writing_runs SET settled_at=clock_timestamp(),publish_error=$2 WHERE id=$1', [run.id,code]);
    await saveTiming(db, plan, 'blocked', null, null, code);
    await audit(db, principalFor(plan), plan.id, 'publication_blocked', { runId: run.id, code });
  }

  private async observePublication(db: PoolClient, plan: Plan, run: Run, now: Date) {
    const child = await readPublicationSettlement(db, plan.org_id, run.publication_task_id!, run.publication_submission_id, run.draft_id!);
    if (!child || !child.submission_state) {
      await this.blockPublication(db, plan, run, 'publishing_writing_publish_unbound');
      return;
    }
    if (isLive(child.task_status) || child.job_pending || !safelyClosedPublication(child) ||
        child.submission_state === 'authorized' || child.submission_state === 'dispatching') {
      await this.pollAgain(db, plan, now);
      return;
    }
    if (acceptedAndReleased(child)) {
      await this.finishRun(db, plan, run, now, now);
      return;
    }
    const code = child.submission_state === 'rejected' ? 'publishing_writing_publish_rejected' :
      child.submission_state === 'unknown' || child.task_status === 'unknown' ? 'publishing_writing_publish_unknown' :
        safeCode(child.error_code) ?? (child.task_status === 'cancelled' ? 'task_cancelled' : 'publishing_writing_publish_failed');
    await this.blockPublication(db, plan, run, code);
  }

  private async queuePublication(db: PoolClient, plan: Plan, run: Run, now: Date, grant: NonNullable<Settings['autoPublish']>) {
    if (run.task_status !== 'done' || !run.draft_revision || !run.body_hash) {
      await this.blockPublication(db, plan, run, 'publishing_writing_publish_unbound');
      return;
    }
    const retryAt = new Date(now.getTime() + runningCheckMs);
    if (!this.#browserConfigured()) {
      await this.waitToPublish(db, plan, retryAt, browserUnavailable().code);
      return;
    }
    const window = await eligible(db, plan, now, 'publication');
    if (!window.day) {
      await this.waitToPublish(db, plan, window.next);
      return;
    }
    await db.query('SAVEPOINT queue_writing_publication');
    try {
      requireAutoAccount(grant, await accountFor(db, plan.org_id, plan.account_id));
      const valid = await db.query(`SELECT 1 FROM publishing_drafts WHERE id=$1 AND org_id=$2 AND account_id=$3
        AND state='draft' AND revision=$4 FOR SHARE`, [run.draft_id,plan.org_id,plan.account_id,run.draft_revision]);
      if (!valid.rowCount) throw invalid('publishing_writing_draft_changed', '自动发布的原稿版本或状态已变化。');
      const prior = await db.query(`SELECT 1 FROM publishing_submissions WHERE account_id=$1 AND dispatched_at IS NOT NULL
        AND body_fingerprint=$2 LIMIT 1`, [plan.account_id,run.body_hash]);
      if (prior.rowCount) throw duplicate();
      await assertPlanAccountIdle(db, plan.org_id, plan.account_id);
      const principal = principalFor(plan);
      const { submission, created } = await this.publishing.startManagedSubmission(principal, run.draft_id!, {
        expectedRevision: run.draft_revision, idempotencyKey: 'publishing-writing:' + run.id, publishAuthorized: true, tags: grant.tags,
      }, undefined, db);
      if (!created) throw invalid('publishing_writing_publish_unbound', '已有提交无法绑定到这次自动发布。');
      const { rows: [job] } = await db.query<{ available_at: Date }>(`SELECT available_at FROM cloud_jobs
        WHERE task_id=$1 AND kind='publication' AND payload->>'submissionId'=$2`, [submission.taskId,submission.id]);
      if (!job) throw invalid('publishing_writing_publish_unbound', '自动发布缺少原受控提交任务。');
      const admitted = await eligible(db, plan, job.available_at, 'publication');
      if (!admitted.day) {
        await db.query('ROLLBACK TO SAVEPOINT queue_writing_publication');
        await this.waitToPublish(db, plan, admitted.next);
      } else {
        await db.query(`UPDATE publishing_writing_runs SET publication_task_id=$2,publication_submission_id=$3,publication_day=$4
          WHERE id=$1`, [run.id,submission.taskId,submission.id,admitted.day]);
        await saveTiming(db, plan, 'active', null, retryAt);
        await audit(db, principal, plan.id, 'publication_queued', { runId: run.id, taskId: submission.taskId, submissionId: submission.id });
      }
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT queue_writing_publication');
      if (!(error instanceof AppError)) throw error;
      if (error.code === 'publishing_plan_account_busy') await this.waitToPublish(db, plan, retryAt, error.code);
      else await this.blockPublication(db, plan, run, error.code);
    }
    await db.query('RELEASE SAVEPOINT queue_writing_publication');
  }

  private async queue(db: PoolClient, plan: Plan, completed: number) {
    await db.query('SAVEPOINT queue_writing');
    const taskId = randomUUID(), jobId = randomUUID(), runId = randomUUID(), sequence = plan.sequence + 1;
    await db.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,purpose,status)
      VALUES($1,$2,$3,$4,$5,'生成发文草稿，供工作台复核。','external','publication_writing','queued')`,
    [taskId,plan.org_id,plan.actor_id,'internal:publication-writing:' + runId,plan.settings.label]);
    const { rows: [job] } = await db.query<{ available_at: Date }>(`INSERT INTO cloud_jobs (id,task_id,kind,request_id,payload)
      VALUES($1,$2,'publication_writing','internal:publication-writing','{}') RETURNING available_at`, [jobId,taskId]);
    const timing = await eligible(db, plan, job.available_at);
    if (!timing.day) {
      await db.query('ROLLBACK TO SAVEPOINT queue_writing');
      await saveTiming(db, plan, 'active', timing.next, timing.next);
    } else {
      await db.query(`INSERT INTO publishing_writing_runs(id,plan_id,sequence,launch_day,topic,task_id)
        VALUES($1,$2,$3,$4,$5,$6)`, [runId,plan.id,sequence,timing.day,plan.settings.topics[completed] ?? null,taskId]);
      await db.query(`UPDATE publishing_writing_plans SET sequence=$2,revision=revision+1,last_error=NULL,next_run_at=NULL,
        next_check_at=clock_timestamp()+interval '5 seconds',updated_at=clock_timestamp() WHERE id=$1`, [plan.id,sequence]);
      await db.query(`INSERT INTO cloud_task_events(task_id,type,data) VALUES
        ($1,'task.created','{"status":"queued","mode":"external","purpose":"publication_writing"}'::jsonb),
        ($1,'job.queued',jsonb_build_object('jobId',$2::uuid,'kind','publication_writing'))`, [taskId, jobId]);
    }
    await db.query('RELEASE SAVEPOINT queue_writing');
  }

  async readForWorker(job: ClaimedJob) {
    const row = await workerRow(this.pool, job);
    return { started: row.started_at !== null, draftId: row.draft_id, modelId: row.settings.model?.id ?? null,
      modelRevision: row.settings.model?.revision ?? null, tokenBudget: row.settings.tokenBudget };
  }

  async begin(job: ClaimedJob) {
    return this.transaction({ orgId: job.orgId, actorId: job.actorId, role: 'admin' }, async db => {
      const row = await workerRow(db, job, true);
      if (row.started_at) throw unconfirmed();
      await assertWorking(db, row, job);
      const account = await accountFor(db, job.orgId, row.account_id);
      const { rows } = await db.query<{ title: string }>(`SELECT d.content->>'title' AS title FROM publishing_writing_runs r
        JOIN publishing_drafts d ON d.id=r.draft_id WHERE r.plan_id=$1 ORDER BY r.sequence DESC LIMIT 24`, [row.plan_id]);
      // A lock wait can outlive the lease checked by the earlier SELECT.
      const changed = await db.query(`UPDATE publishing_writing_runs r SET started_at=clock_timestamp() FROM cloud_tasks t
        WHERE r.id=$1 AND r.task_id=t.id AND t.lease_until>clock_timestamp()`, [row.id]);
      if (!changed.rowCount) throw leaseLost();
      return { platformId: account.platform_id, brief: row.settings.brief, topic: row.topic, recentTitles: rows.map(item => item.title),
        wordMin: row.settings.wordMin, wordMax: row.settings.wordMax,
        ...(row.settings.writingPreset ? { presetGuidance: row.settings.writingPreset.guidance } : {}) };
    });
  }

  async recordDraft(job: ClaimedJob, content: PublicationDraft) {
    const principal: Principal = { orgId: job.orgId, actorId: job.actorId, role: 'admin' };
    return this.transaction(principal, async db => {
      const row = await workerRow(db, job, true);
      if (!row.started_at || row.draft_id) throw leaseLost();
      await assertWorking(db, row, job);
      const account = await accountFor(db, job.orgId, row.account_id);
      assertManagedPlanDraft(account.platform_id, account.platform_account_id, content);
      const bodyHash = publicationBodyFingerprint(content.body);
      const titleKey = createHash('sha256').update(contentKey(content.title)).digest('hex');
      const existing = await db.query(`SELECT 1 FROM publishing_writing_runs r JOIN publishing_writing_plans p ON p.id=r.plan_id
        WHERE p.account_id=$1 AND r.body_hash=$2
        UNION ALL SELECT 1 FROM publishing_writing_runs WHERE plan_id=$3 AND title_key=$4
        UNION ALL SELECT 1 FROM publishing_submissions WHERE account_id=$1 AND dispatched_at IS NOT NULL AND body_fingerprint=$2 LIMIT 1`,
      [row.account_id,bodyHash,row.plan_id,titleKey]);
      if (existing.rowCount) throw duplicate();
      const draft = await this.publishing.createDraft(principal, { accountId: row.account_id,
        idempotencyKey: 'publication-writing:' + row.id, content }, db);
      const changed = await db.query(`UPDATE publishing_writing_runs r SET draft_id=$2,body_hash=$3,title_key=$4,draft_revision=$5 FROM cloud_tasks t
        WHERE r.id=$1 AND r.task_id=t.id AND t.lease_until>clock_timestamp()`, [row.id,draft.id,bodyHash,titleKey,draft.revision]);
      if (!changed.rowCount) throw leaseLost();
      await db.query(`INSERT INTO cloud_task_events(task_id,type,data)
        VALUES($1,'task.publication_writing.ready',jsonb_build_object('draftId',$2::uuid))`, [job.taskId,draft.id]);
      return { draftId: draft.id };
    });
  }
}
