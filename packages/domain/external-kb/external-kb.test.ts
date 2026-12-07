import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { DiskAssetObjects } from '../assets/index.ts';
import { ExternalKbRemote, ExternalKnowledgeRepository } from './index.ts';
import { publicAddress } from './remote.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const catalog = 'https://catalog.example.test';
const cdn = 'https://cdn.example.test';
const admin: Principal = { orgId: 'org-a', actorId: 'admin', role: 'admin' };
const reader: Principal = { ...admin, actorId: 'reader', role: 'external' };
const foreign: Principal = { ...admin, orgId: 'org-b' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8xkAAAAASUVORK5CYII=', 'base64');
const address = { address: '93.184.216.34', family: 4 as const };

test('exact origins and socket address pinning block private rebinding and strip source auth on redirect', async () => {
  for (const blocked of ['100.64.0.1','127.0.0.1','169.254.169.254','10.1.2.3','203.0.113.4','::1','::ffff:127.0.0.1','2002:7f00:1::','2001:db8::1','fc00::1']) {
    assert.equal(publicAddress(blocked), false, blocked);
  }
  assert.equal(publicAddress('2606:4700:4700::1111'), true);
  const seen: [string, string, string?][] = [];
  let redirect = cdn + '/index.json';
  let blocked = false;
  const remote = new ExternalKbRemote([catalog, cdn, 'http://catalog.example.test'], {
    resolve: async hostname => hostname === 'cdn.example.test' && blocked ? [address, { address: '127.0.0.1', family: 4 }] : [address],
    request: async (url, pin, headers) => {
      seen.push([url.origin, pin.address, headers.authorization]);
      if (url.protocol === 'http:' || url.origin === cdn) return { status: 200, bytes: Buffer.from('{"items":[]}') };
      return { status: 302, location: redirect, bytes: Buffer.alloc(0) };
    },
  });
  await remote.index(catalog + '/index.json', { header: 'authorization', value: 'test-only' });
  assert.deepEqual(seen, [[catalog, address.address, 'test-only'], [cdn, address.address, undefined]]);
  await remote.index('http://catalog.example.test/index.json', { header: 'authorization', value: 'test-only' });
  assert.equal(seen.at(-1)?.[2], undefined);
  redirect = 'http://0x7f000001/latest/meta-data/';
  await assert.rejects(remote.index(catalog + '/index.json', null), { code: 'external_kb_origin_denied' });
  redirect = cdn + '/index.json';
  blocked = true;
  await assert.rejects(remote.index(catalog + '/index.json', null), { code: 'external_kb_origin_denied' });
  assert.equal(seen.filter(([origin]) => origin === cdn).length, 1);
  assert.throws(() => remote.approved('https://user:password@catalog.example.test/'), { code: 'external_kb_origin_denied' });
  assert.throws(() => remote.approved('https://catalog.example.test:444/'), { code: 'external_kb_origin_denied' });
});

test('scoped encrypted source sync persists stable items, serves safe original bytes, and removes cache durably', { skip: !connectionString }, async t => {
  const schema = 'jaryn_external_kb_' + randomUUID().replaceAll('-', '');
  const control = new pg.Pool({ connectionString });
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  const directory = await mkdtemp(join(tmpdir(), 'jaryn-external-kb-'));
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await control.end(); await rm(directory, { recursive: true }); }
  });
  await control.query(`CREATE SCHEMA ${schema}`);
  const migration = await readFile(new URL('./013-external-kb.sql', import.meta.url), 'utf8');
  await pool.query(migration);
  await pool.query(migration);
  let title = '可检索图片';
  let indexCorrupted = false, mediaCorrupted = false, mediaRequests = 0;
  const remote = new ExternalKbRemote([catalog, cdn], {
    resolve: async () => [address],
    request: async (url, _pin, headers) => {
      if (url.origin === catalog) {
        assert.equal(headers['x-api-key'], 'fixture-source-header-only');
        const list = [
          { url: cdn + '/media.png?signed=private', mime: 'image/png', title, tags: ['NEUTRAL', '可检索'], filename: '../media.html', size: png.length },
          { url: cdn + '/svg', mime: 'image/svg+xml', title: 'Unsupported' },
          { url: 'https://unapproved.example.test/file.png', mime: 'image/png' },
          { url: cdn + '/media.png?signed=private', kind: 'image' },
        ];
        return { status: 200, bytes: Buffer.from(indexCorrupted ? '{bad' : JSON.stringify({ items: list })) };
      }
      assert.equal(headers['x-api-key'], undefined);
      mediaRequests++;
      return { status: 200, contentType: 'image/png', bytes: mediaCorrupted ? Buffer.from('<html>error</html>') : png };
    },
  });
  const settings = { allowedOrigins: [catalog, cdn], encryptionKey: 'fixture-only-long-unique-encryption-key-v1',
    objects: new DiskAssetObjects(directory), remote };
  const repo = new ExternalKnowledgeRepository(pool, settings);
  await assert.rejects(repo.createSource(reader, { name: 'Denied', indexUrl: catalog }), { code: 'permission_denied' });
  await assert.rejects(repo.createSource(admin, { name: 'Denied', indexUrl: 'https://unknown.example.test' }), { code: 'external_kb_origin_denied' });
  const source = await repo.createSource(admin, { name: '示例来源', indexUrl: catalog + '/index.json?private=1',
    auth: { header: 'X-API-Key', value: 'fixture-source-header-only' } });
  assert.equal(source.indexUrl, catalog + '/index.json');
  assert.equal(source.authConfigured, true);
  assert.equal(JSON.stringify(source).includes('fixture-source-header-only'), false);
  const { rows: [stored] } = await pool.query('SELECT auth_encrypted FROM cloud_external_kb_sources WHERE id=$1', [source.id]);
  assert.ok(typeof stored.auth_encrypted === 'string' && !stored.auth_encrypted.includes('fixture-source-header-only'));
  assert.deepEqual(await repo.listSources(foreign), []);
  await assert.rejects(repo.syncSource(reader, source.id), { code: 'permission_denied' });
  await assert.rejects(repo.updateSource(admin, source.id, { indexUrl: cdn + '/other' }), { code: 'external_kb_auth_origin_changed' });
  const first = await repo.syncSource(admin, source.id);
  assert.equal(first.added, 1); assert.equal(first.skipped, 3); assert.equal(first.source.lastSync?.status, 'succeeded');
  const [item] = await repo.listItems(reader, { sourceId: source.id, query: 'neutral', kind: 'image' });
  assert.ok(item);
  assert.equal(item.filename, 'media.png');
  assert.equal(JSON.stringify(item).includes('signed=private'), false);
  await assert.rejects(repo.readItemBytes(foreign, item.id), { code: 'external_kb_not_found' });
  const downloaded = await repo.readItemBytes(reader, item.id);
  assert.equal(downloaded.fromCache, false);
  assert.deepEqual(downloaded.bytes, png);
  const nextRepository = new ExternalKnowledgeRepository(pool, settings);
  assert.equal((await nextRepository.readItemBytes(admin, item.id)).fromCache, true);
  assert.equal(mediaRequests, 1);

  title = '改名';
  const second = await repo.syncSource(admin, source.id);
  assert.equal(second.updated, 1);
  assert.equal((await repo.getItem(reader, item.id)).title, title);
  assert.equal((await repo.getItem(reader, item.id)).cached, true);
  const [file] = await readdir(directory);
  await writeFile(join(directory, file), Buffer.alloc(png.length));
  mediaCorrupted = true;
  await assert.rejects(repo.readItemBytes(reader, item.id), { code: 'external_kb_media_unsupported' });
  indexCorrupted = true;
  await assert.rejects(repo.syncSource(admin, source.id), { code: 'external_kb_invalid_index' });
  assert.equal((await repo.getSource(admin, source.id)).lastSync?.status, 'failed');
  assert.equal((await repo.getItem(reader, item.id)).title, title);
  await repo.deleteSource(admin, source.id);
  await assert.rejects(repo.getItem(reader, item.id), { code: 'external_kb_not_found' });
  assert.deepEqual(await repo.collectGarbage(), { removed: 1, deferred: 0 });
  assert.deepEqual(await readdir(directory), []);
});
