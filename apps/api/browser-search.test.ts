import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../../packages/contracts/index.ts';
import { BrowserSearchSettingsStore } from '../../packages/domain/browser-search/index.ts';
import { migrate } from '../../packages/storage/index.ts';
import { browserSearchSettings } from './browser-search.ts';

type Store = Parameters<typeof browserSearchSettings>[0];
const admin: Principal = { orgId: 'fixture-workspace', actorId: 'fixture-admin', role: 'admin' };
const external: Principal = { ...admin, role: 'external' };
const defaults = { enabled: false, engine: 'bing', revision: 0, updatedAt: null } as const;
const unexpected = async () => assert.fail('unexpected request body or store call');

test('browser search settings check workspace admin before accessing the body or store', async () => {
  const denied: Store = { get: unexpected, update: unexpected };
  for (const method of ['GET', 'PATCH'] as const) {
    await assert.rejects(browserSearchSettings(denied, external, method, unexpected), { code: 'permission_denied', status: 403 });
  }
  assert.deepEqual(await browserSearchSettings({
    async get(orgId) { assert.equal(orgId, admin.orgId); return defaults; },
    update: unexpected,
  }, admin, 'GET', unexpected), { search: defaults });
});

test('settings PATCH accepts only a supported engine, boolean, and explicit revision', async () => {
  const request = { enabled: true, engine: 'baidu', expectedRevision: 0 } as const;
  const store: Store = { get: unexpected, update: unexpected };
  for (const candidate of [
    { ...request, engine: 'other' }, { ...request, enabled: 'true' }, { ...request, expectedRevision: undefined },
    { ...request, expectedRevision: -1 }, { ...request, expectedRevision: '0' }, { ...request, expectedRevision: 2 ** 31 },
    { ...request, orgId: 'wrong-workspace' }, { ...request, baseUrl: 'http://localhost:8888' },
  ]) {
    await assert.rejects(browserSearchSettings(store, admin, 'PATCH', async () => candidate), { name: 'ZodError' });
  }
  const saved = { enabled: true, engine: 'baidu', revision: 1, updatedAt: '2026-11-18T00:00:00.000Z' } as const;
  assert.deepEqual(await browserSearchSettings({
    get: unexpected,
    async update(principal, patch) { assert.equal(principal, admin); assert.deepEqual(patch, request); return saved; },
  }, admin, 'PATCH', async () => request), { search: saved });
});

const connectionString = process.env.JARYN_TEST_DATABASE_URL;

test('PostgreSQL search settings isolate workspaces, serialize edits, and atomically audit changes', {
  skip: !connectionString && 'JARYN_TEST_DATABASE_URL 未配置', timeout: 40_000,
}, async t => {
  const schema = 'browser_search_' + randomUUID().replaceAll('-', '');
  const scopedUrl = new URL(connectionString!);
  scopedUrl.searchParams.set('options', '-c search_path=' + schema);
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const pool = new Pool({ connectionString: scopedUrl.href, connectionTimeoutMillis: 3500 });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const store = new BrowserSearchSettingsStore(pool);
  const other = { ...admin, orgId: 'other-workspace' };
  const enabled = { enabled: true, engine: 'baidu', expectedRevision: 0 } as const;
  assert.deepEqual(await store.get(admin.orgId), defaults);
  assert.deepEqual(await store.update(admin, { enabled: false, engine: 'bing', expectedRevision: 0 }), defaults);
  await assert.rejects(store.update(external, enabled), { code: 'permission_denied' });

  const results = await Promise.allSettled([store.update(admin, enabled), store.update(admin, enabled)]);
  const saved = results.find(result => result.status === 'fulfilled')?.value;
  assert.ok(saved?.updatedAt && Number.isFinite(Date.parse(saved.updatedAt)));
  assert.deepEqual(saved, { enabled: true, engine: 'baidu', revision: 1, updatedAt: saved.updatedAt });
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected')?.reason?.code, 'workspace_browser_search_changed');
  assert.deepEqual(await store.get(other.orgId), defaults);
  assert.deepEqual(await store.update(admin, { ...enabled, expectedRevision: 1 }), saved);
  await migrate(pool);
  assert.deepEqual(await store.get(admin.orgId), saved);

  const { rows } = await pool.query(`SELECT org_id,actor_id,action,detail FROM cloud_operations_audit ORDER BY id`);
  assert.deepEqual(rows, [{ org_id: admin.orgId, actor_id: admin.actorId, action: 'browser.search.updated', detail: {
    previousEnabled: false, previousEngine: 'bing', previousRevision: 0, enabled: true, engine: 'baidu', revision: 1,
  } }]);
  await pool.query(`CREATE FUNCTION deny_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture audit unavailable'; END $$`);
  await pool.query('CREATE TRIGGER deny_audit BEFORE INSERT ON cloud_operations_audit FOR EACH ROW EXECUTE FUNCTION deny_audit()');
  await assert.rejects(store.update(admin, { enabled: false, engine: 'baidu', expectedRevision: 1 }), /fixture audit unavailable/);
  assert.deepEqual(await store.get(admin.orgId), saved);
});
