import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { MAX_WORKSPACE_MODEL_TOKEN_BUDGET } from '../../packages/contracts/model-budget.ts';
import { MODEL_REQUEST_PAGE_SIZE, modelRequestOutcomes, modelRequestSources } from '../../packages/contracts/model-requests.ts';
import type { ModelBudgetStore } from '../../packages/domain/model-budget/index.ts';

const input = z.strictObject({
  limit: z.number().int().min(0).max(MAX_WORKSPACE_MODEL_TOKEN_BUDGET).nullable(),
  expectedRevision: z.number().int().min(0).max(2_147_483_647),
});

export async function modelBudgetSettings(store: Pick<ModelBudgetStore, 'get' | 'set'>, principal: Principal,
  method: 'GET' | 'PATCH', body: () => Promise<unknown>) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '模型预算由工作区管理员管理。', 403);
  if (method === 'GET') return { budget: await store.get(principal.orgId) };
  const { limit, expectedRevision } = input.parse(await body());
  return { budget: await store.set(principal, expectedRevision, limit) };
}

const requestQuery = z.strictObject({
  source: z.enum(modelRequestSources).optional(),
  outcome: z.enum(modelRequestOutcomes).optional(),
  model: z.string().trim().min(1).max(1024).optional(),
  before: z.string().regex(/^[1-9]\d{0,18}$/).optional(),
  limit: z.string().regex(/^[1-9]\d?$/).transform(Number).pipe(z.number().int().max(MODEL_REQUEST_PAGE_SIZE)).optional(),
});

export function modelRequestHistory(store: Pick<ModelBudgetStore, 'listRequests'>, principal: Principal, url: URL) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '模型调用记录仅向工作台管理员开放。', 403);
  const params = Object.fromEntries(url.searchParams);
  if (Object.keys(params).length !== url.searchParams.size) throw new AppError('invalid_args', '模型调用记录筛选参数不能重复。', 400);
  return store.listRequests(principal, requestQuery.parse(params));
}
