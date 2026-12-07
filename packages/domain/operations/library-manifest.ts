import { z } from 'zod';
import { AppError } from '../../contracts/index.ts';
import { MAX_GROUP_BYTES, MAX_GROUPS, MAX_ITEMS } from '../knowledge/index.ts';
import { stableHash } from './manifest.ts';

export const libraryBackupFormat = 'jaryn-web-library-backup';
export const maxLibraryBackupBytes = 16 * 1024 * 1024;
export const libraryImportSections = ['projects', 'memoryGroups'] as const;
export type LibraryImportSection = (typeof libraryImportSections)[number];

const id = z.guid();
const date = z.iso.datetime({ offset: true }).refine(value => {
  const timestamp = new Date(value);
  return Number.isFinite(timestamp.getTime()) && timestamp.getUTCFullYear() >= 1 && timestamp.getUTCFullYear() <= 9999;
});
const times = { createdAt: date, updatedAt: date };
const invalid = () => new AppError('backup_invalid', '资料库备份的格式或数据关系无效。', 400);
const tooLarge = () => new AppError('backup_too_large', '资料库备份超过 16 MiB 上限。', 413);

function boundedText(max: number, allowEmpty = false) {
  return z.string().refine(value => {
    if (value.length > max * 2 || !value.isWellFormed() || value.includes('\0') || !allowEmpty && !value.trim()) return false;
    let scalars = 0;
    for (const _ of value) if (++scalars > max) return false;
    return true;
  });
}

function groups(maxContent: number) {
  return z.array(z.strictObject({
    id, name: boundedText(80), description: boundedText(500, true), ...times,
    items: z.array(z.strictObject({ id, title: boundedText(160), content: boundedText(maxContent), ...times })).max(MAX_ITEMS),
  })).max(MAX_GROUPS);
}

const document = z.strictObject({
  format: z.literal(libraryBackupFormat), version: z.literal(1), createdAt: date,
  sections: z.strictObject({ projects: groups(100_000), memoryGroups: groups(12_000) }),
  integrity: z.strictObject({ algorithm: z.literal('sha256'), digest: z.string().regex(/^[0-9a-f]{64}$/) }),
});

export type LibraryBackup = z.infer<typeof document>;
export type LibraryGroup = LibraryBackup['sections']['projects'][number];

function requireSize(json: string) {
  if (Buffer.byteLength(json, 'utf8') > maxLibraryBackupBytes) throw tooLarge();
}

function requireObjectSize(value: unknown) {
  let json: string | undefined;
  try { json = JSON.stringify(value); } catch { throw invalid(); }
  if (json === undefined) throw invalid();
  requireSize(json);
}

function validated(input: unknown) {
  const result = document.safeParse(input);
  if (!result.success) throw invalid();
  return result.data;
}

function validateRelations(sections: LibraryBackup['sections']) {
  const ids = new Set<string>();
  function visit(row: { id: string; createdAt: string; updatedAt: string }) {
    const normalizedId = row.id.toLowerCase();
    if (ids.has(normalizedId) || Date.parse(row.updatedAt) < Date.parse(row.createdAt)) throw invalid();
    ids.add(normalizedId);
  }

  for (const section of libraryImportSections) {
    for (const group of sections[section]) {
      visit(group);
      let bytes = 0;
      for (const item of group.items) {
        visit(item);
        bytes += Buffer.byteLength(item.content, 'utf8');
        if (bytes > MAX_GROUP_BYTES) throw invalid();
      }
    }
  }
}

export function parseLibraryBackup(input: unknown): LibraryBackup {
  if (typeof input === 'string') {
    requireSize(input);
    try { input = JSON.parse(input); } catch { throw invalid(); }
  } else requireObjectSize(input);
  const backup = validated(input);
  const { integrity, ...content } = backup;
  if (stableHash(content) !== integrity.digest) throw new AppError('backup_checksum_mismatch', '备份校验值与内容不匹配。', 400);
  validateRelations(backup.sections);
  return backup;
}

export function createLibraryBackup(sections: LibraryBackup['sections'], createdAt: string): LibraryBackup {
  const input = {
    format: libraryBackupFormat, version: 1, createdAt, sections,
    integrity: { algorithm: 'sha256', digest: '0'.repeat(64) },
  };
  requireObjectSize(input);
  const { integrity, ...content } = validated(input);
  validateRelations(content.sections);
  // The checksum detects corruption of this exact payload. Workspace access
  // and restore authorization are checked separately by the import store.
  return { ...content, integrity: { ...integrity, digest: stableHash(content) } };
}
