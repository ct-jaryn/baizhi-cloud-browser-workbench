import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../contracts/index.ts';
import { normalizeCadence, normalizeTimezone } from '../automation/clock.ts';
import { dedupeFieldNames, normalizeRecord, normalizeSources, validateFields } from '../collection/data.ts';
import type { Field } from '../collection/data.ts';

export const backupFormat = 'jaryn-web-business-backup';
export const maxSectionRows = 5000;
export const maxBackupBytes = 16 * 1024 * 1024;

// Configuration and collected records can contain a user-supplied credential.
// Secret-named fields and common credential formats are removed in addition to
// allowlisting DB projections that exclude all actual credential columns.
const secretName = /(?:password|passwd|secret|bearer|credential|authorization|(?:api|access|refresh|agent|cdp|control|session|view|handoff|proxy)[_ -]?(?:key|token|ticket|url|pass|digest)|cookie|private[_ -]?key|密钥|密码|令牌|凭据)/i;
const tokenLike = /(?:jaryn_(?:agent|key)_[\da-f]{32,}|\bBearer\s+[^\s,;]+|\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|AKIA[A-Z0-9]{16})\b|\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)/gi;
const assignment = /((?:[a-z0-9_-]*(?:password|passwd|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|authorization|secret|cookie)|密钥|密码|令牌)\s*[:=：]\s*)(?!\[已隐藏凭据\])[^\s,;\]}>]+/gi;
const url = /(?:https?|wss?):\/\/[^\s<>"'`\])}]+/gi;
const controlPath = /(?:\/)(?:cdp|control|devtools|viewer|view-links?|handoff|handover)(?:[/?#]|$)/i;

export function safeText(value: string, change = () => {}): string {
  return value.replace(url, match => {
    const address = match.replace(/[.,;!。；，！]+$/u, '');
    const suffix = match.slice(address.length);
    let safe: string;
    try {
      const parsed = new URL(address);
      if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:' || controlPath.test(parsed.pathname) || parsed.hostname.endsWith('.app.baizhi.cloud') &&
          (/\b(?:view|watch|share|token|control|handoff)/i.test(parsed.pathname) || parsed.search || parsed.hash)) safe = '[已隐藏连接地址]';
      else {
        const hadSecrets = Boolean(parsed.username || parsed.password || parsed.search || parsed.hash);
        parsed.username = ''; parsed.password = ''; parsed.search = ''; parsed.hash = '';
        safe = hadSecrets ? parsed.href : address;
      }
    } catch { safe = '[已隐藏无效地址]'; }
    if (safe !== address) change();
    return safe + suffix;
  }).replace(tokenLike, () => { change(); return '[已隐藏凭据]'; })
    .replace(assignment, (_match, prefix: string) => { change(); return `${prefix}[已隐藏凭据]`; });
}

export function scrub(value: unknown, change: () => void): unknown {
  if (typeof value === 'string') return safeText(value, change);
  if (Array.isArray(value)) return value.map(item => scrub(item, change));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (secretName.test(key)) { if (item !== null) change(); return [key, null]; }
    return [key, scrub(item, change)];
  }));
  return value;
}

export function safeSource(value: string, change: () => void): string | null {
  if (!value.includes('@')) return safeText(value, change);
  try {
    const url = new URL(value);
    if (url.username || url.password) { change(); return null; }
  } catch { /* The normal validator handles invalid URLs. */ }
  return safeText(value, change);
}

export function stableHash(value: unknown): string {
  const encoded = JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  return createHash('sha256').update(encoded).digest('hex');
}

const id = z.uuid();
const iso = z.iso.datetime({ offset: true });
const integer = z.number().int().nonnegative();
const positive = z.number().int().positive();
const small = z.string().max(250);
const wide = z.string().max(16000);
const mode = z.enum(['agent', 'external']);
const taskStatus = z.enum(['done', 'failed', 'cancelled', 'unknown']);
const fields = z.array(z.object({ name: z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_]*$/), label: small.optional(),
  type: z.enum(['string','number','boolean','datetime','array<string>']), required: z.boolean().optional(), unique: z.boolean().optional(),
  maxLength: integer.optional(), maxItems: integer.optional(), minimum: z.number().optional(), maximum: z.number().optional() }).strict()).min(1).max(50);
const value = z.union([z.string().max(100_000), z.number(), z.boolean(), z.array(z.string().max(100_000)).max(10_000), z.null()]);
const digest = z.string().regex(/^[a-f\d]{64}$/);
const identity = z.string().regex(/^sha256:[a-f\d]{64}$/);
const withTime = { createdAt: iso, updatedAt: iso };
const taskModeId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);
const scheduleVariant = z.strictObject({ title: small, goal: wide, requiresRebind: z.boolean(), taskModeId: taskModeId.nullable().optional() });
const variantIndex = integer.max(7);
const schedules = z.strictObject({ id, title: small, goal: wide, timezone: small, cadence: z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('cron'), expression: z.string().max(160) }),
  z.strictObject({ kind: z.literal('interval'), minutes: positive }),
  z.strictObject({ kind: z.literal('random'), start: small, end: small, count: positive, minGap: positive }),
]), wasEnabled: z.boolean(), requiresRebind: z.boolean().optional(), deletedAt: iso.nullable(), revision: positive, ...withTime,
  variants: z.array(scheduleVariant).min(2).max(8).optional(), rotation: z.enum(['ordered','random','fanout']).optional(),
  taskModeId: taskModeId.optional() });
const collectionTask = z.strictObject({ id, datasetId: id, schemaVersion: positive, name: small, instructions: wide,
  entryUrls: z.array(z.string().max(2048).nullable()).min(1).max(100), allowedHosts: z.array(z.string().max(250)).min(1).max(100),
  writePolicy: z.enum(['upsert','insert_only','append']), wasEnabled: z.boolean(), requiresRebind: z.boolean().optional(),
  maxRecordsPerRun: positive.max(10000), revision: positive, ...withTime });

const rows = <S extends z.ZodType>(item: S) => z.array(item).max(maxSectionRows);
const sections = z.strictObject({
  tasks: rows(z.strictObject({ id, mode, status: taskStatus, ...withTime })),
  schedules: rows(schedules),
  scheduleRuns: rows(z.strictObject({ id, scheduleId: id, taskId: id.nullable(), trigger: z.enum(['automatic','manual']), scheduledAt: iso,
    status: z.enum(['dispatched','cancelled','failed','skipped']), ...withTime,
    variant: z.strictObject({ index: variantIndex, title: small }).optional(),
    batch: z.strictObject({ id, size: positive.min(2).max(8) }).optional() })),
  collectionDatasets: rows(z.strictObject({ id, name: small, description: wide, dedupeFields: z.array(z.string().max(64)).min(1).max(3),
    currentSchemaVersion: integer, revision: positive, ...withTime })),
  collectionSchemas: rows(z.strictObject({ datasetId: id, version: positive, fields, schemaHash: digest, createdAt: iso })),
  collectionTasks: rows(collectionTask),
  collectionRuns: rows(z.strictObject({ id, taskId: id, datasetId: id, schemaVersion: positive,
    status: z.enum(['completed','partial','failed','recoverable','stopped']), endedAt: iso.nullable(), ...withTime })),
  collectionRecords: rows(z.strictObject({ id, datasetId: id, schemaVersion: positive, identityKey: identity.nullable(), contentHash: identity,
    data: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), value), sourceUrl: z.string().max(2048).nullable(),
    firstSeenRunId: id, lastSeenRunId: id, deletedAt: iso.nullable(), ...withTime })),
  publishingAccounts: rows(z.strictObject({ id, platformId: small, platformAccountId: z.string().max(1024), displayName: small,
    verifiedAt: iso, archived: z.boolean(), revision: positive, ...withTime })),
  publishingDrafts: rows(z.strictObject({ id, accountId: id, title: z.string().max(300), bodyFormat: z.enum(['plain','markdown']), bodyCharacters: integer,
    revision: positive, state: z.enum(['draft','archived','authorized','submitting','unknown','submitted','published','rejected']), ...withTime })),
  publishingPlans: rows(z.strictObject({ id, accountId: id, label: small, draftIds: z.array(id).max(500),
    status: z.enum(['draft','paused','archived']), revision: positive, ...withTime })),
  assetLibraries: rows(z.strictObject({ id, name: small, description: small, ...withTime })),
  assetItems: rows(z.strictObject({ id, libraryId: id, filename: small,
    mime: z.enum(['image/jpeg','image/png','image/gif','image/webp','image/bmp']), size: positive, sha256: digest, createdAt: iso })),
});
const document = z.strictObject({ format: z.literal(backupFormat), version: z.literal(1), createdAt: iso, sections,
  redactions: integer, integrity: z.strictObject({ algorithm: z.literal('sha256'), digest }) });

export type BusinessBackup = z.infer<typeof document>;
export type Section = keyof BusinessBackup['sections'];
export type BackupCounts = Record<Section, number>;
export const sectionNames = Object.keys(sections.shape) as Section[];

export function countsOf(backup: BusinessBackup): BackupCounts {
  return Object.fromEntries(sectionNames.map(key => [key, backup.sections[key].length])) as BackupCounts;
}

const failure = () => new AppError('backup_invalid', '备份文档的格式、数据关系或安全字段无效。', 400);

function validateRelations(backup: BusinessBackup) {
  const s = backup.sections;
  const verifyUnique = (items: string[]) => {
    if (new Set(items).size !== items.length) throw failure();
    return new Set(items);
  };
  const entityIds = new Map<Section, Set<string>>();
  for (const key of sectionNames) {
    if (key === 'collectionSchemas') continue;
    entityIds.set(key, verifyUnique(s[key].map(item => (item as { id: string }).id)));
  }
  const contains = (key: Section, item: string) => {
    if (!entityIds.get(key)?.has(item)) throw failure();
  };
  const versions = new Map(s.collectionSchemas.map(schema => [`${schema.datasetId}/${schema.version}`, schema.fields]));
  if (versions.size !== s.collectionSchemas.length) throw failure();
  const datasets = new Map(s.collectionDatasets.map(dataset => [dataset.id, dataset]));
  const collectionTasks = new Map(s.collectionTasks.map(task => [task.id, task]));
  const collectionRuns = new Map(s.collectionRuns.map(run => [run.id, run]));
  const publishingDrafts = new Map(s.publishingDrafts.map(draft => [draft.id, draft]));
  for (const schedule of s.schedules) {
    normalizeCadence(schedule.cadence);
    normalizeTimezone(schedule.timezone);
    if (Boolean(schedule.variants) !== Boolean(schedule.rotation) ||
        (schedule.variants?.some(variant => variant.requiresRebind) && schedule.requiresRebind !== true)) throw failure();
  }
  const batches = new Map<string, { attributes: string; indexes: Set<number> }>();
  for (const run of s.scheduleRuns) {
    contains('schedules', run.scheduleId);
    if (run.taskId) contains('tasks', run.taskId);
    if (run.status === 'skipped' && (run.batch || run.variant)) throw failure();
    if (!run.batch) continue;
    const { id, size } = run.batch;
    const index = run.variant?.index;
    if (index === undefined || index >= size || (run.id === id) !== (index === 0)) throw failure();
    const attributes = JSON.stringify([run.scheduleId,run.trigger,run.scheduledAt,size]);
    const batch = batches.get(id) ?? { attributes, indexes: new Set<number>() };
    if (batch.attributes !== attributes || batch.indexes.has(index)) throw failure();
    batch.indexes.add(index);
    batches.set(id, batch);
  }
  for (const dataset of s.collectionDatasets) {
    dedupeFieldNames(dataset.dedupeFields);
    if (dataset.currentSchemaVersion && !versions.has(`${dataset.id}/${dataset.currentSchemaVersion}`)) throw failure();
  }
  for (const schema of s.collectionSchemas) {
    const dataset = datasets.get(schema.datasetId);
    if (!dataset || schema.version > dataset.currentSchemaVersion) throw failure();
    validateFields(schema.fields as Field[], dataset.dedupeFields);
  }
  for (const task of s.collectionTasks) {
    if (!versions.has(`${task.datasetId}/${task.schemaVersion}`)) throw failure();
    const urls = task.entryUrls.filter((url): url is string => url !== null && url !== '[已隐藏连接地址]' && url !== '[已隐藏无效地址]');
    if (urls.length) normalizeSources(urls, task.allowedHosts);
    if (urls.length !== task.entryUrls.length && !backup.redactions) throw failure();
  }
  for (const run of s.collectionRuns) {
    contains('collectionTasks', run.taskId);
    if (!versions.has(`${run.datasetId}/${run.schemaVersion}`) || collectionTasks.get(run.taskId)?.datasetId !== run.datasetId) throw failure();
  }
  for (const record of s.collectionRecords) {
    contains('collectionRuns', record.firstSeenRunId); contains('collectionRuns', record.lastSeenRunId);
    const schema = versions.get(`${record.datasetId}/${record.schemaVersion}`);
    // Content may have redactions that intentionally fail former field/identity
    // requirements. Dataset and field references still must be recognized.
    if (!schema || collectionRuns.get(record.firstSeenRunId)?.datasetId !== record.datasetId || collectionRuns.get(record.lastSeenRunId)?.datasetId !== record.datasetId ||
      Object.keys(record.data).some(name => !schema.some(field => field.name === name))) throw failure();
    if (!backup.redactions && !normalizeRecord(record.data, schema as Field[], datasets.get(record.datasetId)!.dedupeFields)) throw failure();
  }
  for (const draft of s.publishingDrafts) contains('publishingAccounts', draft.accountId);
  for (const plan of s.publishingPlans) {
    contains('publishingAccounts', plan.accountId);
    for (const draftId of plan.draftIds) {
      contains('publishingDrafts', draftId);
      if (publishingDrafts.get(draftId)?.accountId !== plan.accountId) throw failure();
    }
  }
  for (const item of s.assetItems) contains('assetLibraries', item.libraryId);
}

export function parseBackup(input: unknown): BusinessBackup {
  if (typeof input === 'string') {
    if (Buffer.byteLength(input) > maxBackupBytes) throw new AppError('backup_too_large', '备份大于 16 MiB 上限。', 413);
    try { input = JSON.parse(input); } catch { throw failure(); }
  }
  let size: number;
  try { size = Buffer.byteLength(JSON.stringify(input) ?? ''); } catch { throw failure(); }
  if (size > maxBackupBytes) throw new AppError('backup_too_large', '备份大于 16 MiB 上限。', 413);
  const result = document.safeParse(input);
  if (!result.success) throw failure();
  const { integrity, ...content } = result.data;
  if (stableHash(content) !== integrity.digest) throw new AppError('backup_checksum_mismatch', '备份校验值与内容不匹配。', 400);
  try { validateRelations(result.data); } catch { throw failure(); }
  // SHA-256 detects ordinary corruption, never establishes a trusted author.
  // Imported metadata also has to satisfy the current secret filter.
  let leaked = false;
  scrub(result.data.sections, () => { leaked = true; });
  if (leaked) throw failure();
  return result.data;
}
