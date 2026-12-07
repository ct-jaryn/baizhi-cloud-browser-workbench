import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { ASSET_MAX_BYTES } from '../../packages/domain/assets/index.ts';
import type { AssetRepository } from '../../packages/domain/assets/index.ts';
import { id, idempotencyKey } from './external.ts';

export async function assetRoutes(store: AssetRepository, principal: Principal, method: string | undefined, url: URL, body: () => Promise<unknown>, upload: () => Promise<Buffer>, mime?: string) {
  const match = /^\/api\/assets\/(libraries|items)(?:\/([^/]+)(?:\/(items|content))?)?$/.exec(url.pathname);
  if (!match) return null;
  const [, group, rawId, action] = match;
  const resource = rawId ? id.parse(rawId) : undefined;
  if (group === 'libraries') {
    if (method === 'GET' && !resource) return { status: 200, data: { libraries: await store.listLibraries(principal) } };
    if (method === 'POST' && !resource) {
      const input = z.object({ name: z.string().trim().min(1).max(150), description: z.string().max(800).optional() }).parse(await body());
      return { status: 201, data: { library: await store.createLibrary(principal, input) } };
    }
    if (method === 'GET' && resource && action === 'items') return { status: 200, data: { items: await store.listItems(principal, resource) } };
    if (method === 'POST' && resource && action === 'items') {
      const filename = z.string().trim().min(1).max(200).parse(url.searchParams.get('filename'));
      const requestId = idempotencyKey.optional().parse(url.searchParams.get('requestId') ?? undefined);
      const bytes = await upload();
      if (bytes.length > ASSET_MAX_BYTES) throw new AppError('asset_too_large', '素材超过单个文件限制。', 413);
      return { status: 201, data: { item: await store.addItem(principal, resource, {
        filename, bytes, mime: mime === 'application/octet-stream' ? undefined : mime, idempotencyKey: requestId,
      }) } };
    }
    if (method === 'DELETE' && resource && !action) { await store.deleteLibrary(principal, resource); return { status: 204 }; }
  }
  if (group === 'items' && resource) {
    if (method === 'GET' && action === 'content') return { status: 200, file: await store.readItem(principal, resource) };
    if (method === 'DELETE' && !action) { await store.deleteItem(principal, resource); return { status: 204 }; }
  }
  return null;
}
