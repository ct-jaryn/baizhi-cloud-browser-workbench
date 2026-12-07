import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { migrate } from '../../storage/index.ts';
import { AssetRepository, DiskAssetObjects } from '../assets/index.ts';
import type { AssetItem } from '../assets/index.ts';
import { ASSET_MAX_BYTES, hashAsset } from '../assets/file.ts';
import { createAssetArchive, maxAssetArchiveBytes, readAssetArchive } from './asset-archive.ts';
import { AssetRestoreStore } from './asset-restore.ts';

const source: Principal = { orgId: 'source', actorId: 'owner', role: 'admin' };
const target: Principal = { orgId: 'target', actorId: 'admin', role: 'admin' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zg1sAAAAASUVORK5CYII=', 'base64');
const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';

async function fixture(t: TestContext) {
  const schema = 'asset_restore_' + randomUUID().replaceAll('-', '');
  const directory = await mkdtemp(join(tmpdir(), 'jaryn-asset-restore-'));
  const control = new Pool({ connectionString, connectionTimeoutMillis: 4000 });
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, application_name: schema, max: 1, connectionTimeoutMillis: 4000 });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); await rm(directory, { recursive: true, force: true }); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const assets = new AssetRepository(pool, new DiskAssetObjects(directory));
  const store = new AssetRestoreStore(pool, assets);
  const sourceLibrary = await assets.createLibrary(source, { name: '原工作区素材' });
  const library = await assets.createLibrary(target, { name: '还原素材' });
  return { pool, control, schema, directory, assets, store, sourceLibrary, library };
}

function itemFor(bytes: Buffer, filename = '素材-版式.png'): AssetItem {
  return { id: randomUUID(), libraryId: randomUUID(), filename, mime: 'image/png', size: bytes.length,
    sha256: hashAsset(bytes), createdAt: '2026-01-31T08:03:14.123Z' };
}

test('asset archive preserves the exact maximum-size image and historical filename', () => {
  const bytes = Buffer.alloc(ASSET_MAX_BYTES, 0x43);
  png.copy(bytes);
  const item = itemFor(bytes, '海'.repeat(115) + ' .png');
  const body = createAssetArchive(item, bytes);
  assert.ok(body.length <= maxAssetArchiveBytes);
  const archive = readAssetArchive(body);
  assert.equal(archive.sourceAssetId, item.id);
  assert.equal(archive.createdAt, item.createdAt);
  assert.equal(archive.filename, item.filename);
  assert.equal(archive.mime, item.mime);
  assert.equal(archive.sha256, item.sha256);
  assert.equal(archive.digest, hashAsset(body));
  assert.deepEqual(archive.bytes, bytes);
});

test('asset archive rejects oversized, malformed and tampered content', () => {
  const item = itemFor(png);
  const body = createAssetArchive(item, png);
  assert.throws(() => readAssetArchive(Buffer.alloc(maxAssetArchiveBytes + 1)), { code: 'request_too_large' });
  const wrongHeader = Buffer.from(body);
  wrongHeader.writeUInt32BE(4097, 8);
  assert.throws(() => readAssetArchive(wrongHeader), { code: 'asset_backup_invalid' });
  const brokenJson = Buffer.from(body);
  brokenJson[14] = 0xff;
  assert.throws(() => readAssetArchive(brokenJson), { code: 'asset_backup_invalid' });
  const metadataEnd = 12 + body.readUInt32BE(8);
  const media = body.subarray(metadataEnd);
  const metadata = JSON.parse(body.toString('utf8', 12, metadataEnd));
  const withManifest = (extra: Record<string, unknown>, payload = media) => {
    const header = Buffer.from(body.subarray(0, 12));
    const manifest = Buffer.from(JSON.stringify({ ...metadata, ...extra }));
    header.writeUInt32BE(manifest.length, 8);
    return Buffer.concat([header, manifest, payload]);
  };
  assert.throws(() => readAssetArchive(withManifest({ unexpected: true })), { code: 'asset_backup_invalid' });
  assert.throws(() => readAssetArchive(withManifest({ mime: 'image/svg+xml' })), { code: 'asset_backup_invalid' });
  assert.throws(() => readAssetArchive(withManifest({ createdAt: '0000-01-01T08:03:14.123Z' })), { code: 'asset_backup_invalid' });
  assert.throws(() => readAssetArchive(withManifest({ filename: '../private.png' })), { code: 'asset_backup_integrity' });
  assert.throws(() => readAssetArchive(withManifest({ mime: 'image/jpeg', filename: 'fake.jpg' })), { code: 'asset_backup_integrity' });
  assert.throws(() => readAssetArchive(body.subarray(0, -1)), { code: 'asset_backup_integrity' });
  assert.throws(() => readAssetArchive(Buffer.concat([body, Buffer.from([42])])), { code: 'asset_backup_integrity' });
  const changed = Buffer.from(body);
  changed[changed.length - 1] ^= 1;
  assert.throws(() => readAssetArchive(changed), { code: 'asset_backup_integrity' });
});

test('asset restore scopes preview and receipts, copies bytes atomically and reuses exact intact matches', { skip }, async t => {
  const { pool, directory, assets, store, sourceLibrary, library } = await fixture(t);
  const external = { ...target, role: 'external' as const };
  const item = await assets.addItem(source, sourceLibrary.id, { filename: '原始版本.png', bytes: png });
  await assert.rejects(store.export(target, item.id), { code: 'asset_not_found' });
  await assert.rejects(store.export({ ...source, role: 'external' }, item.id), { code: 'permission_denied' });
  const archive = await store.export(source, item.id);
  await assert.rejects(store.preview(external, library.id, archive), { code: 'permission_denied' });
  await assert.rejects(store.preview(source, library.id, archive), { code: 'asset_library_not_found' });
  const preview = await store.preview(target, library.id, archive);
  assert.equal(preview.alreadyPresent, false);
  assert.equal(preview.targetLibraryId, library.id);
  assert.equal(preview.digest, hashAsset(archive));
  const options = { previewId: preview.previewId, requestId: randomUUID() };
  const otherAdmin = { ...target, actorId: 'peer' };
  const otherLibrary = await assets.createLibrary(target, { name: '其他素材' });
  const renamed = createAssetArchive({ ...item, filename: '同字节异名.png' }, png);
  await assert.rejects(store.apply(source, library.id, archive, options), { code: 'asset_backup_preview_expired' });
  await assert.rejects(store.apply(otherAdmin, library.id, archive, options), { code: 'asset_backup_preview_expired' });
  await assert.rejects(store.apply(target, otherLibrary.id, archive, options), { code: 'asset_backup_preview_expired' });
  await assert.rejects(store.apply(target, library.id, renamed, options), { code: 'asset_backup_preview_expired' });
  assert.deepEqual(await assets.listItems(target, library.id), []);
  const [first, retry] = await Promise.all([
    store.apply(target, library.id, archive, options), store.apply(target, library.id, archive, options),
  ]);
  assert.deepEqual(first, retry);
  assert.equal(first.reused, false);
  assert.notEqual(first.assetId, item.id);
  const restored = await assets.readItem(target, first.assetId);
  assert.deepEqual(restored.bytes, png);
  assert.deepEqual(restored.item, { ...item, id: first.assetId, libraryId: library.id });
  assert.deepEqual(await assets.readItem(source, item.id), { item, bytes: png });
  const same = await store.preview(target, library.id, archive);
  assert.equal(same.alreadyPresent, true);
  const reused = await store.apply(target, library.id, archive, { previewId: same.previewId, requestId: randomUUID() });
  assert.deepEqual(reused, { ...first, reused: true });
  assert.deepEqual((await readdir(directory)).sort(), [first.assetId, item.id].sort());
  await assert.rejects(store.apply(target, library.id, renamed, options), { code: 'asset_backup_request_conflict' });
  await assert.rejects(store.apply(target, library.id, archive, { ...options, requestId: randomUUID() }), { code: 'asset_backup_preview_expired' });
  const { rows: receipts } = await pool.query('SELECT source_asset_id,asset_id,sha256 FROM cloud_asset_restore_requests');
  assert.deepEqual(receipts, Array.from({ length: 2 }, () => ({ source_asset_id: item.id, asset_id: first.assetId, sha256: item.sha256 })));
  const { rows: [{ count }] } = await pool.query("SELECT count(*)::int AS count FROM cloud_operations_audit WHERE action='backup.applied'");
  assert.equal(count, 2);
});

test('expired or stale previews cannot resurrect assets and a lost response is safe to retry after deletion', { skip }, async t => {
  const { pool, directory, assets, store, library } = await fixture(t);
  const archive = createAssetArchive(itemFor(png), png);
  const firstPreview = await store.preview(target, library.id, archive);
  const stalePreview = await store.preview(target, library.id, archive);
  const firstOptions = { previewId: firstPreview.previewId, requestId: randomUUID() };
  const first = await store.apply(target, library.id, archive, firstOptions);
  await assets.deleteItem(target, first.assetId);
  assert.deepEqual(await store.apply(target, library.id, archive, firstOptions), first);
  await assert.rejects(store.apply(target, library.id, archive, { previewId: stalePreview.previewId, requestId: randomUUID() }),
    { code: 'asset_backup_target_changed' });
  const expiredPreview = await store.preview(target, library.id, archive);
  await pool.query('UPDATE cloud_asset_restore_previews SET expires_at=clock_timestamp() WHERE id=$1', [expiredPreview.previewId]);
  await store.pruneExpired();
  await assert.rejects(store.apply(target, library.id, archive, { previewId: expiredPreview.previewId, requestId: randomUUID() }),
    { code: 'asset_backup_preview_expired' });
  assert.deepEqual(await readdir(directory), []);
  const fresh = await store.preview(target, library.id, archive);
  const options = { previewId: fresh.previewId, requestId: randomUUID() };
  const restored = await store.apply(target, library.id, archive, options);
  assert.equal(restored.reused, false);
  assert.notEqual(restored.assetId, first.assetId);
  await assets.deleteLibrary(target, library.id);
  assert.deepEqual(await store.apply(target, library.id, archive, options), restored);
  assert.deepEqual(await readdir(directory), []);
  assert.equal((await pool.query('SELECT id FROM cloud_asset_garbage')).rowCount, 0);
});

test('a confirmed reuse of an ordinary upload invalidates older previews after that upload is deleted', { skip }, async t => {
  const { assets, store, library } = await fixture(t);
  const sourceItem = itemFor(png);
  const archive = createAssetArchive(sourceItem, png);
  const stale = await store.preview(target, library.id, archive);
  const ordinary = await assets.addItem(target, library.id, { filename: sourceItem.filename, bytes: png });
  await assert.rejects(store.apply(target, library.id, archive, { previewId: stale.previewId, requestId: randomUUID() }),
    { code: 'asset_backup_target_changed' });
  const exact = await store.preview(target, library.id, archive);
  assert.equal(exact.alreadyPresent, true);
  const reused = await store.apply(target, library.id, archive, { previewId: exact.previewId, requestId: randomUUID() });
  assert.deepEqual(reused, { assetId: ordinary.id, libraryId: library.id, reused: true });
  await assets.deleteItem(target, ordinary.id);
  await assert.rejects(store.apply(target, library.id, archive, { previewId: stale.previewId, requestId: randomUUID() }),
    { code: 'asset_backup_target_changed' });
  assert.deepEqual(await assets.listItems(target, library.id), []);
});

test('confirmation rechecks its deadline when it waited for a library lock', { skip }, async t => {
  const { pool, control, schema, directory, assets, store, library } = await fixture(t);
  const archive = createAssetArchive(itemFor(png), png);
  const preview = await store.preview(target, library.id, archive);
  const locker = await control.connect();
  try {
    await locker.query('BEGIN');
    await locker.query(`SELECT id FROM ${schema}.cloud_asset_libraries WHERE id=$1 FOR UPDATE`, [library.id]);
    const result = assert.rejects(store.apply(target, library.id, archive, { previewId: preview.previewId, requestId: randomUUID() }),
      { code: 'asset_backup_preview_expired' });
    // Observe the real waiting connection before moving the deadline.
    let blocked = false;
    for (let i = 0; i < 50 && !blocked; i++) {
      const { rows: [row] } = await control.query<{ blocked: boolean }>(`SELECT EXISTS(
        SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND cardinality(pg_blocking_pids(pid))>0
      ) AS blocked`, [schema]);
      blocked = row.blocked;
      if (!blocked) await delay(20);
    }
    assert.equal(blocked, true);
    await locker.query(`UPDATE ${schema}.cloud_asset_restore_previews SET expires_at=clock_timestamp() WHERE id=$1`, [preview.previewId]);
    await locker.query('COMMIT');
    await result;
  } finally {
    await locker.query('ROLLBACK').catch(() => {});
    locker.release();
  }
  assert.deepEqual(await assets.listItems(target, library.id), []);
  assert.deepEqual(await readdir(directory), []);
  assert.equal((await pool.query('SELECT id FROM cloud_asset_garbage')).rowCount, 0);
});
