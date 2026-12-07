import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { MAX_WORKSPACE_BROWSER_CENTIPOINTS } from '../../packages/contracts/browser-budget.ts';
import type { BrowserBudgetStore } from '../../packages/domain/browser-budget/index.ts';

const input = z.strictObject({
  limitCentipoints: z.number().int().min(0).max(MAX_WORKSPACE_BROWSER_CENTIPOINTS).nullable(),
  expectedRevision: z.number().int().min(0).max(2_147_483_647),
});

export async function browserBudgetSettings(store: Pick<BrowserBudgetStore, 'get' | 'set'>, principal: Principal,
  method: 'GET' | 'PATCH', body: () => Promise<unknown>) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '百智云积分预算由工作区管理员管理。', 403);
  if (method === 'GET') return { budget: await store.get(principal.orgId) };
  const { limitCentipoints, expectedRevision } = input.parse(await body());
  return { budget: await store.set(principal, expectedRevision, limitCentipoints) };
}
