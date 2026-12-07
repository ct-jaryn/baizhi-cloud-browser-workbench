import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { SCHEDULE_LOOP_MAX_TOKENS, SCHEDULE_LOOP_MIN_TOKENS } from '../../packages/contracts/schedule-loop.ts';
import type { AutomationStore } from '../../packages/domain/automation/index.ts';
import { id, idempotencyKey, modelRevision, taskModeId } from './external.ts';

const revision = z.number().int().positive().optional();
const localTime = z.string().regex(/^\d{2}:\d{2}$/);
const browserBinding = z.string().trim().min(1).max(128).optional();
const executionBinding = {
  taskModeId: taskModeId.nullish(),
  model: z.strictObject({ id, revision: modelRevision }).nullish(),
};
const variant = z.strictObject({
  title: z.string().trim().min(1).max(180), goal: z.string().trim().min(1).max(16000),
  profileId: browserBinding, egressLineId: browserBinding,
  ...executionBinding,
});
const schedule = z.object({
  title: z.string().trim().min(1).max(180), goal: z.string().trim().min(1).max(16000),
  timezone: z.string().trim().min(1).max(128), enabled: z.boolean().optional(),
  profileId: browserBinding, egressLineId: browserBinding,
  ...executionBinding,
  variants: z.array(variant).min(2).max(8).nullable().optional(),
  rotation: z.enum(['ordered', 'random', 'fanout']).optional(),
  loopTokenBudget: z.number().int().min(SCHEDULE_LOOP_MIN_TOKENS).max(SCHEDULE_LOOP_MAX_TOKENS).nullish(),
  cadence: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('cron'), expression: z.string().trim().min(1).max(280) }),
    z.object({ kind: z.literal('interval'), minutes: z.number().int().positive() }),
    z.object({ kind: z.literal('random'), start: localTime, end: localTime, count: z.number().int().positive(), minGap: z.number().int().positive() }),
  ]),
});

export async function automationRoutes(store: AutomationStore, principal: Principal, method: string | undefined, url: URL,
  body: () => Promise<unknown>, { checkpointConfigured = false } = {}) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '自动化计划由工作台管理员管理。', 403);
  const match = /^\/api\/automation\/schedules(?:\/([^/]+)(?:\/(toggle|restore|run|runs))?)?$/.exec(url.pathname);
  if (!match) return null;
  const scheduleId = match[1] ? id.parse(match[1]) : undefined, action = match[2];
  const requireCheckpoint = (budget?: number | null) => {
    if (budget != null && !checkpointConfigured) {
      throw new AppError('schedule_loop_checkpoint_required', '刷抖音循环需要先配置任务检查点密钥。', 503);
    }
  };
  if (!scheduleId) {
    if (method === 'GET') return { status: 200, data: { schedules: await store.list(principal, { deleted: url.searchParams.get('deleted') === '1' }) } };
    if (method === 'POST') {
      const { requestId, ...input } = schedule.extend({ requestId: idempotencyKey.optional() }).parse(await body());
      requireCheckpoint(input.loopTokenBudget);
      return { status: 201, data: { schedule: await store.create(principal, input, requestId) } };
    }
    return null;
  }
  if (!action && method === 'GET') {
    const found = await store.get(principal, scheduleId);
    if (!found) throw new AppError('schedule_not_found', '未找到自动化计划。', 404);
    return { status: 200, data: { schedule: found } };
  }
  if (!action && method === 'PATCH') {
    const { expectedRevision, ...input } = schedule.extend({ expectedRevision: revision }).parse(await body());
    requireCheckpoint(input.loopTokenBudget);
    return { status: 200, data: { schedule: await store.update(principal, scheduleId, input, expectedRevision) } };
  }
  if (!action && method === 'DELETE') {
    const raw = url.searchParams.get('revision');
    const expectedRevision = raw === null ? undefined : z.coerce.number().int().positive().parse(raw);
    return { status: 200, data: { schedule: await store.remove(principal, scheduleId, expectedRevision) } };
  }
  if (action === 'toggle' && method === 'POST') {
    const input = z.object({ enabled: z.boolean(), expectedRevision: revision }).parse(await body());
    return { status: 200, data: { schedule: await store.toggle(principal, scheduleId, input.enabled, input.expectedRevision) } };
  }
  if (action === 'restore' && method === 'POST') {
    const input = z.object({ expectedRevision: revision }).parse(await body());
    return { status: 200, data: { schedule: await store.restore(principal, scheduleId, input.expectedRevision) } };
  }
  if (action === 'run' && method === 'POST') {
    const input = z.object({ requestId: idempotencyKey, expectedRevision: revision }).parse(await body());
    return { status: 202, data: { run: await store.runNow(principal, scheduleId, input.requestId, input.expectedRevision) } };
  }
  if (action === 'runs' && method === 'GET') {
    const limit = z.coerce.number().int().min(1).max(100).parse(url.searchParams.get('limit') ?? '30');
    return { status: 200, data: { runs: await store.listRuns(principal, scheduleId, { limit }) } };
  }
  return null;
}
