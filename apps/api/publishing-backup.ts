import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { PublishingBackupStore } from '../../packages/domain/operations/publishing-backup.ts';

const confirmation = { previewId: z.uuid(), requestId: z.uuid(), confirm: z.literal(true) };
const upload = z.strictObject({ backup: z.unknown() });
const target = z.strictObject({ accountId: z.uuid(), expectedAccountRevision: z.number().int().min(1).max(2147483646) });

export async function publishingBackupRoutes(store: PublishingBackupStore, principal: Principal, method: string | undefined,
  url: URL, body: () => Promise<unknown>) {
  const route = /^\/api\/publishing-backup\/(export\/([^/]+)|preview|import|archives(?:\/([^/]+)(?:\/(restore-preview|restore))?)?)$/.exec(url.pathname);
  if (!route) return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '发文备份与恢复由工作区管理员操作。', 403);
  const [, action, rawAccountId, rawArchiveId, restore] = route;
  const archiveId = rawArchiveId ? z.uuid().parse(rawArchiveId) : undefined;
  if (method === 'GET' && rawAccountId) {
    return { status: 200, data: await store.export(principal, z.uuid().parse(rawAccountId)), attachment: true };
  }
  if (method === 'POST' && action === 'preview') {
    return { status: 200, data: await store.preview(principal, upload.parse(await body()).backup) };
  }
  if (method === 'POST' && action === 'import') {
    const { backup, ...options } = upload.extend(confirmation).parse(await body());
    return { status: 200, data: await store.import(principal, backup, options) };
  }
  if (method === 'GET' && action === 'archives') {
    const before = z.uuid().optional().parse(url.searchParams.get('before') ?? undefined);
    return { status: 200, data: await store.list(principal, before) };
  }
  if (method === 'GET' && archiveId && !restore) return { status: 200, data: { archive: await store.get(principal, archiveId) } };
  if (method === 'POST' && archiveId && restore === 'restore-preview') {
    return { status: 200, data: await store.restorePreview(principal, archiveId, target.parse(await body())) };
  }
  if (method === 'POST' && archiveId && restore === 'restore') {
    return { status: 200, data: await store.restore(principal, archiveId, target.extend(confirmation).parse(await body())) };
  }
  return null;
}
