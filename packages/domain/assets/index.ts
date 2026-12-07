import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import { ASSET_MAX_BATCH_BYTES, ASSET_MAX_BATCH_COUNT, hashAsset, normalizeAssetFile,
  normalizeRestoredAsset, validateRestoredAssetIdentity } from './file.ts';
import type { AssetFileInput, AssetMime, RestoredAssetIdentity, RestoredAssetInput } from './file.ts';
import { assetIdPattern } from './objects.ts';
import type { AssetObjects } from './objects.ts';

export { ASSET_MAX_BATCH_BYTES, ASSET_MAX_BATCH_COUNT, ASSET_MAX_BYTES } from './file.ts';
export { DiskAssetObjects } from './objects.ts';
export type { AssetFileInput, AssetMime, RestoredAssetIdentity, RestoredAssetInput } from './file.ts';
export type { AssetObjects } from './objects.ts';

const MAX_LIBRARIES = 50;
const MAX_PER_LIBRARY = 200;

type LibraryRow = { id: string; name: string; description: string; item_count?: number; created_at: Date; updated_at: Date };
type ItemRow = { id: string; library_id: string; filename: string; mime: AssetMime; size: number; sha256: string; created_at: Date };

export interface AssetLibrary { id: string; name: string; description: string; itemCount: number; createdAt: string; updatedAt: string }
export interface AssetItem { id: string; libraryId: string; filename: string; mime: AssetMime; size: number; sha256: string; createdAt: string }
export interface BrowserAsset { name: string; mimeType: AssetMime; buffer: Buffer }
export type PreparedRestoredAsset = Readonly<{ id: string }>;

const scope = 'l.org_id = $1 AND (l.actor_id = $2 OR $3::boolean)';
const scopeArgs = (p: Principal) => [p.orgId, p.actorId, p.role === 'admin'];
const libraryMissing = () => new AppError('asset_library_not_found', '素材库不存在或无权访问。', 404);
const assetMissing = () => new AppError('asset_not_found', '素材不存在或无权访问。', 404);
const storageUnavailable = () => new AppError('asset_storage_unavailable', '素材存储暂不可用。', 503);
const restoreTargetChanged = () => new AppError('asset_backup_target_changed', '目标库中的匹配素材已变化，请重新预检。', 409);
const libraryView = (row: LibraryRow): AssetLibrary => ({
  id: row.id, name: row.name, description: row.description, itemCount: row.item_count ?? 0,
  createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
});
const itemView = (row: ItemRow): AssetItem => ({
  id: row.id, libraryId: row.library_id, filename: row.filename, mime: row.mime, size: row.size, sha256: row.sha256,
  createdAt: new Date(row.created_at).toISOString(),
});

async function lockLibrary(client: PoolClient, principal: Principal, id: string, write: boolean) {
  if (!assetIdPattern.test(id)) throw libraryMissing();
  const result = await client.query(`SELECT l.id FROM cloud_asset_libraries l
    WHERE ${scope} AND l.id = $4 FOR ${write ? 'UPDATE' : 'SHARE'} OF l`, [...scopeArgs(principal), id]);
  if (!result.rowCount) throw libraryMissing();
}

async function ensureItemCapacity(client: PoolClient, libraryId: string) {
  const { rows: [count] } = await client.query<{ count: number }>('SELECT count(*)::integer AS count FROM cloud_asset_items WHERE library_id = $1', [libraryId]);
  if (count.count >= MAX_PER_LIBRARY) throw new AppError('asset_library_full', '每个素材库最多保留 200 张图片。', 409);
}

async function restoreCandidate(client: PoolClient, libraryId: string, input: RestoredAssetIdentity): Promise<ItemRow | undefined> {
  const { rows: [candidate] } = await client.query<ItemRow>(`SELECT * FROM cloud_asset_items
    WHERE library_id = $1 AND filename = $2 AND mime = $3 AND size = $4 AND sha256 = $5
    ORDER BY created_at, id LIMIT 1`, [libraryId, input.filename, input.mime, input.size, input.sha256]);
  return candidate;
}

function requiredText(value: string, label: string, max: number, optional = false): string {
  if (typeof value !== 'string' || value.includes('\0') || (!optional && !value.trim()) || [...value.trim()].length > max) {
    throw new AppError('invalid_asset_library', `${label}无效。`, 400);
  }
  return value.trim();
}

export class AssetRepository {
  private pool: Pool;
  private objects: AssetObjects;
  private readonly restores = new WeakMap<PreparedRestoredAsset, { file: ReturnType<typeof normalizeRestoredAsset>; used: boolean }>();

  constructor(pool: Pool, objects: AssetObjects) {
    this.pool = pool;
    this.objects = objects;
  }

  private async transact<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async listLibraries(principal: Principal): Promise<AssetLibrary[]> {
    const result = await this.pool.query<LibraryRow>(`SELECT l.*, (SELECT count(*)::integer FROM cloud_asset_items i
      WHERE i.library_id = l.id) AS item_count FROM cloud_asset_libraries l
      WHERE ${scope} ORDER BY l.updated_at DESC, l.id`, scopeArgs(principal));
    return result.rows.map(libraryView);
  }

  createLibrary(principal: Principal, input: { name: string; description?: string }): Promise<AssetLibrary> {
    const name = requiredText(input.name, '素材库名称', 60), description = requiredText(input.description ?? '', '素材库说明', 200, true);
    return this.transact(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['cloud_asset_libraries:' + principal.orgId]);
      const { rows: [count] } = await client.query<{ count: number }>('SELECT count(*)::integer AS count FROM cloud_asset_libraries WHERE org_id = $1', [principal.orgId]);
      if (count.count >= MAX_LIBRARIES) throw new AppError('asset_library_limit', '每个组织最多保留 50 个素材库。', 409);
      const { rows: [row] } = await client.query<LibraryRow>(`INSERT INTO cloud_asset_libraries (id, org_id, actor_id, name, description)
        VALUES ($1, $2, $3, $4, $5) RETURNING *`, [randomUUID(), principal.orgId, principal.actorId, name, description]);
      return libraryView(row);
    });
  }

  listItems(principal: Principal, libraryId: string): Promise<AssetItem[]> {
    return this.transact(async client => {
      await lockLibrary(client, principal, libraryId, false);
      const result = await client.query<ItemRow>('SELECT * FROM cloud_asset_items WHERE library_id = $1 ORDER BY created_at DESC, id', [libraryId]);
      return result.rows.map(itemView);
    });
  }

  private async reserveObject() {
    const id = randomUUID();
    await this.pool.query(`INSERT INTO cloud_asset_garbage (id, not_before)
      VALUES ($1, clock_timestamp() + interval '5 minutes')`, [id]);
    return id;
  }

  async addItem(principal: Principal, libraryId: string, input: AssetFileInput): Promise<AssetItem> {
    if (!assetIdPattern.test(libraryId)) throw libraryMissing();
    const file = normalizeAssetFile(input);
    const id = await this.reserveObject();
    try {
      return await this.transact(async client => {
        const reserved = await client.query('SELECT id FROM cloud_asset_garbage WHERE id = $1 FOR UPDATE', [id]);
        if (!reserved.rowCount) throw storageUnavailable();
        await lockLibrary(client, principal, libraryId, true);
        if (file.idempotencyKey) {
          const { rows: [previous] } = await client.query<ItemRow>(`SELECT * FROM cloud_asset_items
            WHERE library_id = $1 AND idempotency_key = $2`, [libraryId, file.idempotencyKey]);
          if (previous) {
            if (previous.sha256 !== file.sha256 || previous.filename !== file.filename || previous.mime !== file.mime || previous.size !== file.size) {
              throw new AppError('idempotency_conflict', '同一上传请求编号已对应不同素材。', 409);
            }
            await client.query('DELETE FROM cloud_asset_garbage WHERE id = $1', [id]);
            return itemView(previous);
          }
        }
        await ensureItemCapacity(client, libraryId);
        await this.objects.put(id, file.bytes).catch(() => { throw storageUnavailable(); });
        const { rows: [row] } = await client.query<ItemRow>(`INSERT INTO cloud_asset_items
          (id, library_id, filename, mime, size, sha256, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [id, libraryId, file.filename, file.mime, file.size, file.sha256, file.idempotencyKey]);
        await client.query('UPDATE cloud_asset_libraries SET updated_at = clock_timestamp() WHERE id = $1', [libraryId]);
        await client.query('DELETE FROM cloud_asset_garbage WHERE id = $1', [id]);
        return itemView(row);
      });
    } catch (error) {
      // Even an ambiguous commit cannot unlink a visible asset. If cleanup
      // cannot complete now, its original durable intent remains for the janitor.
      await this.cleanup(1, [id]).catch(() => {});
      throw error;
    }
  }

  /** Reserve the object durably before opening the caller's restore transaction. */
  async prepareRestoredItem(input: RestoredAssetInput): Promise<PreparedRestoredAsset> {
    const file = normalizeRestoredAsset(input);
    const prepared = Object.freeze({ id: await this.reserveObject() });
    this.restores.set(prepared, { file, used: false });
    return prepared;
  }

  /** Inspect the exact candidate under the caller's transaction and library lock. */
  async inspectRestoredItem(client: PoolClient, principal: Principal, libraryId: string, input: RestoredAssetIdentity): Promise<string | null> {
    validateRestoredAssetIdentity(input);
    await lockLibrary(client, principal, libraryId, true);
    const candidate = await restoreCandidate(client, libraryId, input);
    if (candidate) {
      await this.verifiedBytes(candidate);
      return candidate.id;
    }
    await ensureItemCapacity(client, libraryId);
    return null;
  }

  /** Insert or reuse one item in the same transaction as its restore receipt. */
  async restoreItem(client: PoolClient, principal: Principal, libraryId: string, prepared: PreparedRestoredAsset,
    expectedItemId: string | null, verifyConfirmation?: () => Promise<void>): Promise<{ item: AssetItem; reused: boolean }> {
    if (expectedItemId !== null && (typeof expectedItemId !== 'string' || !assetIdPattern.test(expectedItemId))) throw restoreTargetChanged();
    const attempt = this.restores.get(prepared);
    if (!attempt || attempt.used) throw storageUnavailable();
    attempt.used = true;
    const { id } = prepared, { file } = attempt;
    const reserved = await client.query('SELECT id FROM cloud_asset_garbage WHERE id = $1 FOR UPDATE', [id]);
    if (!reserved.rowCount) throw storageUnavailable();
    await lockLibrary(client, principal, libraryId, true);
    await verifyConfirmation?.();
    const candidate = await restoreCandidate(client, libraryId, file);
    if ((candidate?.id ?? null) !== (expectedItemId?.toLowerCase() ?? null)) throw restoreTargetChanged();
    if (candidate) {
      await this.verifiedBytes(candidate);
      await client.query('DELETE FROM cloud_asset_garbage WHERE id = $1', [id]);
      return { item: itemView(candidate), reused: true };
    }
    await ensureItemCapacity(client, libraryId);
    await this.objects.put(id, file.bytes).catch(() => { throw storageUnavailable(); });
    const { rows: [row] } = await client.query<ItemRow>(`INSERT INTO cloud_asset_items
      (id, library_id, filename, mime, size, sha256, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [id, libraryId, file.filename, file.mime, file.size, file.sha256, file.createdAt]);
    await client.query('UPDATE cloud_asset_libraries SET updated_at = clock_timestamp() WHERE id = $1', [libraryId]);
    await client.query('DELETE FROM cloud_asset_garbage WHERE id = $1', [id]);
    return { item: itemView(row), reused: false };
  }

  /** Release the caller's PG client first. The janitor retries failed cleanup. */
  async cleanupRestoredItem(prepared: PreparedRestoredAsset): Promise<void> {
    if (this.restores.delete(prepared)) await this.cleanup(1, [prepared.id]).catch(() => {});
  }

  private async lockItemLibraries(client: PoolClient, principal: Principal, ids: string[]) {
    const result = await client.query<{ id: string }>(`SELECT l.id FROM cloud_asset_libraries l
      WHERE ${scope} AND EXISTS (
        SELECT 1 FROM cloud_asset_items i WHERE i.library_id = l.id AND i.id = ANY($4::uuid[])
      ) ORDER BY l.id FOR SHARE OF l`, [...scopeArgs(principal), ids]);
    return result.rows.map(row => row.id);
  }

  private async authorizedItems(client: PoolClient, principal: Principal, ids: string[]): Promise<ItemRow[]> {
    // Read holds every relevant library lock until its bytes are copied, in a
    // stable order. Deletion and upload take the exclusive lock on that library.
    const libraries = await this.lockItemLibraries(client, principal, ids);
    const result = await client.query<ItemRow>('SELECT * FROM cloud_asset_items WHERE id = ANY($1::uuid[]) AND library_id = ANY($2::uuid[])', [ids, libraries]);
    const items = new Map(result.rows.map(row => [row.id, row]));
    return ids.map(id => {
      const row = items.get(id);
      if (!row) throw assetMissing();
      return row;
    });
  }

  private async verifiedBytes(row: ItemRow): Promise<Buffer> {
    const bytes = await this.objects.read(row.id, row.size).catch(() => { throw storageUnavailable(); });
    if (bytes.length !== row.size || hashAsset(bytes) !== row.sha256) {
      throw new AppError('asset_integrity_failed', '素材内容校验失败。', 503);
    }
    return bytes;
  }

  /** Recheck selected immutable objects under the caller's transaction and library locks. */
  async verifyRestoredReferences(client: PoolClient, principal: Principal, candidates: { id: string; mime: AssetMime; size: number; sha256: string }[]) {
    if (!candidates.length) return new Set<string>();
    const ids = [...new Set(candidates.map(item => item.id))];
    const libraries = await this.lockItemLibraries(client, principal, ids);
    const result = await client.query<ItemRow>('SELECT * FROM cloud_asset_items WHERE id=ANY($1::uuid[]) AND library_id=ANY($2::uuid[])',
      [ids, libraries]);
    const rows = new Map(result.rows.map(row => [row.id, row]));
    const valid = new Set<string>();
    for (const candidate of candidates) {
      const row = rows.get(candidate.id);
      if (!row || row.sha256 !== candidate.sha256 || row.mime !== candidate.mime || row.size !== candidate.size || valid.has(row.id)) continue;
      try { await this.verifiedBytes(row); valid.add(row.id); }
      catch (error) {
        if (!(error instanceof AppError) || !['asset_integrity_failed', 'asset_storage_unavailable'].includes(error.code)) throw error;
      }
    }
    return valid;
  }

  async readItem(principal: Principal, assetId: string): Promise<{ item: AssetItem; bytes: Buffer }> {
    if (!assetIdPattern.test(assetId)) throw assetMissing();
    return this.transact(async client => {
      const [row] = await this.authorizedItems(client, principal, [assetId.toLowerCase()]);
      return { item: itemView(row), bytes: await this.verifiedBytes(row) };
    });
  }

  private async browserItems(client: PoolClient, principal: Principal, assetIds: readonly string[]) {
    if (!Array.isArray(assetIds) || !assetIds.length || assetIds.length > ASSET_MAX_BATCH_COUNT ||
        !assetIds.every(id => typeof id === 'string' && assetIdPattern.test(id))) {
      throw new AppError('invalid_asset_selection', '请选择 1 到 9 份有效素材。', 400);
    }
    const ids = assetIds.map(id => id.toLowerCase());
    if (new Set(ids).size !== ids.length) throw new AppError('invalid_asset_selection', '同一批次不能重复选择素材。', 400);
    const rows = await this.authorizedItems(client, principal, ids);
    if (rows.reduce((total, row) => total + row.size, 0) > ASSET_MAX_BATCH_BYTES) {
      throw new AppError('asset_batch_too_large', '单次上传素材总量不得超过 32 MB。', 413);
    }
    return rows;
  }

  async assertBrowserSelection(client: PoolClient, principal: Principal, assetIds: readonly string[]) {
    return (await this.browserItems(client, principal, assetIds)).map(({ mime, size }) => ({ mime, size }));
  }

  loadForBrowser(principal: Principal, assetIds: string[]): Promise<BrowserAsset[]> {
    return this.transact(async client => {
      const rows = await this.browserItems(client, principal, assetIds);
      const result: BrowserAsset[] = [];
      for (const row of rows) result.push({ name: row.filename, mimeType: row.mime, buffer: await this.verifiedBytes(row) });
      return result;
    });
  }

  async deleteItem(principal: Principal, assetId: string): Promise<void> {
    if (!assetIdPattern.test(assetId)) throw assetMissing();
    const id = await this.transact(async client => {
      const { rows: [item] } = await client.query<ItemRow>(`SELECT i.* FROM cloud_asset_items i JOIN cloud_asset_libraries l ON l.id = i.library_id
        WHERE ${scope} AND i.id = $4`, [...scopeArgs(principal), assetId]);
      if (!item) throw assetMissing();
      try { await lockLibrary(client, principal, item.library_id, true); }
      catch (error) {
        if (error instanceof AppError && error.code === 'asset_library_not_found') throw assetMissing();
        throw error;
      }
      const deleted = await client.query('DELETE FROM cloud_asset_items WHERE id = $1 AND library_id = $2', [item.id, item.library_id]);
      if (!deleted.rowCount) throw assetMissing();
      await client.query('UPDATE cloud_asset_libraries SET updated_at = clock_timestamp() WHERE id = $1', [item.library_id]);
      await this.queueRemoval(client, [item.id]);
      return item.id;
    });
    await this.cleanup(1, [id]).catch(() => {});
  }

  async deleteLibrary(principal: Principal, libraryId: string): Promise<void> {
    const ids = await this.transact(async client => {
      await lockLibrary(client, principal, libraryId, true);
      const queued = await client.query<{ id: string }>(`INSERT INTO cloud_asset_garbage (id, not_before)
        SELECT id, clock_timestamp() FROM cloud_asset_items WHERE library_id = $1 ON CONFLICT (id) DO NOTHING
        RETURNING id`, [libraryId]);
      await client.query('DELETE FROM cloud_asset_libraries WHERE id = $1', [libraryId]);
      return queued.rows.map(row => row.id);
    });
    if (ids.length) await this.cleanup(ids.length, ids).catch(() => {});
  }

  private async queueRemoval(client: PoolClient, ids: string[]) {
    await client.query(`INSERT INTO cloud_asset_garbage (id, not_before)
      SELECT id, clock_timestamp() FROM unnest($1::uuid[]) AS id ON CONFLICT (id) DO NOTHING`, [ids]);
  }

  collectGarbage(limit = 25): Promise<{ removed: number; deferred: number }> {
    return this.cleanup(Number.isSafeInteger(limit) ? Math.max(1, Math.min(200, limit)) : 25);
  }

  private cleanup(limit: number, only?: string[]): Promise<{ removed: number; deferred: number }> {
    return this.transact(async client => {
      const due = await client.query<{ id: string }>(`SELECT g.id FROM cloud_asset_garbage g
        WHERE NOT EXISTS (SELECT 1 FROM cloud_asset_items i WHERE i.id = g.id)
        AND ${only ? 'g.id = ANY($2::uuid[])' : 'g.not_before <= clock_timestamp()'}
        ORDER BY g.not_before, g.id LIMIT $1 FOR UPDATE OF g SKIP LOCKED`, only ? [limit, only] : [limit]);
      const result = { removed: 0, deferred: 0 };
      for (const row of due.rows) {
        try { await this.objects.remove(row.id); }
        catch {
          await client.query(`UPDATE cloud_asset_garbage SET not_before = clock_timestamp() + interval '1 minute'
            WHERE id = $1`, [row.id]);
          result.deferred++;
          continue;
        }
        await client.query('DELETE FROM cloud_asset_garbage WHERE id = $1', [row.id]);
        result.removed++;
      }
      return result;
    });
  }
}
