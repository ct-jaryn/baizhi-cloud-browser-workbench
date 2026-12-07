import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import { BROWSER_DEPLOYMENT_LIMIT } from '../contracts/browser-capacity.ts';
import type { WorkspaceBrowserCapacity } from '../contracts/browser-capacity.ts';
import type { BrowserBudgetQuote } from '../contracts/browser-budget.ts';
import { browserProviderRequestIdPattern } from '../contracts/browser-runs.ts';
import type { BrowserRunListItem, BrowserRunListOptions, BrowserRunPage, BrowserStartReview } from '../contracts/browser-runs.ts';
import { CONNECTION_TASK_MAX_LIMIT, CONNECTION_TASK_PAGE_SIZE } from '../contracts/access-history.ts';
import type { ConnectionTaskListOptions, ConnectionTaskPage } from '../contracts/access-history.ts';
import { TASK_LIST_CURSOR_PATTERN, TASK_LIST_DEFAULT_LIMIT, TASK_LIST_MAX_LIMIT } from '../contracts/task-list.ts';
import type { TaskListOptions, TaskListPage } from '../contracts/task-list.ts';
import { isBrowserSearchTargetId, webSearchLimit } from '../contracts/internal-browser-search.ts';
import type { BrowserSearchTarget } from '../contracts/internal-browser-search.ts';
import { DOUYIN_LOOP_MODE, SCHEDULE_LOOP_MAX_TOKENS, SCHEDULE_LOOP_MIN_TOKENS } from '../contracts/schedule-loop.ts';
import type { ScheduleLoop } from '../contracts/schedule-loop.ts';
import { AppError, BROWSER_START_JOB, browserWaitReasons } from '../contracts/index.ts';
import { modelIncompleteMessages } from '../contracts/model-progress.ts';
import type { ExternalTaskReport } from '../contracts/external-results.ts';
import { externalWriteReviewOutcomes, externalWriteUnconfirmedCodes } from '../contracts/external-write-review.ts';
import type { ExternalWriteReview, ExternalWriteReviewInput, ExternalWriteReviewReceipt } from '../contracts/external-write-review.ts';
import { externalBrowserToolNames, observationalExternalBrowserTools } from '../contracts/tools.ts';
import { MIAOXIANG_GENERATE_TOOL, MIAOXIANG_SITE, MIAOXIANG_STATUS_TOOL, MIAOXIANG_TASK_MODE, miaoxiangBatchManifest, needsMiaoxiangBrowserSite } from '../contracts/miaoxiang.ts';
import type { MiaoxiangBatchItem } from '../contracts/miaoxiang.ts';
import { authorizeBatchGeneration, readMiaoxiangBatchItems, readMiaoxiangBatchTab } from './miaoxiang-batch.ts';
import { browserWaitJoin, jobPriority, workerClaimCapacitySql } from './worker-runtime.ts';
import { accountBrowserBudget, reserveBrowserBudget, voidBrowserBudget } from '../domain/browser-budget/index.ts';
import { delegatedModelAvailable, lockExternalModelSettings, readExternalModelSettings } from '../domain/external-model/index.ts';
import type { DelegatedModelValidator } from '../domain/external-model/index.ts';
import { lockBrowserSearchSettings, readBrowserSearchSettings } from '../domain/browser-search/index.ts';
import { assertHandoffNotPending } from '../domain/task-execution/handoff.ts';
import { assertEgressNotPending, hasActiveEgressMutation } from '../domain/task-execution/egress.ts';
import { getTaskMode } from '../domain/site-rules/index.ts';
import type { ControlGrantReceipt, ControlGrantScope, ControlGrantStore } from '../browser/control-grants.ts';
import type {
  BrowserRecord, BrowserStatus, BrowserSummary, BrowserWait, ClaimedJob, ExecutionControl, ExternalAttemptHistory, Job, JobSpec,
  Principal, Task, TaskEvent, TaskInput, TaskStatus,
} from '../contracts/index.ts';

const MIGRATION_LOCK = 19460831;
const CAPACITY_LOCK = 19460832;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVE: ReadonlySet<TaskStatus> = new Set(['queued', 'running']);
const CLOSED: ReadonlySet<BrowserStatus> = new Set(['released', 'failed']);
const externalStatuses = new Set(['queued', 'running', 'done', 'failed', 'cancelled', 'unknown']);
const executionPhases = ['active', 'pausing', 'paused', 'resuming', 'verification_required'] as const;
const maxModelRetries = 2;
const maxModelRetryWaitSeconds = 60;
const externalEvents = ['task.created', 'task.resumed', 'task.started', 'task.deferred', 'job.queued', 'job.completed', 'tool.started', 'tool.completed',
  'browser.updated', 'browser.create_unconfirmed', 'browser.create_receipt_recovered', 'browser.release_pending', 'browser.control_retry', 'browser.reservation_released', 'agent.usage',
  'agent.model.started', 'agent.model.incomplete', 'agent.model.retry_scheduled',
  'external.write.verification_required', 'external.write.verified',
  ...executionPhases.map(phase => `task.execution.${phase}`), 'task.verification.ready'];
const externalTaskAccess = "t.org_id=$1 AND t.actor_id=$2 AND t.purpose IS NULL AND (t.mode='external' OR t.external_model_delegated)";
const NOT_FOUND = () => new AppError('task_not_found', '任务不存在或无权访问', 404);
const LEASE_LOST = () => new AppError('lease_lost', '任务执行租约已变化', 409);

type Timestamp = Date | string;
type ScheduleTime = Timestamp | number;
const waitingForBrowserSite = Symbol('waitingForBrowserSite');

type BrowserRow = {
  task_id: string; slot: number | null; status: BrowserStatus; create_key: string; max_seconds: number;
  profile_id: string | null; egress_line_id: string | null; session_id: string | null;
  expires_at: Timestamp | null; save_status: string | null; billing_status: string | null;
  actual_charge_centipoints: number | string | null; create_dispatched: boolean; create_checks: number; stop_requested: boolean; cleanup_managed_by: string | null;
  create_request_frozen: boolean; create_request_egress_line_id: string | null; create_retry_at: Timestamp | null;
  created_at: Timestamp; exclusive_site: typeof MIAOXIANG_SITE | null;
};
type TaskRow = {
  external_model_delegated: boolean;
  miaoxiang_batch: MiaoxiangBatchItem[] | null;
  id: string; org_id: string; actor_id: string; idempotency_key: string; title: string; goal: string;
  mode: Task['mode']; status: TaskStatus; profile_id: string | null; egress_line_id: string | null;
  continuation_of?: string | null;
  purpose?: Task['purpose'] | null;
  summary: string | null; worker_id: string | null; fence: number; created_at: Timestamp; updated_at: Timestamp;
  browser?: BrowserRow | null;
  browser_wait_reason?: BrowserWait['reason'] | null;
  browser_retry_at?: ScheduleTime | null;
  browser_search_attempts: number; browser_search_blocked: boolean; browser_search_in_flight: boolean;
  browser_search_session_id: string | null; browser_search_target_id: string | null;
};
type LatestTaskRow = TaskRow & { root_id: string; root_created_at: Timestamp; attempt: number | null };
type JobRow = {
  id: string; task_id: string; kind: Job['kind']; request_id: string;
  payload: Job['payload']; status: Job['status']; result: unknown;
  browser_wait_reason: BrowserWait['reason'] | null; available_at: ScheduleTime; model_retry_at: Timestamp | null;
  external_page_open_fence: number | null; external_page_open_dispatched: boolean;
};
type ExternalAttemptRow = { task_id: string; attempt: number; reviewed_previous_outcome: boolean };
type ExternalResumeInput = { expectedAttempt: number; requestId: string; reviewedPreviousOutcome?: boolean };
type ExternalWriteReviewRow = { job_id: string; read_job_id: string; outcome: ExternalWriteReviewReceipt['outcome']; verified_at: Timestamp };
type EventRow = { id: string; type: string; created_at: Timestamp; data: TaskEvent['data']; attempt?: number | null };
type WorkspaceCapacityRow = { browser_limit: number; revision: number; updated_at: Timestamp | null };
type BrowserRunListRow = { id: string; title: string; browser: BrowserRow };
type BrowserStartReviewRow = BrowserRunListRow & {
  reserved_at: Timestamp;
  create_checks: number;
  last_unconfirmed_at: Timestamp | null;
  close_status: BrowserStartReview['closeStatus'] | null;
  last_dispatch_recorded_at: Timestamp | null;
  provider_request_id: string | null;
  provider_request_received_at: Timestamp | null;
  provider_http_status: number | null;
};

const iso = (date: Timestamp) => new Date(date).toISOString();
const orgAccess = 't.org_id = $1 AND (t.actor_id = $2 OR $3::boolean)';
const principalArgs = (principal: Principal) => [principal.orgId, principal.actorId, principal.role === 'admin'];
const browserJoin = 'LEFT JOIN cloud_browser_runs b ON b.task_id = t.id';
const taskWithBrowser = `FROM cloud_tasks t ${browserJoin}`;
const taskWithBrowserWait = `${taskWithBrowser} ${browserWaitJoin}`;
const taskColumns = 't.*,to_jsonb(b) AS browser,waiting.browser_wait_reason,waiting.available_at AS browser_retry_at';
const view = `SELECT ${taskColumns} ${taskWithBrowserWait}`;
const rootTask = 'NOT EXISTS (SELECT 1 FROM cloud_external_task_attempts member WHERE member.task_id=t.id)';
const latestTaskJoin = `LEFT JOIN LATERAL (
  SELECT a.task_id,a.attempt FROM cloud_external_task_attempts a
  WHERE a.root_task_id=t.id ORDER BY a.attempt DESC LIMIT 1
) latest ON true
JOIN cloud_tasks active ON active.id=coalesce(latest.task_id,t.id)
  AND active.org_id=t.org_id AND active.actor_id=t.actor_id`;
const latestTaskColumns = 'active.*,t.id AS root_id,t.created_at AS root_created_at,latest.attempt';
const taskCursorTime = `to_char(t.root_created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time`;
const runColumns = 't.id,t.title,to_jsonb(b) AS browser';
const runSource = 'FROM cloud_browser_runs b JOIN cloud_tasks t ON t.id=b.task_id';
const runFilters = `AND ($4::text IS NULL OR b.status=$4)
  AND CASE WHEN $6::uuid IS NOT NULL THEN t.id=$6
    WHEN $5::text IS NOT NULL THEN strpos(lower(t.title),lower($5))>0 ELSE true END`;

function confirmedBrowserCharge(status: string | null, amount: BrowserRow['actual_charge_centipoints']): number | undefined {
  const actual = amount === null ? undefined : Number(amount);
  if (status === 'waived' && (actual === undefined || actual === 0)) return 0;
  if (status === 'settled' && actual !== undefined && Number.isSafeInteger(actual) && actual >= 0) return actual;
  return undefined;
}

type BrowserBillingPatch = Pick<BrowserRecord, 'billingStatus' | 'actualChargeCentipoints' | 'saveStatus'>;

function mergeBrowserBilling(row: BrowserRow, patch: BrowserBillingPatch) {
  const saved = CLOSED.has(row.status) ? confirmedBrowserCharge(row.billing_status, row.actual_charge_centipoints) : undefined;
  if (saved !== undefined) return { billingStatus: row.billing_status, storedCharge: saved, confirmedCharge: saved };
  const billingStatus = patch.billingStatus ?? row.billing_status;
  const amount = patch.actualChargeCentipoints ?? (billingStatus === row.billing_status ? row.actual_charge_centipoints : null);
  const confirmedCharge = confirmedBrowserCharge(billingStatus, amount);
  return { billingStatus, storedCharge: confirmedCharge ?? amount, confirmedCharge };
}

function browserSummary(row: BrowserRow): BrowserSummary {
  const actualCharge = confirmedBrowserCharge(row.billing_status, row.actual_charge_centipoints);
  return {
    status: row.status,
    ...(row.expires_at ? { expiresAt: iso(row.expires_at) } : {}),
    ...(row.save_status ? { saveStatus: row.save_status } : {}),
    ...(row.billing_status ? { billingStatus: row.billing_status } : {}),
    ...(actualCharge !== undefined ? { actualChargeCentipoints: actualCharge } : {}),
  };
}

function browserRunListItem({ id, title, browser }: BrowserRunListRow): BrowserRunListItem {
  return { id, title, browser: browserSummary(browser) };
}

function browserRecord(row: BrowserRow): BrowserRecord {
  return {
    ...browserSummary(row), taskId: row.task_id, createKey: row.create_key, maxSeconds: row.max_seconds,
    createdAt: iso(row.created_at), createDispatched: row.create_dispatched, createChecks: row.create_checks, stopRequested: row.stop_requested,
    ...(row.status === 'starting' && row.slot === null ? { reacquireCapacity: true } : {}),
    ...(row.create_retry_at ? { createRetryAt: iso(row.create_retry_at) } : {}),
    ...(row.create_request_frozen ? { createRequest: row.create_request_egress_line_id === null
      ? {} : { egressLineId: row.create_request_egress_line_id } } : {}),
    ...(row.profile_id ? { profileId: row.profile_id } : {}),
    ...(row.egress_line_id ? { egressLineId: row.egress_line_id } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    ...(row.cleanup_managed_by ? { cleanupManagedBy: row.cleanup_managed_by } : {}),
  };
}

function awaitingCreateReceipt(time: ScheduleTime) {
  return time === Infinity || time === 'infinity';
}

function browserWaitFor(reason?: BrowserWait['reason'] | null, time?: ScheduleTime | null): BrowserWait | undefined {
  if (!reason || time == null) return;
  if (awaitingCreateReceipt(time)) return reason === 'release_confirmation' ? { reason, awaitingCreateReceipt: true } : undefined;
  if (typeof time !== 'number') return { reason, retryAt: iso(time) };
}

function taskView(row: TaskRow): Task {
  const browserWait = browserWaitFor(row.browser_wait_reason, row.browser_retry_at);
  return {
    id: row.id, ...(row.continuation_of ? { continuationOf: row.continuation_of } : {}),
    title: row.title, goal: row.goal, mode: row.mode, status: row.status,
    ...(row.purpose ? { purpose: row.purpose } : {}),
    ...(row.miaoxiang_batch ? { miaoxiangBatchSize: row.miaoxiang_batch.length } : {}),
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    ...(row.summary != null ? { summary: row.summary } : {}),
    ...(row.browser ? { browser: browserSummary(row.browser) } : {}),
    ...(browserWait ? { browserWait } : {}),
  };
}

function latestWorkbenchTaskView(row: LatestTaskRow): Task {
  const task = taskView(row);
  return row.attempt === null ? task
    : { ...task, externalRootId: row.root_id, createdAt: iso(row.root_created_at), attempt: row.attempt };
}

function jobView(row: JobRow): Job {
  const browserWait = row.status === 'queued' ? browserWaitFor(row.browser_wait_reason, row.available_at) : undefined;
  return {
    id: row.id, taskId: row.task_id, kind: row.kind, requestId: row.request_id,
    payload: row.payload, status: row.status, ...(row.result !== null ? { result: row.result } : {}),
    ...(browserWait ? { browserWait } : {}),
  };
}

const invalidReportingArgs = () => new AppError('invalid_args', '任务查询的游标、状态或数量无效。', 400);

function reportLimit(value: number | undefined, max: number) {
  const limit = value ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > max) throw invalidReportingArgs();
  return limit;
}

function historyCursor(value?: string) {
  if (value === undefined) return [null, null] as const;
  if (!TASK_LIST_CURSOR_PATTERN.test(value)) throw invalidReportingArgs();
  const decoded = Buffer.from(value.slice(3), 'base64url').toString('utf8');
  const [time, id, extra] = decoded.split('|');
  if (extra !== undefined || !time || !id || !UUID.test(id) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(time)) {
    throw invalidReportingArgs();
  }
  const parsed = new Date(time);
  if (!Number.isFinite(parsed.getTime()) || iso(parsed) !== `${time.slice(0, 23)}Z` || time.startsWith('0000')) throw invalidReportingArgs();
  return [time, id] as const;
}

function externalEvent(row: EventRow): TaskEvent {
  const source = row.data, data: TaskEvent['data'] = {};
  if (typeof row.attempt === 'number') data.attempt = row.attempt;
  if (row.type === 'external.write.verification_required' || row.type === 'external.write.verified') {
    if (typeof source.jobId === 'string' && UUID.test(source.jobId)) data.jobId = source.jobId;
    if (row.type === 'external.write.verification_required' && isExternalWrite(source.name)) data.name = source.name;
    if (row.type === 'external.write.verified') {
      if (typeof source.readJobId === 'string' && UUID.test(source.readJobId)) data.readJobId = source.readJobId;
      const outcome = externalWriteReviewOutcomes.find(outcome => outcome === source.outcome);
      if (outcome) data.outcome = outcome;
    }
    return { id: row.id, type: row.type, data, createdAt: iso(row.created_at) };
  }
  if (row.type === 'agent.model.retry_scheduled') {
    if (typeof source.retryCount === 'number' && Number.isSafeInteger(source.retryCount) && source.retryCount >= 1 &&
        source.retryCount <= maxModelRetries) data.retryCount = source.retryCount;
    const retryAt = source.retryAt;
    if (typeof retryAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(retryAt) &&
        Number.isFinite(Date.parse(retryAt)) && iso(retryAt) === retryAt) data.retryAt = retryAt;
    return { id: row.id, type: row.type, data, createdAt: iso(row.created_at) };
  }
  if (row.type === 'agent.model.started' || row.type === 'agent.model.incomplete') {
    if (typeof source.step === 'number' && Number.isSafeInteger(source.step) && source.step > 0) data.step = source.step;
    if (row.type === 'agent.model.incomplete' && typeof source.code === 'string' && Object.hasOwn(modelIncompleteMessages, source.code)) {
      data.code = source.code;
    }
    return { id: row.id, type: row.type, data, createdAt: iso(row.created_at) };
  }
  if (row.type === 'task.resumed' && typeof source.reviewedPreviousOutcome === 'boolean') {
    data.reviewedPreviousOutcome = source.reviewedPreviousOutcome;
  }
  if (source.mode === 'external' || source.mode === 'agent') data.mode = source.mode;
  if (typeof source.status === 'string' && (externalStatuses.has(source.status) ||
      ['starting', 'ready', 'stopping', 'release_pending', 'released'].includes(source.status))) data.status = source.status;
  if (typeof source.taskStatus === 'string' && externalStatuses.has(source.taskStatus)) data.taskStatus = source.taskStatus;
  if (source.kind === 'close' || source.kind === 'tool') data.kind = source.kind;
  if (typeof source.jobId === 'string' && UUID.test(source.jobId)) data.jobId = source.jobId;
  if (source.reason === 'idle' || source.reason === 'expired') data.reason = source.reason;
  if (row.type === 'task.deferred' && browserWaitReasons.some(reason => reason === source.reason)) {
    if (source.reason === 'release_confirmation' && source.awaitingCreateReceipt === true) {
      data.reason = source.reason;
      data.awaitingCreateReceipt = true;
    } else if (typeof source.retryAt === 'string' && Number.isFinite(Date.parse(source.retryAt))) {
      data.reason = source.reason;
      data.retryAt = iso(source.retryAt);
    }
  }
  if (typeof source.name === 'string' && externalBrowserToolNames.has(source.name)) data.name = source.name;
  if (typeof source.code === 'string' && /^[a-z][a-z0-9_]{1,75}$/.test(source.code)) data.code = source.code;
  for (const key of ['ok', 'failed', 'screenshot']) if (typeof source[key] === 'boolean') data[key] = source[key];
  for (const key of ['retryAfterSeconds', 'actualChargeCentipoints']) {
    if (typeof source[key] === 'number' && Number.isSafeInteger(source[key]) && source[key] >= 0) data[key] = source[key];
  }
  if (row.type.startsWith('task.execution.')) {
    const phase = executionPhases.find(value => row.type === `task.execution.${value}`);
    if (phase) data.phase = phase;
    if (source.reason === 'user' || source.reason === 'unconfirmed_tool') data.reason = source.reason;
  }
  if (row.type === 'agent.usage') {
    for (const key of ['step', 'tokens']) {
      if (typeof source[key] === 'number' && Number.isSafeInteger(source[key]) && source[key] >= 0) data[key] = source[key];
    }
  }
  if (typeof source.saveStatus === 'string' && ['none', 'pending', 'saved', 'failed', 'cleared'].includes(source.saveStatus)) data.saveStatus = source.saveStatus;
  if (typeof source.billingStatus === 'string' && ['preparing', 'reserved', 'settling', 'settled', 'waived', 'review_required'].includes(source.billingStatus)) data.billingStatus = source.billingStatus;
  if (typeof source.expiresAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(source.expiresAt) && Number.isFinite(Date.parse(source.expiresAt))) {
    data.expiresAt = iso(source.expiresAt);
  }
  return { id: row.id, type: row.type, data, createdAt: iso(row.created_at) };
}

async function transact<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function migrate(pool: Pool): Promise<void> {
  const files = [
    './001-foundation.sql', './002-external-access.sql', '../domain/automation/003-automation.sql',
    '../domain/collection/004-collection.sql', '../domain/publishing/store/005-publishing.sql', '../domain/assets/006-assets.sql',
    './007-browser-reconciliation.sql', '../domain/knowledge/008-knowledge.sql', '../domain/operations/009-operations.sql',
    '../domain/operations/011-operations-import.sql', '../domain/automation/012-automation-variants.sql',
    '../domain/external-kb/013-external-kb.sql', '../domain/publishing/store/014-managed-publishing.sql',
    '../domain/model-settings/015-model-settings.sql', '../domain/task-execution/016-task-execution.sql',
    '../domain/task-execution/017-task-handoff.sql',
    '../domain/task-execution/018-task-egress.sql',
    './019-control-grants.sql',
    './020-external-reporting.sql',
    '../domain/publishing/store/021-publishing-preparations.sql',
    '../domain/task-execution/022-tool-verification.sql',
    '../domain/automation/023-schedule-execution.sql',
    '../domain/knowledge/024-web-previews.sql',
    '../domain/knowledge/025-knowledge-analyses.sql',
    '../domain/knowledge/026-memory-tidy.sql',
    '../domain/operations/027-collection-data-restore.sql',
    '../domain/operations/028-library-restore.sql',
    '../domain/operations/029-asset-restore.sql',
    '../domain/operations/030-publishing-restore.sql',
    '../domain/publishing/store/031-juejin-preparation.sql',
    '../domain/publishing/store/032-plan-runs.sql',
    '../domain/publishing/store/033-plan-run-schedule.sql',
    '../domain/publishing/store/034-plan-daily-schedule.sql',
    '../domain/publishing/store/035-writing-plans.sql',
    '../domain/publishing/store/036-writing-autopublish.sql',
    '../domain/publishing/store/037-writing-presets.sql',
    '../domain/publishing/store/040-medium-publication.sql',
    '../domain/publishing/store/041-plan-publication-platforms.sql',
    './042-workspace-browser-capacity.sql',
    '../domain/model-budget/043-workspace-model-budget.sql',
    '../domain/browser-budget/044-workspace-browser-budget.sql',
    '../domain/automation/045-schedule-loop.sql',
    './046-task-continuation.sql',
    './047-browser-run-history.sql',
    '../domain/automation/048-goal-polish.sql',
    '../domain/browser-search/049-workspace-browser-search.sql',
    '../domain/browser-search/050-task-browser-search.sql',
    './051-browser-wait.sql',
    './052-task-list-pagination.sql',
    '../domain/external-model/053-workspace-external-model.sql',
    '../domain/browser-search/054-search-target.sql',
    '../domain/external-model/055-external-model-selection.sql',
    './056-miaoxiang-browser-site.sql',
    './057-miaoxiang-batch.sql',
    '../domain/publishing/store/058-medium-cooldown.sql',
    './059-browser-release-wait.sql',
    './060-external-task-attempts.sql',
    './061-worker-runtime.sql',
    './062-model-retry.sql',
    '../domain/model-budget/063-model-requests.sql',
    '../domain/model-settings/064-model-pricing.sql',
    '../domain/model-budget/065-model-cost.sql',
    './066-external-write-reviews.sql',
    './067-external-page-open-dispatch.sql',
    './068-browser-start-readmission.sql',
    './069-browser-create-receipt-wait.sql',
    './070-browser-observer-access.sql',
    '../domain/publishing/store/071-publishing-account-handle.sql',
    './072-manual-session.sql',
    './073-browser-credential.sql',
    './074-browser-credential-audit.sql',
  ];
  const migrations = await Promise.all(files.map(file => readFile(new URL(file, import.meta.url), 'utf8')));
  await transact(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [MIGRATION_LOCK]);
    for (const sql of migrations) await client.query(sql);
  });
}

async function event(client: PoolClient, taskId: string, type: string, data: Record<string, unknown>): Promise<void> {
  await client.query('INSERT INTO cloud_task_events (task_id, type, data) VALUES ($1, $2, $3)', [taskId, type, JSON.stringify(data)]);
}

async function addJob(client: PoolClient, taskId: string, spec: JobSpec): Promise<JobRow> {
  const music = spec.kind === 'agent' && spec.payload.taskModeId === MIAOXIANG_TASK_MODE ||
    spec.kind === 'tool' && needsMiaoxiangBrowserSite(spec.payload.name, spec.payload.args);
  const inserted = await client.query<JobRow>(`INSERT INTO cloud_jobs (id, task_id, kind, request_id, payload, browser_site)
    VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`, [randomUUID(), taskId, spec.kind, spec.requestId, JSON.stringify(spec.payload),
    music ? MIAOXIANG_SITE : null]);
  return inserted.rows[0];
}

async function authorizedTask(client: PoolClient, principal: Principal, id: string, lock = false): Promise<TaskRow> {
  if (!UUID.test(id)) throw NOT_FOUND();
  const row = await client.query<TaskRow>(`SELECT t.* FROM cloud_tasks t WHERE ${orgAccess} AND t.id = $4${lock ? ' FOR UPDATE OF t' : ''}`,
    [...principalArgs(principal), id]);
  if (!row.rows[0]) throw NOT_FOUND();
  return row.rows[0];
}

const ordinaryExternalTask = (task: TaskRow) => task.mode === 'external' && !task.purpose && !task.miaoxiang_batch;
const taskAttemptChanged = () => new AppError('task_attempt_changed', '任务执行轮次已变化，请查询原任务的当前轮次。', 409);
const externalWriteNames = [...externalBrowserToolNames].filter(name => name !== BROWSER_START_JOB && !observationalExternalBrowserTools.has(name));
const externalWriteNameSet = new Set(externalWriteNames);
const externalWriteReviewArgs = [externalWriteNames, externalWriteUnconfirmedCodes] as const;
const externalWriteReviewRequired = (blockingJobId: string) => Object.assign(
  new AppError('task_verification_required', '原网页写操作结果待核对，请先进行只读检查。', 409), { blockingJobId });
const externalWriteReviewUnavailable = () => new AppError('external_write_review_unavailable', '原写操作没有可核对的待确认回执。', 409);

function isExternalWrite(name: unknown): name is string {
  return typeof name === 'string' && externalWriteNameSet.has(name);
}

function isUnconfirmedExternalWriteResult(result: unknown) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const { code, effect } = result as { code?: unknown; effect?: { uncertain?: unknown } };
  return effect?.uncertain === true || externalWriteUnconfirmedCodes.some(candidate => candidate === code);
}

function unconfirmedExternalWriteSql(writeNamesParam: number, codesParam: number) {
  return `j.kind='tool' AND j.status IN ('done','failed') AND (j.result ? 'code' OR j.result #> '{effect,uncertain}' = 'true'::jsonb)
    AND j.payload->>'name'=ANY($${writeNamesParam}::text[])
    AND (j.result #> '{effect,uncertain}' = 'true'::jsonb OR j.result->>'code'=ANY($${codesParam}::text[]))`;
}

function unresolvedExternalWritesSql(taskId: '$1' | 't.id', writeNamesParam: number, codesParam: number) {
  return `SELECT j.id AS "jobId",j.payload->>'name' AS name FROM cloud_jobs j
    WHERE j.task_id=${taskId} AND ${unconfirmedExternalWriteSql(writeNamesParam, codesParam)}
    AND NOT EXISTS (SELECT 1 FROM cloud_external_write_reviews w WHERE w.task_id=j.task_id AND w.job_id=j.id)`;
}

async function unresolvedExternalWrite(db: PoolClient, taskId: string) {
  const { rows: [unconfirmed] } = await db.query<ExternalWriteReview>(
    `${unresolvedExternalWritesSql('$1', 2, 3)} ORDER BY j.seq LIMIT 1`, [taskId, ...externalWriteReviewArgs]);
  return unconfirmed;
}

function externalWriteReviewReceipt(row: ExternalWriteReviewRow, replayed: boolean): ExternalWriteReviewReceipt {
  return { jobId: row.job_id, readJobId: row.read_job_id, outcome: row.outcome, verifiedAt: iso(row.verified_at), replayed };
}

async function authorizedExternalRoot(db: Pool | PoolClient, principal: Principal, id: string, lock = false): Promise<TaskRow | null> {
  if (!UUID.test(id)) return null;
  const { rows } = await db.query<TaskRow>(`SELECT t.* FROM cloud_tasks t WHERE ${orgAccess} AND t.id=$4
    AND NOT EXISTS (SELECT 1 FROM cloud_external_task_attempts a WHERE a.task_id=t.id)${lock ? ' FOR UPDATE OF t' : ''}`,
  [...principalArgs(principal), id]);
  return rows[0] ?? null;
}

async function latestExternalAttempt(db: Pool | PoolClient, root: TaskRow): Promise<{ task_id: string; attempt: number }> {
  if (!ordinaryExternalTask(root)) return { task_id: root.id, attempt: 1 };
  const { rows } = await db.query<Pick<ExternalAttemptRow, 'task_id' | 'attempt'>>(`SELECT task_id,attempt
    FROM cloud_external_task_attempts WHERE root_task_id=$1 ORDER BY attempt DESC LIMIT 1`, [root.id]);
  return rows[0] ?? { task_id: root.id, attempt: 1 };
}

function externalTaskView(root: TaskRow, current: Task, attempt: number): Task {
  if (!ordinaryExternalTask(root)) return current;
  const { externalRootId, ...task } = current;
  return { ...task, id: root.id, createdAt: iso(root.created_at), attempt };
}

function browserFullyClosed(browser: Pick<BrowserRow, 'slot' | 'status' | 'session_id' | 'create_dispatched'> | undefined) {
  return !browser || browser.slot === null && (
    browser.status === 'released' && Boolean(browser.session_id && browser.create_dispatched) ||
    browser.status === 'failed' && Boolean(browser.session_id && browser.create_dispatched || !browser.session_id && !browser.create_dispatched)
  );
}

const leaseScope = `t.id = $1 AND t.org_id = $2 AND t.worker_id = $3 AND t.fence = $4
  AND t.lease_until > clock_timestamp()
  AND EXISTS (SELECT 1 FROM cloud_jobs j WHERE j.task_id = t.id AND j.id = $5 AND j.status = 'running')`;
const leaseParams = (job: ClaimedJob) => [job.taskId, job.orgId, job.workerId, job.fence, job.id];

async function ownedLease(client: PoolClient, job: ClaimedJob): Promise<TaskRow> {
  const result = await client.query<TaskRow>(`SELECT t.* FROM cloud_tasks t WHERE ${leaseScope} FOR UPDATE OF t`, leaseParams(job));
  if (!result.rows[0]) throw LEASE_LOST();
  return result.rows[0];
}

async function lockBrowserCapacity(client: PoolClient) {
  await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [CAPACITY_LOCK]);
}

async function readWorkspaceBrowserCapacity(db: Pool | PoolClient, orgId: string): Promise<WorkspaceBrowserCapacity> {
  const { rows: [row] } = await db.query<WorkspaceCapacityRow & { used: number; deployment_used: number }>(`WITH usage AS (
    SELECT count(*) FILTER (WHERE t.org_id=$1)::integer AS used, count(*)::integer AS deployment_used
    FROM cloud_browser_runs b JOIN cloud_tasks t ON t.id=b.task_id WHERE b.slot IS NOT NULL
  )
  SELECT coalesce(c.browser_limit,$2::integer) AS browser_limit, coalesce(c.revision,0) AS revision, c.updated_at, usage.*
  FROM usage LEFT JOIN cloud_workspace_browser_capacity c ON c.org_id=$1`, [orgId, BROWSER_DEPLOYMENT_LIMIT]);
  return {
    limit: row.browser_limit, used: row.used, revision: row.revision, updatedAt: row.updated_at ? iso(row.updated_at) : null,
    deploymentLimit: BROWSER_DEPLOYMENT_LIMIT, deploymentUsed: row.deployment_used,
  };
}

async function waitingClose(client: PoolClient, taskId: string): Promise<boolean> {
  const result = await client.query("SELECT 1 FROM cloud_jobs WHERE task_id = $1 AND kind = 'close' AND status = 'queued' LIMIT 1", [taskId]);
  return Boolean(result.rowCount);
}

async function hasActiveHandoff(client: PoolClient, taskId: string): Promise<boolean> {
  const check = await client.query(`SELECT 1 FROM cloud_task_handoff_requests
    WHERE task_id=$1 AND status='pending' AND deadline_at>clock_timestamp()`, [taskId]);
  return Boolean(check.rowCount);
}

async function ownedControlRun(client: PoolClient, job: ClaimedJob, sessionId: string) {
  const task = await ownedLease(client, job);
  if (job.kind === 'close' || !ACTIVE.has(task.status) || await waitingClose(client, task.id)) {
    throw new AppError('task_cancelled', '任务已请求收尾。', 409);
  }
  const result = await client.query(`SELECT 1 FROM cloud_browser_runs WHERE task_id=$1 AND session_id=$2
    AND status='ready' AND slot IS NOT NULL AND NOT stop_requested`, [task.id, sessionId]);
  if (!result.rowCount) throw new AppError('browser_state_conflict', '原浏览器会话已变化。', 409);
}

async function replayTask(db: Pool | PoolClient, principal: Principal, input: TaskInput, delegatedModel = false) {
  const existing = await db.query<TaskRow & { initial_payload?: Job['payload']; same_batch: boolean }>(`SELECT t.*,to_jsonb(b) AS browser,
    t.miaoxiang_batch IS NOT DISTINCT FROM $4::jsonb AS same_batch,
    (SELECT j.payload FROM cloud_jobs j WHERE j.task_id=t.id AND j.request_id='internal:agent') AS initial_payload ${taskWithBrowser}
    WHERE t.org_id=$1 AND t.actor_id=$2 AND t.idempotency_key=$3`,
  [principal.orgId, principal.actorId, input.idempotencyKey, input.miaoxiangBatch ? JSON.stringify(input.miaoxiangBatch) : null]);
  const row = existing.rows[0];
  if (!row) return null;
  const initial = row.initial_payload;
  const savedLoop = initial?.scheduleLoop as ScheduleLoop | undefined;
  const loop = input.scheduleLoop;
  if (!row.same_batch || JSON.stringify(initial?.projectIds ?? []) !== JSON.stringify(input.projectIds ?? []) ||
      JSON.stringify(initial?.memoryGroupIds ?? []) !== JSON.stringify(input.memoryGroupIds ?? []) ||
      (!delegatedModel && (initial?.modelId !== input.modelId || initial?.modelRevision !== input.modelRevision)) ||
      initial?.taskModeId !== input.taskModeId ||
      savedLoop?.runId !== loop?.runId || savedLoop?.scheduleId !== loop?.scheduleId || savedLoop?.trigger !== loop?.trigger ||
      savedLoop?.revision !== loop?.revision || savedLoop?.tokenBudget !== loop?.tokenBudget ||
      (delegatedModel && !row.external_model_delegated) || row.title !== input.title || row.goal !== input.goal || row.mode !== input.mode || row.purpose ||
      row.profile_id !== (input.profileId ?? null) || row.egress_line_id !== (input.egressLineId ?? null)) {
    throw new AppError('idempotency_conflict', '同一幂等键已对应不同任务参数', 409);
  }
  return { task: taskView(row), created: false as const };
}

export class Repository {
  private pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  createTask(principal: Principal, input: TaskInput, scheduleTransaction?: PoolClient): Promise<{ task: Task; created: boolean }> {
    return this.#createTask(principal, input, scheduleTransaction);
  }

  createDelegatedModelTask(principal: Principal, { title, goal, idempotencyKey }: Pick<TaskInput, 'title' | 'goal' | 'idempotencyKey'>, {
    defaultEnabled, modelConfigured, browserConfigured, validateModel,
  }: { defaultEnabled: boolean; modelConfigured: boolean; browserConfigured: boolean; validateModel?: DelegatedModelValidator }): Promise<{ task: Task; created: boolean }> {
    const input: TaskInput = { title, goal, idempotencyKey, mode: 'agent' };
    return transact(this.pool, async client => {
      await lockExternalModelSettings(client, principal.orgId);
      const replay = await replayTask(client, principal, input, true);
      if (replay) return replay;
      const settings = await readExternalModelSettings(client, principal.orgId, defaultEnabled);
      if (principal.role !== 'admin' && !settings.enabled) {
        throw new AppError('external_product_llm_disabled', '工作区管理员尚未允许外部助手调用产品模型。', 403);
      }
      if (!await delegatedModelAvailable(principal, settings.model, modelConfigured, validateModel, client)) {
        throw new AppError('model_unavailable', '工作区外部委托的模型当前不可用。', 503);
      }
      if (!browserConfigured) throw new AppError('cloud_browser_unavailable', '请先配置百智云凭据。', 503);
      return this.#createTask(principal, settings.model ? { ...input, modelId: settings.model.id, modelRevision: settings.model.revision } : input, client, true);
    });
  }

  async #createTask(principal: Principal, input: TaskInput, scheduleTransaction?: PoolClient, delegatedModel = false):
    Promise<{ task: Task; created: boolean }> {
    if ((input.modelId !== undefined) !== (input.modelRevision !== undefined) || (input.modelId && input.mode !== 'agent')) {
      throw new AppError('model_connection_invalid', '智能任务的模型编号和版本须同时提供。', 400);
    }
    if (principal.role !== 'admin') {
      if (input.mode === 'agent' && !delegatedModel) throw new AppError('permission_denied', '当前身份不能启动模型任务', 403);
      if (input.profileId || input.egressLineId) {
        throw new AppError('permission_denied', '当前身份不能选择供应商 Profile 或出口', 403);
      }
    }
    if (input.miaoxiangBatch !== undefined && (input.mode !== 'external' || !miaoxiangBatchManifest.safeParse(input.miaoxiangBatch).success)) {
      throw new AppError('invalid_args', '妙响批次须为外部任务，清单须包含一至十首歌曲的歌词和风格摘要。', 400);
    }
    const loop = input.scheduleLoop;
    if (loop && (!scheduleTransaction || input.mode !== 'agent' || input.taskModeId !== DOUYIN_LOOP_MODE ||
        !Number.isInteger(loop.tokenBudget) || loop.tokenBudget < SCHEDULE_LOOP_MIN_TOKENS || loop.tokenBudget > SCHEDULE_LOOP_MAX_TOKENS)) {
      throw new AppError('schedule_loop_invalid', '循环任务须由所属抖音计划派发。', 400);
    }
    const create = async (client: PoolClient) => {
      const next = await client.query<TaskRow>(`INSERT INTO cloud_tasks
        (id, org_id, actor_id, idempotency_key, title, goal, mode, status, profile_id, egress_line_id, external_model_delegated, miaoxiang_batch)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $9, $10, $11::jsonb)
        ON CONFLICT (org_id, actor_id, idempotency_key) DO NOTHING RETURNING *`,
      [randomUUID(), principal.orgId, principal.actorId, input.idempotencyKey, input.title, input.goal, input.mode,
        input.profileId ?? null, input.egressLineId ?? null, delegatedModel, input.miaoxiangBatch ? JSON.stringify(input.miaoxiangBatch) : null]);
      const created = next.rows[0];
      if (created) {
        if (input.taskModeId !== undefined && (input.mode !== 'agent' || !input.taskModeId || !getTaskMode(input.taskModeId))) {
          throw new AppError('task_mode_invalid', '任务模式无效或当前任务类型不支持模式选择。', 400);
        }
        await event(client, created.id, 'task.created', { status: created.status, mode: created.mode });
        if (input.mode === 'agent') await addJob(client, created.id, { kind: 'agent', requestId: 'internal:agent', payload: {
          ...(input.projectIds?.length ? { projectIds: input.projectIds } : {}),
          ...(input.memoryGroupIds?.length ? { memoryGroupIds: input.memoryGroupIds } : {}),
          ...(input.modelId ? { modelId: input.modelId, modelRevision: input.modelRevision } : {}),
          ...(input.taskModeId ? { taskModeId: input.taskModeId } : {}),
          ...(loop ? { scheduleLoop: loop } : {}),
        } });
        return { task: taskView(created), created: true };
      }
      const replay = await replayTask(client, principal, input, delegatedModel);
      if (!replay) throw NOT_FOUND();
      return replay;
    };
    return scheduleTransaction ? create(scheduleTransaction) : transact(this.pool, create);
  }

  async createContinuationTask(principal: Principal, sourceTaskId: string, input: { goal: string; idempotencyKey: string }) {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '只有工作区管理员可以继续智能任务。', 403);
    if (!UUID.test(sourceTaskId) || typeof input?.goal !== 'string' || !input.goal.trim() || input.goal.length > 16_000 ||
        input.goal.includes('\u0000') || typeof input.idempotencyKey !== 'string' ||
        input.idempotencyKey.trim().length < 1 || input.idempotencyKey.trim().length > 128 ||
        !/^[\x21-\x7e]+$/.test(input.idempotencyKey.trim()) ||
        /^(?:internal:|schedule-run:|collection-source:|publishing-run:)/.test(input.idempotencyKey.trim())) {
      throw new AppError('invalid_args', '请提供有效的续接要求和请求编号。', 400);
    }
    const goal = input.goal.trim();
    const idempotencyKey = input.idempotencyKey.trim();
    return transact(this.pool, async client => {
      const source = await authorizedTask(client, principal, sourceTaskId, true);
      const replayTask = (row: TaskRow) => {
        if (row.continuation_of !== sourceTaskId || row.goal !== goal || row.mode !== 'agent' || row.purpose) {
          throw new AppError('idempotency_conflict', '同一请求编号已用于其他任务或续接要求。', 409);
        }
        return { task: taskView(row), created: false };
      };
      const replay = await client.query<TaskRow>(`${view} WHERE t.org_id=$1 AND t.actor_id=$2 AND t.idempotency_key=$3`,
        [source.org_id, source.actor_id, idempotencyKey]);
      if (replay.rows[0]) return replayTask(replay.rows[0]);
      if (source.mode !== 'agent' || source.purpose || !['done', 'failed', 'cancelled'].includes(source.status)) {
        throw new AppError('task_continuation_unavailable', '仅可继续已结束的普通智能任务。', 409);
      }
      const openJobs = await client.query(`SELECT 1 FROM cloud_jobs WHERE task_id=$1 AND status IN ('queued','running') LIMIT 1`, [sourceTaskId]);
      if (openJobs.rowCount) throw new AppError('task_continuation_pending', '原任务仍有执行或浏览器收尾操作。', 409);
      const deliveries = await client.query(`SELECT 1 FROM cloud_task_tool_deliveries
        WHERE task_id=$1 AND status IN ('begun','uncertain') LIMIT 1`, [sourceTaskId]);
      if (deliveries.rowCount) throw new AppError('task_verification_required', '原任务仍有未确认的浏览器操作，核对后才能继续。', 409);
      const browser = await client.query<Pick<BrowserRow, 'status' | 'slot' | 'session_id' | 'create_dispatched'>>(
        'SELECT status,slot,session_id,create_dispatched FROM cloud_browser_runs WHERE task_id=$1', [sourceTaskId]);
      if (!browserFullyClosed(browser.rows[0])) {
        throw new AppError('task_browser_release_pending', '请先确认原云浏览器会话已释放。', 409);
      }
      const sourceJob = await client.query<JobRow>(`SELECT * FROM cloud_jobs
        WHERE task_id=$1 AND kind='agent' AND request_id='internal:agent' ORDER BY seq DESC LIMIT 1`, [sourceTaskId]);
      const agent = sourceJob.rows[0];
      if (!agent || !['done', 'failed'].includes(agent.status) ||
          !agent.payload || typeof agent.payload !== 'object' || Array.isArray(agent.payload) || agent.payload.scheduleLoop !== undefined) {
        throw new AppError('task_continuation_unavailable', '原任务不支持安全续接。', 409);
      }
      const saved = agent.payload;
      const modelId = saved.modelId, modelRevision = saved.modelRevision;
      if ((modelId === undefined) !== (modelRevision === undefined) ||
          modelId !== undefined && (typeof modelId !== 'string' || !UUID.test(modelId) ||
            !Number.isInteger(modelRevision) || Number(modelRevision) < 1)) {
        throw new AppError('task_continuation_unavailable', '原任务的模型绑定无法续接。', 409);
      }
      const references = {
        ...(Array.isArray(saved.projectIds) && saved.projectIds.every(value => typeof value === 'string') ? { projectIds: saved.projectIds } : {}),
        ...(Array.isArray(saved.memoryGroupIds) && saved.memoryGroupIds.every(value => typeof value === 'string') ? { memoryGroupIds: saved.memoryGroupIds } : {}),
        ...(typeof modelId === 'string' && typeof modelRevision === 'number' ? { modelId, modelRevision } : {}),
        ...(typeof saved.taskModeId === 'string' ? { taskModeId: saved.taskModeId } : {}),
      };
      const inserted = await client.query<TaskRow>(`INSERT INTO cloud_tasks
        (id,org_id,actor_id,idempotency_key,title,goal,mode,status,profile_id,egress_line_id,continuation_of)
        VALUES($1,$2,$3,$4,$5,$6,'agent','queued',$7,$8,$9)
        ON CONFLICT (org_id,actor_id,idempotency_key) DO NOTHING RETURNING *`,
      [randomUUID(), source.org_id, source.actor_id, idempotencyKey, source.title, goal,
        source.profile_id, source.egress_line_id, sourceTaskId]);
      const child = inserted.rows[0];
      if (!child) {
        const conflict = await client.query<TaskRow>(`${view} WHERE t.org_id=$1 AND t.actor_id=$2 AND t.idempotency_key=$3`,
          [source.org_id, source.actor_id, idempotencyKey]);
        if (conflict.rows[0]) return replayTask(conflict.rows[0]);
        throw new AppError('idempotency_conflict', '同一请求编号已用于其他任务。', 409);
      }
      await event(client, child.id, 'task.created', { status: child.status, mode: child.mode, continuationOf: sourceTaskId });
      await addJob(client, child.id, { kind: 'agent', requestId: 'internal:agent', payload: { ...references, continuationOf: sourceTaskId } });
      await event(client, child.id, 'task.continuation.created', { continuationOf: sourceTaskId });
      await event(client, sourceTaskId, 'task.continuation.created', { taskId: child.id });
      return { task: taskView(child), created: true };
    });
  }

  async resumeExternalTask(principal: Principal, rootTaskId: string, input: ExternalResumeInput): Promise<{ task: Task; created: boolean }> {
    const { expectedAttempt, requestId, reviewedPreviousOutcome = false } = input;
    return transact(this.pool, async client => {
      const root = await authorizedExternalRoot(client, principal, rootTaskId, true);
      if (!root || root.actor_id !== principal.actorId) throw NOT_FOUND();
      if (!ordinaryExternalTask(root)) {
        throw new AppError('task_resume_unavailable', '仅可续跑属于当前接入身份的普通外部任务。', 409);
      }

      const { rows: [replay] } = await client.query<ExternalAttemptRow>(`SELECT task_id,attempt,reviewed_previous_outcome
        FROM cloud_external_task_attempts WHERE root_task_id=$1 AND request_id=$2`, [root.id, requestId]);
      if (replay) {
        if (replay.attempt !== expectedAttempt + 1 || replay.reviewed_previous_outcome !== reviewedPreviousOutcome) {
          throw new AppError('idempotency_conflict', '该请求编号已用于其他轮次或核对确认。', 409);
        }
        const { rows: [row] } = await client.query<TaskRow>(`${view} WHERE t.id=$1`, [replay.task_id]);
        return { task: externalTaskView(root, taskView(row), replay.attempt), created: false };
      }

      const current = await latestExternalAttempt(client, root);
      if (current.attempt !== expectedAttempt) throw taskAttemptChanged();
      if (current.attempt >= 100) throw new AppError('attempt_limit', '原任务的执行轮次已达上限。', 409);
      const previous = current.task_id === root.id ? root : await authorizedTask(client, principal, current.task_id, true);
      if (previous.status === 'done') {
        throw new AppError('task_resume_unavailable', '已完成的外部任务可以查询原结果。', 409);
      }
      const pending = await client.query(`SELECT 1 FROM cloud_jobs
        WHERE task_id=$1 AND status IN ('queued','running') LIMIT 1`, [previous.id]);
      if (ACTIVE.has(previous.status) || pending.rowCount) {
        throw new AppError('task_resume_pending', '原轮次仍在执行或收尾，请查询原回执。', 409);
      }
      const { rows: [originalBrowser] } = await client.query<BrowserRow>(
        'SELECT * FROM cloud_browser_runs WHERE task_id=$1', [previous.id]);
      if (!browserFullyClosed(originalBrowser)) {
        throw new AppError('task_browser_release_pending', '请先确认原云浏览器会话已释放。', 409);
      }
      if (!reviewedPreviousOutcome) {
        // Existing external jobs may have reached the page before losing their receipt.
        const affected = await client.query(`SELECT 1 FROM cloud_jobs WHERE task_id=$1 AND kind='tool'
          AND coalesce(payload->>'name','') <> ALL($2::text[]) LIMIT 1`,
        [previous.id, [BROWSER_START_JOB, ...observationalExternalBrowserTools]]);
        if (previous.status === 'unknown' || affected.rowCount) {
          throw new AppError('task_verification_required', '请先核对原轮次结果并明确确认，再开始续跑。', 409);
        }
      }

      const childId = randomUUID();
      const nextAttempt = current.attempt + 1;
      const { rows: [child] } = await client.query<TaskRow>(`INSERT INTO cloud_tasks
        (id,org_id,actor_id,idempotency_key,title,goal,mode,status,profile_id,egress_line_id)
        VALUES ($1,$2,$3,$4,$5,$6,'external','queued',$7,$8) RETURNING *`,
      [childId, root.org_id, root.actor_id, `internal:external-attempt:${childId}`, root.title, root.goal, root.profile_id, root.egress_line_id]);
      await client.query(`INSERT INTO cloud_external_task_attempts (root_task_id,task_id,attempt,request_id,reviewed_previous_outcome)
        VALUES ($1,$2,$3,$4,$5)`, [root.id, childId, nextAttempt, requestId, reviewedPreviousOutcome]);
      await event(client, childId, 'task.resumed', { status: 'queued', mode: 'external', reviewedPreviousOutcome });
      return { task: externalTaskView(root, taskView(child), nextAttempt), created: true };
    });
  }

  async verifyExternalWrite(principal: Principal, rootTaskId: string, input: ExternalWriteReviewInput): Promise<ExternalWriteReviewReceipt> {
    const { jobId, readJobId, outcome, expectedAttempt } = input;
    if (typeof jobId !== 'string' || !UUID.test(jobId) || typeof readJobId !== 'string' || !UUID.test(readJobId) ||
        !externalWriteReviewOutcomes.includes(outcome) ||
        expectedAttempt !== undefined && (!Number.isInteger(expectedAttempt) || expectedAttempt < 1 || expectedAttempt > 100)) {
      throw new AppError('invalid_args', '请提供有效的原写回执、只读回执和核对结果。', 400);
    }
    return transact(this.pool, async client => {
      const root = await authorizedExternalRoot(client, principal, rootTaskId, true);
      if (!root || root.actor_id !== principal.actorId) throw NOT_FOUND();
      if (!ordinaryExternalTask(root)) throw externalWriteReviewUnavailable();
      const current = await latestExternalAttempt(client, root);
      if ((expectedAttempt !== undefined || current.attempt > 1) && expectedAttempt !== current.attempt) throw taskAttemptChanged();
      const task = current.task_id === root.id ? root : await authorizedTask(client, principal, current.task_id, true);
      if (task.actor_id !== principal.actorId) throw NOT_FOUND();

      const { rows: [saved] } = await client.query<ExternalWriteReviewRow>(`SELECT job_id,read_job_id,outcome,verified_at
        FROM cloud_external_write_reviews WHERE task_id=$1 AND job_id=$2`, [task.id, jobId]);
      if (saved) {
        if (saved.read_job_id !== readJobId.toLowerCase() || saved.outcome !== outcome) {
          throw new AppError('idempotency_conflict', '原写操作已有不同的核对记录。', 409);
        }
        return externalWriteReviewReceipt(saved, true);
      }
      if (!ACTIVE.has(task.status)) throw new AppError('task_closed', '任务已经结束。', 409);
      const closing = await client.query(`SELECT 1 FROM cloud_jobs WHERE task_id=$1 AND kind='close' AND status IN ('queued','running') LIMIT 1`, [task.id]);
      if (closing.rowCount) throw new AppError('task_closing', '任务正在收尾。', 409);
      const evidence = await client.query(`SELECT 1 FROM cloud_jobs j JOIN cloud_jobs r ON r.task_id=j.task_id AND r.seq>j.seq
        WHERE j.task_id=$1 AND j.id=$2 AND r.id=$3 AND ${unconfirmedExternalWriteSql(4, 5)}
          AND r.kind='tool' AND r.status='done' AND r.payload->>'name' IN ('read_page','query_elements')
          AND r.result->'ok'='true'::jsonb`, [task.id, jobId, readJobId, ...externalWriteReviewArgs]);
      if (!evidence.rowCount) throw new AppError('external_write_review_evidence_invalid', '请使用同一轮次在原写操作之后成功完成的只读核对回执。', 409);
      const { rows: [verified] } = await client.query<ExternalWriteReviewRow>(`INSERT INTO cloud_external_write_reviews
        (task_id,job_id,read_job_id,outcome) VALUES ($1,$2,$3,$4) RETURNING job_id,read_job_id,outcome,verified_at`,
      [task.id, jobId, readJobId, outcome]);
      await event(client, task.id, 'external.write.verified', { jobId: verified.job_id, readJobId: verified.read_job_id, outcome });
      return externalWriteReviewReceipt(verified, false);
    });
  }

  async getExternalTask(principal: Principal, rootTaskId: string): Promise<Task | null> {
    const root = await authorizedExternalRoot(this.pool, principal, rootTaskId);
    if (!root) return null;
    const current = await latestExternalAttempt(this.pool, root);
    const task = await this.getTask(principal, current.task_id);
    return task ? externalTaskView(root, task, current.attempt) : null;
  }

  async externalTaskRunId(principal: Principal, rootTaskId: string, attempt = 1): Promise<string | null> {
    const root = await authorizedExternalRoot(this.pool, principal, rootTaskId);
    if (!root) return null;
    if (attempt === 1) return root.id;
    const { rows: [run] } = await this.pool.query<{ task_id: string }>(
      'SELECT task_id FROM cloud_external_task_attempts WHERE root_task_id=$1 AND attempt=$2', [root.id, attempt]);
    return run?.task_id ?? null;
  }

  async getExternalJob(principal: Principal, rootTaskId: string, jobId: string): Promise<Job | null> {
    if (!UUID.test(jobId)) return null;
    const root = await authorizedExternalRoot(this.pool, principal, rootTaskId);
    if (!root) return null;
    const { rows: [row] } = await this.pool.query<JobRow & { attempt: number }>(`SELECT j.*,coalesce(a.attempt,1) AS attempt
      FROM cloud_jobs j LEFT JOIN cloud_external_task_attempts a ON a.task_id=j.task_id
      WHERE (j.task_id=$1 OR a.root_task_id=$1) AND j.id=$2`, [root.id, jobId]);
    return row ? { ...jobView(row), ...(ordinaryExternalTask(root) ? { attempt: row.attempt } : {}) } : null;
  }

  replayTask(principal: Principal, input: TaskInput) {
    return replayTask(this.pool, principal, input);
  }

  async listTasks(principal: Principal): Promise<Task[]> {
    const { rows } = await this.pool.query<LatestTaskRow>(`WITH page AS (
      SELECT ${latestTaskColumns} FROM cloud_tasks t ${latestTaskJoin}
      WHERE ${orgAccess} AND ${rootTask}
      ORDER BY active.updated_at DESC,t.id LIMIT 100
    )
    SELECT ${taskColumns} FROM page t ${browserJoin} ${browserWaitJoin}
    ORDER BY t.updated_at DESC,t.root_id`, principalArgs(principal));
    return rows.map(row => principal.role === 'admin' ? latestWorkbenchTaskView(row)
      : externalTaskView({ ...row, id: row.root_id, created_at: row.root_created_at }, taskView(row), row.attempt ?? 1));
  }

  async listTaskPage(principal: Principal, { query, status = 'all', limit = TASK_LIST_DEFAULT_LIMIT, before }: TaskListOptions = {}):
    Promise<TaskListPage> {
    const size = reportLimit(limit, TASK_LIST_MAX_LIMIT);
    const [time, id] = historyCursor(before);
    const term = query?.trim() || null;
    const exactId = term && UUID.test(term) ? term : null;
    const { rows } = await this.pool.query<LatestTaskRow & { cursor_time: string }>(`WITH page AS (
      SELECT ${latestTaskColumns} FROM cloud_tasks t ${latestTaskJoin}
      WHERE ${orgAccess} AND ${rootTask}
      AND CASE $4::text WHEN 'active' THEN active.status IN ('queued','running')
        WHEN 'finished' THEN active.status NOT IN ('queued','running') ELSE $4='all' END
      AND CASE WHEN $6::uuid IS NOT NULL THEN t.id=$6 OR EXISTS (
        SELECT 1 FROM cloud_external_task_attempts a WHERE a.task_id=$6 AND a.root_task_id=t.id
      ) WHEN $5::text IS NOT NULL THEN strpos(lower(t.title),lower($5))>0 ELSE true END
      AND ($7::timestamptz IS NULL OR (t.created_at,t.id)<($7::timestamptz,$8::uuid))
      ORDER BY t.created_at DESC,t.id DESC LIMIT $9
    )
    SELECT ${taskColumns},${taskCursorTime} FROM page t ${browserJoin} ${browserWaitJoin}
    ORDER BY t.root_created_at DESC,t.root_id DESC`,
    [...principalArgs(principal), status, term, exactId, time, id, size + 1]);
    const page = rows.slice(0, size);
    const last = page.at(-1);
    const nextCursor = rows.length > size && last ? `v1.${Buffer.from(`${last.cursor_time}|${last.root_id}`).toString('base64url')}` : undefined;
    return { tasks: page.map(row => principal.role === 'admin' ? latestWorkbenchTaskView(row) : row.attempt === null ? taskView(row)
      : externalTaskView({ ...row, id: row.root_id, created_at: row.root_created_at }, taskView(row), row.attempt)),
      ...(nextCursor ? { nextCursor } : {}) };
  }

  async listBrowserRuns(principal: Principal, { scope = 'current', cursor, query, status }: BrowserRunListOptions = {}):
    Promise<BrowserRunPage> {
    if (scope !== 'history' && cursor !== undefined) throw invalidReportingArgs();
    const term = query?.trim() || null;
    const exactId = term && UUID.test(term) ? term : null;
    const filterArgs = [...principalArgs(principal), status ?? null, term, exactId];
    if (scope === 'review') {
      if (principal.role !== 'admin') throw new AppError('permission_denied', '启动回执核对仅向工作区管理员开放。', 403);
      const { rows } = await this.pool.query<BrowserStartReviewRow>(`SELECT ${runColumns},
        b.created_at AS reserved_at,b.create_checks,uncertain.created_at AS last_unconfirmed_at,closing.status AS close_status,
        dispatched.created_at AS last_dispatch_recorded_at,replied.request_id AS provider_request_id,
        replied.created_at AS provider_request_received_at,replied.http_status AS provider_http_status
        ${runSource}
        LEFT JOIN LATERAL (
          SELECT e.created_at FROM cloud_task_events e WHERE e.task_id=t.id AND e.type='browser.create_unconfirmed'
          ORDER BY e.id DESC LIMIT 1
        ) uncertain ON true
        LEFT JOIN LATERAL (
          SELECT e.created_at FROM cloud_task_events e WHERE e.task_id=t.id AND e.type='browser.create_dispatched'
          ORDER BY e.id DESC LIMIT 1
        ) dispatched ON true
        LEFT JOIN LATERAL (
          SELECT e.created_at,e.data->>'providerRequestId' AS request_id,
            CASE WHEN jsonb_typeof(e.data->'providerHttpStatus')='number' AND (e.data->>'providerHttpStatus') ~ '^[2-5][0-9]{2}$'
              THEN (e.data->>'providerHttpStatus')::integer END AS http_status
          FROM cloud_task_events e
          WHERE e.task_id=t.id AND e.type='browser.create_unconfirmed'
            AND jsonb_typeof(e.data->'providerRequestId')='string' AND (e.data->>'providerRequestId') ~* $7
            AND position(lower(b.create_key::text) IN lower(e.data->>'providerRequestId'))=0
          ORDER BY e.id DESC LIMIT 1
        ) replied ON true
        LEFT JOIN LATERAL (
          SELECT j.status FROM cloud_jobs j WHERE j.task_id=t.id AND j.kind='close' AND j.status IN ('queued','running')
          ORDER BY ${jobPriority},j.seq LIMIT 1
        ) closing ON true
        WHERE ${orgAccess} AND b.slot IS NOT NULL AND b.session_id IS NULL AND b.create_dispatched
          AND (b.status='release_pending' OR uncertain.created_at IS NOT NULL) ${runFilters}
        ORDER BY b.created_at,b.task_id`, [...filterArgs, browserProviderRequestIdPattern.source]);
      return { runs: rows.map(row => ({
        ...browserRunListItem(row),
        review: {
          reservedAt: iso(row.reserved_at), createChecks: row.create_checks, maxSeconds: row.browser.max_seconds,
          ...(row.last_dispatch_recorded_at ? { lastDispatchRecordedAt: iso(row.last_dispatch_recorded_at) } : {}),
          ...(row.last_unconfirmed_at ? { lastUnconfirmedAt: iso(row.last_unconfirmed_at) } : {}),
          ...(row.provider_request_id && row.provider_request_received_at ? { providerRequest: {
            id: row.provider_request_id, receivedAt: iso(row.provider_request_received_at),
            ...(row.provider_http_status === null ? {} : { httpStatus: row.provider_http_status }),
          } } : {}),
          ...(row.close_status ? { closeStatus: row.close_status } : {}),
        },
      })) };
    }
    if (scope === 'current') {
      const { rows } = await this.pool.query<BrowserRunListRow>(`SELECT ${runColumns} ${runSource}
        WHERE ${orgAccess} AND b.slot IS NOT NULL ${runFilters}
        ORDER BY b.created_at DESC,b.task_id DESC`, filterArgs);
      return { runs: rows.map(browserRunListItem) };
    }

    // The browser record's creation time stays fixed when release or billing
    // updates the task. Preserve PostgreSQL's microseconds in the cursor.
    const [time, id] = historyCursor(cursor);
    const size = 50;
    const { rows } = await this.pool.query<BrowserRunListRow & { cursor_time: string }>(`SELECT ${runColumns},
      to_char(b.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
      ${runSource}
      WHERE ${orgAccess} AND b.slot IS NULL AND b.status IN ('released','failed') ${runFilters}
      AND ($7::timestamptz IS NULL OR (b.created_at,b.task_id)<($7::timestamptz,$8::uuid))
      ORDER BY b.created_at DESC,b.task_id DESC LIMIT $9`, [...filterArgs, time, id, size + 1]);
    const page = rows.slice(0, size);
    const last = page.at(-1);
    const nextCursor = rows.length > size && last ? `v1.${Buffer.from(`${last.cursor_time}|${last.id}`).toString('base64url')}` : undefined;
    return { runs: page.map(browserRunListItem), ...(nextCursor ? { nextCursor } : {}) };
  }

  async listExternalTasks(principal: Principal, { limit, status, before, mode = 'external' }: {
    limit?: number; status?: TaskStatus | 'all'; before?: string; mode?: TaskInput['mode'] | 'all';
  } = {}) {
    const size = reportLimit(limit, 100);
    if (status && status !== 'all' && !externalStatuses.has(status)) throw invalidReportingArgs();
    const [time, id] = historyCursor(before);
    const { rows } = await this.pool.query<LatestTaskRow & { cursor_time: string }>(`
      WITH page AS (
        SELECT ${latestTaskColumns} FROM cloud_tasks t ${latestTaskJoin}
        WHERE ${externalTaskAccess} AND ${rootTask} AND ($3::text IS NULL OR active.status=$3) AND ($7::text IS NULL OR t.mode=$7)
        AND ($4::timestamptz IS NULL OR (t.created_at,t.id)<($4::timestamptz,$5::uuid))
        ORDER BY t.created_at DESC,t.id DESC LIMIT $6
      )
      SELECT ${taskColumns},${taskCursorTime}
      FROM page t ${browserJoin} ${browserWaitJoin} ORDER BY t.root_created_at DESC,t.root_id DESC`,
    [principal.orgId, principal.actorId, status === 'all' ? null : status ?? null, time, id, size + 1, mode === 'all' ? null : mode]);
    const page = rows.slice(0, size);
    const last = page.at(-1);
    const nextCursor = rows.length > size && last ? `v1.${Buffer.from(`${last.cursor_time}|${last.root_id}`).toString('base64url')}` : undefined;
    return { tasks: page.map(row => externalTaskView({ ...row, id: row.root_id, created_at: row.root_created_at }, taskView(row), row.attempt ?? 1)),
      ...(nextCursor ? { nextCursor } : {}) };
  }

  async listConnectionTasks(principal: Principal, actorId: string, {
    limit = CONNECTION_TASK_PAGE_SIZE, status = 'all', before,
  }: ConnectionTaskListOptions = {}): Promise<ConnectionTaskPage> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '请使用工作台管理员身份查看接入任务。', 403);
    const size = reportLimit(limit, CONNECTION_TASK_MAX_LIMIT);
    if (status !== 'all' && !externalStatuses.has(status)) throw invalidReportingArgs();
    const [time, id] = historyCursor(before);
    const { rows } = await this.pool.query<Pick<LatestTaskRow, 'id' | 'title' | 'mode' | 'status' | 'root_id' | 'root_created_at' | 'attempt' | 'browser'> & {
      cursor_time: string;
    }>(`WITH page AS (
      SELECT ${latestTaskColumns} FROM cloud_tasks t ${latestTaskJoin}
      WHERE t.org_id=$1 AND t.actor_id=$2 AND t.purpose IS NULL AND ${rootTask} AND ($3::text IS NULL OR active.status=$3)
      AND ($4::timestamptz IS NULL OR (t.created_at,t.id)<($4::timestamptz,$5::uuid))
      ORDER BY t.created_at DESC,t.id DESC LIMIT $6
    )
    SELECT t.id,t.title,t.mode,t.status,t.root_id,t.root_created_at,t.attempt,to_jsonb(b) AS browser,${taskCursorTime}
    FROM page t ${browserJoin} ORDER BY t.root_created_at DESC,t.root_id DESC`,
    [principal.orgId, actorId, status === 'all' ? null : status, time, id, size + 1]);
    const page = rows.slice(0, size);
    const last = page.at(-1);
    const nextCursor = rows.length > size && last ? `v1.${Buffer.from(`${last.cursor_time}|${last.root_id}`).toString('base64url')}` : undefined;
    return {
      tasks: page.map(row => ({ id: row.id, title: row.title, mode: row.mode, status: row.status,
        createdAt: iso(row.root_created_at), ...(row.browser ? { browser: browserSummary(row.browser) } : {}),
        ...(row.attempt === null ? {} : { attempt: row.attempt, externalRootId: row.root_id }) })),
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  async externalAttemptHistory(principal: Principal, taskId: string): Promise<ExternalAttemptHistory> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '请使用工作台管理员身份查看执行轮次。', 403);
    if (!UUID.test(taskId)) throw NOT_FOUND();
    const { rows } = await this.pool.query<Pick<TaskRow, 'id' | 'status' | 'created_at' | 'updated_at' | 'browser'> & {
      root_id: string; attempt: number; ordinary_external: boolean;
    }>(`WITH root AS (
      SELECT original.id,original.org_id,original.actor_id,
        original.mode='external' AND original.purpose IS NULL AND original.miaoxiang_batch IS NULL AS ordinary_external
      FROM cloud_tasks selected LEFT JOIN cloud_external_task_attempts a ON a.task_id=selected.id
      JOIN cloud_tasks original ON original.id=coalesce(a.root_task_id,selected.id)
        AND original.org_id=selected.org_id AND original.actor_id=selected.actor_id
      WHERE selected.org_id=$1 AND selected.id=$2
    ), family AS (
      SELECT root.id AS task_id,1 AS attempt FROM root
      UNION ALL SELECT a.task_id,a.attempt FROM root JOIN cloud_external_task_attempts a ON a.root_task_id=root.id
      WHERE root.ordinary_external
    )
    SELECT t.id,t.status,t.created_at,t.updated_at,to_jsonb(b) AS browser,root.id AS root_id,family.attempt,root.ordinary_external
    FROM root CROSS JOIN family
    JOIN cloud_tasks t ON t.id=family.task_id
    ${browserJoin}
    WHERE t.org_id=root.org_id AND t.actor_id=root.actor_id
    ORDER BY family.attempt DESC`, [principal.orgId, taskId]);
    const current = rows[0];
    if (!current) throw NOT_FOUND();
    return {
      rootId: current.root_id,
      currentTaskId: current.id,
      attempts: current.ordinary_external ? rows.map(row => ({
        taskId: row.id, attempt: row.attempt, status: row.status, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
        ...(row.browser ? { browser: browserSummary(row.browser) } : {}),
      })) : [],
    };
  }

  async listExternalEvents(principal: Principal, taskId: string, { after = '0', limit }: { after?: string; limit?: number } = {}) {
    const size = reportLimit(limit, 200);
    if (!/^\d{1,19}$/.test(after) || BigInt(after) > 9223372036854775807n) throw invalidReportingArgs();
    if (!UUID.test(taskId)) throw NOT_FOUND();
    return transact(this.pool, async client => {
      const task = await client.query(`SELECT 1 FROM cloud_tasks t WHERE ${externalTaskAccess} AND t.id=$3
        AND NOT EXISTS (SELECT 1 FROM cloud_external_task_attempts a WHERE a.task_id=t.id)`, [principal.orgId, principal.actorId, taskId]);
      if (!task.rowCount) throw NOT_FOUND();
      const { rows } = await client.query<EventRow>(`WITH attempts AS (
        SELECT task_id,attempt FROM cloud_external_task_attempts WHERE root_task_id=$1
      ), family AS (
        SELECT task_id,attempt FROM attempts
        UNION ALL SELECT $1::uuid,CASE WHEN EXISTS (SELECT 1 FROM attempts) THEN 1 END
      )
      SELECT e.id::text AS id,e.type,e.data,e.created_at,f.attempt FROM family f JOIN cloud_task_events e ON e.task_id=f.task_id
        WHERE e.id>$2::bigint AND e.type=ANY($3::text[]) ORDER BY e.id LIMIT $4`, [taskId, after, externalEvents, size]);
      return { events: rows.map(externalEvent), nextAfter: rows.at(-1)?.id ?? after };
    });
  }

  async getTask(principal: Principal, id: string): Promise<Task | null> {
    if (!UUID.test(id)) return null;
    const { rows: [row] } = await this.pool.query<TaskRow & {
      execution_phase: ExecutionControl['phase'] | null;
      execution_revision: number | null;
      execution_reason: ExecutionControl['reason'] | null;
      execution_updated_at: Timestamp | null;
      external_report: ExternalTaskReport | null;
      external_write_review_job_id: string | null;
      external_write_review_name: string | null;
      physical_attempt: number | null;
      external_root_id: string | null;
    }>(`SELECT ${taskColumns},e.phase AS execution_phase,e.revision AS execution_revision,e.reason AS execution_reason,
      e.updated_at AS execution_updated_at,reported.external_report,a.attempt AS physical_attempt,a.root_task_id AS external_root_id,
      unconfirmed."jobId" AS external_write_review_job_id,unconfirmed.name AS external_write_review_name ${taskWithBrowserWait}
      LEFT JOIN cloud_external_task_attempts a ON a.task_id=t.id
      LEFT JOIN cloud_task_execution e ON e.task_id=t.id AND t.external_model_delegated AND t.status IN ('queued','running')
      LEFT JOIN LATERAL (
        SELECT j.result->'externalReport' AS external_report FROM cloud_jobs j
        WHERE t.mode='external' AND t.purpose IS NULL AND t.miaoxiang_batch IS NULL
          AND t.status NOT IN ('queued','running')
          AND j.task_id=t.id AND j.kind='close' AND j.status='done' AND j.result ? 'externalReport'
        ORDER BY j.seq DESC LIMIT 1
      ) reported ON true
      LEFT JOIN LATERAL (
        ${unresolvedExternalWritesSql('t.id', 5, 6)} AND t.mode='external' AND t.purpose IS NULL AND t.miaoxiang_batch IS NULL
        ORDER BY j.seq LIMIT 1
      ) unconfirmed ON true
      WHERE ${orgAccess} AND t.id = $4`, [...principalArgs(principal), id, ...externalWriteReviewArgs]);
    if (!row) return null;
    const task = taskView(row);
    if (row.external_report) task.externalReport = row.external_report;
    if (row.external_write_review_job_id && row.external_write_review_name) {
      task.externalWriteReview = { jobId: row.external_write_review_job_id, name: row.external_write_review_name };
    }
    if (principal.role === 'admin' && row.physical_attempt !== null && row.external_root_id) {
      task.attempt = row.physical_attempt;
      task.externalRootId = row.external_root_id;
    }
    if (row.execution_phase && row.execution_revision !== null && row.execution_updated_at) {
      task.execution = { phase: row.execution_phase, revision: row.execution_revision, updatedAt: iso(row.execution_updated_at),
        ...(row.execution_reason ? { reason: row.execution_reason } : {}) };
    }
    return task;
  }

  getMiaoxiangBatch(principal: Principal, taskId: string) {
    if (!UUID.test(taskId)) throw NOT_FOUND();
    return transact(this.pool, async client => {
      const { rows: [row] } = await client.query<TaskRow>(`${view} WHERE ${orgAccess} AND t.id=$4 FOR SHARE OF t`,
        [...principalArgs(principal), taskId]);
      if (!row) throw NOT_FOUND();
      if (!row.miaoxiang_batch) throw new AppError('miaoxiang_batch_not_found', '该任务没有妙响批次。', 404);
      return { task: taskView(row), items: await readMiaoxiangBatchItems(client, taskId, row.miaoxiang_batch) };
    });
  }

  miaoxiangBatchTab(job: ClaimedJob) {
    return transact(this.pool, async client => {
      await ownedLease(client, job);
      return readMiaoxiangBatchTab(client, job.taskId);
    });
  }

  async listEvents(principal: Principal, id: string, after = '0'): Promise<TaskEvent[]> {
    if (!/^\d{1,19}$/.test(after) || BigInt(after) > 9223372036854775807n) {
      throw new AppError('invalid_args', '事件游标无效', 400);
    }
    return transact(this.pool, async client => {
      await authorizedTask(client, principal, id);
      const result = await client.query<EventRow>(`SELECT id::text AS id, type, created_at,
        CASE WHEN type='browser.create_unconfirmed' AND jsonb_typeof(data)='object'
          THEN data-'providerRequestId'-'providerHttpStatus' ELSE data END AS data
        FROM cloud_task_events
        WHERE task_id=$1 AND id>$2::bigint AND type<>'browser.create_dispatched' ORDER BY cloud_task_events.id LIMIT 200`, [id, after]);
      return result.rows.map(row => ({ id: row.id, type: row.type, data: row.data, createdAt: iso(row.created_at) }));
    });
  }

  async capacity(): Promise<{ limit: number; used: number }> {
    const result = await this.pool.query<{ used: number }>('SELECT count(*)::integer AS used FROM cloud_browser_runs WHERE slot IS NOT NULL');
    return { limit: BROWSER_DEPLOYMENT_LIMIT, used: result.rows[0].used };
  }

  async workspaceBrowserCapacity(orgId: string): Promise<WorkspaceBrowserCapacity> {
    return readWorkspaceBrowserCapacity(this.pool, orgId);
  }

  async setWorkspaceBrowserLimit(principal: Principal, expectedRevision: number, limit: number): Promise<WorkspaceBrowserCapacity> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '仅管理员可调整工作区浏览器配额。', 403);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
        !Number.isInteger(limit) || limit < 1 || limit > BROWSER_DEPLOYMENT_LIMIT) {
      throw new AppError('invalid_args', '工作区浏览器配额或版本无效。', 400);
    }
    return transact(this.pool, async client => {
      await lockBrowserCapacity(client);
      const { rows: [current] } = await client.query<WorkspaceCapacityRow>(`SELECT browser_limit,revision,updated_at
        FROM cloud_workspace_browser_capacity WHERE org_id=$1`, [principal.orgId]);
      const previousLimit = current?.browser_limit ?? BROWSER_DEPLOYMENT_LIMIT;
      const previousRevision = current?.revision ?? 0;
      if (expectedRevision !== previousRevision) {
        throw new AppError('workspace_capacity_revision_conflict', '工作区浏览器配额已更新，请刷新后重试。', 409);
      }
      if (limit !== previousLimit) {
        const revision = previousRevision + 1;
        await client.query(`INSERT INTO cloud_workspace_browser_capacity (org_id,browser_limit,revision)
          VALUES ($1,$2,$3) ON CONFLICT (org_id) DO UPDATE SET browser_limit=EXCLUDED.browser_limit,
          revision=EXCLUDED.revision,updated_at=clock_timestamp()`, [principal.orgId, limit, revision]);
        await client.query(`INSERT INTO cloud_operations_audit (org_id,actor_id,action,detail)
          VALUES ($1,$2,'browser.capacity.updated',$3)`, [principal.orgId, principal.actorId,
          JSON.stringify({ previousLimit, limit, previousRevision, revision })]);
      }
      return readWorkspaceBrowserCapacity(client, principal.orgId);
    });
  }

  enqueue(principal: Principal, taskId: string, spec: JobSpec): Promise<Job> {
    return this.#enqueue(principal, taskId, spec);
  }

  enqueueExternal(principal: Principal, rootTaskId: string, spec: JobSpec, expectedAttempt?: number): Promise<Job> {
    return this.#enqueue(principal, rootTaskId, spec, { expectedAttempt });
  }

  async #enqueue(principal: Principal, requestedTaskId: string, spec: JobSpec, external?: { expectedAttempt?: number }): Promise<Job> {
    if (spec.kind !== 'tool' && spec.kind !== 'close' || spec.requestId.startsWith('internal:')) {
      throw new AppError('permission_denied', '此任务操作仅限服务内部调用', 403);
    }
    return transact(this.pool, async client => {
      const root = external
        ? await authorizedExternalRoot(client, principal, requestedTaskId, true)
        : await authorizedTask(client, principal, requestedTaskId, true);
      if (!root) throw NOT_FOUND();
      const ordinary = ordinaryExternalTask(root);
      const current = external ? await latestExternalAttempt(client, root) : { task_id: root.id, attempt: 1 };
      const taskId = current.task_id;
      const task = taskId === root.id ? root : await authorizedTask(client, principal, taskId, true);
      // 手动会话同样是"外部模式 + 受控工具"，但由管理员在原任务内打开页面。
      if (spec.kind === 'tool' && (task.mode !== 'external' || (task.purpose && task.purpose !== 'manual_session') ||
          task.actor_id !== principal.actorId)) {
        throw new AppError('permission_denied', '只能操作属于当前身份的外部任务', 403);
      }
      if (spec.kind === 'close' && spec.payload.items !== undefined &&
          (task.mode !== 'external' || task.purpose || task.miaoxiang_batch || task.actor_id !== principal.actorId)) {
        throw new AppError('external_task_items_unavailable', '只有原接入身份可以逐项报告其普通外部任务。', 409);
      }
      if (principal.role !== 'admin' && task.mode === 'agent' && spec.kind === 'close' && spec.payload.status !== 'cancelled') {
        throw new AppError('model_task_result_reserved', '智能任务的结果由原模型执行确定。可请求停止任务。', 409);
      }
      // 手动会话没有业务结果，管理员可以按完成结束原会话。
      if (task.purpose && task.purpose !== 'manual_session' && spec.kind === 'close' && spec.payload.status !== 'cancelled') {
        if (task.purpose === 'knowledge_preview') {
          throw new AppError('knowledge_preview_control_reserved', '网页预览结果由原预览任务确定，管理员可请求停止。', 409);
        }
        if (task.purpose === 'knowledge_analysis') {
          throw new AppError('knowledge_analysis_control_reserved', 'AI 整理的结果由原任务确定，管理员可请求停止。', 409);
        }
        if (task.purpose === 'memory_tidy') {
          throw new AppError('memory_tidy_control_reserved', '记忆整理的结果由原任务确定，管理员可请求停止。', 409);
        }
        if (task.purpose === 'publication_writing') {
          throw new AppError('publication_writing_control_reserved', '写稿结果由原写作任务确定，管理员可请求停止。', 409);
        }
        throw new AppError('publishing_status_reserved', '受控任务的结果由原发布流程确定，管理员可请求停止。', 409);
      }
      const { rows: [previous] } = await client.query<JobRow & { same_payload: boolean; attempt: number }>(
        `WITH family AS (
          SELECT $1::uuid AS task_id,1 AS attempt
          UNION ALL SELECT task_id,attempt FROM cloud_external_task_attempts WHERE root_task_id=$1 AND $4::boolean
        )
        SELECT j.*,j.payload=$3::jsonb AS same_payload,f.attempt
        FROM family f JOIN cloud_jobs j ON j.task_id=f.task_id AND j.request_id=$2
        ORDER BY f.attempt LIMIT 1`,
      [root.id, spec.requestId, JSON.stringify(spec.payload), Boolean(external)]);
      if (previous) {
        if (previous.kind !== spec.kind || !previous.same_payload) {
          throw new AppError('idempotency_conflict', '同一请求编号已对应不同操作', 409);
        }
        return { ...jobView(previous), ...(external && ordinary ? { attempt: previous.attempt } : {}) };
      }
      if (external && (external.expectedAttempt !== undefined || current.attempt > 1) && external.expectedAttempt !== current.attempt) {
        throw taskAttemptChanged();
      }
      if (spec.kind === 'tool' && spec.payload.name === MIAOXIANG_GENERATE_TOOL) {
        if (task.miaoxiang_batch) await authorizeBatchGeneration(client, taskId, task.miaoxiang_batch, spec.payload.args);
        else {
          if ((spec.payload.args as Record<string, unknown> | undefined)?.songIndex !== undefined) {
            throw new AppError('miaoxiang_batch_input_mismatch', '歌曲序号仅用于妙响批次。', 409);
          }
          const submitted = await client.query(`SELECT 1 FROM cloud_jobs
            WHERE task_id=$1 AND kind='tool' AND payload->>'name'=$2 LIMIT 1`, [taskId, MIAOXIANG_GENERATE_TOOL]);
          if (submitted.rowCount) throw new AppError('miaoxiang_already_requested', '原任务已有一次生成请求。请查询原动作回执。', 409);
        }
      }
      if (spec.kind === 'tool' && spec.payload.name === MIAOXIANG_STATUS_TOOL) {
        const args = spec.payload.args as Record<string, unknown>;
        const verified = await client.query(`SELECT 1 FROM cloud_jobs
          WHERE task_id=$1 AND kind='tool' AND payload->>'name'=$2 AND status='done' AND result->>'ok'='true'
          AND payload->'args'->>'tabId'=$3 AND result->'data'->>'generationId'=$4 AND result->'data'->>'lyricsSha256'=$5 LIMIT 1`,
          [taskId, MIAOXIANG_GENERATE_TOOL, String(args?.tabId), args?.generationId, args?.lyricsSha256]);
        if (!verified.rowCount) throw new AppError('miaoxiang_generation_unbound', '作品核对须使用原任务的已确认生成回执。', 409);
      }
      if (!ACTIVE.has(task.status)) {
        const occupied = spec.kind === 'close' && await client.query('SELECT 1 FROM cloud_browser_runs WHERE task_id = $1 AND slot IS NOT NULL', [taskId]);
        if (!occupied || !occupied.rowCount) throw new AppError('task_closed', '任务已经结束', 409);
      }
      const closing = await client.query(`SELECT 1 FROM cloud_jobs WHERE task_id = $1 AND kind = 'close'
        AND status IN ('queued','running') LIMIT 1`, [taskId]);
      if (closing.rowCount) throw new AppError('task_closing', '任务正在收尾', 409);
      if (ordinaryExternalTask(task) && spec.kind === 'tool' && isExternalWrite(spec.payload.name)) {
        const unresolved = await unresolvedExternalWrite(client, taskId);
        if (unresolved) throw externalWriteReviewRequired(unresolved.jobId);
      }
      if (spec.kind === 'close') {
        if (task.miaoxiang_batch && spec.payload.status === 'done' &&
            (await readMiaoxiangBatchItems(client, taskId, task.miaoxiang_batch)).some(item => item.status !== 'completed')) {
          throw new AppError('miaoxiang_batch_incomplete', '请先确认批次中每首都已生成两首作品。', 409);
        }
        await assertHandoffNotPending(client, taskId);
        await assertEgressNotPending(client, taskId, { allowUnknown: true });
      }
      const job = await addJob(client, taskId, spec);
      await event(client, taskId, 'job.queued', { jobId: job.id, kind: spec.kind });
      return { ...jobView(job), ...(external && ordinary ? { attempt: current.attempt } : {}) };
    });
  }

  async getJob(principal: Principal, taskId: string, jobId: string): Promise<Job | null> {
    if (!UUID.test(taskId) || !UUID.test(jobId)) return null;
    const result = await this.pool.query<JobRow>(`SELECT j.* FROM cloud_jobs j JOIN cloud_tasks t ON t.id = j.task_id
      WHERE ${orgAccess} AND t.id = $4 AND j.id = $5`, [...principalArgs(principal), taskId, jobId]);
    return result.rows[0] ? jobView(result.rows[0]) : null;
  }

  async claimJob(workerId: string, leaseSeconds: number, connectionLimit: number,
    { checkpointEnabled = true, providerLimit = BROWSER_DEPLOYMENT_LIMIT }:
      { checkpointEnabled?: boolean; providerLimit?: number } = {}): Promise<ClaimedJob | null> {
    const deploymentLimit = Math.min(BROWSER_DEPLOYMENT_LIMIT,
      Number.isSafeInteger(providerLimit) && providerLimit > 0 ? providerLimit : BROWSER_DEPLOYMENT_LIMIT);
    return transact(this.pool, async client => {
      // Serialize claims from the same worker. Task locks independently allow
      // other workers to claim different tasks while preserving one command lane.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 19460833))', [workerId]);
      const current = await client.query<{ used: number }>(`SELECT count(*)::integer AS used FROM cloud_tasks t
        WHERE t.worker_id = $1 AND t.lease_until > clock_timestamp() AND ${workerClaimCapacitySql}`, [workerId]);
      const full = current.rows[0].used >= connectionLimit;
      const candidate = await client.query<TaskRow & { job_id: string; kind: Job['kind']; recovered: boolean }>(`SELECT t.*, pending.id AS job_id,
        pending.kind,pending.status = 'running' AS recovered FROM cloud_tasks t
        LEFT JOIN cloud_task_execution e ON e.task_id=t.id
        LEFT JOIN cloud_browser_runs b ON b.task_id=t.id
        JOIN LATERAL (
          SELECT j.id, j.status, j.kind, j.seq, j.available_at, j.model_retry_at, j.browser_wait_reason
          FROM cloud_jobs j
          WHERE j.task_id = t.id AND j.status IN ('queued','running')
            AND (j.kind <> 'agent' OR $3::boolean OR e.task_id IS NULL)
          ORDER BY ${jobPriority},j.seq LIMIT 1
        ) pending ON pending.available_at <= clock_timestamp()
        WHERE (t.worker_id IS NULL OR t.lease_until <= clock_timestamp() OR (t.worker_id = $1 AND pending.status = 'queued'))
          AND (t.status IN ('queued','running') OR pending.kind = 'close')
          AND (pending.kind <> 'agent' OR pending.status='running' OR coalesce(e.phase,'active') NOT IN ('paused','verification_required'))
          AND (pending.kind <> 'agent' OR pending.model_retry_at IS NULL OR pending.model_retry_at <= clock_timestamp() OR e.phase='pausing')
          AND (pending.kind <> 'close' OR NOT EXISTS (SELECT 1 FROM cloud_task_handoff_requests h
            WHERE h.task_id=t.id AND h.status='pending' AND h.deadline_at>clock_timestamp()))
          AND (pending.kind <> 'close' OR NOT EXISTS (SELECT 1 FROM cloud_task_egress_requests egress
            WHERE egress.task_id=t.id AND egress.status='pending' AND egress.deadline_at>clock_timestamp()))
          AND (NOT $2::boolean OR pending.kind = 'close' OR (t.worker_id = $1 AND t.lease_until > clock_timestamp()
            AND b.slot IS NOT NULL))
        ORDER BY (pending.browser_wait_reason IS DISTINCT FROM 'browser_capacity'
          OR EXISTS (SELECT 1 FROM cloud_browser_runs owned WHERE owned.task_id=t.id AND owned.slot IS NOT NULL)
          OR (
            (SELECT count(*) FROM cloud_browser_runs in_use WHERE in_use.slot IS NOT NULL) < $4
            AND (SELECT count(*) FROM cloud_browser_runs in_use JOIN cloud_tasks owner ON owner.id=in_use.task_id
              WHERE in_use.slot IS NOT NULL AND owner.org_id=t.org_id)
              < coalesce((SELECT browser_limit FROM cloud_workspace_browser_capacity WHERE org_id=t.org_id),
                ${BROWSER_DEPLOYMENT_LIMIT})
            AND NOT EXISTS (SELECT 1 FROM cloud_browser_runs in_use JOIN cloud_tasks owner ON owner.id=in_use.task_id
              WHERE in_use.slot IS NOT NULL AND t.profile_id IS NOT NULL AND in_use.profile_id=t.profile_id
                AND owner.id<>t.id)
          )) DESC,
          (pending.kind = 'close' AND b.slot IS NOT NULL) DESC, pending.seq FOR UPDATE OF t SKIP LOCKED LIMIT 1`,
      [workerId, full, checkpointEnabled, deploymentLimit]);
      const task = candidate.rows[0];
      if (!task) return null;
      if (task.kind === 'agent') {
        const parked = await client.query(`SELECT 1 FROM cloud_jobs j
          LEFT JOIN cloud_task_execution e ON e.task_id=j.task_id
          WHERE j.id=$1 AND (e.task_id IS NOT NULL AND (NOT $2::boolean OR (NOT $3::boolean AND e.phase IN ('paused','verification_required')))
            OR j.model_retry_at > clock_timestamp() AND e.phase IS DISTINCT FROM 'pausing')`,
        [task.job_id, checkpointEnabled, task.recovered]);
        if (parked.rowCount) return null;
      }
      if (task.kind === 'close' && (await hasActiveHandoff(client, task.id) || await hasActiveEgressMutation(client, task.id))) return null;
      const acquired = await client.query<TaskRow>(`UPDATE cloud_tasks SET worker_id = $2,
        lease_until = clock_timestamp() + make_interval(secs => $3::double precision), fence = fence + 1,
        status = CASE WHEN status = 'queued' THEN 'running' ELSE status END, updated_at = clock_timestamp()
        WHERE id = $1 RETURNING *`, [task.id, workerId, leaseSeconds]);
      const { rows: [run] } = await client.query<BrowserRow>('SELECT * FROM cloud_browser_runs WHERE task_id = $1', [task.id]);
      const preSession = !run || run.status === 'starting' && !run.session_id && !run.stop_requested && !run.cleanup_managed_by;
      const trackPageOpen = ordinaryExternalTask(task);
      const nextFence = acquired.rows[0].fence;
      // Older Workers advance the task fence without updating the job marker.
      // Only the immediately preceding owner can prove that it did not dispatch.
      const { rows: [claimed] } = await client.query<JobRow>(`UPDATE cloud_jobs SET status='running',external_page_open_fence=CASE
        WHEN $2::boolean AND kind='tool' AND payload->>'name'='tabs_create' AND NOT external_page_open_dispatched
          AND ($3::boolean OR external_page_open_fence=$4) THEN $5 ELSE external_page_open_fence END
        WHERE id=$1 AND status IN ('queued','running') RETURNING *`, [task.job_id, trackPageOpen, !task.recovered || preSession, task.fence, nextFence]);
      if (!claimed) throw LEASE_LOST();
      if (task.status === 'queued') await event(client, task.id, 'task.started', { status: 'running' });
      let externalPageOpenPhase: ClaimedJob['externalPageOpenPhase'];
      if (trackPageOpen && claimed.kind === 'tool' && claimed.payload.name === 'tabs_create') {
        if (claimed.external_page_open_dispatched) externalPageOpenPhase = 'dispatched';
        else if (claimed.external_page_open_fence === nextFence) externalPageOpenPhase = 'before_dispatch';
      }
      return { ...jobView(claimed), task: taskView({ ...acquired.rows[0], browser: run }),
        orgId: task.org_id, actorId: task.actor_id, workerId, fence: nextFence, recovered: task.recovered,
        ...(externalPageOpenPhase ? { externalPageOpenPhase } : {}),
        ...(claimed.kind === 'agent' && claimed.model_retry_at !== null ? { modelRetryPending: true } : {}) };
    });
  }

  async markExternalPageOpenDispatched(job: ClaimedJob): Promise<void> {
    await transact(this.pool, async client => {
      const task = await ownedLease(client, job);
      if (!ordinaryExternalTask(task) || !ACTIVE.has(task.status)) throw LEASE_LOST();
      const changed = await client.query(`UPDATE cloud_jobs SET external_page_open_dispatched=true
        WHERE id=$1 AND task_id=$2 AND kind='tool' AND payload->>'name'='tabs_create' AND status='running'
          AND external_page_open_fence=$3 AND NOT external_page_open_dispatched`, [job.id, task.id, job.fence]);
      if (!changed.rowCount) throw LEASE_LOST();
    });
  }

  async heartbeat(workerId: string, leaseSeconds: number, activeTaskIds?: string[]): Promise<number> {
    const result = await this.pool.query(`UPDATE cloud_tasks t SET lease_until = clock_timestamp() + make_interval(secs => $2::double precision)
      WHERE worker_id = $1 AND lease_until > clock_timestamp()
      AND ($3::uuid[] IS NULL OR t.id=ANY($3::uuid[]) OR NOT EXISTS (
        SELECT 1 FROM cloud_jobs j WHERE j.task_id=t.id AND j.status='running')) AND (
        EXISTS (SELECT 1 FROM cloud_browser_runs b WHERE b.task_id = t.id AND b.slot IS NOT NULL)
        OR EXISTS (SELECT 1 FROM cloud_jobs j WHERE j.task_id = t.id AND j.status = 'running')
      )`, [workerId, leaseSeconds, activeTaskIds ?? null]);
    return result.rowCount ?? 0;
  }

  async cancellationRequested(job: ClaimedJob): Promise<boolean> {
    return transact(this.pool, async client => {
      await ownedLease(client, job);
      if (job.kind === 'close') return false;
      const closing = await client.query(`SELECT 1 FROM cloud_jobs
        WHERE task_id = $1 AND kind = 'close' AND status = 'queued'
          AND payload->>'status' IN ('cancelled','failed','unknown') LIMIT 1`, [job.taskId]);
      return Boolean(closing.rowCount);
    });
  }

  async reserveBrowser(job: ClaimedJob, providerLimit: number, maxSeconds: number, site?: typeof MIAOXIANG_SITE,
    waitForSite = true): Promise<BrowserRecord | null> {
    const result = await transact(this.pool, async client => {
      const task = await ownedLease(client, job);
      if (task.purpose === 'knowledge_analysis') {
        throw new AppError('knowledge_analysis_control_reserved', 'AI 整理只调用选定模型。', 409);
      }
      if (task.purpose === 'memory_tidy') {
        throw new AppError('memory_tidy_control_reserved', '记忆整理只调用选定模型。', 409);
      }
      if (task.purpose === 'publication_writing') {
        throw new AppError('publication_writing_control_reserved', '写作任务只调用选定模型。', 409);
      }
      const { rows: [existing] } = await client.query<BrowserRow & { create_retry_after_seconds: number | null }>(`
        SELECT *,ceil(EXTRACT(EPOCH FROM (create_retry_at-clock_timestamp())))::integer AS create_retry_after_seconds
        FROM cloud_browser_runs WHERE task_id = $1`, [task.id]);
      const reacquiring = existing?.status === 'starting' && existing.slot === null;
      const reservationSite = site ?? existing?.exclusive_site ?? undefined;
      const profileId = existing ? existing.profile_id : task.profile_id;
      if (job.kind !== 'close' && (!existing?.create_dispatched || reservationSite && existing.exclusive_site !== reservationSite)
          && await waitingClose(client, task.id)) {
        throw new AppError('task_closing', '任务已安排收尾，本次未创建云浏览器', 409);
      }
      if (existing && !reacquiring && (!reservationSite || existing.exclusive_site === reservationSite || existing.slot === null)) {
        return browserRecord(existing);
      }
      if (job.kind === 'close' || !ACTIVE.has(task.status)) return existing ? browserRecord(existing) : null;
      if (reacquiring && existing.create_retry_after_seconds !== null && existing.create_retry_after_seconds > 0) {
        throw Object.assign(new AppError('cloud_browser_start_backoff', '仍在等待供应商允许重试云浏览器启动。', 409), {
          retryAfterSeconds: existing.create_retry_after_seconds,
        });
      }
      await lockBrowserCapacity(client);
      await ownedLease(client, job);
      if (reservationSite) {
        if (waitForSite) await client.query('UPDATE cloud_jobs SET browser_site=$2 WHERE id=$1 AND browser_site IS NULL', [job.id, reservationSite]);
        const occupying = await client.query(`SELECT 1 FROM cloud_browser_runs b JOIN cloud_tasks t ON t.id=b.task_id
          WHERE t.org_id=$1 AND t.id<>$2 AND b.exclusive_site=$3 AND b.slot IS NOT NULL
          AND ($4::text IS NULL OR b.profile_id IS NULL OR b.profile_id=$4) LIMIT 1`,
          [task.org_id, task.id, reservationSite, profileId]);
        if (occupying.rowCount) return waitingForBrowserSite;
        // An occupied browser can release its Profile only after finishing its own work.
        if ((!existing || reacquiring) && waitForSite) {
          const earlier = await client.query(`SELECT 1 FROM cloud_jobs j JOIN cloud_tasks t ON t.id=j.task_id
            LEFT JOIN cloud_task_execution e ON e.task_id=t.id
            WHERE t.org_id=$1 AND t.id<>$2 AND j.browser_site=$3 AND j.status IN ('queued','running')
              AND j.seq<(SELECT seq FROM cloud_jobs WHERE id=$5) AND t.status IN ('queued','running')
              AND ($4::text IS NULL OR t.profile_id IS NULL OR t.profile_id=$4)
              AND NOT EXISTS (SELECT 1 FROM cloud_browser_runs waiting WHERE waiting.task_id=t.id
                AND waiting.slot IS NULL AND waiting.create_retry_at>clock_timestamp())
              AND coalesce(e.phase,'active') NOT IN ('pausing','paused','verification_required')
              AND NOT EXISTS (SELECT 1 FROM cloud_jobs c WHERE c.task_id=t.id AND c.kind='close' AND c.status IN ('queued','running'))
            LIMIT 1`, [task.org_id, task.id, reservationSite, profileId, job.id]);
          if (earlier.rowCount) return waitingForBrowserSite;
        }
        if (existing && !reacquiring) {
          const promoted = await client.query<BrowserRow>(
            'UPDATE cloud_browser_runs SET exclusive_site=$2 WHERE task_id=$1 AND slot IS NOT NULL RETURNING *', [task.id, reservationSite]);
          return browserRecord(promoted.rows[0]);
        }
      }
      // One upstream key in the initial vertical. Count pending releases
      // against each limit even if this worker no longer has a live socket.
      const { rows: [usage] } = await client.query<{ used: number; workspace_used: number; workspace_limit: number; same_profile: boolean }>(`
        SELECT count(*)::integer AS used, count(*) FILTER (WHERE t.org_id=$1)::integer AS workspace_used,
          coalesce((SELECT browser_limit FROM cloud_workspace_browser_capacity WHERE org_id=$1),$3::integer) AS workspace_limit,
          coalesce(bool_or(b.profile_id=$2),false) AS same_profile
        FROM cloud_browser_runs b JOIN cloud_tasks t ON t.id=b.task_id WHERE b.slot IS NOT NULL`,
        [task.org_id, profileId, BROWSER_DEPLOYMENT_LIMIT]);
      if (usage.used >= Math.min(BROWSER_DEPLOYMENT_LIMIT, providerLimit) ||
          usage.workspace_used >= usage.workspace_limit || usage.same_profile) return null;
      const availableSlot = `WITH available AS (
        SELECT slots.slot FROM generate_series(1, ${BROWSER_DEPLOYMENT_LIMIT}) AS slots(slot)
        WHERE NOT EXISTS (SELECT 1 FROM cloud_browser_runs used WHERE used.slot=slots.slot)
        ORDER BY slots.slot LIMIT 1
      )`;
      const reserved = reacquiring
        ? await client.query<BrowserRow>(`${availableSlot}
          UPDATE cloud_browser_runs b SET slot=available.slot,exclusive_site=$6,create_retry_at=NULL
          FROM cloud_tasks t CROSS JOIN available WHERE ${leaseScope} AND b.task_id=t.id AND b.slot IS NULL AND b.status='starting'
          RETURNING b.*`, [...leaseParams(job), reservationSite ?? null])
        : await client.query<BrowserRow>(`${availableSlot}
          INSERT INTO cloud_browser_runs (task_id, slot, status, create_key, max_seconds, profile_id, egress_line_id, exclusive_site)
          SELECT t.id, available.slot, 'starting', $6, $7, t.profile_id, t.egress_line_id, $8
          FROM cloud_tasks t CROSS JOIN available WHERE ${leaseScope} RETURNING *`,
        [...leaseParams(job), randomUUID(), maxSeconds, reservationSite ?? null]);
      if (!reserved.rows[0]) {
        await ownedLease(client, job);
        return null;
      }
      await event(client, task.id, 'browser.updated', { ...browserSummary(reserved.rows[0]) });
      return browserRecord(reserved.rows[0]);
    });
    if (result === waitingForBrowserSite) {
      throw new AppError('browser_site_busy', '等待原妙响任务释放云浏览器。', 409);
    }
    return result;
  }

  async getBrowser(taskId: string): Promise<BrowserRecord | null> {
    if (!UUID.test(taskId)) return null;
    const result = await this.pool.query<BrowserRow>('SELECT * FROM cloud_browser_runs WHERE task_id = $1', [taskId]);
    return result.rows[0] ? browserRecord(result.rows[0]) : null;
  }

  controlGrantStore(job: ClaimedJob, sessionId: string): ControlGrantStore {
    const authorize = async (client: PoolClient, scope: ControlGrantScope) => {
      if (scope.taskId !== job.taskId || scope.workerId !== job.workerId || scope.fence !== job.fence || scope.sessionId !== sessionId) {
        throw LEASE_LOST();
      }
      await ownedControlRun(client, job, sessionId);
    };
    return {
      read: scope => transact(this.pool, async client => {
        await authorize(client, scope);
        const result = await client.query<{ receipt: ControlGrantReceipt }>(`SELECT receipt FROM cloud_browser_control_grants
          WHERE task_id=$1 AND session_id=$2`, [job.taskId, sessionId]);
        return result.rows[0]?.receipt ?? null;
      }),
      compareAndSet: (scope, previous, receipt) => transact(this.pool, async client => {
        await authorize(client, scope);
        if (receipt.sessionId !== sessionId) throw new AppError('browser_state_conflict', '原浏览器会话已变化。', 409);
        const { revision, credentialBinding, state, priorGrantId, grantId, connectBefore, recoveries } = receipt;
        const data = JSON.stringify({ revision, sessionId, credentialBinding, state, priorGrantId, grantId, connectBefore, recoveries });
        const result = previous === null
          ? await client.query(`INSERT INTO cloud_browser_control_grants(task_id,session_id,revision,receipt)
              VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(task_id) DO NOTHING`, [job.taskId, sessionId, revision, data])
          : await client.query(`UPDATE cloud_browser_control_grants SET revision=$3,receipt=$4::jsonb,updated_at=clock_timestamp()
              WHERE task_id=$1 AND session_id=$2 AND revision=$5`, [job.taskId, sessionId, revision, data, previous]);
        return Boolean(result.rowCount);
      }),
    };
  }

  async rememberBrowserCreateReceipt(job: ClaimedJob, createKey: string, sessionId: string): Promise<void> {
    if (job.kind === 'close' || !UUID.test(createKey) || !/^[a-zA-Z0-9_-]{1,160}$/.test(sessionId)) return;
    await transact(this.pool, async client => {
      // An earlier worker may finish receiving the original response after its lease has changed.
      const { rows: [task] } = await client.query<Pick<TaskRow, 'id' | 'org_id'>>(`SELECT t.id,t.org_id FROM cloud_tasks t
        WHERE t.id=$1 AND t.org_id=$2 AND t.actor_id=$3
          AND EXISTS (SELECT 1 FROM cloud_jobs j WHERE j.id=$4 AND j.task_id=t.id AND j.kind=$5)
        FOR UPDATE OF t`, [job.taskId, job.orgId, job.actorId, job.id, job.kind]);
      if (!task) return;
      const { rows: [run] } = await client.query<Pick<BrowserRow, 'created_at' | 'egress_line_id'>>(`UPDATE cloud_browser_runs b
        SET session_id=$3
        WHERE b.task_id=$1 AND b.create_key=$2 AND b.create_dispatched AND b.session_id IS NULL
          AND b.slot IS NOT NULL AND b.status IN ('starting','release_pending')
          AND NOT EXISTS (SELECT 1 FROM cloud_browser_runs other WHERE other.session_id=$3)
        RETURNING b.created_at,b.egress_line_id`, [task.id, createKey, sessionId]);
      if (!run) return;
      await accountBrowserBudget(client, { orgId: task.org_id, createKey, createdAt: run.created_at }, run.egress_line_id);
      await client.query(`UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE task_id=$1 AND kind='close'
        AND status='queued' AND browser_wait_reason='release_confirmation' AND available_at>clock_timestamp()`, [task.id]);
      await event(client, task.id, 'browser.create_receipt_recovered', { jobId: job.id });
    });
  }

  async updateBrowser(job: ClaimedJob, patch: Partial<BrowserRecord>, quote?: BrowserBudgetQuote): Promise<void> {
    await transact(this.pool, async client => {
      const task = await ownedLease(client, job);
      const current = await client.query<BrowserRow>('SELECT * FROM cloud_browser_runs WHERE task_id = $1', [task.id]);
      const row = current.rows[0];
      if (!row) throw new AppError('browser_not_found', '任务尚未占用云浏览器', 409);
      const status = patch.status ?? row.status;
      if ((CLOSED.has(row.status) && row.status !== status) || (row.session_id && patch.sessionId && row.session_id !== patch.sessionId)) {
        throw new AppError('browser_state_conflict', '云浏览器状态或会话归属不允许这样的变更', 409);
      }
      if (status === 'released' && !(row.session_id || patch.sessionId)) {
        throw new AppError('browser_state_conflict', '释放回执必须对应原云浏览器会话', 409);
      }
      if (row.status === 'starting' && row.slot === null && (patch.createDispatched || patch.sessionId)) {
        throw new AppError('browser_state_conflict', '重试启动前必须重新取得并发名额。', 409);
      }
      if (job.kind !== 'close' && patch.createDispatched && await waitingClose(client, task.id)) {
        throw new AppError('task_closing', '任务已安排收尾，本次未发送云浏览器创建请求', 409);
      }
      const scope = { orgId: task.org_id, createKey: row.create_key, createdAt: row.created_at };
      const newSession = !row.session_id && Boolean(patch.sessionId);
      const hasSession = Boolean(row.session_id || patch.sessionId);
      const firstDispatch = patch.createDispatched === true && !row.create_dispatched && !hasSession;
      const voidDispatch = patch.createDispatched === false && row.create_dispatched && !hasSession;
      if (firstDispatch && (row.status !== 'starting' || status !== 'starting' || job.kind === 'close')) {
        throw new AppError('browser_state_conflict', '当前任务状态不允许派发云浏览器。', 409);
      }
      if (voidDispatch && row.status !== 'starting') {
        throw new AppError('browser_state_conflict', '无法取消尚未确认的云浏览器派发。', 409);
      }
      const requestedEgress = row.create_request_frozen ? row.create_request_egress_line_id : row.egress_line_id;
      // An omitted line lets the provider follow a Profile preference that can change after the quote.
      const quoteBindsEgress = !(row.create_request_frozen && requestedEgress === null && row.profile_id !== null);
      const egressLineId = firstDispatch
        ? await reserveBrowserBudget(client, scope, requestedEgress, quote, quoteBindsEgress)
        : row.egress_line_id;
      if (firstDispatch) await ownedLease(client, job);
      if (voidDispatch) await voidBrowserBudget(client, scope);
      const billing = mergeBrowserBilling(row, patch);
      // A confirmed rollback ends the sequence of attempts that may have created a session.
      const updated = await client.query<BrowserRow>(`UPDATE cloud_browser_runs SET status = $2,
        slot = CASE WHEN $2 IN ('released','failed') THEN NULL ELSE slot END,
        session_id = coalesce($3, session_id), expires_at = coalesce($4, expires_at),
        save_status = coalesce($5, save_status), billing_status = $6,
        actual_charge_centipoints = $7, egress_line_id = $12,
        stop_requested = stop_requested OR coalesce($8, false), cleanup_managed_by = coalesce($9, cleanup_managed_by),
        create_dispatched = CASE WHEN session_id IS NOT NULL OR $3 IS NOT NULL THEN true ELSE coalesce($10, create_dispatched) END,
        create_checks = CASE WHEN $14::boolean THEN 1 WHEN $15::boolean THEN 0 ELSE greatest(create_checks, coalesce($11, create_checks)) END,
        create_request_egress_line_id = CASE WHEN $14::boolean AND NOT create_request_frozen THEN $12 ELSE create_request_egress_line_id END,
        create_request_frozen = create_request_frozen OR $14::boolean,
        create_retry_at = CASE WHEN $2 IN ('released','failed') THEN NULL ELSE create_retry_at END,
        next_billing_check_at = CASE WHEN $2 IN ('released','failed') AND coalesce($3,session_id) IS NOT NULL AND (
          NOT $13::boolean OR $2='released' AND profile_id IS NOT NULL AND coalesce($5,save_status,'pending')='pending')
          THEN coalesce(next_billing_check_at, clock_timestamp() + interval '5 seconds') ELSE NULL END
        WHERE task_id = $1 AND (NOT $14::boolean OR EXISTS (
          SELECT 1 FROM cloud_tasks t WHERE t.id=$1 AND t.lease_until>clock_timestamp()
        )) RETURNING *`, [task.id, status, patch.sessionId, patch.expiresAt, patch.saveStatus,
        billing.billingStatus, billing.storedCharge, patch.stopRequested, patch.cleanupManagedBy, patch.createDispatched, patch.createChecks,
        egressLineId, billing.confirmedCharge !== undefined, firstDispatch, voidDispatch]);
      if (!updated.rows[0]) throw LEASE_LOST();
      if (patch.createDispatched === true && !hasSession && (firstDispatch || updated.rows[0].create_checks > row.create_checks)) {
        await event(client, task.id, 'browser.create_dispatched', { check: updated.rows[0].create_checks });
      }
      if (newSession || hasSession && CLOSED.has(status)) {
        await accountBrowserBudget(client, scope, egressLineId, CLOSED.has(status) ? billing.confirmedCharge : undefined);
      }
      if (status === 'released') {
        await client.query(`UPDATE cloud_tasks SET browser_search_blocked=browser_search_blocked OR browser_search_in_flight,
          browser_search_in_flight=false,browser_search_session_id=NULL,browser_search_target_id=NULL
          WHERE id=$1 AND browser_search_in_flight`, [task.id]);
      }
      const summary = browserSummary(updated.rows[0]);
      if (JSON.stringify(summary) !== JSON.stringify(browserSummary(row))) await event(client, task.id, 'browser.updated', { ...summary });
    });
  }

  async pendingBrowserSearch(job: ClaimedJob, sessionId: string): Promise<{ targetId: string | null } | null> {
    return transact(this.pool, async client => {
      const task = await ownedLease(client, job);
      if (!task.browser_search_in_flight) return null;
      const browser = await client.query<{ session_id: string | null }>(
        'SELECT session_id FROM cloud_browser_runs WHERE task_id=$1', [task.id]);
      if (typeof sessionId !== 'string' || !sessionId || browser.rows[0]?.session_id !== sessionId ||
          task.browser_search_session_id !== null && task.browser_search_session_id !== sessionId) {
        throw new AppError('search_unavailable', '联网搜索记录与原云浏览器会话不匹配。', 409);
      }
      return { targetId: task.browser_search_target_id };
    });
  }

  async beginBrowserSearch(job: ClaimedJob, target: BrowserSearchTarget) {
    if (!target || typeof target.sessionId !== 'string' || !target.sessionId || target.sessionId.length > 512 ||
        !isBrowserSearchTargetId(target.targetId)) {
      throw new AppError('invalid_args', '联网搜索临时页标识无效。');
    }
    return transact(this.pool, async client => {
      await lockBrowserSearchSettings(client, job.orgId);
      const task = await ownedLease(client, job);
      if (job.kind !== 'agent' || task.mode !== 'agent' || task.purpose || !ACTIVE.has(task.status) || await waitingClose(client, job.taskId)) {
        throw new AppError('search_unavailable', '此任务当前不允许联网搜索。', 403);
      }
      const inactive = await client.query("SELECT 1 FROM cloud_task_execution WHERE task_id=$1 AND phase<>'active'", [task.id]);
      if (inactive.rowCount) throw new AppError('task_execution_changed', '当前任务已暂停搜索。', 409);
      const settings = await readBrowserSearchSettings(client, job.orgId);
      if (!settings.enabled) throw new AppError('search_unavailable', '工作区联网搜索已关闭。', 409);
      if (task.browser_search_blocked) throw new AppError('search_unavailable', '本任务的联网搜索已被安全拦截。', 409);
      if (task.browser_search_in_flight) throw new AppError('search_unavailable', '上次联网搜索尚未确认结束，本任务已停止自动搜索。', 409);
      if (task.browser_search_attempts >= webSearchLimit) throw new AppError('search_limit', '本任务的联网搜索次数已用完。', 429);
      const browser = await client.query<{ session_id: string | null; status: BrowserStatus; stop_requested: boolean; cleanup_managed_by: string | null }>(
        'SELECT session_id,status,stop_requested,cleanup_managed_by FROM cloud_browser_runs WHERE task_id=$1 FOR UPDATE', [task.id]);
      const run = browser.rows[0];
      if (!run || run.session_id !== target.sessionId || run.status !== 'ready' || run.stop_requested ||
          run.cleanup_managed_by === 'platform') {
        throw new AppError('search_unavailable', '联网搜索必须关联原任务中仍可用的云浏览器会话。', 409);
      }
      const changed = await client.query(`UPDATE cloud_tasks t
        SET browser_search_attempts=browser_search_attempts+1,browser_search_in_flight=true,
          browser_search_session_id=$6,browser_search_target_id=$7
        WHERE ${leaseScope} AND EXISTS (SELECT 1 FROM cloud_browser_runs b WHERE b.task_id=t.id AND b.session_id=$6 AND b.status='ready')`,
      [...leaseParams(job), target.sessionId, target.targetId]);
      if (!changed.rowCount) throw LEASE_LOST();
      return settings;
    });
  }

  async finishBrowserSearch(job: ClaimedJob, target: BrowserSearchTarget, block: boolean) {
    if (!target || typeof target.sessionId !== 'string' || !target.sessionId || target.sessionId.length > 512 ||
        !isBrowserSearchTargetId(target.targetId)) {
      throw new AppError('invalid_args', '联网搜索临时页标识无效。');
    }
    await transact(this.pool, async client => {
      const task = await ownedLease(client, job);
      if (job.kind !== 'agent' || task.mode !== 'agent' || !task.browser_search_in_flight ||
          task.browser_search_session_id !== target.sessionId || task.browser_search_target_id !== target.targetId) {
        throw new AppError('search_unavailable', '当前任务没有待结束的联网搜索。', 409);
      }
      const changed = await client.query(`UPDATE cloud_tasks t
        SET browser_search_in_flight=false,browser_search_blocked=browser_search_blocked OR $8,
          browser_search_session_id=NULL,browser_search_target_id=NULL
        WHERE ${leaseScope} AND browser_search_in_flight AND browser_search_session_id=$6 AND browser_search_target_id=$7`,
      [...leaseParams(job), target.sessionId, target.targetId, block]);
      if (!changed.rowCount) throw LEASE_LOST();
    });
  }

  async appendEvent(job: ClaimedJob, type: string, data: Record<string, unknown>): Promise<void> {
    await transact(this.pool, async client => {
      await ownedLease(client, job);
      await event(client, job.taskId, type, data);
    });
  }

  async assertExternalWriteAllowed(job: ClaimedJob): Promise<void> {
    if (job.kind !== 'tool' || !isExternalWrite(job.payload.name)) return;
    await transact(this.pool, async client => {
      const task = await ownedLease(client, job);
      if (!ordinaryExternalTask(task)) return;
      const unresolved = await unresolvedExternalWrite(client, task.id);
      if (unresolved) throw externalWriteReviewRequired(unresolved.jobId);
    });
  }

  async completeJob(job: ClaimedJob, result: unknown, options: {
    failed?: boolean; taskStatus?: TaskStatus; summary?: string; requireActiveExecution?: boolean;
  } = {}): Promise<void> {
    await transact(this.pool, async client => {
      const task = await ownedLease(client, job);
      if (options.requireActiveExecution) {
        if (await waitingClose(client, job.taskId)) throw new AppError('task_cancelled', '任务已请求收尾。', 409);
        const inactive = await client.query("SELECT 1 FROM cloud_task_execution WHERE task_id=$1 AND phase<>'active'", [job.taskId]);
        if (inactive.rowCount) throw new AppError('task_execution_changed', '任务执行状态已变化。', 409);
      }
      let taskStatus = ACTIVE.has(task.status) ? options.taskStatus ?? task.status : task.status;
      // A stop or expiry may overtake a verified read-only continuation. The
      // original uncertain write still determines the whole task's status.
      if (task.mode === 'agent' && ACTIVE.has(task.status) && !ACTIVE.has(taskStatus)) {
        if (job.kind === 'close') {
          await client.query(`UPDATE cloud_task_tool_deliveries SET status=CASE WHEN mutating THEN 'uncertain' ELSE 'replan' END
            WHERE task_id=$1 AND status='begun'`, [task.id]);
        }
        const uncertain = await client.query(`SELECT 1 FROM cloud_task_tool_deliveries
          WHERE task_id=$1 AND status='uncertain' LIMIT 1`, [task.id]);
        if (uncertain.rowCount) taskStatus = 'unknown';
      }
      let summary = ACTIVE.has(task.status) ? options.summary : task.summary;
      const ordinary = ordinaryExternalTask(task);
      const name = job.payload.name;
      const writeUnconfirmed = ordinary && job.kind === 'tool' && isExternalWrite(name) && isUnconfirmedExternalWriteResult(result);
      const failed = options.failed === true || writeUnconfirmed;
      await client.query('UPDATE cloud_jobs SET status = $2, result = $3 WHERE id = $1',
        [job.id, failed ? 'failed' : 'done', JSON.stringify(result) ?? null]);
      if (writeUnconfirmed) {
        const reviewRequired = externalWriteReviewRequired(job.id);
        await client.query(`UPDATE cloud_jobs SET status='failed',browser_wait_reason=NULL,result=$4::jsonb
          WHERE task_id=$1 AND kind='tool' AND status='queued' AND payload->>'name'=ANY($2::text[])
          AND seq>(SELECT seq FROM cloud_jobs WHERE id=$3)`, [task.id, externalWriteNames, job.id,
          JSON.stringify({ ok: false, code: reviewRequired.code, text: reviewRequired.message, blockingJobId: job.id })]);
        await event(client, task.id, 'external.write.verification_required', { jobId: job.id, name });
      }
      if (ordinary && !ACTIVE.has(taskStatus) && await unresolvedExternalWrite(client, task.id)) {
        taskStatus = 'unknown';
        summary = '原网页写操作结果待核对。';
      }
      await client.query(`UPDATE cloud_tasks SET status = $2, summary = coalesce($3, summary), updated_at = clock_timestamp()
        WHERE id = $1`, [task.id, taskStatus, summary]);
      if (!ACTIVE.has(taskStatus)) {
        const { rows: [unused] } = await client.query<BrowserRow>(`UPDATE cloud_browser_runs SET status='failed',create_retry_at=NULL
          WHERE task_id=$1 AND slot IS NULL AND status='starting' RETURNING *`, [task.id]);
        if (unused) await event(client, task.id, 'browser.updated', { ...browserSummary(unused) });
        await client.query(`UPDATE cloud_jobs SET status = 'failed', result = '{"code":"task_closed"}'::jsonb
          WHERE task_id = $1 AND kind <> 'close' AND status IN ('queued','running')`, [task.id]);
        if (job.kind !== 'close' && !await waitingClose(client, task.id)) {
          const occupied = await client.query('SELECT 1 FROM cloud_browser_runs WHERE task_id = $1 AND slot IS NOT NULL', [task.id]);
          if (occupied.rowCount) await addJob(client, task.id, { kind: 'close', requestId: 'internal:reconcile-close', payload: { status: taskStatus } });
        }
      }
      await event(client, task.id, 'job.completed', { jobId: job.id, kind: job.kind, failed, taskStatus });
    });
  }

  async deferJob(job: ClaimedJob, delaySeconds: number, reason?: BrowserWait['reason'], rejectedCreateKey?: string): Promise<void> {
    await transact(this.pool, async client => {
      const task = await ownedLease(client, job);
      if (rejectedCreateKey !== undefined) {
        if (job.kind === 'close' || reason !== 'provider_throttled' || !UUID.test(rejectedCreateKey)) {
          throw new AppError('browser_state_conflict', '只能使用原启动请求的明确拒绝回执重新排队。', 409);
        }
        const { rows: [released] } = await client.query<Pick<BrowserRow, 'created_at'>>(`UPDATE cloud_browser_runs
          SET slot=NULL,create_dispatched=false,create_checks=0,create_retry_at=clock_timestamp()+make_interval(secs=>$3::double precision)
          WHERE task_id=$1 AND create_key=$2 AND status='starting' AND slot IS NOT NULL AND create_request_frozen
            AND create_dispatched AND create_checks=1 AND session_id IS NULL AND NOT stop_requested AND cleanup_managed_by IS NULL
            AND EXISTS (SELECT 1 FROM cloud_jobs j WHERE j.task_id=$1 AND j.id=$4 AND j.kind=$5 AND j.status='running')
          RETURNING created_at`, [job.taskId, rejectedCreateKey, delaySeconds, job.id, job.kind]);
        if (!released) throw new AppError('browser_state_conflict', '原启动可能已经受理，需保留并发名额。', 409);
        await voidBrowserBudget(client, { orgId: task.org_id, createKey: rejectedCreateKey, createdAt: released.created_at });
        await ownedLease(client, job);
        await event(client, task.id, 'browser.reservation_released', {});
      }
      // A pause can reach the task after the worker checked its execution phase.
      // Make the job claimable for parking even if a browser retry was delayed.
      const pauseRequested = job.kind === 'agent' && reason && (await client.query(`
        SELECT 1 FROM cloud_task_execution WHERE task_id=$1 AND phase='pausing'`, [job.taskId])).rowCount;
      const waitReason = pauseRequested ? undefined : reason;
      // Receipt recording holds the same task lock. If it won the race, the
      // close stays claimable on the timed path and can use the original ID.
      const { rows: [queued] } = await client.query<{
        available_at: ScheduleTime; previous_reason: BrowserWait['reason'] | null; previous_available_at: ScheduleTime;
      }>(`UPDATE cloud_jobs j SET status='queued', available_at=CASE
          WHEN $3='release_confirmation' AND j.kind='close' AND EXISTS (
            SELECT 1 FROM cloud_browser_runs b WHERE b.task_id=j.task_id AND b.status='release_pending' AND b.slot IS NOT NULL
              AND b.create_dispatched AND b.session_id IS NULL
          ) THEN 'infinity'::timestamptz
          ELSE coalesce((SELECT b.create_retry_at FROM cloud_browser_runs b WHERE b.task_id=j.task_id AND $4::boolean),
            clock_timestamp() + make_interval(secs => $2::double precision)) END,
          browser_wait_reason=$3
        FROM cloud_jobs previous WHERE j.id=$1 AND previous.id=j.id
        RETURNING j.available_at,previous.browser_wait_reason AS previous_reason,previous.available_at AS previous_available_at`,
      [job.id, pauseRequested ? 0 : delaySeconds, waitReason ?? null, rejectedCreateKey !== undefined && !pauseRequested]);
      if (rejectedCreateKey !== undefined && !queued) throw LEASE_LOST();
      if (queued && waitReason === 'release_confirmation') {
        // The closing worker has disconnected. Keep the provider reservation and let any worker recheck it.
        await client.query('UPDATE cloud_tasks SET worker_id=NULL, lease_until=NULL WHERE id=$1', [job.taskId]);
      } else if (queued && rejectedCreateKey !== undefined) {
        await client.query('UPDATE cloud_tasks SET worker_id=NULL,lease_until=NULL WHERE id=$1', [job.taskId]);
      } else if (queued && (waitReason === 'browser_capacity' || waitReason === 'site_busy' || waitReason === 'provider_throttled')) {
        // A task with no reservation can run on any free Worker.
        await client.query(`UPDATE cloud_tasks t SET worker_id=NULL, lease_until=NULL WHERE t.id=$1
          AND NOT EXISTS (SELECT 1 FROM cloud_browser_runs b WHERE b.task_id=t.id AND (b.slot IS NOT NULL OR b.status<>'starting'))
          AND NOT EXISTS (SELECT 1 FROM cloud_task_tool_deliveries d WHERE d.task_id=t.id AND d.status='begun')`, [job.taskId]);
      }
      const wait = queued && browserWaitFor(waitReason, queued.available_at);
      if (wait && (wait.reason !== queued.previous_reason || wait.awaitingCreateReceipt !==
          (awaitingCreateReceipt(queued.previous_available_at) ? true : undefined))) {
        await event(client, job.taskId, 'task.deferred', { jobId: job.id, ...wait });
      }
    });
  }

  async deferModelJob(job: ClaimedJob, retryAfterSeconds?: number): Promise<boolean> {
    if (job.kind !== 'agent') return false;
    return transact(this.pool, async client => {
      const task = await ownedLease(client, job);
      if (!ACTIVE.has(task.status)) return false;
      const { rows: [state] } = await client.query<{
        model_retry_count: number; phase: ExecutionControl['phase'] | null; checkpoint: boolean;
        status: BrowserStatus | null; may_have_session: boolean; expires_at: Timestamp | null;
        stop_requested: boolean | null; cleanup_managed_by: string | null;
      }>(`SELECT j.model_retry_count,e.phase,e.checkpoint_ciphertext IS NOT NULL AS checkpoint,
          b.status,b.session_id IS NOT NULL OR coalesce(b.create_dispatched,false) AS may_have_session,
          b.expires_at,b.stop_requested,b.cleanup_managed_by
        FROM cloud_jobs j LEFT JOIN cloud_task_execution e ON e.task_id=j.task_id
        LEFT JOIN cloud_browser_runs b ON b.task_id=j.task_id WHERE j.id=$1 AND j.kind='agent'`, [job.id]);
      if (!state) return false;
      if (await waitingClose(client, task.id)) {
        await client.query("UPDATE cloud_jobs SET status='queued',available_at=clock_timestamp(),browser_wait_reason=NULL WHERE id=$1", [job.id]);
        return true;
      }

      const requested = retryAfterSeconds ?? 3 * (state.model_retry_count + 1);
      if (!Number.isSafeInteger(requested) || requested < 0 || requested > maxModelRetryWaitSeconds ||
          state.model_retry_count >= maxModelRetries) return false;
      if (state.stop_requested || state.cleanup_managed_by ||
          (state.may_have_session ? !state.checkpoint || state.status !== 'ready' || !state.expires_at :
            state.status !== null && state.status !== 'starting')) return false;

      const jitter = Number.parseInt(job.id.slice(-2), 16) / 256;
      const delay = Math.min(maxModelRetryWaitSeconds, Math.max(1, requested) + jitter);
      const canPark = state.phase !== null && state.phase !== 'active';
      const { rows: [queued] } = await client.query<{ model_retry_count: number; model_retry_at: Timestamp }>(`WITH retry AS (
          SELECT clock_timestamp() + make_interval(secs => $2::double precision) AS at
        ) UPDATE cloud_jobs SET status='queued',available_at=CASE WHEN $5::boolean THEN clock_timestamp() ELSE retry.at END,browser_wait_reason=NULL,
          model_retry_count=model_retry_count+1,model_retry_at=retry.at FROM retry
        WHERE id=$1 AND (NOT $3::boolean OR $4::timestamptz > retry.at + interval '3 seconds')
        RETURNING model_retry_count,model_retry_at`, [job.id, delay, state.may_have_session, state.expires_at, canPark]);
      if (!queued) return false;

      if (!state.may_have_session) {
        const unused = await client.query(`DELETE FROM cloud_browser_runs WHERE task_id=$1 AND status='starting'
          AND session_id IS NULL AND NOT create_dispatched AND NOT create_request_frozen`, [task.id]);
        const released = await client.query(`UPDATE cloud_browser_runs SET slot=NULL,create_checks=0 WHERE task_id=$1 AND status='starting'
          AND slot IS NOT NULL AND session_id IS NULL AND NOT create_dispatched
          AND NOT stop_requested AND cleanup_managed_by IS NULL AND create_request_frozen`, [task.id]);
        if (unused.rowCount || released.rowCount) await event(client, task.id, 'browser.reservation_released', {});
        await client.query('UPDATE cloud_tasks SET worker_id=NULL,lease_until=NULL WHERE id=$1', [task.id]);
      }
      await event(client, task.id, 'agent.model.retry_scheduled', { retryCount: queued.model_retry_count, retryAt: iso(queued.model_retry_at) });
      return true;
    });
  }

  async claimBillingChecks(limit = 10): Promise<Array<{ taskId: string; sessionId: string }>> {
    return transact(this.pool, async client => {
      const due = await client.query<{ task_id: string; session_id: string }>(`SELECT task_id, session_id FROM cloud_browser_runs
        WHERE status IN ('released','failed') AND next_billing_check_at <= clock_timestamp() AND session_id IS NOT NULL
        ORDER BY next_billing_check_at FOR UPDATE SKIP LOCKED LIMIT $1`, [limit]);
      if (due.rows.length) await client.query(`UPDATE cloud_browser_runs SET next_billing_check_at = clock_timestamp() + interval '90 seconds'
        WHERE task_id = ANY($1::uuid[])`, [due.rows.map(row => row.task_id)]);
      return due.rows.map(row => ({ taskId: row.task_id, sessionId: row.session_id }));
    });
  }

  async updateBilling(taskId: string, sessionId: string, patch: BrowserBillingPatch) {
    return transact(this.pool, async client => {
      const { rows: [task] } = await client.query<{ org_id: string }>('SELECT org_id FROM cloud_tasks WHERE id = $1 FOR UPDATE', [taskId]);
      if (!task) return;
      const { rows: [row] } = await client.query<BrowserRow>(`SELECT * FROM cloud_browser_runs WHERE task_id=$1 AND session_id=$2
        AND status IN ('released','failed') AND next_billing_check_at IS NOT NULL`, [taskId, sessionId]);
      if (!row) return;
      const billing = mergeBrowserBilling(row, patch);
      const changed = await client.query<BrowserRow>(`UPDATE cloud_browser_runs SET
        save_status = coalesce($3, save_status), billing_status = $4,
        actual_charge_centipoints = $5,
        next_billing_check_at = CASE WHEN $6::boolean
          AND (status='failed' OR profile_id IS NULL OR coalesce($3,save_status,'pending')<>'pending') THEN NULL
          ELSE clock_timestamp() + interval '5 minutes' END
        WHERE task_id = $1 AND session_id = $2 AND status IN ('released','failed')
          AND next_billing_check_at IS NOT NULL
        RETURNING *`, [taskId, sessionId, patch.saveStatus, billing.billingStatus, billing.storedCharge, billing.confirmedCharge !== undefined]);
      if (changed.rows[0]) {
        await accountBrowserBudget(client, { orgId:task.org_id, createKey:row.create_key, createdAt:row.created_at }, row.egress_line_id, billing.confirmedCharge);
        await event(client, taskId, 'browser.updated', { ...browserSummary(changed.rows[0]) });
      }
    });
  }

  /** Open manual sessions for the current administrator, newest first. */
  async listManualSessions(principal: Principal): Promise<Task[]> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '仅工作区管理员可以查看手动会话。', 403);
    const { rows } = await this.pool.query<TaskRow>(`${view} WHERE t.org_id=$1 AND t.actor_id=$2
      AND t.purpose='manual_session' AND t.status IN ('queued','running')
      ORDER BY t.created_at DESC LIMIT 20`, [principal.orgId, principal.actorId]);
    return rows.map(taskView);
  }

  /** Reuse an already queued/running browser job for a manual session instead of piling up new ones. */
  async pendingManualToolJob(principal: Principal, taskId: string, names: readonly string[]): Promise<Job | null> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '仅工作区管理员可以操作手动会话。', 403);
    const { rows: [row] } = await this.pool.query<JobRow>(`SELECT j.* FROM cloud_jobs j JOIN cloud_tasks t ON t.id=j.task_id
      WHERE j.task_id=$1 AND t.org_id=$2 AND j.kind='tool' AND j.status IN ('queued','running')
        AND j.payload->>'name' = ANY($3::text[])
      ORDER BY j.seq DESC LIMIT 1`, [taskId, principal.orgId, names]);
    return row ? jobView(row) : null;
  }

  /** Queue a page navigation inside an existing manual session (same tab when possible). */
  async openManualSessionPage(principal: Principal, taskId: string, url: string): Promise<void> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '仅工作区管理员可以操作手动会话。', 403);
    const task = await this.getTask(principal, taskId);
    if (!task || task.purpose !== 'manual_session') throw new AppError('task_not_found', '未找到可操作的手动会话。', 404);
    if (!ACTIVE.has(task.status)) throw new AppError('task_not_running', '会话已结束，请重新打开一个手动会话。', 409);
    await this.enqueue(principal, taskId, {
      kind: 'tool', requestId: `manual-session:open:${randomUUID()}`,
      payload: { name: 'tabs_create', args: { url, reuse: true }, target: 'capybrowser' },
    });
  }

  /**
   * An administrator-opened browser session. It is an external-mode task with a
   * dedicated purpose so it can be told apart from assistant tasks: the human
   * drives the session through watch/takeover links and the deployment closes it
   * when the provider session expires or the administrator ends it.
   */
  async createManualSession(principal: Principal, input: {
    idempotencyKey: string; title: string; goal: string; profileId?: string; egressLineId?: string;
  }): Promise<{ task: Task; created: boolean }> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '仅工作区管理员可以打开手动会话。', 403);
    if (!input.idempotencyKey || input.idempotencyKey.length > 128 || !/^[\x21-\x7e]+$/.test(input.idempotencyKey)) {
      throw new AppError('invalid_args', '请提供有效的请求编号。', 400);
    }
    return transact(this.pool, async client => {
      const { rows: [created] } = await client.query<TaskRow>(`INSERT INTO cloud_tasks
        (id, org_id, actor_id, idempotency_key, title, goal, mode, status, profile_id, egress_line_id, purpose)
        VALUES ($1,$2,$3,$4,$5,$6,'external','queued',$7,$8,'manual_session')
        ON CONFLICT (org_id, actor_id, idempotency_key) DO NOTHING RETURNING *`,
      [randomUUID(), principal.orgId, principal.actorId, input.idempotencyKey, input.title, input.goal,
        input.profileId ?? null, input.egressLineId ?? null]);
      if (created) {
        await event(client, created.id, 'task.created', { status: created.status, mode: created.mode });
        return { task: taskView({ ...created, browser: null }), created: true };
      }
      // The same request id must describe the same manual session.
      const replay = await client.query<TaskRow>(`${view} WHERE t.org_id=$1 AND t.actor_id=$2 AND t.idempotency_key=$3`,
        [principal.orgId, principal.actorId, input.idempotencyKey]);
      const row = replay.rows[0];
      if (!row || row.purpose !== 'manual_session' || row.profile_id !== (input.profileId ?? null) ||
          row.egress_line_id !== (input.egressLineId ?? null)) {
        throw new AppError('idempotency_conflict', '同一请求编号已用于其他任务或会话参数。', 409);
      }
      return { task: taskView(row), created: false };
    });
  }

  async enqueueIdleClosures(idleSeconds: number): Promise<number> {
    return transact(this.pool, async client => {
      const idle = await client.query<{ id: string; status: TaskStatus; expired: boolean }>(`SELECT t.id,t.status,
        coalesce(b.expires_at <= clock_timestamp(),false) AS expired FROM cloud_tasks t
        JOIN cloud_browser_runs b ON b.task_id = t.id AND (b.slot IS NOT NULL OR b.status='starting')
        LEFT JOIN cloud_task_execution e ON e.task_id=t.id
        WHERE (
          -- 手动会话不按空闲计时关闭：人可能长时间停在登录页，只在原会话到期或启动失败时收尾。
          (t.purpose = 'manual_session' AND (b.expires_at <= clock_timestamp() OR b.status = 'failed'))
          OR (t.purpose IS DISTINCT FROM 'manual_session' AND (
            ((e.phase IN ('paused','verification_required','resuming') OR EXISTS (
              SELECT 1 FROM cloud_task_tool_deliveries d WHERE d.task_id=t.id AND d.status='uncertain'
            )) AND b.expires_at <= clock_timestamp()
              AND NOT EXISTS (SELECT 1 FROM cloud_jobs j WHERE j.task_id=t.id AND j.kind='close' AND j.status IN ('queued','running')))
            OR (coalesce(e.phase,'active') = 'active' AND t.updated_at < clock_timestamp() - make_interval(secs => $1::double precision)
              AND NOT EXISTS (SELECT 1 FROM cloud_jobs j WHERE j.task_id=t.id AND j.status IN ('queued','running'))))))
          AND NOT EXISTS (SELECT 1 FROM cloud_jobs j WHERE j.task_id = t.id AND j.request_id = 'internal:idle-close')
          AND NOT EXISTS (SELECT 1 FROM cloud_task_handoff_requests h WHERE h.task_id=t.id AND h.status='pending' AND h.deadline_at>clock_timestamp())
          AND NOT EXISTS (SELECT 1 FROM cloud_task_egress_requests egress WHERE egress.task_id=t.id AND egress.status='pending' AND egress.deadline_at>clock_timestamp())
        ORDER BY t.updated_at FOR UPDATE OF t SKIP LOCKED LIMIT 100`, [idleSeconds]);
      let added = 0;
      for (const task of idle.rows) {
        if (await hasActiveHandoff(client, task.id) || await hasActiveEgressMutation(client, task.id)) continue;
        const status = ACTIVE.has(task.status) ? 'unknown' : task.status;
        const summary = task.expired ? '保留的原云会话已到期，已请求收尾' : '云浏览器空闲超时，已请求收尾';
        await addJob(client, task.id, { kind: 'close', requestId: 'internal:idle-close', payload: { status, summary } });
        await event(client, task.id, 'job.queued', { kind: 'close', reason: task.expired ? 'expired' : 'idle' });
        added++;
      }
      return added;
    });
  }
}
