import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import pg from 'pg';
import type { Pool, PoolClient } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { ASSET_MAX_BATCH_BYTES, ASSET_MAX_BYTES, AssetRepository, DiskAssetObjects } from './index.ts';
import type { AssetObjects } from './index.ts';
import { normalizeAssetFile, normalizeRestoredAsset } from './file.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'org-a', actorId: 'owner', role: 'external' };
const peer: Principal = { ...owner, actorId: 'peer' };
const admin: Principal = { ...owner, actorId: 'admin', role: 'admin' };
const foreign: Principal = { ...admin, orgId: 'org-b' };
const gif = Buffer.from('R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', 'base64');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8xkAAAAASUVORK5CYII=', 'base64');

async function fixture(t: TestContext, max?: number) {
  const schema = 'jaryn_assets_' + randomUUID().replaceAll('-', '');
  const control = new pg.Pool({ connectionString });
  const directory = await mkdtemp(join(tmpdir(), 'jaryn-assets-'));
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}`, max });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await control.end(); await rm(directory, { recursive: true }); }
  });
  await control.query(`CREATE SCHEMA ${schema}`);
  const sql = await readFile(new URL('./006-assets.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  await pool.query(sql);
  const disk = new DiskAssetObjects(directory);
  return { pool, directory, disk, assets: new AssetRepository(pool, disk) };
}

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

const restoreInput = (filename = 'restored.png', bytes = png) => ({ filename, bytes, size: bytes.length,
  mime: 'image/png' as const, sha256: createHash('sha256').update(bytes).digest('hex'), createdAt: '2025-06-01T08:00:00+08:00' });

test('image signature, MIME, filename and size are validated before persistence', () => {
  assert.equal(normalizeAssetFile({ filename: 'C:\\folder\\截图.exe', bytes: png }).filename, '截图.png');
  assert.equal(normalizeAssetFile({ filename: 'photo.jpeg', bytes: Buffer.from([0xff,0xd8,0xff]), mime: 'image/jpg' }).filename, 'photo.jpg');
  assert.throws(() => normalizeAssetFile({ filename: 'x.png', bytes: gif, mime: 'image/png' }), { code: 'invalid_asset_type' });
  assert.throws(() => normalizeAssetFile({ filename: 'x.svg', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') }), { code: 'invalid_asset_type' });
  assert.throws(() => normalizeAssetFile({ filename: 'x.gif', bytes: Buffer.from([0xc7,0x49,0x46,0x38,0x39,0x61]) }), { code: 'invalid_asset_type' });
  assert.throws(() => normalizeAssetFile({ filename: 'x.png', bytes: Buffer.alloc(ASSET_MAX_BYTES + 1) }), { code: 'asset_too_large' });
  assert.throws(() => normalizeAssetFile({ filename: 'x.png', bytes: png, idempotencyKey: '\n' }), { code: 'invalid_asset' });
});

test('restore checks the declared metadata, source time, size, checksum, and image signature', () => {
  const sourceName = 'a'.repeat(115) + ' abcdef.png';
  const oldName = normalizeAssetFile({ filename: sourceName, bytes: png }).filename;
  assert.ok(oldName.endsWith(' .png'));
  const input = restoreInput(oldName);
  assert.equal(normalizeRestoredAsset(input).filename, oldName);
  assert.equal(normalizeRestoredAsset(input).createdAt, '2025-06-01T00:00:00.000Z');
  for (const invalid of [
    { filename: '../outside.png' }, { filename: '.png' }, { filename: 'mismatched.jpg' },
    { createdAt: 'last Friday' }, { createdAt: '2025-02-30T00:00:00Z' }, { createdAt: '0000-01-01T00:00:00Z' },
    { size: input.size + 1 }, { sha256: 'a'.repeat(64) }, { bytes: Buffer.concat([png, Buffer.of(1)]) },
  ]) assert.throws(() => normalizeRestoredAsset({ ...input, ...invalid }), { code: 'invalid_asset' });
  assert.throws(() => normalizeRestoredAsset({ ...input, bytes: gif }), { code: 'invalid_asset_type' });
  assert.throws(() => normalizeRestoredAsset({ ...input, size: ASSET_MAX_BYTES + 1 }), { code: 'asset_too_large' });
});

test('restore joins the caller transaction on a one-client pool and preserves exact item bytes and metadata', { skip }, async t => {
  const { assets, pool, disk, directory } = await fixture(t, 1);
  const library = await assets.createLibrary(admin, { name: 'Destination' });
  const other = await assets.createLibrary(admin, { name: 'Independent library' });
  const otherItem = await assets.addItem(admin, other.id, { filename: 'restored.png', bytes: png });
  const otherName = await assets.addItem(admin, library.id, { filename: 'kept-name.png', bytes: png });
  const input = restoreInput('restored.png', Buffer.from(png));
  await pool.query('CREATE TABLE fixture_asset_receipts (id uuid PRIMARY KEY REFERENCES cloud_asset_items(id))');
  assert.equal(await transaction(pool, db => assets.inspectRestoredItem(db, admin, library.id, input)), null);

  const prepared = await assets.prepareRestoredItem(input);
  assert.equal((await pool.query('SELECT id FROM cloud_asset_garbage WHERE id=$1', [prepared.id])).rowCount, 1);
  input.bytes[input.bytes.length - 1] ^= 1;
  const result = await transaction(pool, async db => {
    const restored = await assets.restoreItem(db, admin, library.id, prepared, null);
    await db.query('INSERT INTO fixture_asset_receipts(id) VALUES($1)', [restored.item.id]);
    return restored;
  });
  await assets.cleanupRestoredItem(prepared);
  assert.equal(result.reused, false);
  assert.equal(result.item.id, prepared.id);
  assert.notEqual(result.item.id, otherItem.id);
  assert.notEqual(result.item.id, otherName.id);
  assert.equal(result.item.createdAt, '2025-06-01T00:00:00.000Z');
  assert.deepEqual(await disk.read(result.item.id, png.length), png);
  assert.equal((await pool.query('SELECT id FROM fixture_asset_receipts WHERE id=$1', [result.item.id])).rowCount, 1);
  await assert.rejects(transaction(pool, db => assets.inspectRestoredItem(db, foreign, library.id, restoreInput())),
    { code: 'asset_library_not_found' });

  const duplicate = { ...restoreInput(), createdAt: '2020-01-01T00:00:00.000Z' };
  const candidate = await transaction(pool, db => assets.inspectRestoredItem(db, admin, library.id, duplicate));
  assert.equal(candidate, result.item.id);
  const next = await assets.prepareRestoredItem(duplicate);
  const reused = await transaction(pool, db => assets.restoreItem(db, admin, library.id, next, candidate));
  await assets.cleanupRestoredItem(next);
  assert.deepEqual(reused, { item: result.item, reused: true });
  assert.deepEqual((await readdir(directory)).sort(), [otherItem.id, otherName.id, result.item.id].sort());
  assert.equal((await pool.query('SELECT id FROM cloud_asset_garbage')).rowCount, 0);
});

test('restore rechecks candidate identity, file integrity, and available capacity before publishing', { skip }, async t => {
  const { assets, pool, directory } = await fixture(t);
  const library = await assets.createLibrary(admin, { name: 'Current destination' });
  const input = restoreInput();
  const preview = await transaction(pool, db => assets.inspectRestoredItem(db, admin, library.id, input));
  assert.equal(preview, null);
  const simultaneous = await assets.addItem(admin, library.id, { filename: input.filename, bytes: input.bytes });
  const stale = await assets.prepareRestoredItem(input);
  await assert.rejects(transaction(pool, db => assets.restoreItem(db, admin, library.id, stale, preview)),
    { code: 'asset_backup_target_changed' });
  await assets.cleanupRestoredItem(stale);
  assert.deepEqual(await readdir(directory), [simultaneous.id]);

  const missing = restoreInput('missing.png');
  assert.equal(await transaction(pool, db => assets.inspectRestoredItem(db, admin, library.id, missing)), null);
  await pool.query(`INSERT INTO cloud_asset_items(id,library_id,filename,mime,size,sha256)
    SELECT unnest($1::uuid[]),$2,'fixture.png','image/png',1,$3`,
  [Array.from({ length: 199 }, () => randomUUID()), library.id, 'a'.repeat(64)]);
  assert.equal(await transaction(pool, db => assets.inspectRestoredItem(db, admin, library.id, input)), simultaneous.id);
  await assert.rejects(transaction(pool, db => assets.inspectRestoredItem(db, admin, library.id, missing)), { code: 'asset_library_full' });
  const pending = await assets.prepareRestoredItem(missing);
  await assert.rejects(transaction(pool, db => assets.restoreItem(db, admin, library.id, pending, null)), { code: 'asset_library_full' });
  await assets.cleanupRestoredItem(pending);
  assert.deepEqual(await readdir(directory), [simultaneous.id]);

  const corrupted = Buffer.from(png);
  corrupted[corrupted.length - 1] ^= 1;
  await writeFile(join(directory, simultaneous.id), corrupted);
  await assert.rejects(transaction(pool, db => assets.inspectRestoredItem(db, admin, library.id, input)), { code: 'asset_integrity_failed' });
});

test('rollback and interrupted file writes leave a durable janitor intent and allow clean retries', { skip }, async t => {
  const { assets, pool, disk, directory } = await fixture(t);
  const library = await assets.createLibrary(admin, { name: 'Rollback destination' });
  const input = restoreInput();
  const failedReceipt = await assets.prepareRestoredItem(input);
  await assert.rejects(transaction(pool, async db => {
    await assets.restoreItem(db, admin, library.id, failedReceipt, null);
    throw new Error('fixture receipt insert failed');
  }), /fixture receipt insert failed/);
  assert.deepEqual(await assets.listItems(admin, library.id), []);
  assert.deepEqual(await readdir(directory), [failedReceipt.id]);
  assert.equal((await pool.query('SELECT id FROM cloud_asset_garbage WHERE id=$1', [failedReceipt.id])).rowCount, 1);

  const interrupted = new AssetRepository(pool, {
    async put(id, bytes) { await disk.put(id, bytes); throw new Error('fixture interruption after put'); },
    read: (id, maxBytes) => disk.read(id, maxBytes),
    remove: id => disk.remove(id),
  });
  const failedFile = await interrupted.prepareRestoredItem(input);
  await assert.rejects(transaction(pool, db => interrupted.restoreItem(db, admin, library.id, failedFile, null)),
    { code: 'asset_storage_unavailable' });
  assert.equal((await pool.query('SELECT id FROM cloud_asset_garbage')).rowCount, 2);
  await pool.query('UPDATE cloud_asset_garbage SET not_before=clock_timestamp()');
  const restarted = new AssetRepository(pool, new DiskAssetObjects(directory));
  assert.deepEqual(await restarted.collectGarbage(), { removed: 2, deferred: 0 });
  assert.deepEqual(await readdir(directory), []);
  const retry = await restarted.prepareRestoredItem(input);
  const final = await transaction(pool, db => restarted.restoreItem(db, admin, library.id, retry, null));
  await restarted.cleanupRestoredItem(retry);
  assert.equal(final.reused, false);
  assert.deepEqual(await restarted.readItem(admin, final.item.id), { item: final.item, bytes: png });
  assert.equal((await pool.query('SELECT id FROM cloud_asset_garbage')).rowCount, 0);
});

test('asset identity survives retry and restart, and bytes are scoped and integrity checked', { skip }, async t => {
  const { assets, pool, directory } = await fixture(t);
  const library = await assets.createLibrary(owner, { name: '  Product illustrations ', description: ' Image library ' });
  const peerLibrary = await assets.createLibrary(peer, { name: 'Peer private library' });
  assert.equal(library.name, 'Product illustrations');
  assert.deepEqual((await assets.listLibraries(owner)).map(row => row.id), [library.id]);
  assert.equal((await assets.listLibraries(admin)).length, 2);
  assert.deepEqual(await assets.listLibraries(foreign), []);
  await assert.rejects(assets.listItems(peer, library.id), { code: 'asset_library_not_found' });
  await assert.rejects(assets.addItem(peer, library.id, { filename: 'image.png', bytes: png }), { code: 'asset_library_not_found' });

  const input = { filename: 'cover.png', bytes: png, idempotencyKey: 'add-cover' };
  const [item, retry] = await Promise.all([assets.addItem(owner, library.id, input), assets.addItem(owner, library.id, input)]);
  assert.deepEqual(item, retry);
  assert.equal(item.sha256, createHash('sha256').update(png).digest('hex'));
  assert.equal((await assets.listLibraries(owner))[0].itemCount, 1);
  assert.deepEqual(await readdir(directory), [item.id]);
  await assert.rejects(assets.addItem(owner, library.id, { ...input, bytes: gif }), { code: 'idempotency_conflict' });
  const second = await assets.addItem(owner, library.id, { filename: 'second.gif', bytes: gif });
  const cross = await assets.addItem(peer, peerLibrary.id, { filename: 'other.gif', bytes: gif });
  const reopened = new AssetRepository(pool, new DiskAssetObjects(directory));
  assert.deepEqual(await reopened.readItem(owner, item.id), { item, bytes: png });
  assert.deepEqual(await reopened.loadForBrowser(owner, [second.id, item.id.toUpperCase()]), [
    { name: 'second.gif', mimeType: 'image/gif', buffer: gif }, { name: 'cover.png', mimeType: 'image/png', buffer: png },
  ]);
  await assert.rejects(reopened.loadForBrowser(owner, [item.id, cross.id]), { code: 'asset_not_found' });
  await assert.rejects(reopened.readItem(foreign, item.id), { code: 'asset_not_found' });
  await assert.rejects(reopened.deleteItem(peer, item.id), { code: 'asset_not_found' });

  const corrupted = Buffer.from(png);
  corrupted[corrupted.length - 1] ^= 1;
  await writeFile(join(directory, item.id), corrupted);
  await assert.rejects(reopened.readItem(admin, item.id), { code: 'asset_integrity_failed' });
  await assert.rejects(reopened.loadForBrowser(owner, [second.id, item.id]), { code: 'asset_integrity_failed' });
  await reopened.deleteLibrary(admin, library.id);
  assert.deepEqual(await readdir(directory), [cross.id]);
  await assert.rejects(reopened.readItem(owner, item.id), { code: 'asset_not_found' });
});

test('failed object writes do not publish metadata and deferred deletes are durable and retryable', { skip }, async t => {
  const { pool, disk, directory } = await fixture(t);
  let failWrite = true, failRemove = true;
  const objects: AssetObjects = {
    async put(id, bytes) { await disk.put(id, bytes); if (failWrite) throw new Error('fixture write failed'); },
    read: (id, maxBytes) => disk.read(id, maxBytes),
    async remove(id) { if (failRemove) throw new Error('fixture remove failed'); await disk.remove(id); },
  };
  const assets = new AssetRepository(pool, objects);
  const library = await assets.createLibrary(owner, { name: 'Private material' });
  await assert.rejects(assets.addItem(owner, library.id, { filename: 'upload.gif', bytes: gif }), { code: 'asset_storage_unavailable' });
  assert.deepEqual(await assets.listItems(owner, library.id), []);
  assert.equal((await readdir(directory)).length, 1);
  assert.equal((await pool.query('SELECT id FROM cloud_asset_garbage')).rowCount, 1);
  failWrite = false;
  const item = await assets.addItem(owner, library.id, { filename: 'upload.gif', bytes: gif });
  await assets.deleteItem(owner, item.id);
  await assert.rejects(assets.readItem(owner, item.id), { code: 'asset_not_found' });
  assert.equal((await pool.query('SELECT id FROM cloud_asset_garbage')).rowCount, 2);
  failRemove = false;
  await pool.query('UPDATE cloud_asset_garbage SET not_before = clock_timestamp()');
  const outcomes = await Promise.all([assets.collectGarbage(), assets.collectGarbage()]);
  assert.equal(outcomes.reduce((n, outcome) => n + outcome.removed, 0), 2);
  assert.deepEqual(await readdir(directory), []);
  assert.equal((await pool.query('SELECT id FROM cloud_asset_garbage')).rowCount, 0);
});

test('deletion waits for a scoped bulk browser read and new reads see the deleted result', { skip }, async t => {
  const { assets, pool, disk } = await fixture(t);
  const library = await assets.createLibrary(owner, { name: 'Concurrent material' });
  const item = await assets.addItem(owner, library.id, { filename: 'upload.gif', bytes: gif });
  let reading!: () => void, unblock!: () => void;
  const entered = new Promise<void>(resolve => { reading = resolve; });
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  const slow = new AssetRepository(pool, {
    put: (id, bytes) => disk.put(id, bytes),
    async read(id, maxBytes) { reading(); await blocked; return disk.read(id, maxBytes); },
    remove: id => disk.remove(id),
  });
  const read = slow.loadForBrowser(owner, [item.id]);
  await entered;
  let deleted = false;
  const deletion = assets.deleteLibrary(admin, library.id).then(() => { deleted = true; });
  try {
    await delay(40);
    assert.equal(deleted, false);
  } finally { unblock(); }
  assert.deepEqual(await read, [{ name: 'upload.gif', mimeType: 'image/gif', buffer: gif }]);
  await deletion;
  await assert.rejects(assets.readItem(owner, item.id), { code: 'asset_not_found' });
});

test('bulk selection applies total bytes before loading any browser payload', { skip }, async t => {
  const { assets, pool } = await fixture(t);
  const library = await assets.createLibrary(owner, { name: 'Large asset selection' });
  const maxBytes = Buffer.alloc(ASSET_MAX_BYTES);
  gif.copy(maxBytes);
  const files = [];
  for (let i = 0; i <= ASSET_MAX_BATCH_BYTES / ASSET_MAX_BYTES; i++) {
    files.push(await assets.addItem(owner, library.id, { filename: 'large' + i + '.gif', bytes: maxBytes }));
  }
  let reads = 0;
  const preflight = new AssetRepository(pool, {
    put: async () => { throw new Error('unexpected write'); },
    read: async () => { reads++; throw new Error('unexpected read'); },
    remove: async () => { throw new Error('unexpected removal'); },
  });
  await assert.rejects(preflight.loadForBrowser(owner, files.map(item => item.id)), { code: 'asset_batch_too_large' });
  assert.equal(reads, 0);
});
