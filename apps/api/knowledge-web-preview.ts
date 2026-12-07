import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { KnowledgePreviewStore } from '../../packages/domain/knowledge/web-preview.ts';
import { KNOWLEDGE_PREVIEW_MAX_URL } from '../../packages/domain/knowledge/web-preview-policy.ts';
import { id } from './external.ts';

const input = z.strictObject({
  url: z.string().trim().min(1).max(KNOWLEDGE_PREVIEW_MAX_URL),
  requestId: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/),
});

export async function knowledgeWebPreviewRoutes(store: KnowledgePreviewStore, principal: Principal, method: string | undefined, url: URL,
  body: () => Promise<unknown>, proxyId?: string | null) {
  const match = /^\/api\/knowledge\/projects\/([^/]+)\/web-previews(?:\/([^/]+))?$/.exec(url.pathname);
  if (!match) return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '网页预览由工作区管理员操作。', 403);
  const projectId = id.parse(match[1]);
  if (method === 'POST' && !match[2]) {
    const result = await store.create(principal, projectId, input.parse(await body()), proxyId);
    return { status: result.created ? 202 : 200, data: result };
  }
  if (method === 'GET' && match[2]) {
    return { status: 200, data: { preview: await store.get(principal, projectId, id.parse(match[2])) } };
  }
  return null;
}
