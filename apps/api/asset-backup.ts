import type { IncomingHttpHeaders } from 'node:http';
import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { maxAssetArchiveBytes } from '../../packages/domain/operations/asset-archive.ts';
import type { AssetRestoreStore } from '../../packages/domain/operations/asset-restore.ts';

const libraryQuery = z.strictObject({ libraryId: z.guid() });

export async function assetBackupRoutes(store: AssetRestoreStore | undefined, principal: Principal, method: string | undefined,
  url: URL, headers: IncomingHttpHeaders, upload: () => Promise<Buffer>) {
  const exportPath = method === 'GET' && /^\/api\/asset-backup\/export\/([^/]+)$/.exec(url.pathname);
  const operation = method === 'POST' && /^\/api\/asset-backup\/(preview|apply)$/.exec(url.pathname)?.[1];
  if (!exportPath && !operation) return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '素材备份与恢复由工作区管理员操作。', 403);
  if (!store) throw new AppError('asset_storage_unavailable', '请配置私有素材目录。', 503);
  if (exportPath) {
    const assetId = z.guid().parse(exportPath[1]).toLowerCase();
    return { status: 200, file: { name: `jaryn-asset-${assetId}.jaryn-asset`, bytes: await store.export(principal, assetId) } };
  }
  const { libraryId } = libraryQuery.parse(Object.fromEntries(url.searchParams));
  const type = headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  const encoding = headers['content-encoding']?.trim().toLowerCase();
  if (type !== 'application/octet-stream' || encoding && encoding !== 'identity') {
    throw new AppError('asset_backup_invalid', '请上传未压缩的 Jaryn 素材备份文件。', 415);
  }
  if (Number(headers['content-length']) > maxAssetArchiveBytes) {
    throw new AppError('request_too_large', '素材备份超过允许的文件大小。', 413);
  }
  if (operation === 'preview') return { status: 200, data: await store.preview(principal, libraryId, await upload()) };
  const previewId = z.uuid().parse(headers['x-backup-preview-id']), requestId = z.uuid().parse(headers['x-backup-request-id']);
  return { status: 200, data: await store.apply(principal, libraryId, await upload(), { previewId, requestId }) };
}
