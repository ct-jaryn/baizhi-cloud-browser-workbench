import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { AppError } from '../../../contracts/index.ts';
import type { Principal } from '../../../contracts/index.ts';
import { isMediumSiteIssue } from '../../../contracts/publishing-settings.ts';
import { dailyWindowAt } from '../../automation/clock.ts';
import { publicationBodyFingerprint } from '../evidence.ts';
import type { PublicationDraft } from '../submission.ts';
import { activeMediumCooldown } from './medium-cooldown.ts';
import { activePlanAccountLane, assertDraftsAvailableForScheduling, assertPlanAccountIdle } from './plan-lane.ts';
import { acceptedAndReleased, readPublicationSettlement, safelyClosedPublication } from './publication-settlement.ts';
import { dailyPlanScheduleInput, nextPlanDispatchAt, normalizeDailyPlanSchedule, normalizePlanSchedule,
  planStartExpired, PLAN_START_GRACE_MS } from './schedule-window.ts';
import type { DailyPlanSchedule } from './schedule-window.ts';
import { assertManagedPlanDraft, authorizeManagerWrite, managedDraftTitle, managedSubmissionInput, preparedPlatform } from './store.ts';
import type { PublishingStore } from './store.ts';

const active = ['scheduled','running','paused','stopping'] as const;
const platform = z.enum(['csdn','toutiao','juejin','weibo','cnblogs','medium','baijiahao','dayu','bilibili']);
type RunStatus = typeof active[number] | 'stopped' | 'completed' | 'blocked' | 'expired';
type ItemStatus = 'pending' | 'active' | 'completed' | 'blocked' | 'skipped';
type Platform = z.infer<typeof platform>;
type WaitReason = 'daily_window' | 'daily_cap' | 'medium_cooldown';
type DailyTiming = { next: Date; day: string | null; reason: WaitReason | null };
type Run = { id: string; org_id: string; actor_id: string; plan_id: string; account_id: string; platform_id: Platform;
  plan_revision: number; status: RunStatus; revision: number; start_hash: string; created_at: Date; updated_at: Date; due: boolean;
  scheduled_at: Date | null; started_at: Date | null; next_dispatch_at: Date | null; min_interval_minutes: number;
  daily_schedule: DailyPlanSchedule | null; wait_reason: WaitReason | null };
type Item = { id: string; run_id: string; position: number; draft_id: string; draft_revision: number; title: string;
  status: ItemStatus; task_id: string | null; submission_id: string | null; tags: string[] | null; failure_code: string | null };
type Availability = { browserConfigured: boolean; handoffConfigured: boolean };
type StopTask = (principal: Principal, taskId: string, requestId: string) => Promise<unknown>;
type DispatchContext = Pick<PublishingStore, 'startPreparation' | 'startManagedSubmission' | 'assertManagedDraftAssets'>;
type DraftRow = { id: string; revision: number; state: string; content: PublicationDraft };
const itemFields = `i.*,s.state AS submission_state,b.status AS browser_status`;
const base = (row: Run) => ({ id: row.id, planId: row.plan_id, accountId: row.account_id, platformId: row.platform_id,
  planRevision: row.plan_revision, revision: row.revision, status: row.status, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
  scheduledAt: row.scheduled_at?.toISOString() ?? null, minIntervalMinutes: row.min_interval_minutes,
  nextDispatchAt: row.next_dispatch_at?.toISOString() ?? null, dailySchedule: row.daily_schedule, waitReason: row.wait_reason });
const itemView = (row: Item & { submission_state: string | null; browser_status: string | null }) => ({
  id: row.id, position: row.position, draftId: row.draft_id, draftRevision: row.draft_revision, title: row.title, status: row.status,
  taskId: row.task_id, submissionId: row.submission_id, submissionState: row.submission_state, browserStatus: row.browser_status,
  failureCode: row.failure_code, tags: row.tags,
});
const notFound = () => new AppError('publishing_not_found', '稿件计划或批次不存在。', 404);
const issue = (code: string, message: string) => new AppError(code, message, 409);
const memberChanged = () => issue('publishing_plan_member_changed', '计划的稿件顺序、正文版本或状态已变化，请重新核对。');
const busy = () => issue('publishing_plan_account_busy', '此发布账号已有活动批次或在途稿件。');
const id = z.uuid().transform(value => value.toLowerCase());
const revision = z.number().int().min(1).max(2147483646);
const key = z.string().min(8).max(128).regex(/^[!-~]+$/);

export const startPlanRunInput = z.strictObject({
  expectedRevision: revision, idempotencyKey: key, confirmed: z.literal(true), items: z.array(z.strictObject({
    draftId: id, expectedRevision: revision, tags: managedSubmissionInput.shape.tags,
  })).min(1).max(100),
  scheduledAt: z.iso.datetime().refine(value => /:\d{2}(?:\.\d{1,3})?Z$/.test(value)).optional(),
  minIntervalMinutes: z.number().int().min(0).max(1440).optional(),
  dailySchedule: dailyPlanScheduleInput.optional(),
});
export const controlPlanRunInput = z.strictObject({
  expectedRevision: revision, idempotencyKey: key, action: z.enum(['pause','resume','stop']),
});

function requireAdmin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '稿件计划由工作台管理员操作。', 403);
}
const fingerprint = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const canStop = (status: RunStatus) => status === 'scheduled' || status === 'running' || status === 'paused';
const firstScheduled = (run: Run) => run.started_at === null ? run.scheduled_at : null;
const expiresAt = (scheduledAt: Date) => new Date(scheduledAt.getTime() + PLAN_START_GRACE_MS);
const checkAt = (next: Date | null, appointment: Date | null, reason: WaitReason | null, paused = false) => {
  if (!appointment) return next;
  const deadline = expiresAt(appointment);
  return paused || reason === 'medium_cooldown' && next && next > deadline ? deadline : next;
};
const isLive = (status: string) => status === 'queued' || status === 'running';

async function items(db: Pool | PoolClient, runs: Run[]) {
  if (!runs.length) return [];
  const { rows } = await db.query<Item & { submission_state: string | null; browser_status: string | null }>(`SELECT ${itemFields}
    FROM publishing_plan_run_items i LEFT JOIN publishing_submissions s ON s.id=i.submission_id
    LEFT JOIN cloud_browser_runs b ON b.task_id=i.task_id WHERE i.run_id=ANY($1::uuid[]) ORDER BY i.run_id,i.position`, [runs.map(row => row.id)]);
  const byRun = new Map<string, ReturnType<typeof itemView>[]>();
  for (const row of rows) {
    const list = byRun.get(row.run_id) ?? [];
    byRun.set(row.run_id, list);
    list.push(itemView(row));
  }
  return runs.map(row => ({ ...base(row), items: byRun.get(row.id) ?? [] }));
}

async function loadRun(db: Pool | PoolClient, orgId: string, runId: string, lock = false) {
  const { rows: [row] } = await db.query<Run>(`SELECT *,next_check_at<=clock_timestamp() AS due FROM publishing_plan_runs
    WHERE org_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`, [orgId, runId]);
  if (!row) throw notFound();
  return row;
}

async function selectItem(db: PoolClient, run: Run) {
  const { rows: [row] } = await db.query<Item>(`SELECT * FROM publishing_plan_run_items WHERE run_id=$1 AND status IN ('active','pending')
    ORDER BY position LIMIT 1 FOR UPDATE`, [run.id]);
  return row;
}

async function updateRun(db: PoolClient, run: Run, status: RunStatus = run.status,
  { nextDispatchAt = run.next_dispatch_at, waitReason = run.wait_reason, launched = false }:
  { nextDispatchAt?: Date | null; waitReason?: WaitReason | null; launched?: boolean } = {}) {
  const next = ['scheduled','running','paused'].includes(status) ? nextDispatchAt : null;
  const nextCheck = checkAt(next, firstScheduled(run), waitReason, status === 'paused');
  const { rows: [updated] } = await db.query<Run>(`UPDATE publishing_plan_runs
    SET status=$2,revision=revision+1,updated_at=clock_timestamp(),next_dispatch_at=$3,
      next_check_at=coalesce($4::timestamptz,clock_timestamp()),
      started_at=CASE WHEN $5 THEN coalesce(started_at,clock_timestamp()) ELSE started_at END,
      wait_reason=$6 WHERE id=$1 RETURNING *`,
  [run.id, status, next, nextCheck, launched, next ? waitReason : null]);
  return updated;
}

async function dbNow(db: PoolClient) {
  return (await db.query<{ now: Date }>('SELECT clock_timestamp() now')).rows[0].now;
}

async function dailyTiming(db: PoolClient, run: Run, at: Date): Promise<DailyTiming> {
  const schedule = run.daily_schedule;
  if (!schedule) return { next: at, day: null, reason: null };
  const { timezone, start, end, dailyCap } = schedule;
  const window = dailyWindowAt(timezone, start, end, at.getTime());
  if (window.openAt > at.getTime()) return { next: new Date(window.openAt), day: null, reason: 'daily_window' };
  const used = await db.query(`SELECT 1 FROM publishing_plan_run_items WHERE run_id=$1 AND launch_day=$2::date LIMIT $3`,
    [run.id, window.day, dailyCap]);
  if ((used.rowCount ?? 0) >= dailyCap) return {
    next: new Date(dailyWindowAt(timezone, start, end, window.nextDayAt).openAt), day: null, reason: 'daily_cap',
  };
  return { next: at, day: window.day, reason: null };
}

async function busyAccountRun(db: PoolClient, accountId: string) {
  return Boolean((await db.query(`SELECT 1 FROM publishing_plan_runs r WHERE r.account_id=$1 AND ${activePlanAccountLane}`, [accountId])).rowCount);
}

async function skipPending(db: PoolClient, runId: string) {
  await db.query("UPDATE publishing_plan_run_items SET status='skipped' WHERE run_id=$1 AND status='pending'", [runId]);
}

async function defer(db: PoolClient, run: Run, seconds = 4) {
  await db.query('UPDATE publishing_plan_runs SET next_check_at=clock_timestamp()+make_interval(secs=>$2) WHERE id=$1', [run.id, seconds]);
}

async function audit(db: PoolClient, principal: Principal, action: string, run: Run, detail: object) {
  await db.query(`INSERT INTO publishing_audit(org_id,actor_id,action,entity_id,detail)
    VALUES ($1,$2,$3,$4,$5::jsonb)`, [principal.orgId, principal.actorId, action, run.id, JSON.stringify(detail)]);
}

export class PublishingPlanRuns {
  private readonly pool: Pool;
  private readonly publishing: DispatchContext;
  constructor(pool: Pool, publishing: DispatchContext) {
    this.pool = pool;
    this.publishing = publishing;
  }

  private async transact<T>(principal: Principal, work: (db: PoolClient) => Promise<T>) {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await authorizeManagerWrite(db, principal);
      const value = await work(db);
      await db.query('COMMIT');
      return value;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
  }

  async list(principal: Principal, rawId: string) {
    requireAdmin(principal);
    const planId = id.parse(rawId);
    if (!(await this.pool.query('SELECT 1 FROM publishing_plans WHERE org_id=$1 AND id=$2', [principal.orgId, planId])).rowCount) throw notFound();
    const { rows } = await this.pool.query<Run>(`SELECT * FROM publishing_plan_runs
      WHERE org_id=$1 AND plan_id=$2 ORDER BY created_at DESC,id DESC LIMIT 30`, [principal.orgId, planId]);
    return items(this.pool, rows);
  }

  async get(principal: Principal, rawId: string) {
    requireAdmin(principal);
    const [view] = await items(this.pool, [await loadRun(this.pool, principal.orgId, id.parse(rawId))]);
    return view;
  }

  async start(principal: Principal, rawId: string, input: z.infer<typeof startPlanRunInput>, availability: Availability) {
    requireAdmin(principal);
    const planId = id.parse(rawId), options = startPlanRunInput.parse(input);
    const interval = options.minIntervalMinutes ?? 0;
    const dailySchedule = normalizeDailyPlanSchedule(options.dailySchedule);
    const scope = [planId, options.expectedRevision, options.items];
    const canonical = options.scheduledAt ? new Date(options.scheduledAt).toISOString() : null;
    const timing = canonical || interval || dailySchedule ? [...scope, canonical, interval] : scope;
    const hash = fingerprint(dailySchedule ? [...timing, dailySchedule] : timing);
    return this.transact(principal, async db => {
      const { rows: [prior] } = await db.query<Run>('SELECT * FROM publishing_plan_runs WHERE org_id=$1 AND actor_id=$2 AND start_key=$3',
        [principal.orgId, principal.actorId, options.idempotencyKey]);
      if (prior) {
        if (prior.start_hash !== hash) throw issue('idempotency_conflict', '此请求已用于其他批次或稿件版本。');
        return { run: (await items(db, [prior]))[0], created: false };
      }
      const now = await dbNow(db);
      const scheduledAt = normalizePlanSchedule(options.scheduledAt, now.getTime());
      const firstAt = (scheduledAt ?? now).getTime();
      const openAt = dailySchedule
        ? dailyWindowAt(dailySchedule.timezone, dailySchedule.start, dailySchedule.end, firstAt).openAt : firstAt;
      if (scheduledAt && openAt !== firstAt) {
        throw issue('publishing_plan_appointment_outside_window', '首篇预约须落在允许启动稿件的每日时窗内。');
      }
      const { rows: [plan] } = await db.query<{ account_id: string; draft_ids: string[]; revision: number; status: string;
        platform_id: string; platform_account_id: string; archived: boolean }>(`SELECT p.account_id,p.draft_ids,p.revision,p.status,
        a.platform_id,a.platform_account_id,a.archived FROM publishing_plans p JOIN publishing_accounts a ON a.org_id=p.org_id AND a.id=p.account_id
        WHERE p.org_id=$1 AND p.id=$2 FOR UPDATE OF p,a`, [principal.orgId, planId]);
      if (!plan) throw notFound();
      if (plan.revision !== options.expectedRevision) throw issue('publishing_plan_revision_changed', '计划已变化，请重新查看。');
      if (plan.status === 'archived' || plan.archived) throw issue('publishing_plan_inactive', '计划或发布账号已停用。');
      const supported = platform.safeParse(plan.platform_id);
      if (!supported.success) throw issue('publishing_plan_unsupported', '当前平台没有可运行的受控发文流程。');
      if (!availability.browserConfigured) throw new AppError('cloud_browser_unavailable', '请先配置百智云 API 凭据。', 503);
      if (preparedPlatform(supported.data) && !availability.handoffConfigured) throw new AppError('task_handoff_unavailable', '请先配置受控人工接管。', 503);
      if (options.items.length !== plan.draft_ids.length || options.items.some((item, index) => item.draftId !== plan.draft_ids[index])) throw memberChanged();
      if (options.items.some(item => supported.data === 'csdn' ? !item.tags?.length : item.tags !== undefined)) {
        throw issue('publishing_plan_settings_invalid', '发文批次仅在 CSDN 逐稿设置标签。');
      }
      const cooldown = supported.data === 'medium' ? await activeMediumCooldown(db, principal.orgId, plan.account_id) : null;
      const waitsForCooldown = Boolean(cooldown && cooldown.getTime() > openAt);
      const waitsForLane = Boolean(scheduledAt || dailySchedule || waitsForCooldown);
      const next = waitsForCooldown ? cooldown! : new Date(openAt);
      const waitReason = waitsForCooldown ? 'medium_cooldown' : openAt > firstAt ? 'daily_window' : null;
      const overlap = await db.query(`SELECT 1 FROM publishing_plan_runs r JOIN publishing_plan_run_items i ON i.run_id=r.id
        WHERE r.org_id=$1 AND r.account_id=$2 AND r.status IN ('scheduled','running','paused','stopping')
          AND (r.plan_id=$3 OR i.draft_id=ANY($4::uuid[])) LIMIT 1`, [principal.orgId, plan.account_id, planId, plan.draft_ids]);
      if (overlap.rowCount) throw busy();
      if (!waitsForLane) {
        if (await busyAccountRun(db, plan.account_id)) throw busy();
        await assertPlanAccountIdle(db, principal.orgId, plan.account_id);
      } else await assertDraftsAvailableForScheduling(db, principal.orgId, plan.draft_ids);
      const { rows } = await db.query<DraftRow>(`SELECT id,revision,state,content FROM publishing_drafts
        WHERE org_id=$1 AND account_id=$2 AND id=ANY($3::uuid[]) ORDER BY id FOR UPDATE`,
      [principal.orgId, plan.account_id, plan.draft_ids]);
      const drafts = new Map(rows.map(row => [row.id, row]));
      const selected = options.items.map(item => {
        const draft = drafts.get(item.draftId);
        if (!draft || draft.revision !== item.expectedRevision || draft.state !== 'draft') throw memberChanged();
        assertManagedPlanDraft(supported.data, plan.platform_account_id, draft.content);
        return { id: randomUUID(), draftId: draft.id, revision: draft.revision, title: managedDraftTitle(supported.data, draft.content),
          tags: item.tags ?? null, fingerprint: publicationBodyFingerprint(draft.content.body) };
      });
      for (const item of selected) await this.publishing.assertManagedDraftAssets(db, principal, supported.data, drafts.get(item.draftId)!.content);
      const fingerprints = selected.map(item => item.fingerprint);
      if (new Set(fingerprints).size !== fingerprints.length || (await db.query(`SELECT 1 FROM publishing_submissions
        WHERE account_id=$1 AND dispatched_at IS NOT NULL AND body_fingerprint=ANY($2::text[]) LIMIT 1`, [plan.account_id, fingerprints])).rowCount) {
        throw issue('publishing_duplicate_body', '计划中有已派发或重复的正文。');
      }
      const { rows: [run] } = await db.query<Run>(`INSERT INTO publishing_plan_runs
        (id,org_id,actor_id,plan_id,account_id,platform_id,plan_revision,start_key,start_hash,status,scheduled_at,
          min_interval_minutes,next_check_at,next_dispatch_at,daily_schedule,wait_reason)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
        RETURNING *`, [randomUUID(), principal.orgId, principal.actorId, planId, plan.account_id,
        supported.data, plan.revision, options.idempotencyKey, hash, waitsForLane ? 'scheduled' : 'running', scheduledAt, interval,
        checkAt(next, scheduledAt, waitReason), next, dailySchedule, waitReason]);
      await db.query(`INSERT INTO publishing_plan_run_items(id,run_id,position,draft_id,draft_revision,title,body_fingerprint,tags)
        SELECT (entry->>'id')::uuid,$1,ordinality,(entry->>'draftId')::uuid,(entry->>'revision')::integer,entry->>'title',entry->>'fingerprint',
          CASE WHEN jsonb_typeof(entry->'tags')='array' THEN ARRAY(SELECT jsonb_array_elements_text(entry->'tags')) END
        FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS item(entry,ordinality)`, [run.id, JSON.stringify(selected)]);
      await audit(db, principal, waitsForLane ? 'plan_run.scheduled' : 'plan_run.started', run, { planId, itemCount: selected.length,
        scheduledAt, minIntervalMinutes: interval, dailySchedule });
      return { run: (await items(db, [run]))[0], created: true };
    });
  }

  async control(principal: Principal, rawId: string, input: z.infer<typeof controlPlanRunInput>, availability: Availability) {
    requireAdmin(principal);
    const runId = id.parse(rawId), request = controlPlanRunInput.parse(input);
    return this.transact(principal, async db => {
      const run = await loadRun(db, principal.orgId, runId, true);
      const { rows: [prior] } = await db.query<{ action: string; expected_revision: number }>(`SELECT action,expected_revision FROM publishing_plan_run_controls
        WHERE run_id=$1 AND actor_id=$2 AND request_id=$3`, [runId, principal.actorId, request.idempotencyKey]);
      if (prior) {
        if (prior.action !== request.action || prior.expected_revision !== request.expectedRevision) {
          throw issue('idempotency_conflict', '此请求已用于其他批次操作或版本。');
        }
        return (await items(db, [run]))[0];
      }
      if (run.revision !== request.expectedRevision) throw issue('publishing_plan_revision_conflict', '批次进度已变化，请刷新后操作。');
      let status: RunStatus;
      const scheduled = firstScheduled(run);
      const expired = planStartExpired(scheduled, (await dbNow(db)).getTime());
      if (expired && (run.status === 'scheduled' || run.status === 'paused') && (request.action === 'pause' || request.action === 'resume')) {
        await skipPending(db, run.id);
        status = 'expired';
      } else if (request.action === 'pause' && (run.status === 'scheduled' || run.status === 'running')) status = 'paused';
      else if (request.action === 'resume' && run.status === 'paused') {
        if (!availability.browserConfigured) throw new AppError('cloud_browser_unavailable', '请先配置百智云 API 凭据。', 503);
        if (preparedPlatform(run.platform_id) && !availability.handoffConfigured) throw new AppError('task_handoff_unavailable', '请先配置受控人工接管。', 503);
        status = !run.started_at && (run.scheduled_at || run.daily_schedule || run.wait_reason === 'medium_cooldown') ? 'scheduled' : 'running';
      } else if (request.action === 'stop' && canStop(run.status)) {
        const current = await selectItem(db, run);
        if (current?.task_id) await db.query('SELECT id FROM cloud_tasks WHERE id=$1 FOR UPDATE', [current.task_id]);
        await skipPending(db, run.id);
        status = current?.status === 'active' ? 'stopping' : 'stopped';
      } else throw issue('publishing_plan_inactive', '此批次状态无法执行该操作。');
      const updated = await updateRun(db, run, status);
      await db.query(`INSERT INTO publishing_plan_run_controls(run_id,actor_id,request_id,action,expected_revision)
        VALUES($1,$2,$3,$4,$5)`, [run.id, principal.actorId, request.idempotencyKey, request.action, request.expectedRevision]);
      await audit(db, principal, 'plan_run.' + request.action, run, { status });
      return (await items(db, [updated]))[0];
    });
  }

  async maintain(availability: Availability, stopTask: StopTask, limit = 24) {
    const { rows } = await this.pool.query<Pick<Run,'id'|'org_id'|'actor_id'>>(`SELECT id,org_id,actor_id FROM publishing_plan_runs r
      WHERE next_check_at<=clock_timestamp() AND (status IN ('scheduled','running','stopping') OR status='paused'
        AND (scheduled_at IS NOT NULL AND started_at IS NULL OR EXISTS (
          SELECT 1 FROM publishing_plan_run_items WHERE run_id=r.id AND status='active')))
      ORDER BY next_check_at,id LIMIT $1`, [limit]);
    for (const row of rows) {
      const principal: Principal = { orgId: row.org_id, actorId: row.actor_id, role: 'admin' };
      const close = await this.transact(principal, async db => {
        const run = await loadRun(db, principal.orgId, row.id, true);
        if (!run.due || !active.some(status => status === run.status)) return;
        const item = await selectItem(db, run);
        const now = await dbNow(db);
        if (planStartExpired(firstScheduled(run), now.getTime())) {
          await this.expire(db, principal, run);
          return;
        }
        if (item?.status === 'active') return this.observe(db, principal, run, item);
        if (run.status === 'stopping') { await updateRun(db, run, 'stopped'); return; }
        if (!item) { await updateRun(db, run, 'completed'); return; }
        if (run.status !== 'running' && run.status !== 'scheduled') return;
        if (run.next_dispatch_at && run.next_dispatch_at > now || run.scheduled_at && run.scheduled_at > now) {
          await defer(db, run);
          return;
        }
        if (!availability.browserConfigured || preparedPlatform(run.platform_id) && !availability.handoffConfigured) {
          await defer(db, run, 20);
          return;
        }
        await this.startItem(db, principal, run, item);
      });
      if (close) {
        await stopTask(principal, close.taskId, close.requestId).catch(error => {
          if (!(error instanceof AppError) || !['task_closed','task_closing','task_handoff_pending','task_egress_pending'].includes(error.code)) throw error;
        });
      }
    }
  }

  private async waitForDailyStart(db: PoolClient, principal: Principal, run: Run, timing: DailyTiming) {
    const appointment = firstScheduled(run);
    if (appointment && timing.next >= expiresAt(appointment)) await this.expire(db, principal, run);
    else await updateRun(db, run, run.status, { nextDispatchAt: timing.next, waitReason: timing.reason });
  }

  private async startItem(db: PoolClient, principal: Principal, run: Run, item: Item) {
    const now = await dbNow(db);
    const appointment = firstScheduled(run);
    if (planStartExpired(appointment, now.getTime())) {
      await this.expire(db, principal, run);
      return;
    }
    const cooldown = run.platform_id === 'medium' ? await activeMediumCooldown(db, run.org_id, run.account_id) : null;
    if (cooldown) {
      await updateRun(db, run, run.status, { nextDispatchAt: cooldown, waitReason: 'medium_cooldown' });
      return;
    }
    let timing = await dailyTiming(db, run, now);
    if (timing.reason) {
      await this.waitForDailyStart(db, principal, run, timing);
      return;
    }
    if (run.status === 'scheduled') {
      const { rows: [plan] } = await db.query<{ revision: number; status: string; archived: boolean }>(`SELECT p.revision,p.status,a.archived
        FROM publishing_plans p JOIN publishing_accounts a ON a.id=p.account_id AND a.org_id=p.org_id
        WHERE p.org_id=$1 AND p.id=$2 AND a.id=$3 FOR SHARE OF p,a`, [run.org_id, run.plan_id, run.account_id]);
      if (!plan || plan.status === 'archived' || plan.archived || plan.revision !== run.plan_revision) {
        await this.blockItem(db, principal, run, item, plan?.status === 'archived' || plan?.archived
          ? 'publishing_plan_inactive' : 'publishing_plan_revision_changed');
        return;
      }
      if (await busyAccountRun(db, run.account_id)) { await defer(db, run); return; }
      try { await assertPlanAccountIdle(db, principal.orgId, run.account_id); }
      catch (error) {
        if (!(error instanceof AppError) || error.code !== 'publishing_plan_account_busy') throw error;
        await defer(db, run);
        return;
      }
    }
    await db.query('SAVEPOINT launch_publication');
    try {
      if (run.status === 'scheduled') await db.query("UPDATE publishing_plan_runs SET status='running' WHERE id=$1", [run.id]);
      const idempotencyKey = 'publishing-plan:' + item.id, expectedRevision = item.draft_revision;
      let taskId: string, submissionId: string | null = null;
      if (!preparedPlatform(run.platform_id)) {
        const { submission } = await this.publishing.startManagedSubmission(principal, item.draft_id, {
          expectedRevision, idempotencyKey, publishAuthorized: true, tags: item.tags ?? undefined,
        }, undefined, db, item.id);
        taskId = submission.taskId;
        submissionId = submission.id;
      } else {
        const { preparation } = await this.publishing.startPreparation(principal, item.draft_id, { expectedRevision, idempotencyKey }, db, item.id);
        taskId = preparation.taskId;
      }
      if (run.daily_schedule) {
        const { rows: [job] } = await db.query<{ enqueued_at: Date }>(`SELECT available_at AS enqueued_at FROM cloud_jobs
          WHERE task_id=$1 AND kind=$2 ORDER BY seq LIMIT 1`, [taskId, preparedPlatform(run.platform_id) ? 'publication_prepare' : 'publication']);
        if (!job) throw new Error('publication_job_not_enqueued');
        // Earlier checks can straddle a window close or the quota's midnight.
        timing = await dailyTiming(db, run, job.enqueued_at);
        const expired = planStartExpired(appointment, job.enqueued_at.getTime());
        if (timing.reason || expired) {
          await db.query('ROLLBACK TO SAVEPOINT launch_publication');
          if (expired) await this.expire(db, principal, run);
          else await this.waitForDailyStart(db, principal, run, timing);
          await db.query('RELEASE SAVEPOINT launch_publication');
          return;
        }
      }
      await db.query(`UPDATE publishing_plan_run_items SET status='active',task_id=$2,submission_id=$3,launch_day=$4 WHERE id=$1`,
        [item.id, taskId, submissionId, timing.day]);
      await updateRun(db, run, 'running', { nextDispatchAt: null, waitReason: null, launched: true });
      await db.query('RELEASE SAVEPOINT launch_publication');
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT launch_publication');
      if (!(error instanceof AppError)) throw error;
      if (error.code === 'publishing_preparation_busy') { await defer(db, run); return; }
      await this.blockItem(db, principal, run, item, error.code);
    }
  }

  private async expire(db: PoolClient, principal: Principal, run: Run) {
    await skipPending(db, run.id);
    await updateRun(db, run, 'expired');
    await audit(db, principal, 'plan_run.expired', run, { scheduledAt: run.scheduled_at });
  }

  private async blockItem(db: PoolClient, principal: Principal, run: Run, item: Item, code: string) {
    await db.query("UPDATE publishing_plan_run_items SET status='blocked',failure_code=$2 WHERE id=$1", [item.id, code]);
    await skipPending(db, run.id);
    await updateRun(db, run, 'blocked');
    await audit(db, principal, 'plan_run.blocked', run, { draftId: item.draft_id, taskId: item.task_id, code });
  }

  private async observe(db: PoolClient, principal: Principal, run: Run, item: Item) {
    const child = await readPublicationSettlement(db, principal.orgId, item.task_id!, item.submission_id, item.draft_id);
    if (!child) { await this.blockItem(db, principal, run, item, 'publishing_plan_item_failed'); return; }
    const closed = safelyClosedPublication(child);
    if (isLive(child.task_status) || child.job_pending || !closed || child.submission_state === 'authorized' || child.submission_state === 'dispatching') {
      await defer(db, run);
      if (run.status === 'stopping' && item.task_id && (isLive(child.task_status) || !closed)) {
        return { taskId: item.task_id, requestId: 'stop-publishing-plan:' + item.id };
      }
      return;
    }
    const successful = acceptedAndReleased(child);
    const editorIssue = run.platform_id === 'medium' && isMediumSiteIssue(child.error_code) ? child.error_code : undefined;
    const code = child.submission_state === 'rejected' ? 'publishing_plan_item_rejected' : editorIssue ??
      (child.submission_state === 'unknown' || child.task_status === 'unknown' ? 'publishing_plan_item_unknown' :
        child.error_code && /^[a-z0-9_]{1,100}$/.test(child.error_code) ? child.error_code : 'publishing_plan_item_failed');
    if (!successful && run.status !== 'stopping') {
      if (item.position === 1 && code === 'publishing_plan_schedule_expired') {
        await db.query("UPDATE publishing_plan_run_items SET status='skipped',failure_code=$2 WHERE id=$1", [item.id, code]);
        await this.expire(db, principal, run);
      } else await this.blockItem(db, principal, run, item, code);
      return;
    }
    const finalItem = successful ? 'completed' : child.submission_state === 'unknown' || child.submission_state === 'rejected' ? 'blocked' : 'skipped';
    await db.query('UPDATE publishing_plan_run_items SET status=$2,failure_code=$3 WHERE id=$1',
      [item.id, finalItem, finalItem === 'blocked' ? code : null]);
    const next = await selectItem(db, run);
    const timing = next && run.status !== 'stopping' ? await dailyTiming(db, run, nextPlanDispatchAt(run.min_interval_minutes, await dbNow(db))) : null;
    await updateRun(db, run, run.status === 'stopping' ? 'stopped' : next ? run.status : 'completed',
      { nextDispatchAt: timing?.next ?? null, waitReason: timing?.reason ?? null });
  }
}
