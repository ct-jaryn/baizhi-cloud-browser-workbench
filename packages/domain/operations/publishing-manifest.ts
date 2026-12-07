import { z } from 'zod';
import { AppError } from '../../contracts/index.ts';
import { ASSET_MAX_BYTES } from '../assets/file.ts';
import { publicationDraftSchema } from '../publishing/draft-schema.ts';
import { getPublishingAdapter } from '../publishing/platforms.ts';
import { publicationDraftAssetRefs } from '../publishing/submission.ts';
import { stableHash } from './manifest.ts';

export const publishingBackupFormat = 'jaryn-web-publishing-backup';
export const maxPublishingBackupBytes = 16 * 1024 * 1024;

const id = z.guid();
const date = z.iso.datetime({ offset: true }).refine(value => {
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && time.getUTCFullYear() >= 1 && time.getUTCFullYear() <= 9999;
});
const validText = (value: string) => value.isWellFormed() && !value.includes('\0');
const requiredText = (max: number) => z.string().max(max).refine(value => validText(value) && value.trim().length > 0);
const revision = z.number().int().min(1).max(2_147_483_647);
const digestPattern = /^[a-f0-9]{64}$/;
const dates = { createdAt: date, updatedAt: date };

const account = z.strictObject({ id, platformId: z.string().max(80).refine(value => getPublishingAdapter(value) !== null),
  platformAccountId: requiredText(1024), displayName: requiredText(200) });
const draft = z.strictObject({ id, content: publicationDraftSchema.refine(value => validText(value.title) && validText(value.body)), revision,
  state: z.enum(['draft', 'archived', 'authorized', 'submitting', 'unknown', 'submitted', 'published', 'rejected']), ...dates,
  potentiallyDispatched: z.boolean() });
const plan = z.strictObject({ id, label: requiredText(200), draftIds: z.array(id).min(1).max(100), revision, ...dates,
  status: z.enum(['draft', 'paused', 'archived']) });
const asset = z.strictObject({ id, sha256: z.string().regex(digestPattern),
  mime: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp']), size: z.number().int().min(1).max(ASSET_MAX_BYTES) });

function rows<S extends z.ZodType>(schema: S) {
  // Decode one row at a time so a malformed large array does not accumulate
  // an error object for every element within the byte budget.
  return z.custom<unknown[]>(Array.isArray).transform((input, context) => {
    const values: z.output<S>[] = [];
    for (const row of input) {
      const parsed = schema.safeParse(row);
      if (!parsed.success) {
        context.addIssue({ code: 'custom', message: 'invalid archive row' });
        return z.NEVER;
      }
      values.push(parsed.data);
    }
    return values;
  });
}

const payload = z.strictObject({ account, drafts: rows(draft), plans: rows(plan), assets: rows(asset) });
const document = payload.extend({ format: z.literal(publishingBackupFormat), version: z.literal(1),
  integrity: z.strictObject({ algorithm: z.literal('sha256'), digest: z.string().regex(digestPattern) }) });

export type PublishingBackupInput = z.infer<typeof payload>;
export type PublishingBackup = z.infer<typeof document>;

const invalid = () => new AppError('backup_invalid', '发文档案的格式或数据关系无效。', 400);
const tooLarge = () => new AppError('backup_too_large', '发文档案超过 16 MiB 上限。', 413);

function requireSize(json: string) {
  if (Buffer.byteLength(json, 'utf8') > maxPublishingBackupBytes) throw tooLarge();
}

function requireObjectSize(value: unknown) {
  let json: string | undefined;
  try { json = JSON.stringify(value); } catch { throw invalid(); }
  if (json === undefined) throw invalid();
  requireSize(json);
}

function requirePlainData(input: unknown) {
  const pending = [input];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (Object.hasOwn(value, '__proto__') || (Array.isArray(value) ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)) {
      throw invalid();
    }
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      if (child && typeof child === 'object') pending.push(child);
    }
  }
}

function validateRelations(data: PublishingBackupInput) {
  const usedIds = new Set([data.account.id.toLowerCase()]);
  function unique(value: string, ids: Set<string>) {
    const key = value.toLowerCase();
    if (ids.has(key)) throw invalid();
    ids.add(key);
  }
  function dated(row: { id: string; createdAt: string; updatedAt: string }) {
    unique(row.id, usedIds);
    if (Date.parse(row.updatedAt) < Date.parse(row.createdAt)) throw invalid();
  }

  const draftIds = new Set<string>();
  const references = new Set<string>();
  for (const row of data.drafts) {
    dated(row);
    draftIds.add(row.id.toLowerCase());
    if (row.content.dayuCover !== undefined && data.account.platformId !== 'dayu' ||
        row.content.baijiahaoAdditionalCoverRefs !== undefined && data.account.platformId !== 'baijiahao') throw invalid();
    for (const ref of publicationDraftAssetRefs(row.content)) references.add(ref.toLowerCase());
  }
  for (const row of data.plans) {
    dated(row);
    const members = new Set<string>();
    for (const member of row.draftIds) {
      if (!draftIds.has(member.toLowerCase())) throw invalid();
      unique(member, members);
    }
  }
  for (const row of data.assets) {
    unique(row.id, usedIds);
    if (!references.has(row.id.toLowerCase())) throw invalid();
  }
}

export function parsePublishingBackup(input: unknown): PublishingBackup {
  if (typeof input === 'string') {
    requireSize(input);
    try { input = JSON.parse(input); } catch { throw invalid(); }
  } else requireObjectSize(input);
  requirePlainData(input);
  const result = document.safeParse(input);
  if (!result.success) throw invalid();
  const { integrity, ...content } = result.data;
  if (stableHash(content) !== integrity.digest) throw new AppError('backup_checksum_mismatch', '备份校验值与内容不匹配。', 400);
  validateRelations(content);
  return result.data;
}

export function createPublishingBackup(input: PublishingBackupInput): PublishingBackup {
  requireObjectSize(input);
  requirePlainData(input);
  const result = payload.safeParse(input);
  if (!result.success) throw invalid();
  validateRelations(result.data);
  const content = { format: publishingBackupFormat, version: 1, ...result.data } as const;
  const backup: PublishingBackup = { ...content, integrity: { algorithm: 'sha256', digest: stableHash(content) } };
  requireObjectSize(backup);
  return backup;
}
