import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import type { AssetRepository } from '../assets/index.ts';
import { assetIdPattern } from '../assets/objects.ts';
import { assetArchiveFormat, createAssetArchive, readAssetArchive } from './asset-archive.ts';

type PreviewRow = { expected_asset_id: string | null; last_restored_asset_id: string | null };
type ReceiptRow = { digest: string; preview_id: string; library_id: string; asset_id: string; reused: boolean };
type ApplyOptions = { previewId: string; requestId: string };
type ApplyResult = { assetId: string; libraryId: string; reused: boolean };
type Archive = ReturnType<typeof readAssetArchive>;
const expired = () => new AppError('asset_backup_preview_expired', '请先在当前工作区预检此文件和目标素材库。', 409);
const targetChanged = () => new AppError('asset_backup_target_changed', '目标素材已变化，请重新预检。', 409);

function assertAdmin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '素材备份与恢复由工作区管理员操作。', 403);
}

function identifier(value: string) {
  if (typeof value !== 'string' || !assetIdPattern.test(value)) throw new AppError('invalid_args', '请求参数有误。', 400);
  return value.toLowerCase();
}

async function audit(db: Pool | PoolClient, principal: Principal, action: 'backup.exported' | 'backup.applied', detail: Record<string, unknown>) {
  await db.query(`INSERT INTO cloud_operations_audit(org_id,actor_id,action,detail) VALUES($1,$2,$3,$4::jsonb)`,
    [principal.orgId, principal.actorId, action, JSON.stringify({ ...detail, format: assetArchiveFormat })]);
}

async function lastRestoredAsset(db: PoolClient, orgId: string, libraryId: string, digest: string) {
  const { rows: [row] } = await db.query<{ asset_id: string }>(`SELECT asset_id FROM cloud_asset_restore_requests
    WHERE org_id=$1 AND library_id=$2 AND digest=$3 ORDER BY generation DESC LIMIT 1`,
    [orgId, libraryId, digest]);
  return row?.asset_id ?? null;
}

async function readReceipt(db: Pool | PoolClient, principal: Principal, libraryId: string, archive: Archive,
  options: ApplyOptions): Promise<ApplyResult | undefined> {
  const { rows: [row] } = await db.query<ReceiptRow>(`SELECT digest,preview_id,library_id,asset_id,reused FROM cloud_asset_restore_requests
    WHERE org_id=$1 AND actor_id=$2 AND request_id=$3`, [principal.orgId, principal.actorId, options.requestId]);
  if (!row) return;
  if (row.digest !== archive.digest || row.library_id !== libraryId || row.preview_id !== options.previewId) {
    throw new AppError('asset_backup_request_conflict', '同一请求编号已用于另一份备份、预检或目标素材库。', 409);
  }
  return { assetId: row.asset_id, libraryId: row.library_id, reused: row.reused };
}

async function readPreview(db: Pool | PoolClient, principal: Principal, libraryId: string, digest: string, previewId: string) {
  const { rows: [row] } = await db.query<PreviewRow>(`SELECT expected_asset_id,last_restored_asset_id FROM cloud_asset_restore_previews
    WHERE id=$1 AND org_id=$2 AND actor_id=$3 AND library_id=$4 AND digest=$5 AND expires_at>clock_timestamp()`,
    [previewId, principal.orgId, principal.actorId, libraryId, digest]);
  return row;
}

export class AssetRestoreStore {
  private readonly pool: Pool;
  private readonly assets: AssetRepository;

  constructor(pool: Pool, assets: AssetRepository) {
    this.pool = pool;
    this.assets = assets;
  }

  private async transact<T>(orgId: string, work: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['asset-restore:' + orgId]);
      const result = await work(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
  }

  async export(principal: Principal, assetId: string) {
    assertAdmin(principal);
    const { item, bytes } = await this.assets.readItem(principal, identifier(assetId));
    const archive = createAssetArchive(item, bytes);
    await audit(this.pool, principal, 'backup.exported', { assetId: item.id, libraryId: item.libraryId, bytes: item.size });
    return archive;
  }

  async preview(principal: Principal, rawLibraryId: string, body: Buffer) {
    assertAdmin(principal);
    const libraryId = identifier(rawLibraryId), archive = readAssetArchive(body);
    return this.transact(principal.orgId, async db => {
      const expectedAssetId = await this.assets.inspectRestoredItem(db, principal, libraryId, archive);
      const lastAssetId = await lastRestoredAsset(db, principal.orgId, libraryId, archive.digest);
      await db.query(`DELETE FROM cloud_asset_restore_previews WHERE id IN (
        SELECT id FROM cloud_asset_restore_previews WHERE org_id=$1 AND actor_id=$2 ORDER BY expires_at DESC,id OFFSET 49
      )`, [principal.orgId, principal.actorId]);
      const previewId = randomUUID();
      const { rows: [{ expires_at }] } = await db.query<{ expires_at: Date }>(`INSERT INTO cloud_asset_restore_previews
        (id,org_id,actor_id,digest,library_id,expected_asset_id,last_restored_asset_id,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+interval '30 minutes') RETURNING expires_at`,
      [previewId, principal.orgId, principal.actorId, archive.digest, libraryId, expectedAssetId, lastAssetId]);
      return {
        previewId, targetLibraryId: libraryId, digest: archive.digest, expiresAt: expires_at.toISOString(),
        asset: { name: archive.filename, mime: archive.mime, bytes: archive.size, sha256: archive.sha256 },
        alreadyPresent: expectedAssetId !== null,
      };
    });
  }

  async apply(principal: Principal, rawLibraryId: string, body: Buffer, input: ApplyOptions): Promise<ApplyResult> {
    assertAdmin(principal);
    const libraryId = identifier(rawLibraryId);
    const options = { previewId: identifier(input.previewId), requestId: identifier(input.requestId) };
    const archive = readAssetArchive(body);
    const existing = await readReceipt(this.pool, principal, libraryId, archive, options);
    if (existing) return existing;
    if (!await readPreview(this.pool, principal, libraryId, archive.digest, options.previewId)) {
      // A concurrent apply may have committed after the first receipt query.
      const retry = await readReceipt(this.pool, principal, libraryId, archive, options);
      if (retry) return retry;
      throw expired();
    }
    const prepared = await this.assets.prepareRestoredItem(archive);
    try {
      return await this.transact(principal.orgId, async db => {
        const prior = await readReceipt(db, principal, libraryId, archive, options);
        if (prior) return prior;
        const preview = await readPreview(db, principal, libraryId, archive.digest, options.previewId);
        if (!preview) throw expired();
        if (preview.last_restored_asset_id !== await lastRestoredAsset(db, principal.orgId, libraryId, archive.digest)) {
          throw targetChanged();
        }
        const { item, reused } = await this.assets.restoreItem(db, principal, libraryId, prepared, preview.expected_asset_id, async () => {
          // Another writer may hold the library through the preview deadline.
          if (!await readPreview(db, principal, libraryId, archive.digest, options.previewId)) throw expired();
        });
        await db.query(`INSERT INTO cloud_asset_restore_requests
          (org_id,actor_id,request_id,preview_id,digest,library_id,source_asset_id,sha256,asset_id,reused)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [principal.orgId, principal.actorId, options.requestId, options.previewId, archive.digest, libraryId,
          archive.sourceAssetId, archive.sha256, item.id, reused]);
        await db.query('DELETE FROM cloud_asset_restore_previews WHERE id=$1', [options.previewId]);
        await audit(db, principal, 'backup.applied', { digest: archive.digest, libraryId, assetId: item.id, reused, bytes: item.size });
        return { assetId: item.id, libraryId, reused };
      });
    } finally { await this.assets.cleanupRestoredItem(prepared); }
  }

  async pruneExpired() {
    await this.pool.query(`DELETE FROM cloud_asset_restore_previews WHERE id IN (
      SELECT id FROM cloud_asset_restore_previews WHERE expires_at<=clock_timestamp() ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
    )`);
  }
}
