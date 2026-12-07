import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { ExternalKnowledgeRepository } from '../../packages/domain/external-kb/index.ts';
import { kindForMime, mediaMaxBytes } from '../../packages/domain/external-kb/remote.ts';
import { id } from './external.ts';

type Store = Pick<ExternalKnowledgeRepository,
  'listSources' | 'getSource' | 'createSource' | 'updateSource' | 'deleteSource' | 'syncSource' |
  'listItems' | 'getItem' | 'deleteItem' | 'readItemBytes'>;
type File = { headers: Record<string, string | number>; bytes: Buffer };
type Result = { status: number; data?: unknown; file?: File };

const media = z.enum(['image', 'video']);
const sourceInput = z.strictObject({
  name: z.string().trim().min(1).max(160),
  indexUrl: z.string().trim().min(1).max(2048),
  mediaTypes: z.array(media).min(1).max(2).optional(),
  auth: z.strictObject({ header: z.string().trim().min(1).max(60), value: z.string().min(1).max(8192) }).nullable().optional(),
});
const pageNumber = (min: number, max: number) =>
  z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(min).max(max)).optional();
const listFilters = z.object({
  sourceId: id.optional(), kind: media.optional(), q: z.string().trim().max(320).optional(),
  limit: pageNumber(1, 100), offset: pageNumber(0, 500),
});

function parameter(url: URL, name: string) {
  const values = url.searchParams.getAll(name);
  if (values.length > 1) throw new AppError('external_kb_invalid_args', '媒体筛选字段不能重复。', 400);
  return values[0];
}

function requireAdmin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '仅组织管理员可维护外部知识库。', 403);
}

function attachment(name: string) {
  const unicode = [...Buffer.from(name, 'utf8').toString('utf8').normalize('NFC')]
    .slice(0, 120).join('').replace(/[\x00-\x1f\x7f"\\/]/g, '_').trim() || 'external-media';
  const ascii = unicode.replace(/[^A-Za-z0-9._()-]/gu, '_');
  const encoded = encodeURIComponent(unicode).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function mediaFile(data: Awaited<ReturnType<Store['readItemBytes']>>): File {
  const { item, mime, bytes } = data;
  const kind = kindForMime(mime);
  if (!kind || kind !== item.kind || !bytes.length || bytes.length > mediaMaxBytes(kind)) {
    throw new AppError('external_kb_media_unsupported', '媒体内容格式不受支持。', 415);
  }
  return {
    headers: {
      'content-type': mime,
      'content-length': bytes.length,
      'content-disposition': attachment(item.filename),
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': 'sandbox',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      ...(item.sha256 && /^[a-f0-9]{64}$/.test(item.sha256) ? { 'x-content-sha256': item.sha256 } : {}),
    },
    bytes,
  };
}

export async function externalKbRoutes(
  store: Store, principal: Principal, method: string | undefined, url: URL, body: () => Promise<unknown>,
): Promise<Result | null> {
  const match = /^\/api\/external-kb\/(sources|items)(?:\/([^/]+)(?:\/(sync|content))?)?$/.exec(url.pathname);
  if (!match) return null;
  const [, area, rawId, action] = match;
  const resource = rawId ? id.parse(rawId) : undefined;
  if (area === 'sources') {
    if (method === 'GET' && !resource) return { status: 200, data: { sources: await store.listSources(principal) } };
    if (method === 'POST' && !resource) {
      requireAdmin(principal);
      return { status: 201, data: { source: await store.createSource(principal, sourceInput.parse(await body())) } };
    }
    if (!resource) return null;
    if (method === 'GET' && !action) return { status: 200, data: { source: await store.getSource(principal, resource) } };
    if (method === 'PATCH' && !action) {
      requireAdmin(principal);
      return { status: 200, data: { source: await store.updateSource(principal, resource, sourceInput.partial().parse(await body())) } };
    }
    if (method === 'DELETE' && !action) {
      requireAdmin(principal);
      await store.deleteSource(principal, resource);
      return { status: 204 };
    }
    if (method === 'POST' && action === 'sync') {
      requireAdmin(principal);
      return { status: 200, data: await store.syncSource(principal, resource) };
    }
    return null;
  }

  if (method === 'GET' && !resource) {
    const { q, ...filters } = listFilters.parse({
      sourceId: parameter(url, 'sourceId'), kind: parameter(url, 'kind'), q: parameter(url, 'q'),
      limit: parameter(url, 'limit'), offset: parameter(url, 'offset'),
    });
    return { status: 200, data: { items: await store.listItems(principal, { ...filters, query: q }) } };
  }
  if (!resource) return null;
  if (method === 'GET' && !action) return { status: 200, data: { item: await store.getItem(principal, resource) } };
  if (method === 'GET' && action === 'content') return { status: 200, file: mediaFile(await store.readItemBytes(principal, resource)) };
  if (method === 'DELETE' && !action) {
    requireAdmin(principal);
    await store.deleteItem(principal, resource);
    return { status: 204 };
  }
  return null;
}
