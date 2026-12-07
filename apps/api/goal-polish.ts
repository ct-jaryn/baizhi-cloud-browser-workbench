import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { GoalPolishStore } from '../../packages/domain/automation/goal-polish.ts';
import { id, modelRevision } from './external.ts';

const polishInput = z.strictObject({
  requestId: id,
  goal: z.string().trim().min(1).max(16_000).refine(value => !value.includes('\0') && value.isWellFormed()),
  modelId: id.optional(),
  modelRevision: modelRevision.optional(),
});

type Models = {
  deploymentModelConfigured: boolean;
  validateSelectedModel(principal: Principal, model: { id: string; revision: number }, client: PoolClient): Promise<void>;
};

export async function goalPolishRoutes(store: Pick<GoalPolishStore, 'create' | 'get'>, principal: Principal,
  method: string | undefined, url: URL, body: () => Promise<unknown>, models: Models) {
  const route = /^\/api\/automation\/goal-polish(?:\/([^/]+))?$/.exec(url.pathname);
  if (!route) return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '任务目标润色由工作台管理员操作。', 403);
  if (method === 'POST' && !route[1]) {
    const input = polishInput.parse(await body());
    if ((input.modelId === undefined) !== (input.modelRevision === undefined)) {
      throw new AppError('model_connection_invalid', '请选择模型连接和当前版本。', 400);
    }
    const { modelId, modelRevision: revision } = input;
    const polish = await store.create(principal, input, async client => {
      if (modelId && revision !== undefined) return models.validateSelectedModel(principal, { id: modelId, revision }, client);
      if (!models.deploymentModelConfigured) throw new AppError('model_unavailable', '请选择工作区模型，或配置部署模型 API。', 503);
    });
    return { status: polish.status === 'queued' || polish.status === 'running' ? 202 : 200, data: { polish } };
  }
  if (method === 'GET' && route[1]) {
    return { status: 200, data: { polish: await store.get(principal, id.parse(route[1])) } };
  }
  return null;
}
