import type { DelegatedModelValidator } from '../../packages/domain/external-model/index.ts';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { AppError, BROWSER_START_JOB, BROWSER_TARGET } from '../../packages/contracts/index.ts';
import type { Job, JsonObject, Principal } from '../../packages/contracts/index.ts';
import { externalTaskItems } from '../../packages/contracts/external-results.ts';
import { externalWriteReviewOutcomes } from '../../packages/contracts/external-write-review.ts';
import { MIAOXIANG_BATCH_STATUS_COMMAND, miaoxiangBatchManifest } from '../../packages/contracts/miaoxiang.ts';
import type { Repository } from '../../packages/storage/index.ts';
import { listSiteRules } from '../../packages/domain/site-rules/index.ts';
import { externalBrowserTools, observationalExternalBrowserTools } from '../../packages/contracts/tools.ts';
import { validatePublicBrowserTool } from '../../packages/browser/tool-arguments.ts';
import { MAX_BROWSER_DOWNLOAD_BYTES } from '../../packages/browser/capybrowser.ts';

export const id = z.uuid();
export const idempotencyKey = z.string().trim().min(1).max(128).refine(
  value => !/^(?:internal:|schedule-run:|collection-source:|publishing-run:)/.test(value),
);
export const terminal = z.enum(['done', 'failed', 'cancelled', 'unknown']);
export const externalTaskStatuses = ['queued', 'running', ...terminal.options] as const;
export const externalTaskListLimit = 100;
export const externalTaskEventsLimit = 200;
export const externalTaskCursorLength = 256;
const taskStatuses = z.enum(externalTaskStatuses);
const eventCursor = z.string().refine(value => /^\d{1,19}$/.test(value) && BigInt(value) <= 9223372036854775807n);
const tasksListInput = z.strictObject({
  status: z.union([taskStatuses, z.literal('all')]).optional(),
  limit: z.number().int().min(1).max(externalTaskListLimit).optional(),
  before: z.string().max(externalTaskCursorLength).regex(/^[!-~]+$/).optional(),
  mode: z.enum(['external', 'agent', 'all']).optional(),
});
const taskEventsInput = z.strictObject({
  externalTaskId: id,
  limit: z.number().int().min(1).max(externalTaskEventsLimit).optional(),
  after: eventCursor.optional(),
});
const timeoutSchema = z.number().int().min(0).max(90_000);
export const attemptNumber = z.number().int().min(1).max(100);
const optionalAttempt = attemptNumber.optional();
const startInput = z.strictObject({ externalTaskId: id, requestId: idempotencyKey.optional(), expectedAttempt: optionalAttempt });
export const taskModeId = z.string().trim().min(1).max(128);
export const modelRevision = z.number().int().min(1).max(2147483647);
export const taskInput = z.object({
  title: z.string().trim().min(1).max(180),
  goal: z.string().trim().min(1).max(16000),
  mode: z.enum(['agent', 'external']).default('agent'),
  idempotencyKey,
  profileId: z.string().trim().min(1).max(128).optional(),
  egressLineId: z.string().trim().min(1).max(128).optional(),
  projectIds: z.array(id).max(10).optional(),
  memoryGroupIds: z.array(id).max(10).optional(),
  taskModeId: taskModeId.optional(),
  modelId: id.optional(),
  modelRevision: modelRevision.optional(),
});
export const delegatedModelTaskInput = z.strictObject({
  title: taskInput.shape.title, goal: taskInput.shape.goal, idempotencyKey: taskInput.shape.idempotencyKey,
});
export const delegatedTaskApiInput = delegatedModelTaskInput.extend({ mode: z.literal('agent').optional() });
export type DelegatedModelRuntime = { defaultEnabled: boolean; modelConfigured: boolean; validateModel?: DelegatedModelValidator };

const beginInput = taskInput.omit({ mode: true, projectIds: true, memoryGroupIds: true, taskModeId: true, modelId: true, modelRevision: true }).extend({
  deviceId: z.literal(BROWSER_TARGET).optional(),
  miaoxiangBatch: miaoxiangBatchManifest.optional(),
  goal: z.string().trim().max(16000).optional(),
});

function resultBody(job: Job, event: string) {
  const { attempt } = job;
  if (job.status === 'queued' || job.status === 'running') {
    return { ok: true, event, pending: true, jobId: job.id, status: job.status,
      ...(attempt !== undefined ? { attempt } : {}), ...(job.browserWait ? { browserWait: job.browserWait } : {}) };
  }
  const result = typeof job.result === 'object' && job.result !== null ? job.result as JsonObject : {};
  return { ...result, ok: job.status === 'done' && result.ok !== false, event, jobId: job.id,
    ...(attempt !== undefined ? { attempt } : {}) };
}

export async function waitJob(repo: Repository, principal: Principal, first: Job, timeoutMs: number, signal?: AbortSignal) {
  const deadline = Date.now() + timeoutMs;
  let job = first;
  const firstAttempt = first.attempt;
  while ((job.status === 'queued' || job.status === 'running') && !signal?.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || job.browserWait?.reason === 'release_confirmation' ||
        (job.browserWait?.retryAt && Date.parse(job.browserWait.retryAt) >= deadline)) break;
    try { await delay(Math.min(450, remaining), undefined, { signal }); } catch { break; }
    const refreshed = await repo.getJob(principal, job.taskId, job.id);
    if (refreshed) job = { ...refreshed, ...(firstAttempt !== undefined ? { attempt: firstAttempt } : {}) };
  }
  return job;
}

export function catalog(browserConfigured: boolean, productModelEnabled = false, modelConfigured = false) {
  return {
    version: 1,
    sitePacks: listSiteRules(),
    sitePackPath: '/api/agent/site-packs/{id}',
    browserTargets: [{ deviceId: BROWSER_TARGET, label: '百智云浏览器', enabled: browserConfigured }],
    productModel: { enabled: productModelEnabled, available: productModelEnabled && modelConfigured && browserConfigured, command: 'agent.run' },
    browserDownloads: {
      enabled: browserConfigured,
      listPath: '/api/tasks/{externalTaskId}/browser/downloads',
      contentPath: '/api/tasks/{externalTaskId}/browser/downloads/{downloadId}',
      maxBytes: MAX_BROWSER_DOWNLOAD_BYTES,
    },
    browserTools: [...externalBrowserTools, { name: 'finish_task', description: '完成外部任务并关闭原会话。', inputSchema: { type: 'object', properties: {} } }],
    commands: ['external.task.begin', 'external.task.resume', 'external.task.start', 'external.task.get', 'external.task.list', 'external.task.events',
      'external.task.verify_action', 'agent.tool',
      'external.task.end', 'external.task.stop', 'external.job.get', 'agent.run', MIAOXIANG_BATCH_STATUS_COMMAND],
  };
}

export async function dispatch(repo: Repository, principal: Principal, type: string, params: unknown, settings: {
  browserConfigured: boolean; delegatedModel?: DelegatedModelRuntime; timeoutMs?: number; requestId?: string; signal?: AbortSignal;
  physicalTask?: boolean;
}) {
  const timeout = timeoutSchema.parse(settings.timeoutMs ?? 60_000);
  if (type === 'agent.run') {
    const input = delegatedModelTaskInput.parse(params);
    const { task, created } = await repo.createDelegatedModelTask(principal, input, {
      defaultEnabled: settings.delegatedModel?.defaultEnabled ?? false,
      modelConfigured: settings.delegatedModel?.modelConfigured ?? false,
      validateModel: settings.delegatedModel?.validateModel,
      browserConfigured: settings.browserConfigured,
    });
    return { ok: true, event: 'external.task', task, created };
  }
  if (type === 'external.task.begin') {
    const input = beginInput.parse(params);
    const { task, created } = await repo.createTask(principal, {
      title: input.title, goal: input.goal || input.title, mode: 'external', idempotencyKey: input.idempotencyKey,
      ...(input.miaoxiangBatch ? { miaoxiangBatch: input.miaoxiangBatch } : {}),
      ...(input.profileId ? { profileId: input.profileId } : {}), ...(input.egressLineId ? { egressLineId: input.egressLineId } : {}),
    });
    const current = await repo.getExternalTask(principal, task.id);
    return { ok: true, event: 'external.task', task: current ?? task, created };
  }
  if (type === 'external.task.resume') {
    const input = z.strictObject({ externalTaskId: id, expectedAttempt: attemptNumber, requestId: idempotencyKey,
      reviewedPreviousOutcome: z.boolean().optional() }).parse(params);
    const result = await repo.resumeExternalTask(principal, input.externalTaskId, {
      expectedAttempt: input.expectedAttempt, requestId: input.requestId,
      ...(input.reviewedPreviousOutcome !== undefined ? { reviewedPreviousOutcome: input.reviewedPreviousOutcome } : {}),
    });
    return { ok: true, event: 'external.task', task: result.task, created: result.created };
  }
  if (type === 'external.task.start') {
    const { externalTaskId, requestId, expectedAttempt } = startInput.parse(params);
    if (!settings.browserConfigured) throw new AppError('cloud_browser_unavailable', '请先配置百智云凭据。', 503);
    const original = await repo.enqueueExternal(principal, externalTaskId, {
      kind: 'tool', requestId: requestId ?? settings.requestId ?? (expectedAttempt && expectedAttempt > 1 ? `browser:start:attempt:${expectedAttempt}` : 'browser:start'),
      payload: { name: BROWSER_START_JOB, args: {}, target: BROWSER_TARGET },
    }, expectedAttempt);
    const result = await waitJob(repo, principal, original, timeout, settings.signal);
    const task = await repo.getExternalTask(principal, externalTaskId);
    return { ...resultBody(result, 'external.task'), task };
  }
  if (type === MIAOXIANG_BATCH_STATUS_COMMAND) {
    const { externalTaskId } = z.strictObject({ externalTaskId: id }).parse(params);
    return { ok: true, event: 'miaoxiang.batch', ...await repo.getMiaoxiangBatch(principal, externalTaskId) };
  }
  if (type === 'external.task.list') {
    const { status, limit, before, mode } = tasksListInput.parse(params ?? {});
    const { tasks, nextCursor } = await repo.listExternalTasks(principal, { status, limit, before, mode });
    return { ok: true, event: 'external.tasks', tasks, ...(nextCursor ? { nextCursor } : {}) };
  }
  if (type === 'external.task.events') {
    const { externalTaskId, after, limit } = taskEventsInput.parse(params);
    const { events, nextAfter } = await repo.listExternalEvents(principal, externalTaskId, { after, limit });
    return { ok: true, event: 'external.task.events', externalTaskId, events, nextAfter };
  }
  if (type === 'external.task.verify_action') {
    const input = z.strictObject({ externalTaskId: id, jobId: id, readJobId: id,
      outcome: z.enum(externalWriteReviewOutcomes), expectedAttempt: optionalAttempt }).parse(params);
    const review = await repo.verifyExternalWrite(principal, input.externalTaskId, {
      jobId: input.jobId, readJobId: input.readJobId, outcome: input.outcome,
      ...(input.expectedAttempt !== undefined ? { expectedAttempt: input.expectedAttempt } : {}),
    });
    return { ok: true, event: 'external.write.verified', ...review };
  }
  if (type === 'external.task.get' || type === 'external.job.get') {
    const input = z.object({ externalTaskId: id, jobId: id.optional() }).parse(params);
    const task = await repo.getExternalTask(principal, input.externalTaskId);
    if (!task) throw new AppError('task_not_found', '未找到任务。', 404);
    if (type === 'external.task.get') return { ok: true, event: 'external.task', task };
    if (!input.jobId) throw new AppError('invalid_args', '请提供 jobId。');
    const job = await repo.getExternalJob(principal, input.externalTaskId, input.jobId);
    if (!job) throw new AppError('job_not_found', '未找到动作回执。', 404);
    return resultBody(job, 'external.job');
  }

  if (type === 'agent.tool') {
    const { deviceId, externalTaskId, name, args, requestId, expectedAttempt } = z.object({
      deviceId: z.literal(BROWSER_TARGET).optional(), externalTaskId: id,
      name: z.string().min(1).max(60), args: z.record(z.string(), z.unknown()).default({}), requestId: idempotencyKey.optional(),
      expectedAttempt: optionalAttempt,
    }).parse(params);
    if (name === 'finish_task') {
      if (Object.keys(args).length) throw new AppError('invalid_args', '云会话收尾使用空参数。');
      return dispatch(repo, principal, 'external.task.end', { externalTaskId, status: 'done', requestId, expectedAttempt }, settings);
    }
    validatePublicBrowserTool(name, args);
    if (!settings.browserConfigured) throw new AppError('cloud_browser_unavailable', '请先配置百智云凭据。', 503);
    const stableId = requestId ?? settings.requestId;
    if (!stableId && !observationalExternalBrowserTools.has(name)) {
      throw new AppError('request_id_required', '会改变网页或标签页的动作须带上稳定 requestId。');
    }
    const job = await repo.enqueueExternal(principal, externalTaskId, {
      kind: 'tool', requestId: stableId ?? randomUUID(), payload: { name, args, target: deviceId ?? BROWSER_TARGET },
    }, expectedAttempt);
    return resultBody(await waitJob(repo, principal, job, timeout, settings.signal), 'agent.tool');
  }

  if (type === 'external.task.end' || type === 'external.task.stop') {
    const input = z.object({
      externalTaskId: id, status: terminal.default('cancelled'), summary: z.string().trim().max(12000).optional(),
      requestId: idempotencyKey.optional(), items: z.unknown().optional(), expectedAttempt: optionalAttempt,
    }).parse(params);
    const items = externalTaskItems.optional().safeParse(input.items);
    const stopping = type === 'external.task.stop';
    if (!items.success || (stopping && items.data !== undefined)) {
      throw new AppError('invalid_items', '请通过任务结束指令报告至多 50 项结果，包含标题和有效状态。');
    }
    const status = stopping ? 'cancelled' : input.status;
    const spec = {
      kind: 'close' as const, requestId: input.requestId ?? settings.requestId ?? (input.expectedAttempt && input.expectedAttempt > 1
        ? `finish:${status}:attempt:${input.expectedAttempt}` : `finish:${status}`),
      payload: { status, summary: input.summary ?? '', ...(items.data !== undefined ? { items: items.data } : {}) },
    };
    const job = settings.physicalTask
      ? await repo.enqueue(principal, input.externalTaskId, spec)
      : await repo.enqueueExternal(principal, input.externalTaskId, spec, input.expectedAttempt);
    const result = await waitJob(repo, principal, job, timeout, settings.signal);
    const task = settings.physicalTask
      ? await repo.getTask(principal, input.externalTaskId)
      : await repo.getExternalTask(principal, input.externalTaskId);
    return { ...resultBody(result, 'external.task'), task };
  }
  throw new AppError('unknown_command', '请从能力目录选择外部指令。', 404);
}
