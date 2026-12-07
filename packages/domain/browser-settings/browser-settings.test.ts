import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { migrate } from '../../storage/index.ts';
import { BrowserCredentialStore, browserCredentialKey, maskBrowserAccount, normalizeBrowserApiKey } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { orgId: 'browser-credential', actorId: 'admin', role: 'admin' };
const secret = 'browser-settings-secret-at-least-32-bytes';
const apiKey = 'capy_fixture_api_key_0123456789';

async function fixture(t: import('node:test').TestContext) {
  const control = new Pool({ connectionString });
  const schema = `cred_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(connectionString!);
  scoped.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString: scoped.href, max: 2 });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  return { pool };
}

test('browser credentials accept printable keys only and never echo them', () => {
  assert.equal(normalizeBrowserApiKey('  ' + apiKey + ' '), apiKey);
  assert.throws(() => normalizeBrowserApiKey('short'));
  assert.throws(() => normalizeBrowserApiKey('with space inside'));
  assert.throws(() => normalizeBrowserApiKey(42));
  assert.throws(() => browserCredentialKey('too-short'));
  assert.equal(maskBrowserAccount('a'.repeat(200))?.length, 78);
  assert.equal(maskBrowserAccount('  '), undefined);
});

test('a saved credential wins over the environment and can be cleared back to it', { skip, timeout: 60_000 }, async t => {
  const { pool } = await fixture(t);
  const withEnv = new BrowserCredentialStore(pool, { envKey: 'capy_env_key_0123456789', encryptionKey: browserCredentialKey(secret) });
  assert.deepEqual(await withEnv.current(), { apiKey: 'capy_env_key_0123456789', source: 'environment', revision: 0 });
  assert.equal((await withEnv.view()).source, 'environment');
  assert.equal((await withEnv.view()).manageable, true);

  const verified: string[] = [];
  const saved = await withEnv.save(admin, apiKey, async key => { verified.push(key); return 'fixture@example.com'; });
  assert.equal(saved.source, 'database');
  assert.equal(saved.revision, 1);
  assert.equal(saved.account, 'fixture@example.com');
  assert.deepEqual(verified, [apiKey]);
  // 数据库里只有密文。
  const raw = await pool.query<{ api_key_encrypted: string }>('SELECT api_key_encrypted FROM cloud_browser_credentials');
  assert.ok(!raw.rows[0].api_key_encrypted.includes(apiKey));
  const current = await withEnv.current();
  assert.equal(current?.apiKey, apiKey);
  assert.equal(current?.source, 'database');
  assert.equal(current?.revision, 1);
  assert.equal(current?.account, 'fixture@example.com');
  assert.ok(current?.verifiedAt instanceof Date);

  await withEnv.save(admin, apiKey + 'x', async () => undefined);
  assert.equal((await withEnv.view()).revision, 2);
  assert.equal((await withEnv.view()).account, undefined);

  const cleared = await withEnv.clear(admin);
  assert.equal(cleared.source, 'environment');
  assert.deepEqual(await withEnv.current(), { apiKey: 'capy_env_key_0123456789', source: 'environment', revision: 0 });
});

test('without the settings secret the page cannot manage credentials', { skip, timeout: 60_000 }, async t => {
  const { pool } = await fixture(t);
  const store = new BrowserCredentialStore(pool, { envKey: 'capy_env_key_0123456789' });
  assert.equal(store.manageable, false);
  const view = await store.view();
  assert.deepEqual({ configured: view.configured, source: view.source, manageable: view.manageable },
    { configured: true, source: 'environment', manageable: false });
  await assert.rejects(store.save(admin, apiKey, async () => undefined), { code: 'browser_credential_unmanageable' });
  assert.deepEqual(await new BrowserCredentialStore(pool).current(), null);
});

test('only administrators may change the deployment credential', { skip, timeout: 60_000 }, async t => {
  const { pool } = await fixture(t);
  const store = new BrowserCredentialStore(pool, { encryptionKey: browserCredentialKey(secret) });
  await assert.rejects(store.save({ ...admin, role: 'external' }, apiKey, async () => undefined), { code: 'permission_denied' });
  await assert.rejects(store.clear({ ...admin, role: 'external' }), { code: 'permission_denied' });
  // 核对失败时不落库。
  await assert.rejects(store.save(admin, apiKey, async () => { throw new Error('provider rejected'); }), /provider rejected/);
  assert.equal((await store.view()).configured, false);
});
