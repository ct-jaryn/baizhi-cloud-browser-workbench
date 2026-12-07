import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import pg from 'pg';
import { ExternalAccess } from './access.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';

async function fixture(t: TestContext, upgraded = true) {
  const schema = `jaryn_access_${randomUUID().replaceAll('-', '')}`;
  const control = new pg.Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await pool.query(await readFile(new URL('./002-external-access.sql', import.meta.url), 'utf8'));
  const upgrade = async () => pool.query(await readFile(new URL('./070-browser-observer-access.sql', import.meta.url), 'utf8'));
  if (upgraded) await upgrade();
  return { pool, access: new ExternalAccess(pool), upgrade };
}

test('approval binds each persistent bearer to its own identity and allows scoped revocation', { skip }, async t => {
  const { access, pool } = await fixture(t);
  const key = await access.createKey('org-1', 'Browser tools', 'operator-1');
  assert.match(key.apiKey, /^jaryn_key_[a-f0-9]{64}$/);
  assert.equal(await access.authenticate(key.apiKey), undefined);
  assert.deepEqual(await access.listKeys('org-2'), []);
  assert.deepEqual(await access.listKeys('org-1'), [{ keyId: key.keyId, label: key.label, createdAt: key.createdAt }]);
  const first = await access.request(key.apiKey, 'Worker');
  const second = await access.request(key.apiKey, 'Worker');
  assert.match(first.accessToken, /^jaryn_agent_[a-f0-9]{64}$/);
  assert.equal(await access.authenticate(first.accessToken), undefined);
  assert.equal(await access.poll(first.accessToken, second.requestId), null);
  assert.equal((await access.poll(first.accessToken, first.requestId))?.status, 'pending');
  assert.equal(await access.decide('org-2', first.requestId, true), null);
  const approved = await access.decide('org-1', first.requestId, true, 'operator-2');
  assert.equal(approved?.status, 'approved');
  assert.deepEqual(await access.decide('org-1', first.requestId, true), approved);
  assert.equal(await access.decide('org-1', first.requestId, false), null);
  await access.decide('org-1', second.requestId, true);
  const firstPrincipal = await access.authenticate(first.accessToken);
  const secondPrincipal = await new ExternalAccess(pool).authenticate(second.accessToken);
  assert.ok(firstPrincipal && secondPrincipal);
  assert.notEqual(firstPrincipal.actorId, secondPrincipal.actorId);
  assert.equal(firstPrincipal.actorId, 'external-' + first.requestId);
  assert.equal(await access.isActiveActor('org-1', firstPrincipal.actorId), true);
  assert.equal(await access.isActiveActor('org-2', firstPrincipal.actorId), false);

  assert.equal(await access.revokeConnection('org-2', first.requestId), false);
  assert.equal(await access.revokeConnection('org-1', first.requestId, 'operator-2', randomUUID()), false);
  assert.equal(await access.revokeConnection('org-1', first.requestId, 'operator-2', key.keyId), true);
  assert.equal(await access.revokeConnection('org-1', first.requestId), true);
  assert.equal((await access.poll(first.accessToken, first.requestId))?.status, 'revoked');
  assert.equal(await access.authenticate(first.accessToken), undefined);
  assert.deepEqual(await access.authenticate(second.accessToken), secondPrincipal);
  const replacement = await access.createKey('org-1', 'Separate key');
  const third = await access.request(replacement.apiKey, 'Another worker');
  await access.decide('org-1', third.requestId, true);
  assert.equal(await access.revokeKey('org-2', key.keyId), false);
  assert.equal(await access.revokeKey('org-1', key.keyId), true);
  assert.equal(await access.revokeKey('org-1', key.keyId), true);
  assert.equal(await access.authenticate(second.accessToken), undefined);
  assert.ok(await access.authenticate(third.accessToken));
  await assert.rejects(access.request(key.apiKey, 'Blocked'), { code: 'invalid_api_key' });

  const requests = await access.listRequests('org-1');
  assert.deepEqual(await access.listRequests('org-2'), []);
  const audit = (await pool.query('SELECT action, actor_id FROM cloud_access_audit ORDER BY id')).rows;
  assert.equal(audit.filter(row => row.action === 'connection.revoked').length, 1);
  assert.equal(audit.filter(row => row.action === 'key.revoked').length, 1);
  assert.equal(audit.find(row => row.action === 'connection.approved').actor_id, 'operator-2');
  const stored = (await pool.query('SELECT key_digest AS digest FROM cloud_enrollment_keys UNION ALL SELECT token_digest FROM cloud_access_requests')).rows;
  assert.ok(stored.every(row => /^[a-f0-9]{64}$/.test(row.digest)));
  const output = JSON.stringify({ requests, audit, stored });
  for (const raw of [key.apiKey, first.accessToken, second.accessToken]) assert.ok(!output.includes(raw));
});

test('polling never renews access, an approved call slides expiry, and sweep removes old metadata', { skip }, async t => {
  const { access, pool } = await fixture(t);
  const key = await access.createKey('org', 'Test');
  const expired = await access.request(key.apiKey, 'Expired');
  assert.ok(Math.abs(Date.parse(expired.expiresAt) - Date.now() - 600_000) < 5000);
  await pool.query("UPDATE cloud_access_requests SET request_expires_at = clock_timestamp() - interval '1 second' WHERE id=$1", [expired.requestId]);
  assert.equal((await access.poll(expired.accessToken, expired.requestId))?.status, 'expired');
  assert.equal(await access.decide('org', expired.requestId, true), null);
  assert.equal(await access.authenticate(expired.accessToken), undefined);

  const active = await access.request(key.apiKey, 'Active');
  await access.decide('org', active.requestId, true);
  await pool.query("UPDATE cloud_access_requests SET access_expires_at = clock_timestamp() + interval '1 day' WHERE id=$1", [active.requestId]);
  const before = await access.poll(active.accessToken, active.requestId);
  assert.deepEqual(await access.poll(active.accessToken, active.requestId), before);
  assert.ok(await access.authenticate(active.accessToken));
  assert.ok(Date.parse((await access.poll(active.accessToken, active.requestId))!.expiresAt) > Date.now() + 29 * 86_400_000);

  await pool.query("UPDATE cloud_access_requests SET access_expires_at = clock_timestamp() - interval '91 days' WHERE id=$1", [active.requestId]);
  await pool.query("UPDATE cloud_access_audit SET created_at = clock_timestamp() - interval '91 days' WHERE request_id=$1", [active.requestId]);
  assert.equal(await access.authenticate(active.accessToken), undefined);
  await access.sweep();
  assert.equal(await access.poll(active.accessToken, active.requestId), null);
  assert.equal((await pool.query('SELECT 1 FROM cloud_access_audit WHERE request_id=$1', [active.requestId])).rowCount, 0);
  assert.equal((await access.poll(expired.accessToken, expired.requestId))?.status, 'expired');
});

test('observer enrollment projects its scope, isolates credential families and enforces revocation and expiry', { skip }, async t => {
  const { access, pool } = await fixture(t);
  const observer = await access.createKey('ops-workspace', 'Read-only browser operations', 'operator', 'browser_observer');
  const browser = await access.createKey('ops-workspace', 'Browser operations');
  assert.equal(observer.scope, 'browser_observer');
  assert.match(observer.apiKey, /^jaryn_observer_key_[a-f0-9]{64}$/);
  assert.doesNotMatch(observer.apiKey, /^jaryn_key_[a-f0-9]{64}$/);
  assert.equal(browser.scope, undefined);
  assert.deepEqual((await access.listKeys('ops-workspace')).find(key => key.keyId === observer.keyId),
    { keyId: observer.keyId, label: observer.label, createdAt: observer.createdAt, scope: 'browser_observer' });
  await assert.rejects(access.request(observer.apiKey.replace('jaryn_observer_key_', 'jaryn_key_'), 'Wrong key family'),
    { code: 'invalid_api_key' });
  assert.equal(await access.authenticateBrowserObserver(observer.apiKey), undefined);

  const first = await access.request(observer.apiKey, 'First observer');
  const second = await access.request(observer.apiKey, 'Second observer');
  const activeBrowser = await access.request(browser.apiKey, 'Browser agent');
  assert.equal(first.scope, 'browser_observer');
  assert.match(first.accessToken, /^jaryn_observer_[a-f0-9]{64}$/);
  assert.doesNotMatch(first.accessToken, /^jaryn_agent_[a-f0-9]{64}$/);
  assert.equal((await access.poll(first.accessToken, first.requestId))?.scope, 'browser_observer');
  assert.equal(await access.poll(first.accessToken, second.requestId), null);
  assert.equal(await access.authenticateBrowserObserver(first.accessToken), undefined);
  assert.equal(await access.decide('foreign-workspace', first.requestId, true), null);
  assert.equal((await access.decide('ops-workspace', first.requestId, true))?.scope, 'browser_observer');
  await access.decide('ops-workspace', second.requestId, true);
  await access.decide('ops-workspace', activeBrowser.requestId, true);

  await pool.query("UPDATE cloud_access_requests SET access_expires_at=clock_timestamp() + interval '1 day' WHERE id=$1", [first.requestId]);
  const before = await access.poll(first.accessToken, first.requestId);
  assert.equal(await access.authenticate(first.accessToken), undefined);
  assert.equal(await access.authenticateBrowserObserver(activeBrowser.accessToken), undefined);
  assert.deepEqual(await access.poll(first.accessToken, first.requestId), before);
  const firstIdentity = await access.authenticateBrowserObserver(first.accessToken);
  assert.deepEqual(firstIdentity, { orgId: 'ops-workspace', actorId: 'external-' + first.requestId });
  assert.ok(Date.parse((await access.poll(first.accessToken, first.requestId))!.expiresAt) > Date.now() + 29 * 86_400_000);
  assert.equal(await access.isActiveActor('ops-workspace', firstIdentity!.actorId), false);
  assert.equal(await access.findTaskConnection('ops-workspace', first.requestId), null);

  // Even an approved browser-shaped token associated with an observer key cannot use the browser entry point.
  const mismatchedToken = 'jaryn_agent_' + randomBytes(32).toString('hex');
  const mismatchedRequest = randomUUID();
  await pool.query(`INSERT INTO cloud_access_requests (id,key_id,name,token_digest,status,decided_at,access_expires_at)
    VALUES ($1,$2,'Wrong bearer family',$3,'approved',clock_timestamp(),clock_timestamp() + interval '1 day')`,
  [mismatchedRequest, observer.keyId, createHash('sha256').update(mismatchedToken).digest('hex')]);
  assert.equal(await access.authenticate(mismatchedToken), undefined);
  assert.equal(await access.authenticateBrowserObserver(mismatchedToken), undefined);
  assert.equal(await access.poll(mismatchedToken, mismatchedRequest), null);

  assert.equal(await access.revokeConnection('foreign-workspace', first.requestId), false);
  assert.equal(await access.revokeConnection('ops-workspace', first.requestId), true);
  assert.equal(await access.authenticateBrowserObserver(first.accessToken), undefined);
  assert.ok(await access.authenticateBrowserObserver(second.accessToken));
  await pool.query("UPDATE cloud_access_requests SET access_expires_at=clock_timestamp() - interval '1 second' WHERE id=$1", [second.requestId]);
  assert.equal(await access.authenticateBrowserObserver(second.accessToken), undefined);
  assert.equal((await access.poll(second.accessToken, second.requestId))?.status, 'expired');
  const keyRevoked = await access.request(observer.apiKey, 'Will inherit key revocation');
  await access.decide('ops-workspace', keyRevoked.requestId, true);
  assert.ok(await access.authenticateBrowserObserver(keyRevoked.accessToken));
  assert.equal(await access.revokeKey('ops-workspace', observer.keyId), true);
  assert.equal(await access.authenticateBrowserObserver(keyRevoked.accessToken), undefined);
  assert.ok(await access.authenticate(activeBrowser.accessToken));
});

test('upgrade keeps prior enrollments and approvals in the browser scope', { skip }, async t => {
  const { access, pool, upgrade } = await fixture(t, false);
  const keyId = randomUUID(), requestId = randomUUID();
  const keyDigest = randomBytes(32).toString('hex');
  const token = 'jaryn_agent_' + randomBytes(32).toString('hex');
  await pool.query('INSERT INTO cloud_enrollment_keys (id,org_id,label,key_digest) VALUES ($1,$2,$3,$4)',
    [keyId, 'legacy', 'Legacy browser key', keyDigest]);
  await pool.query(`INSERT INTO cloud_access_requests (id,key_id,name,token_digest,status,decided_at,access_expires_at)
    VALUES ($1,$2,'Legacy browser approval',$3,'approved',clock_timestamp(),clock_timestamp() + interval '1 day')`,
  [requestId, keyId, createHash('sha256').update(token).digest('hex')]);

  await upgrade();
  await upgrade();
  assert.equal((await access.listKeys('legacy'))[0].scope, undefined);
  assert.equal((await access.listRequests('legacy'))[0].scope, undefined);
  assert.equal((await pool.query('SELECT scope FROM cloud_enrollment_keys WHERE id=$1', [keyId])).rows[0].scope, 'browser');
  assert.deepEqual(await access.authenticate(token), { orgId: 'legacy', actorId: 'external-' + requestId, role: 'external' });
  assert.equal(await access.authenticateBrowserObserver(token), undefined);
  await assert.rejects(pool.query("UPDATE cloud_enrollment_keys SET scope='admin' WHERE id=$1", [keyId]), { code: '23514' });
});
