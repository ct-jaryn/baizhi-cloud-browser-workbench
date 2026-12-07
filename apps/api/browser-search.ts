import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { BrowserSearchSettingsStore } from '../../packages/domain/browser-search/index.ts';

const input = z.strictObject({
  enabled: z.boolean(),
  engine: z.enum(['bing', 'baidu']),
  expectedRevision: z.number().int().min(0).max(2_147_483_647),
});

export async function browserSearchSettings(store: Pick<BrowserSearchSettingsStore, 'get' | 'update'>, principal: Principal,
  method: 'GET' | 'PATCH', body: () => Promise<unknown>) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '工作区联网搜索由管理员设置。', 403);
  if (method === 'GET') return { search: await store.get(principal.orgId) };
  return { search: await store.update(principal, input.parse(await body())) };
}
