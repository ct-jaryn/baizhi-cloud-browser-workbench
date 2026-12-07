import { z } from 'zod';
import { createModel, modelCompletionIssue } from '../../packages/agent/model.ts';
import { isModelUnitPrice } from '../../packages/contracts/model-pricing.ts';
import type { ModelUsageMeter } from '../../packages/agent/model.ts';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { MODEL_LIMITS } from '../../packages/domain/model-settings/index.ts';
import type { ModelSettingsRepository, ResolvedModelConnection } from '../../packages/domain/model-settings/index.ts';
import { id } from './external.ts';

type Store = Pick<ModelSettingsRepository, 'list' | 'listSelectable' | 'get' | 'create' | 'patch' | 'archive' | 'delete' | 'resolveForRun'>;
type Result = { status: number; data?: unknown };

const revision = z.number().int().min(1).max(2147483647);
const integer = (limit: { min: number; max: number }) => z.number().int().min(limit.min).max(limit.max);
const unitPrice = z.string().refine(isModelUnitPrice, '模型单价须为 0 至 1000000 的非负数，最多六位小数。');
const pricing = z.strictObject({ inputCnyPerMillion: unitPrice, outputCnyPerMillion: unitPrice });
const fields = z.strictObject({
  name: z.string().trim().min(1).max(240),
  endpoint: z.string().trim().min(1).max(2048),
  model: z.string().trim().min(1).max(512),
  apiKey: z.string().min(1).max(8192).nullable().optional(),
  vision: z.boolean().optional(),
  maxContextTokens: integer(MODEL_LIMITS.context).optional(),
  tokenBudget: integer(MODEL_LIMITS.budget).optional(),
  requestMaxTokens: integer(MODEL_LIMITS.output).optional(),
  pricing: pricing.nullable().optional(),
});
const archiveInput = z.strictObject({ expectedRevision: revision, archived: z.boolean().default(true) });
const testInput = z.strictObject({ expectedRevision: revision, confirmed: z.literal(true) });

function deleteRevision(url: URL) {
  const values = url.searchParams.getAll('revision');
  if (values.length !== 1 || !/^[1-9]\d{0,9}$/.test(values[0])) {
    throw new AppError('model_revision_required', '请提供当前模型连接版本。', 400);
  }
  return revision.parse(Number(values[0]));
}

async function probe(connection: ResolvedModelConnection, signal?: AbortSignal, usageMeter?: ModelUsageMeter) {
  const started = performance.now();
  const model = createModel({
    url: connection.url, key: connection.key, model: connection.model,
    fetchImpl: connection.fetchImpl, timeoutMs: 15_000, tools: false, usageMeter,
  });
  const result = await model.step([
    { role: 'user', content: '这是模型连通性测试，请仅回复 OK。' },
  ], Math.min(16, connection.requestMaxTokens), signal, 'none');
  if (!result.content.trim() || result.toolRequested || result.tools.length || modelCompletionIssue(result)) {
    throw new AppError('model_test_response_invalid', '模型服务未返回可核对的完整聊天文本。', 502);
  }
  return { ok: true, latencyMs: Math.round(performance.now() - started), message: '模型服务已返回聊天响应。' };
}

export async function modelSettingsRoutes(
  store: Store, principal: Principal, method: string | undefined, url: URL, body: () => Promise<unknown>, signal?: AbortSignal,
  meter?: (connection: ResolvedModelConnection) => ModelUsageMeter,
): Promise<Result | null> {
  const match = /^\/api\/models(?:\/([^/]+)(?:\/(archive|test))?)?$/.exec(url.pathname);
  if (!match) return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '模型连接由工作台管理员管理。', 403);
  const [, rawId, action] = match;
  if (!rawId) {
    if (method === 'GET') return { status: 200, data: { models: await store.list(principal) } };
    if (method === 'POST') return { status: 201, data: { model: await store.create(principal, fields.parse(await body())) } };
    return null;
  }
  if (rawId === 'selectable') {
    return method === 'GET' && !action ? { status: 200, data: { models: await store.listSelectable(principal) } } : null;
  }
  const connectionId = id.parse(rawId);
  if (!action && method === 'GET') return { status: 200, data: { model: await store.get(principal, connectionId) } };
  if (!action && method === 'PATCH') {
    const { expectedRevision, ...patch } = fields.partial().extend({ expectedRevision: revision }).parse(await body());
    return { status: 200, data: { model: await store.patch(principal, connectionId, expectedRevision, patch) } };
  }
  if (!action && method === 'DELETE') {
    await store.delete(principal, connectionId, deleteRevision(url));
    return { status: 204 };
  }
  if (action === 'archive' && method === 'POST') {
    const { expectedRevision, archived } = archiveInput.parse(await body());
    return { status: 200, data: { model: await store.archive(principal, connectionId, expectedRevision, archived) } };
  }
  if (action === 'test' && method === 'POST') {
    const { expectedRevision } = testInput.parse(await body());
    if (signal?.aborted) throw new AppError('model_test_cancelled', '连接测试已取消。', 409);
    const connection = await store.resolveForRun(principal.orgId, connectionId, expectedRevision);
    return { status: 200, data: await probe(connection, signal, meter?.(connection)) };
  }
  return null;
}
