import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Principal } from '../../packages/contracts/index.ts';
import type { ExternalKbItem } from '../../packages/domain/external-kb/index.ts';
import { externalKbRoutes } from './external-kb.ts';

const reader: Principal = { orgId: 'scope', actorId: 'reader', role: 'external' };
const admin: Principal = { ...reader, actorId: 'admin', role: 'admin' };
const sourceId = randomUUID(), itemId = randomUUID();
const url = (path: string) => new URL('/api/external-kb/' + path, 'http://localhost');
const noBody = async () => assert.fail('unexpected request body read');
type Store = Parameters<typeof externalKbRoutes>[0];
const stub = (store: Partial<Store>) => store as Store;
const item: ExternalKbItem = {
  id: itemId, sourceId, kind: 'image', mime: 'image/png', title: 'Media', description: '', tags: [],
  filename: '截图"\r\nX-Test: no.png', size: 8, cached: true, sha256: 'a'.repeat(64),
  createdAt: '2026-11-17T00:00:00.000Z', updatedAt: '2026-11-17T00:00:00.000Z',
};

test('catalog calls retain organization principal, validated filters and bounded pagination', async () => {
  const store = stub({
    async listItems(principal, filters) {
      assert.equal(principal, reader);
      assert.deepEqual(filters, { sourceId, kind: 'image', query: 'term', limit: 25, offset: 50 });
      return [item];
    },
  });
  const result = await externalKbRoutes(store, reader, 'GET', url(`items?sourceId=${sourceId}&kind=image&q=term&limit=25&offset=50`), noBody);
  assert.deepEqual(result, { status: 200, data: { items: [item] } });
  await assert.rejects(externalKbRoutes(store, reader, 'GET', url('items?limit=1&limit=2'), noBody), { code: 'external_kb_invalid_args' });
  await assert.rejects(externalKbRoutes(store, reader, 'GET', url('items?offset=999'), noBody), { name: 'ZodError' });
});

test('external principals cannot parse or dispatch mutations and admin sync ignores arbitrary request URL bodies', async () => {
  const sync = { source: { id: sourceId, name: 'Source', indexUrl: 'https://example.com/index.json',
    mediaTypes: ['image' as const], authConfigured: false, itemCount: 1, lastSync: null,
    createdAt: item.createdAt, updatedAt: item.updatedAt }, added: 1, updated: 0, removed: 0, skipped: 0, truncated: 0 };
  const store = stub({
    async syncSource(principal, id) {
      assert.equal(principal, admin);
      assert.equal(id, sourceId);
      return sync;
    },
  });
  for (const [method, route] of [
    ['POST', 'sources'], ['PATCH', 'sources/' + sourceId], ['POST', 'sources/' + sourceId + '/sync'],
    ['DELETE', 'sources/' + sourceId], ['DELETE', 'items/' + itemId],
  ]) {
    await assert.rejects(externalKbRoutes(store, reader, method, url(route), noBody), { code: 'permission_denied' });
  }
  assert.deepEqual(await externalKbRoutes(store, admin, 'POST', url('sources/' + sourceId + '/sync'), noBody), { status: 200, data: sync });
});

test('content downloads preserve scoped bytes and prevent header and MIME confusion', async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let mime = 'image/png';
  const store = stub({
    async readItemBytes(principal, id) {
      assert.equal(principal, reader);
      assert.equal(id, itemId);
      return { item, bytes, mime, fromCache: true };
    },
  });
  const result = await externalKbRoutes(store, reader, 'GET', url(`items/${itemId}/content?url=http://127.0.0.1`), noBody);
  assert.equal(result?.status, 200);
  assert.deepEqual(result.file?.bytes, bytes);
  assert.equal(result.file?.headers['content-type'], 'image/png');
  assert.equal(result.file?.headers['content-length'], 8);
  assert.equal(result.file?.headers['cache-control'], 'private, no-store');
  assert.equal(result.file?.headers['x-content-type-options'], 'nosniff');
  assert.equal(result.file?.headers['x-content-sha256'], item.sha256);
  assert.match(String(result.file?.headers['content-disposition']), /^attachment; filename="[A-Za-z0-9._()-]+"; filename\*=UTF-8''%E6%88%AA/);
  assert.doesNotMatch(String(result.file?.headers['content-disposition']), /[\r\n]/);
  mime = 'text/html';
  await assert.rejects(externalKbRoutes(store, reader, 'GET', url(`items/${itemId}/content`), noBody), { code: 'external_kb_media_unsupported' });
});
