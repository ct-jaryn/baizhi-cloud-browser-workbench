import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { ExternalModelSettingsStore } from '../../packages/domain/external-model/index.ts';

const input = z.strictObject({
  enabled: z.boolean(),
  expectedRevision: z.number().int().min(0).max(2_147_483_647),
  model: z.strictObject({ id: z.uuid(), revision: z.number().int().min(1).max(2_147_483_647) }).nullable().optional(),
});

export async function externalModelSettings(store: Pick<ExternalModelSettingsStore, 'get' | 'update'>,
  principal: Principal, method: 'GET' | 'PATCH', body: () => Promise<unknown>) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '外部模型委托由工作区管理员管理。', 403);
  if (method === 'GET') return { externalModel: await store.get(principal.orgId) };
  return { externalModel: await store.update(principal, input.parse(await body())) };
}
