import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../contracts/index.ts';

export const ASSET_MAX_BYTES = 8 * 1024 * 1024;
export const ASSET_MAX_BATCH_COUNT = 9;
export const ASSET_MAX_BATCH_BYTES = 32 * 1024 * 1024;

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const formats = [
  { mime: 'image/jpeg', extension: '.jpg', match: (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/png', extension: '.png', match: (b: Buffer) => b.subarray(0, pngSignature.length).equals(pngSignature) },
  { mime: 'image/gif', extension: '.gif', match: (b: Buffer) => ['GIF87a', 'GIF89a'].includes(b.toString('latin1', 0, 6)) },
  { mime: 'image/webp', extension: '.webp', match: (b: Buffer) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
  { mime: 'image/bmp', extension: '.bmp', match: (b: Buffer) => b.length >= 14 && b[0] === 0x42 && b[1] === 0x4d },
] as const;

export type AssetMime = (typeof formats)[number]['mime'];
export interface AssetFileInput { filename: string; mime?: string; bytes: Uint8Array; idempotencyKey?: string }
export interface RestoredAssetIdentity { filename: string; mime: AssetMime; size: number; sha256: string }
export interface RestoredAssetInput extends RestoredAssetIdentity { createdAt: string; bytes: Uint8Array }

export const hashAsset = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const invalidFile = () => new AppError('invalid_asset', '素材文件名无效。', 400);
const invalidIdentity = () => new AppError('invalid_asset', '素材与归档中的元数据不一致。', 400);
const tooLarge = () => new AppError('asset_too_large', '单份素材不得超过 8 MB。', 413);
const isoDate = z.iso.datetime({ offset: true });

function assetFilename(filename: string, extension: string) {
  if (typeof filename !== 'string' || filename.length > 1024) throw invalidFile();
  const leaf = filename.normalize('NFC').split(/[\\/]/).at(-1) ?? '';
  const clean = leaf.replace(/[^\p{L}\p{N} ._()-]+/gu, '_').replace(/^[. ]+|[. ]+$/gu, '');
  const stem = clean.replace(/\.[^.]+$/, '').replace(/[. ]+$/gu, '');
  return ([...stem].slice(0, 120 - extension.length).join('') || 'image') + extension;
}

export function isStaticJpegOrPng({ buffer, mimeType }: { buffer: Buffer; mimeType: string }) {
  if (buffer.length < 12 || mimeType !== 'image/jpeg' && mimeType !== 'image/png') return false;
  if (mimeType === 'image/jpeg') return buffer.readUInt16BE(0) === 0xffd8 && buffer.readUInt16BE(buffer.length - 2) === 0xffd9;
  if (buffer.length < 45 || buffer.readBigUInt64BE(0) !== 0x89504e470d0a1a0an || buffer.toString('ascii',12,16) !== 'IHDR') return false;
  for (let index = 8; index + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(index), kind = buffer.toString('ascii', index + 4, index + 8);
    if (index + 12 + length > buffer.length || ['acTL','fcTL','fdAT'].includes(kind)) return false;
    if (kind === 'IEND') return length === 0 && index + 12 === buffer.length;
    index += length + 12;
  }
  return false;
}

export function normalizeAssetFile(input: AssetFileInput) {
  if (!(input.bytes instanceof Uint8Array) || !input.bytes.length) throw new AppError('invalid_asset', '素材文件为空或无效。', 400);
  if (input.bytes.length > ASSET_MAX_BYTES) throw tooLarge();
  const bytes = Buffer.from(input.bytes);
  const type = formats.find(format => format.match(bytes));
  if (input.mime !== undefined && typeof input.mime !== 'string') throw new AppError('invalid_asset_type', '素材类型无效。', 415);
  const declared = input.mime?.trim().toLowerCase();
  const mime = declared === 'image/jpg' ? 'image/jpeg' : declared === 'image/x-ms-bmp' ? 'image/bmp' : declared;
  if (!type || (mime && mime !== 'application/octet-stream' && mime !== type.mime)) {
    throw new AppError('invalid_asset_type', '仅支持内容与类型一致的 JPEG、PNG、GIF、WebP 或 BMP 图片。', 415);
  }
  const filename = assetFilename(input.filename, type.extension);
  const idempotencyKey = input.idempotencyKey ?? null;
  if (idempotencyKey !== null && (typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey))) {
    throw new AppError('invalid_asset', '素材上传请求编号无效。', 400);
  }
  return { bytes, filename, mime: type.mime, size: bytes.length, sha256: hashAsset(bytes), idempotencyKey };
}

export function validateRestoredAssetIdentity(input: RestoredAssetIdentity) {
  if (!Number.isSafeInteger(input.size) || input.size < 1) throw invalidIdentity();
  if (input.size > ASSET_MAX_BYTES) throw tooLarge();
  const type = formats.find(candidate => candidate.mime === input.mime);
  const { filename } = input;
  // Preserve existing names exactly. Normal upload can leave a dot or space
  // before the extension when it truncates a long filename.
  if (!type || typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.sha256) ||
      typeof filename !== 'string' || filename.length > 240 || [...filename].length > 120 ||
      !filename.endsWith(type.extension) || /^[. ]/.test(filename) || filename.normalize('NFC') !== filename ||
      !/^[\p{L}\p{N} ._()-]+$/u.test(filename)) throw invalidIdentity();
}

export function normalizeRestoredAsset(input: RestoredAssetInput) {
  validateRestoredAssetIdentity(input);
  if (!isoDate.safeParse(input.createdAt).success || !Number.isFinite(Date.parse(input.createdAt))) {
    throw new AppError('invalid_asset', '素材创建时间无效。', 400);
  }
  const createdAt = new Date(input.createdAt).toISOString();
  if (!/^\d{4}-/.test(createdAt) || createdAt.startsWith('0000-')) {
    throw new AppError('invalid_asset', '素材创建时间无效。', 400);
  }
  const file = normalizeAssetFile({ filename: input.filename, mime: input.mime, bytes: input.bytes });
  if (file.size !== input.size || file.sha256 !== input.sha256) throw invalidIdentity();
  return { ...file, filename: input.filename, createdAt };
}
