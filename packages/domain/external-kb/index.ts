import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import type { AssetObjects } from '../assets/index.ts';
import { ExternalKbRemote, kindForMime, mediaMaxBytes, normalizedMime } from './remote.ts';
import type { MediaKind, SourceAuth } from './remote.ts';

export { ExternalKbRemote, IMAGE_MAX_BYTES, INDEX_MAX_BYTES, VIDEO_MAX_BYTES } from './remote.ts';
export type { MediaKind, SourceAuth } from './remote.ts';
export interface ExternalKbSourceInput { name: string; indexUrl: string; mediaTypes?: MediaKind[]; auth?: SourceAuth | null }
export interface ExternalKbFilter { sourceId?: string; kind?: MediaKind; query?: string; limit?: number; offset?: number }
interface Counts { added: number; updated: number; removed: number; skipped: number; truncated: number }
export type ExternalKbSync = (Counts & { status: 'succeeded'; at: string }) | { status: 'failed'; at: string; errorCode: string };
export interface ExternalKbSource {
  id: string; name: string; indexUrl: string; mediaTypes: MediaKind[]; authConfigured: boolean;
  itemCount: number; lastSync: ExternalKbSync | null; createdAt: string; updatedAt: string;
}
export interface ExternalKbItem {
  id: string; sourceId: string; kind: MediaKind; mime: string | null; title: string; description: string; tags: string[];
  filename: string; size: number | null; cached: boolean; sha256: string | null; createdAt: string; updatedAt: string;
}

interface SourceRow {
  id: string; org_id: string; name: string; index_url: string; media_types: MediaKind[];
  auth_header: string | null; auth_encrypted: string | null; revision: number; item_count?: number;
  sync_token: string | null; sync_until: Date | null; last_sync: ExternalKbSync | null; created_at: Date; updated_at: Date;
}
interface Entry {
  remote_url: string; kind: MediaKind; mime: string | null; title: string; description: string; tags: string[];
  filename: string; declared_size: number | null;
}
interface ItemRow extends Entry {
  id: string; source_id: string; object_id: string | null; object_mime: string | null; object_size: number | null;
  object_sha256: string | null; created_at: Date; updated_at: Date;
}
interface Options {
  allowedOrigins: readonly string[]; encryptionKey?: string; objects: AssetObjects; remote?: ExternalKbRemote;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = new Set(['image', 'video']);
const MAX_SOURCES = 20;
const MAX_ITEMS = 500;
const MAX_INDEX_ROWS = 2000;
const iso = (value: Date) => new Date(value).toISOString();
const notFound = () => new AppError('external_kb_not_found', '来源或媒体不存在。', 404);
const invalid = () => new AppError('external_kb_invalid_args', '外部知识库参数无效。', 400);
const storageError = () => new AppError('external_kb_storage_unavailable', '媒体存储暂不可用。', 503);
const changed = () => new AppError('external_kb_changed', '来源或媒体已更新，请刷新后再试。', 409);

function admin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '仅组织管理员可维护外部知识库。', 403);
}
function id(value: string) {
  if (typeof value !== 'string' || !UUID.test(value)) throw notFound();
  return value.toLowerCase();
}
function text(value: unknown, limit: number) {
  if (typeof value !== 'string') return '';
  return [...value.replace(/[\x00-\x1f\x7f]/g, ' ').trim()].slice(0, limit).join('');
}
function apiText(value: unknown, limit: number, optional = false) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value) || value.length > limit * 2) throw invalid();
  const trimmed = value.trim();
  if ((!trimmed && !optional) || [...trimmed].length > limit) throw invalid();
  return trimmed;
}
function kinds(input?: MediaKind[]) {
  if (input === undefined) return ['image', 'video'] as MediaKind[];
  if (!Array.isArray(input) || !input.length || input.length > 2 || input.some(kind => !KINDS.has(kind))) throw invalid();
  return [...new Set(input)].sort();
}
function sourceView(row: SourceRow): ExternalKbSource {
  const url = new URL(row.index_url);
  url.search = ''; // Source query parameters and signed media URLs stay server-side.
  return { id: row.id, name: row.name, indexUrl: url.href, mediaTypes: row.media_types, authConfigured: Boolean(row.auth_encrypted),
    itemCount: row.item_count ?? 0, lastSync: row.last_sync, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) };
}
const extension: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp',
  'image/avif': '.avif', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/ogg': '.ogv',
};
function itemView(row: ItemRow): ExternalKbItem {
  const mime = row.object_mime ?? row.mime;
  const suffix = mime ? extension[mime] ?? '.bin' : '.bin';
  const filename = ([...row.filename.replace(/\.[^.]+$/, '').replace(/[. ]+$/g, '')].slice(0, 120 - suffix.length).join('') || row.kind) + suffix;
  return { id: row.id, sourceId: row.source_id, kind: row.kind, mime,
    title: row.title, description: row.description, tags: row.tags, filename,
    size: row.object_size ?? row.declared_size, cached: Boolean(row.object_id), sha256: row.object_sha256,
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) };
}
function normalizeFilename(raw: unknown, fallback: string) {
  const name = typeof raw === 'string' ? raw.split(/[\\/]/).pop() : '';
  const clean = text(name, 120).replace(/[^\p{L}\p{N} ._()-]/gu, '_').replace(/^[. ]+|[. ]+$/gu, '');
  return clean || fallback;
}
function entriesOf(rows: unknown[], base: URL, source: SourceRow, remote: ExternalKbRemote) {
  const entries = new Map<string, Entry>();
  let skipped = 0;
  for (const raw of rows.slice(0, MAX_INDEX_ROWS)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { skipped++; continue; }
    const item = raw as Record<string, unknown>;
    let url: URL;
    try { url = remote.approved(typeof item.url === 'string' ? item.url : '', base); }
    catch { skipped++; continue; }
    const mime = normalizedMime(typeof item.mime === 'string' ? item.mime : typeof item.type === 'string' ? item.type : '');
    const fromMime = kindForMime(mime), fromKind = typeof item.kind === 'string' ? item.kind.toLowerCase() : '';
    const kind = fromMime ?? (fromKind === 'image' || fromKind === 'video' ? fromKind : undefined);
    const suppliedMime = mime && mime !== 'application/octet-stream';
    if (!kind || !source.media_types.includes(kind) || (suppliedMime && !fromMime) ||
        (fromKind && fromKind !== kind) || entries.has(url.href) ||
        (item.size !== undefined && (!Number.isSafeInteger(item.size) || (item.size as number) < 1 || (item.size as number) > mediaMaxBytes(kind)))) {
      skipped++;
      continue;
    }
    const tags = Array.isArray(item.tags) ? [...new Set(item.tags.slice(0, 32).map(tag => text(tag, 40)).filter(Boolean))].slice(0, 16) : [];
    const remoteName = url.pathname.split('/').at(-1);
    const filename = normalizeFilename(item.filename ?? remoteName, kind);
    entries.set(url.href, { remote_url: url.href, kind, mime: fromMime ? mime : null,
      title: text(item.title, 160) || filename, description: text(item.description, 1000), tags, filename,
      declared_size: typeof item.size === 'number' ? item.size : null });
  }
  return { entries: [...entries.values()], skipped, truncated: Math.max(0, rows.length - MAX_INDEX_ROWS) };
}
const sameBinary = (a: Entry, b: Entry) => a.kind === b.kind && a.mime === b.mime && a.declared_size === b.declared_size;
const sameMetadata = (a: Entry, b: Entry) => sameBinary(a, b) && a.title === b.title && a.description === b.description &&
  a.filename === b.filename && JSON.stringify(a.tags) === JSON.stringify(b.tags);
const sum = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

type AuthScope = Pick<SourceRow, 'id' | 'org_id' | 'index_url'>;
const authAad = (source: AuthScope, header: string) =>
  Buffer.from(JSON.stringify([source.org_id, source.id, new URL(source.index_url).origin, header]));

export function externalKnowledgeCredentialKey(secret: string): Buffer {
  if (Buffer.byteLength(secret) < 32) throw new Error('外部知识库加密密钥长度不足。');
  return createHmac('sha256', secret).update('jaryn:external-kb-source-auth:v1').digest();
}

export function decryptExternalKnowledgeCredential(source: AuthScope & Pick<SourceRow, 'auth_header' | 'auth_encrypted'>,
  key?: Buffer): SourceAuth | null {
  if (!source.auth_header || !source.auth_encrypted) return null;
  try {
    if (!key) throw new Error();
    const bytes = Buffer.from(source.auth_encrypted, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAAD(authAad(source, source.auth_header));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return { header: source.auth_header, value: Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8') };
  } catch {
    throw new AppError('external_kb_encryption_unavailable', '无法读取该来源的认证配置。', 503);
  }
}

export class ExternalKnowledgeRepository {
  private pool: Pool;
  private objects: AssetObjects;
  private remote: ExternalKbRemote;
  private key?: Buffer;

  constructor(pool: Pool, options: Options) {
    this.pool = pool;
    this.objects = options.objects;
    this.remote = options.remote ?? new ExternalKbRemote(options.allowedOrigins);
    if (options.encryptionKey !== undefined) this.key = externalKnowledgeCredentialKey(options.encryptionKey);
  }

  private async tx<T>(action: (db: PoolClient) => Promise<T>) {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      const value = await action(db);
      await db.query('COMMIT');
      return value;
    } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
    finally { db.release(); }
  }

  private encodeAuth(input: SourceAuth | null | undefined, source: AuthScope) {
    if (!input) return { auth_header: null, auth_encrypted: null };
    const header = typeof input.header === 'string' ? input.header.trim().toLowerCase() : '';
    const value = input.value;
    if (!/^authorization$|^x-[a-z0-9-]{1,57}$/.test(header) || /^(x-forwarded-|x-real-ip$|x-baizhiyun-)/.test(header) ||
        typeof value !== 'string' || !value.trim() || value.length > 8192 || !/^[\x20-\x7e]+$/.test(value) ||
        new URL(source.index_url).protocol !== 'https:') throw invalid();
    if (!this.key) throw new AppError('external_kb_encryption_unavailable', '实例未配置外部知识库凭据加密。', 503);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(authAad(source, header));
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return { auth_header: header, auth_encrypted: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url') };
  }

  private decodeAuth(source: SourceRow): SourceAuth | null {
    return decryptExternalKnowledgeCredential(source, this.key);
  }

  private async source(db: Pool | PoolClient, principal: Principal, sourceId: string, lock?: 'SHARE' | 'UPDATE') {
    const { rows: [row] } = await db.query<SourceRow>(`SELECT s.* FROM cloud_external_kb_sources s
      WHERE org_id = $1 AND id = $2${lock ? ' FOR ' + lock + ' OF s' : ''}`, [principal.orgId, id(sourceId)]);
    if (!row) throw notFound();
    return row;
  }

  private async sourceCount(db: Pool | PoolClient, sourceId: string) {
    const { rows: [{ count }] } = await db.query<{ count: number }>('SELECT count(*)::integer AS count FROM cloud_external_kb_items WHERE source_id = $1', [sourceId]);
    return count;
  }

  async listSources(principal: Principal): Promise<ExternalKbSource[]> {
    const { rows } = await this.pool.query<SourceRow>(`SELECT s.*, (SELECT count(*)::integer FROM cloud_external_kb_items i
      WHERE i.source_id = s.id) AS item_count FROM cloud_external_kb_sources s WHERE org_id = $1 ORDER BY updated_at DESC, id`, [principal.orgId]);
    return rows.map(sourceView);
  }

  async getSource(principal: Principal, sourceId: string): Promise<ExternalKbSource> {
    return this.tx(async db => {
      const row = await this.source(db, principal, sourceId, 'SHARE');
      return sourceView({ ...row, item_count: await this.sourceCount(db, row.id) });
    });
  }

  async createSource(principal: Principal, input: ExternalKbSourceInput): Promise<ExternalKbSource> {
    admin(principal);
    const name = apiText(input.name, 80), mediaTypes = kinds(input.mediaTypes);
    const source = { id: randomUUID(), org_id: principal.orgId, index_url: this.remote.approved(apiText(input.indexUrl, 2048)).href };
    const auth = this.encodeAuth(input.auth, source);
    return this.tx(async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['cloud_external_kb:' + principal.orgId]);
      const { rows: [{ count }] } = await db.query<{ count: number }>('SELECT count(*)::integer AS count FROM cloud_external_kb_sources WHERE org_id = $1', [principal.orgId]);
      if (count >= MAX_SOURCES) throw new AppError('external_kb_limit', '每个组织最多配置 20 个来源。', 409);
      const { rows: [row] } = await db.query<SourceRow>(`INSERT INTO cloud_external_kb_sources
        (id,org_id,actor_id,name,index_url,media_types,auth_header,auth_encrypted) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [source.id, principal.orgId, principal.actorId, name, source.index_url, mediaTypes, auth.auth_header, auth.auth_encrypted]);
      return sourceView(row);
    });
  }

  async updateSource(principal: Principal, sourceId: string, input: Partial<ExternalKbSourceInput>): Promise<ExternalKbSource> {
    admin(principal);
    return this.tx(async db => {
      const previous = await this.source(db, principal, sourceId, 'UPDATE');
      const indexUrl = input.indexUrl === undefined ? previous.index_url : this.remote.approved(apiText(input.indexUrl, 2048)).href;
      const name = input.name === undefined ? previous.name : apiText(input.name, 80);
      const mediaTypes = input.mediaTypes === undefined ? previous.media_types : kinds(input.mediaTypes);
      if (input.auth === undefined && previous.auth_encrypted &&
          new URL(indexUrl).origin !== new URL(previous.index_url).origin) {
        throw new AppError('external_kb_auth_origin_changed', '更换来源域名时，请清除或重新录入认证。', 400);
      }
      const auth = input.auth === undefined ? previous : this.encodeAuth(input.auth, { ...previous, index_url: indexUrl });
      const reset = indexUrl !== previous.index_url || JSON.stringify(mediaTypes) !== JSON.stringify(previous.media_types);
      if (reset) await this.removeItems(db, previous.id);
      const { rows: [row] } = await db.query<SourceRow>(`UPDATE cloud_external_kb_sources SET name=$2,index_url=$3,media_types=$4,
        auth_header=$5,auth_encrypted=$6,revision=revision+1,sync_token=NULL,sync_until=NULL,
        last_sync=CASE WHEN $7::boolean THEN NULL ELSE last_sync END,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
        [previous.id, name, indexUrl, mediaTypes, auth.auth_header, auth.auth_encrypted, reset]);
      return sourceView({ ...row, item_count: await this.sourceCount(db, row.id) });
    });
  }

  async deleteSource(principal: Principal, sourceId: string): Promise<void> {
    admin(principal);
    await this.tx(async db => {
      const source = await this.source(db, principal, sourceId, 'UPDATE');
      await this.removeItems(db, source.id);
      await db.query('DELETE FROM cloud_external_kb_sources WHERE id=$1', [source.id]);
    });
  }

  private async queueGarbage(db: PoolClient, ids: string[]) {
    if (!ids.length) return;
    await db.query(`INSERT INTO cloud_external_kb_garbage (id,not_before)
      SELECT id,clock_timestamp() FROM unnest($1::uuid[]) AS id ON CONFLICT (id) DO NOTHING`, [ids]);
  }

  private async removeItems(db: PoolClient, sourceId: string, ids?: string[]) {
    if (ids && !ids.length) return;
    const { rows } = await db.query<{ object_id: string | null }>(`DELETE FROM cloud_external_kb_items WHERE source_id=$1
      ${ids ? 'AND id = ANY($2::uuid[])' : ''} RETURNING object_id`, ids ? [sourceId, ids] : [sourceId]);
    await this.queueGarbage(db, rows.flatMap(row => row.object_id ? [row.object_id] : []));
  }

  async syncSource(principal: Principal, sourceId: string): Promise<Counts & { source: ExternalKbSource }> {
    admin(principal);
    const token = randomUUID();
    const source = await this.tx(async db => {
      const current = await this.source(db, principal, sourceId, 'UPDATE');
      const claimed = await db.query(`UPDATE cloud_external_kb_sources SET sync_token=$2,sync_until=clock_timestamp()+interval '40 seconds'
        WHERE id=$1 AND (sync_until IS NULL OR sync_until <= clock_timestamp())`, [current.id, token]);
      if (!claimed.rowCount) throw new AppError('external_kb_sync_busy', '该来源已在同步。', 409);
      return current;
    });
    try {
      const parsed = await this.remote.index(source.index_url, this.decodeAuth(source));
      const normalized = entriesOf(parsed.items, parsed.base, source, this.remote);
      return await this.tx(async db => {
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['cloud_external_kb:' + principal.orgId]);
        const current = await this.source(db, principal, source.id, 'UPDATE');
        if (current.revision !== source.revision || current.sync_token !== token) throw changed();
        const { rows: [{ count }] } = await db.query<{ count: number }>(`SELECT count(*)::integer AS count FROM cloud_external_kb_items
          WHERE org_id=$1 AND source_id<>$2`, [principal.orgId, source.id]);
        const selected = normalized.entries.slice(0, Math.max(0, MAX_ITEMS - count));
        const { rows: existing } = await db.query<ItemRow>('SELECT * FROM cloud_external_kb_items WHERE source_id=$1', [source.id]);
        const previous = new Map(existing.map(row => [row.remote_url, row]));
        const toWrite: (Entry & { id: string })[] = [];
        const invalidated = new Map<string, string>();
        let added = 0, updated = 0;
        for (const item of selected) {
          const old = previous.get(item.remote_url);
          previous.delete(item.remote_url);
          if (old && sameMetadata(old, item)) continue;
          if (old) {
            updated++;
            if (old.object_id && !sameBinary(old, item)) invalidated.set(old.id, old.object_id);
          } else added++;
          toWrite.push({ ...item, id: old?.id ?? randomUUID() });
        }
        await this.removeItems(db, source.id, [...previous.values()].map(row => row.id));
        if (invalidated.size) {
          await db.query(`UPDATE cloud_external_kb_items SET object_id=NULL,object_mime=NULL,object_size=NULL,object_sha256=NULL
            WHERE id = ANY($1::uuid[])`, [[...invalidated.keys()]]);
          await this.queueGarbage(db, [...invalidated.values()]);
        }
        if (toWrite.length) await db.query(`INSERT INTO cloud_external_kb_items
          (id,org_id,source_id,remote_url,kind,mime,title,description,tags,filename,declared_size)
          SELECT id,$1,$2,remote_url,kind,mime,title,description,tags,filename,declared_size
          FROM jsonb_to_recordset($3::jsonb) AS entries(id uuid,remote_url text,kind text,mime text,title text,description text,
            tags text[],filename text,declared_size integer)
          ON CONFLICT (source_id,remote_url) DO UPDATE SET
            kind=excluded.kind,mime=excluded.mime,title=excluded.title,description=excluded.description,tags=excluded.tags,
            filename=excluded.filename,declared_size=excluded.declared_size,updated_at=clock_timestamp()`,
          [principal.orgId, source.id, JSON.stringify(toWrite)]);
        const counts = { added, updated, removed: previous.size, skipped: normalized.skipped,
          truncated: normalized.truncated + normalized.entries.length - selected.length };
        const { rows: [row] } = await db.query<SourceRow>(`UPDATE cloud_external_kb_sources SET last_sync=$2,
          sync_token=NULL,sync_until=NULL,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
          [source.id, JSON.stringify({ status: 'succeeded', at: new Date().toISOString(), ...counts })]);
        return { source: sourceView({ ...row, item_count: selected.length }), ...counts };
      });
    } catch (error) {
      await this.pool.query(`UPDATE cloud_external_kb_sources SET last_sync=$3,sync_token=NULL,sync_until=NULL,updated_at=clock_timestamp()
        WHERE id=$1 AND sync_token=$2`, [source.id, token, JSON.stringify({ status: 'failed', at: new Date().toISOString(),
        errorCode: error instanceof AppError ? error.code : 'external_kb_sync_failed' })]).catch(() => {});
      if (error instanceof AppError) throw error;
      throw new AppError('external_kb_sync_failed', '索引同步未能完成。', 502);
    }
  }

  async listItems(principal: Principal, filter: ExternalKbFilter = {}): Promise<ExternalKbItem[]> {
    const source = filter.sourceId === undefined ? null : id(filter.sourceId);
    if (filter.kind !== undefined && !KINDS.has(filter.kind)) throw invalid();
    const term = filter.query === undefined ? '' : apiText(filter.query, 160, true);
    const limit = filter.limit ?? 100, offset = filter.offset ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > MAX_ITEMS) throw invalid();
    const { rows } = await this.pool.query<ItemRow>(`SELECT * FROM cloud_external_kb_items WHERE org_id=$1
      AND ($2::uuid IS NULL OR source_id=$2) AND ($3::text IS NULL OR kind=$3)
      AND ($4='' OR strpos(lower(title),lower($4))>0 OR strpos(lower(description),lower($4))>0 OR
        strpos(lower(array_to_string(tags,' ')),lower($4))>0)
      ORDER BY updated_at DESC,id LIMIT $5 OFFSET $6`, [principal.orgId, source, filter.kind ?? null, term, limit, offset]);
    return rows.map(itemView);
  }

  private async item(db: Pool | PoolClient, principal: Principal, itemId: string): Promise<ItemRow> {
    const { rows: [row] } = await db.query<ItemRow>('SELECT * FROM cloud_external_kb_items WHERE id=$1 AND org_id=$2', [id(itemId), principal.orgId]);
    if (!row) throw notFound();
    return row;
  }

  async getItem(principal: Principal, itemId: string): Promise<ExternalKbItem> {
    return itemView(await this.item(this.pool, principal, itemId));
  }

  async deleteItem(principal: Principal, itemId: string): Promise<void> {
    admin(principal);
    await this.tx(async db => {
      const item = await this.item(db, principal, itemId);
      await this.source(db, principal, item.source_id, 'UPDATE');
      await this.removeItems(db, item.source_id, [item.id]);
    });
  }

  async readItemBytes(principal: Principal, itemId: string): Promise<{ item: ExternalKbItem; bytes: Buffer; mime: string; fromCache: boolean }> {
    const original = await this.tx(async db => {
      const snapshot = await this.item(db, principal, itemId);
      const source = await this.source(db, principal, snapshot.source_id, 'SHARE');
      const row = await this.item(db, principal, itemId);
      const bytes = row.object_id && row.object_size ? await this.objects.read(row.object_id, row.object_size).catch(() => null) : null;
      if (bytes && bytes.length === row.object_size && sum(bytes) === row.object_sha256 && row.object_mime) {
        return { source, row, cached: { item: itemView(row), bytes, mime: row.object_mime, fromCache: true } };
      }
      return { source, row, cached: null };
    });
    if (original.cached) return original.cached;
    const { source, row } = original;
    const fetched = await this.remote.media({ remoteUrl: row.remote_url, kind: row.kind, mime: row.mime }, source.index_url, this.decodeAuth(source));
    const objectId = randomUUID(), sha256 = sum(fetched.bytes);
    await this.pool.query(`INSERT INTO cloud_external_kb_garbage (id,not_before) VALUES ($1,clock_timestamp()+interval '5 minutes')`, [objectId]);
    try {
      const saved = await this.tx(async db => {
        const current = await this.source(db, principal, source.id, 'UPDATE');
        const item = await this.item(db, principal, row.id);
        if (current.revision !== source.revision || item.remote_url !== row.remote_url || !sameBinary(item, row)) throw changed();
        const intent = await db.query('SELECT id FROM cloud_external_kb_garbage WHERE id=$1 FOR UPDATE', [objectId]);
        if (!intent.rowCount) throw storageError();
        await this.objects.put(objectId, fetched.bytes).catch(() => { throw storageError(); });
        const { rows: [stored] } = await db.query<ItemRow>(`UPDATE cloud_external_kb_items
          SET object_id=$2,object_mime=$3,object_size=$4,object_sha256=$5 WHERE id=$1 RETURNING *`,
          [item.id, objectId, fetched.mime, fetched.bytes.length, sha256]);
        await this.queueGarbage(db, item.object_id ? [item.object_id] : []);
        await db.query('DELETE FROM cloud_external_kb_garbage WHERE id=$1', [objectId]);
        return stored;
      });
      return { item: itemView(saved), ...fetched, fromCache: false };
    } catch (error) {
      await this.clean(1, objectId).catch(() => {});
      throw error;
    }
  }

  collectGarbage(limit = 25): Promise<{ removed: number; deferred: number }> {
    return this.clean(Number.isSafeInteger(limit) ? Math.max(1, Math.min(100, limit)) : 25);
  }

  private clean(limit: number, only?: string) {
    return this.tx(async db => {
      const { rows } = await db.query<{ id: string }>(`SELECT g.id FROM cloud_external_kb_garbage g
        WHERE NOT EXISTS (SELECT 1 FROM cloud_external_kb_items i WHERE i.object_id=g.id) AND
        ${only ? 'g.id=$2' : 'g.not_before<=clock_timestamp()'}
        ORDER BY g.not_before,g.id LIMIT $1 FOR UPDATE SKIP LOCKED`, only ? [limit, only] : [limit]);
      const result = { removed: 0, deferred: 0 };
      for (const row of rows) {
        try { await this.objects.remove(row.id); }
        catch {
          await db.query("UPDATE cloud_external_kb_garbage SET not_before=clock_timestamp()+interval '1 minute' WHERE id=$1", [row.id]);
          result.deferred++;
          continue;
        }
        await db.query('DELETE FROM cloud_external_kb_garbage WHERE id=$1', [row.id]);
        result.removed++;
      }
      return result;
    });
  }
}
