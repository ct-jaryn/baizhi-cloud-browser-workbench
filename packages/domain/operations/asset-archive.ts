import { z } from 'zod';
import { AppError } from '../../contracts/index.ts';
import type { AssetItem } from '../assets/index.ts';
import { ASSET_MAX_BYTES, hashAsset, normalizeRestoredAsset } from '../assets/file.ts';

export const assetArchiveFormat = 'jaryn-web-asset-backup';
const magic = Buffer.from('JARYNAS1', 'ascii');
const headerBytes = magic.length + 4;
const maxMetadataBytes = 4096;
export const maxAssetArchiveBytes = headerBytes + maxMetadataBytes + ASSET_MAX_BYTES;
const timestamp = z.iso.datetime({ precision: 3 }).refine(value => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.getUTCFullYear() >= 1 && date.toISOString() === value;
});
const metadata = z.strictObject({
  format: z.literal(assetArchiveFormat),
  sourceAssetId: z.guid().transform(value => value.toLowerCase()),
  filename: z.string().min(1).max(240),
  mime: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp']),
  size: z.number().int().min(1).max(ASSET_MAX_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: timestamp,
});
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const invalid = () => new AppError('asset_backup_invalid', '请选择格式有效的 Jaryn 素材备份。', 400);
const integrity = () => new AppError('asset_backup_integrity', '备份中的图片内容与校验值不一致。', 400);

export function createAssetArchive(item: AssetItem, bytes: Buffer): Buffer {
  const { id, filename, mime, size, sha256, createdAt } = item;
  const manifest = metadata.safeParse({ format: assetArchiveFormat, sourceAssetId: id, filename, mime, size, sha256, createdAt });
  const brokenAsset = () => new AppError('asset_integrity_failed', '素材内容校验失败。', 503);
  if (!manifest.success) throw brokenAsset();
  try { normalizeRestoredAsset({ ...manifest.data, bytes }); }
  catch (error) { if (error instanceof AppError) throw brokenAsset(); throw error; }
  const encoded = Buffer.from(JSON.stringify(manifest.data), 'utf-8');
  const header = Buffer.allocUnsafe(headerBytes);
  magic.copy(header);
  header.writeUInt32BE(encoded.length, magic.length);
  return Buffer.concat([header, encoded, bytes]);
}

export function readAssetArchive(archive: Buffer) {
  if (archive.length > maxAssetArchiveBytes) throw new AppError('request_too_large', '素材备份超过允许的文件大小。', 413);
  if (archive.length <= headerBytes || !archive.subarray(0, magic.length).equals(magic)) throw invalid();
  const metadataBytes = archive.readUInt32BE(magic.length);
  if (!metadataBytes || metadataBytes > maxMetadataBytes || metadataBytes >= archive.length - headerBytes) throw invalid();
  let candidate: unknown;
  try { candidate = JSON.parse(utf8.decode(archive.subarray(headerBytes, headerBytes + metadataBytes))); }
  catch { throw invalid(); }
  const parsed = metadata.safeParse(candidate);
  if (!parsed.success) throw invalid();
  const { format: _, ...manifest } = parsed.data;
  const bytes = archive.subarray(headerBytes + metadataBytes);
  try { normalizeRestoredAsset({ ...manifest, bytes }); }
  catch (error) {
    if (error instanceof AppError) throw integrity();
    throw error;
  }
  return { ...manifest, bytes, digest: hashAsset(archive) };
}
