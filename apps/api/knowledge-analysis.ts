import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { KNOWLEDGE_ANALYSIS_MAX_TEXT } from '../../packages/domain/knowledge/analysis.ts';
import type { KnowledgeAnalysisStore } from '../../packages/domain/knowledge/analysis.ts';
import { id, modelRevision } from './external.ts';

const inputSchema = z.strictObject({
  requestId: id,
  text: z.string().trim().min(1).max(KNOWLEDGE_ANALYSIS_MAX_TEXT).refine(text => !text.includes('\0') && text.isWellFormed()),
  modelId: id.optional(),
  modelRevision: modelRevision.optional(),
});
type Models = {
  deploymentModelConfigured: boolean;
  validateSelectedModel(principal: Principal, model: { id: string; revision: number }, client: PoolClient): Promise<void>;
};

export async function knowledgeAnalysisRoutes(store: Pick<KnowledgeAnalysisStore, 'create' | 'get'>, principal: Principal,
  method: string | undefined, url: URL, body: () => Promise<unknown>, models: Models) {
  const match = /^\/api\/knowledge\/projects\/([^/]+)\/analyses(?:\/([^/]+))?$/.exec(url.pathname);
  if (!match) return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '知识库 AI 整理由工作区管理员操作。', 403);
  const projectId = id.parse(match[1]);
  if (method === 'POST' && !match[2]) {
    const input = inputSchema.parse(await body());
    if ((input.modelId === undefined) !== (input.modelRevision === undefined)) {
      throw new AppError('model_connection_invalid', '请选择模型连接和当前版本。', 400);
    }
    const { modelId, modelRevision: revision } = input;
    const analysis = await store.create(principal, projectId, input, async client => {
      if (modelId && revision !== undefined) return models.validateSelectedModel(principal, { id: modelId, revision }, client);
      if (!models.deploymentModelConfigured) throw new AppError('model_unavailable', '请选择工作区模型，或配置部署模型 API。', 503);
    });
    return { status: 202, data: { analysis } };
  }
  if (method === 'GET' && match[2]) {
    return { status: 200, data: { analysis: await store.get(principal, projectId, id.parse(match[2])) } };
  }
  return null;
}
