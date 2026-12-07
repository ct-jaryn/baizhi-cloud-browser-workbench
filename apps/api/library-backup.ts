import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { LibraryBackupStore } from '../../packages/domain/operations/library.ts';
import { libraryImportSections } from '../../packages/domain/operations/library-manifest.ts';
import { idempotencyKey } from './external.ts';

const section = z.enum(libraryImportSections);
const sections = z.array(section).min(1).max(libraryImportSections.length).refine(value => new Set(value).size === value.length);
const scope = z.strictObject({ section: section.optional(), groupId: z.guid().optional() }).refine(value => !value.groupId || value.section);
const preview = z.strictObject({ backup: z.record(z.string(), z.unknown()), sections });
const apply = preview.extend({ confirm: z.literal(true), expectedDigest: z.string().regex(/^[a-f\d]{64}$/), previewId: z.uuid(), requestId: idempotencyKey });

export async function libraryBackupRoutes(store: Pick<LibraryBackupStore, 'export' | 'preview' | 'apply'>, principal: Principal, method: string | undefined,
  url: URL, body: () => Promise<unknown>) {
  const path = url.pathname.match(/^\/api\/operations\/library-backup(?:\/(preview|apply))?$/);
  if (!path) return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '资料库备份与恢复由工作区管理员操作。', 403);
  if (method === 'GET' && !path[1]) {
    return { status: 200, data: await store.export(principal, scope.parse(Object.fromEntries(url.searchParams))), attachment: true };
  }
  if (method === 'POST' && path[1] === 'preview') {
    const input = preview.parse(await body());
    return { status: 200, data: await store.preview(principal, input.backup, input.sections) };
  }
  if (method === 'POST' && path[1] === 'apply') {
    const { backup, ...options } = apply.parse(await body());
    return { status: 200, data: await store.apply(principal, backup, options) };
  }
  return null;
}
