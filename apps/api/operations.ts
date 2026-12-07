import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { OperationsImportStore, OperationsStore } from '../../packages/domain/operations/index.ts';
import { idempotencyKey } from './external.ts';

export async function operationsRoutes(operations: OperationsStore, importer: OperationsImportStore, principal: Principal, method: string | undefined, url: URL, body: () => Promise<unknown>) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '运维记录由工作台管理员查询。', 403);
  const path = url.pathname.slice('/api/operations/'.length);
  if (path === 'audit' && method === 'GET') {
    const parsed = z.object({
      source: z.enum(['access', 'publishing', 'task', 'automation', 'collection', 'operations']).optional(),
      before: z.string().max(400).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    }).parse(Object.fromEntries(url.searchParams));
    return { status: 200, data: await operations.listAudit(principal, parsed) };
  }
  if (path === 'backup' && method === 'GET') return { status: 200, data: await operations.exportBackup(principal), attachment: true };
  if (path === 'backup/preview' && method === 'POST') {
    const result = await operations.dryRunImport(principal, await body());
    return { status: 200, data: result };
  }
  const sections = z.array(z.enum(['schedules', 'collectionConfig', 'collectionData'])).min(1).max(3)
    .refine(value => new Set(value).size === value.length);
  if (path === 'backup/config-preview' && method === 'POST') {
    const input = z.object({ backup: z.unknown(), sections }).parse(await body());
    await operations.dryRunImport(principal, input.backup, input.sections);
    return { status: 200, data: await importer.preview(principal, input.backup, input.sections) };
  }
  if (path === 'backup/config-apply' && method === 'POST') {
    const input = z.object({ backup: z.unknown(), confirm: z.literal(true), sections,
      expectedDigest: z.string().regex(/^[a-f0-9]{64}$/), requestId: idempotencyKey,
    }).parse(await body());
    const { backup, ...options } = input;
    return { status: 200, data: await importer.apply(principal, backup, options) };
  }
  return null;
}
