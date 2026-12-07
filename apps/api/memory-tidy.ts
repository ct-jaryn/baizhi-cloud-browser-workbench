import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { MemoryTidyStore } from '../../packages/domain/knowledge/memory-tidy.ts';
import { id, modelRevision } from './external.ts';

const itemIds = z.array(id.transform(value => value.toLowerCase())).min(1).max(100)
  .refine(values => new Set(values).size === values.length);
const createInput = z.strictObject({
  requestId: id, itemIds: itemIds.optional(), modelId: id.optional(), modelRevision: modelRevision.optional(),
});
const confirmation = z.strictObject({ confirmed: z.literal(true) });
type Models = {
  deploymentModelConfigured: boolean;
  validateSelectedModel(principal: Principal, model: { id: string; revision: number }, client: PoolClient): Promise<void>;
};

export async function memoryTidyRoutes(store: Pick<MemoryTidyStore, 'create' | 'list' | 'get' | 'decide'>, principal: Principal,
  method: string | undefined, url: URL, body: () => Promise<unknown>, models: Models) {
  const match = /^\/api\/memory\/groups\/([^/]+)\/tidy(?:\/([^/]+)(?:\/(apply|undo))?)?$/.exec(url.pathname);
  if (!match) return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '记忆整理由工作区管理员操作。', 403);
  const groupId = id.parse(match[1]);
  const planId = match[2] ? id.parse(match[2]) : undefined;
  const action = match[3];
  if (!planId && method === 'GET') {
    return { status: 200, data: { plans: await store.list(principal, groupId) } };
  }
  if (!planId && method === 'POST') {
    const input = createInput.parse(await body());
    if ((input.modelId === undefined) !== (input.modelRevision === undefined)) {
      throw new AppError('model_connection_invalid', '请选择模型连接和当前版本。', 400);
    }
    const { modelId, modelRevision: revision } = input;
    const plan = await store.create(principal, groupId, input, async client => {
      if (modelId && revision !== undefined) return models.validateSelectedModel(principal, { id: modelId, revision }, client);
      if (!models.deploymentModelConfigured) throw new AppError('model_unavailable', '请选择工作区模型，或配置部署模型 API。', 503);
    });
    return { status: 202, data: { plan } };
  }
  if (planId && !action && method === 'GET') {
    return { status: 200, data: { plan: await store.get(principal, groupId, planId) } };
  }
  if (planId && method === 'POST' && (action === 'apply' || action === 'undo')) {
    confirmation.parse(await body());
    return { status: 200, data: { plan: await store.decide(principal, groupId, planId, action) } };
  }
  return null;
}
