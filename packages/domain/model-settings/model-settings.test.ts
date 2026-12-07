import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import pg from 'pg';
import { createModel, ModelRequestNotSentError } from '../../agent/model.ts';
import type { ModelUsageMeter } from '../../agent/model.ts';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import { ModelEndpointPolicy } from './endpoint.ts';
import { ModelSettingsRepository } from './index.ts';

const origin = 'https://model.example.test';
const settingsKey = 'model-settings-isolated-encryption-key-only';
const apiKey = 'model-api-isolated-value-unused-outside-tests';
const admin: Principal = { orgId: 'org-1', actorId: 'admin', role: 'admin' };
const external: Principal = { ...admin, role: 'external', actorId: 'external-test' };
const other: Principal = { ...admin, orgId: 'org-2' };
const publicIPv4 = { address: '93.184.216.34', family: 4 as const };
const send = { method: 'POST', body: '{}' };

test('model endpoint policy pins approved DNS addresses and fences configuration before any dispatch', async () => {
  let addresses = [publicIPv4], outbound = 0;
  const policy = new ModelEndpointPolicy({
    allowedOrigins: [origin],
    resolve: async () => addresses,
    async exchange(url, address, key, body) {
      outbound++;
      assert.equal(url.href, origin + '/v1/chat/completions');
      assert.deepEqual(address, publicIPv4);
      assert.equal(key, apiKey);
      assert.equal(body, '{}');
      return Response.json({ ok: true });
    },
  });
  assert.equal(policy.endpoint(origin + '/v1/'), origin + '/v1/chat/completions');
  assert.equal(new ModelEndpointPolicy({ allowedOrigins: [] }).permits(origin + '/v1/chat/completions'), false);
  for (const denied of [origin + ':444/v1', origin + '/v1?secret=yes', 'https://user:pass@model.example.test/v1',
    'https://127.0.0.1/v1', 'https://0x7f000001/v1', 'http://model.example.test/v1']) {
    assert.throws(() => policy.endpoint(denied), { code: 'model_endpoint_denied' });
  }
  const endpoint = policy.endpoint(origin + '/v1');
  const run = policy.guardedFetch(endpoint, apiKey, async () => true);
  await assert.rejects(run(new URL(origin + '/another/chat/completions'), send), { code: 'model_endpoint_denied' });
  await assert.rejects(run(endpoint, { method: 'GET' }), { code: 'model_endpoint_denied' });
  addresses = [{ address: '169.254.169.254', family: 4 }, publicIPv4];
  await assert.rejects(run(endpoint, send), { code: 'model_endpoint_denied' });
  assert.equal(outbound, 0);
  addresses = [publicIPv4];
  let checks = 0;
  await assert.rejects(policy.guardedFetch(endpoint, apiKey, async () => ++checks === 1)(endpoint, send),
    { code: 'model_connection_changed' });
  assert.equal(outbound, 0);
  assert.deepEqual(await (await run(endpoint, send)).json(), { ok: true });
  assert.equal(outbound, 1);
});

test('metering releases only proven preflight refusals from the guarded transport', async () => {
  let addresses = [publicIPv4], exchanges = 0, reservations = 0, releases = 0, revisionChecks = 0;
  const changed = new AppError('model_connection_changed', '模型连接已修改或停用。', 409);
  const policy = new ModelEndpointPolicy({
    allowedOrigins: [origin],
    resolve: async () => addresses,
    async exchange() {
      exchanges++;
      // The exchange is already in progress. Even a tagged downstream error
      // with the same code cannot prove the model POST was never sent.
      throw new ModelRequestNotSentError(changed);
    },
  });
  const meter: ModelUsageMeter = { async reserve() {
    reservations++;
    return { async release() { releases++; }, async record() { assert.fail('no valid usage received'); } };
  } };
  const url = policy.endpoint(origin + '/v1');
  const step = (current: () => Promise<boolean>) => createModel({ url, key: apiKey, model: 'fixture',
    usageMeter: meter, fetchImpl: policy.guardedFetch(url, apiKey, current),
  }).step([{ role: 'user', content: 'fixture' }], 10, undefined, 'none');
  await assert.rejects(step(async () => ++revisionChecks === 1), error =>
    error instanceof ModelRequestNotSentError && error.code === changed.code &&
    error.status === changed.status && error.message === changed.message);
  assert.equal(revisionChecks, 2);
  addresses = [{ address: '10.0.0.10', family: 4 }];
  await assert.rejects(step(async () => true), error =>
    error instanceof ModelRequestNotSentError && error.code === 'model_endpoint_denied' && error.status === 400);
  assert.deepEqual({ exchanges, reservations, releases }, { exchanges: 0, reservations: 2, releases: 2 });

  addresses = [publicIPv4];
  await assert.rejects(step(async () => true), error =>
    error instanceof AppError && !(error instanceof ModelRequestNotSentError) && error.code === changed.code);
  assert.deepEqual({ exchanges, reservations, releases }, { exchanges: 1, reservations: 3, releases: 2 });
});

test('explicit loopback fixture uses the real streaming transport and refuses redirects', async t => {
  let requests = 0, shouldRedirect = false;
  const server = createServer((req, res) => {
    requests++;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer ' + apiKey);
    req.resume();
    req.once('end', () => {
      if (shouldRedirect) { res.writeHead(302, { location: '/unapproved' }).end(); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"Fixture result"}}],"usage":{"total_tokens":4}}\n\ndata: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const local = 'http://127.0.0.1:' + address.port;
  assert.throws(() => new ModelEndpointPolicy({ allowedOrigins: [local] }), { code: 'model_endpoint_denied' });
  assert.throws(() => new ModelEndpointPolicy({ allowedOrigins: ['http://localhost:' + address.port], allowHttpLoopback: true }),
    { code: 'model_endpoint_denied' });
  const policy = new ModelEndpointPolicy({ allowedOrigins: [local], allowHttpLoopback: true });
  const url = policy.endpoint(local + '/v1');
  const fetchImpl = policy.guardedFetch(url, apiKey, async () => true);
  const model = createModel({ url, key: apiKey, model: 'fixture', fetchImpl });
  assert.deepEqual(await model.step([{ role: 'user', content: 'fixture' }], 10), { content: 'Fixture result', tools: [], usage: { total_tokens: 4 } });
  shouldRedirect = true;
  await assert.rejects(fetchImpl(url, send), { code: 'model_redirect_denied' });
  assert.equal(requests, 2);
});

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
test('model settings enforce scope, write-only AAD-bound keys, optimistic revisions and archive fencing', { skip: !connectionString }, async t => {
  const schema = 'jaryn_model_settings_' + randomUUID().replaceAll('-', '');
  const control = new pg.Pool({ connectionString });
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await control.end(); }
  });
  await control.query(`CREATE SCHEMA ${schema}`);
  const migration = await readFile(new URL('./015-model-settings.sql', import.meta.url), 'utf8');
  await pool.query(migration);
  await pool.query(migration);

  const legacyId = randomUUID();
  await pool.query(`INSERT INTO cloud_model_connections (id,org_id,actor_id,name,endpoint,model)
    VALUES ($1,$2,'admin','Legacy without pricing',$3,'legacy-model')`, [legacyId, admin.orgId, origin + '/legacy/chat/completions']);
  const pricingMigration = await readFile(new URL('./064-model-pricing.sql', import.meta.url), 'utf8');
  await pool.query(pricingMigration);
  await pool.query(pricingMigration);

  let dispatched = 0;
  const options = { allowedOrigins: [origin], encryptionKey: settingsKey, resolve: async () => [publicIPv4],
    exchange: async () => { dispatched++; return Response.json({ ok: true }); } };
  const store = new ModelSettingsRepository(pool, options);
  const legacy = await store.get(admin, legacyId);
  assert.equal('pricing' in legacy, false, 'existing connections remain without an invented unit price');
  const legacyPricing = await pool.query('SELECT input_cny_per_million,output_cny_per_million FROM cloud_model_connections WHERE id=$1', [legacyId]);
  assert.deepEqual(legacyPricing.rows[0], { input_cny_per_million: null, output_cny_per_million: null });

  const input = { name: '视觉模型', endpoint: origin + '/v1', model: 'model-v1', apiKey, vision: true };
  const connection = await store.create(admin, input);
  assert.equal(connection.endpoint, origin + '/v1/chat/completions');
  assert.match(connection.endpointId, /^model_ep_[a-f0-9]{32}$/);
  assert.equal(connection.vision, true);
  assert.equal(connection.credentialConfigured, true);
  assert.equal(connection.selectable, true);
  assert.equal(connection.maxContextTokens, 128000);
  assert.equal(connection.tokenBudget, 30000);
  assert.equal(connection.requestMaxTokens, 1600);
  const publicResponse = JSON.stringify([connection, await store.get(admin, connection.id), await store.list(admin)]);
  assert.doesNotMatch(publicResponse, /apiKey|api_key_encrypted|isolated-value/);
  await assert.rejects(store.list(external), { code: 'permission_denied' });
  assert.deepEqual(await store.list(other), []);
  await assert.rejects(store.resolveForRun(other.orgId, connection.id), { code: 'model_connection_not_found' });
  await assert.rejects(store.create(admin, { ...input, maxContextTokens: 1200, requestMaxTokens: 1400 }), { code: 'model_connection_invalid' });
  for (const price of [
    { inputCnyPerMillion: '', outputCnyPerMillion: '1' },
    { inputCnyPerMillion: '-1', outputCnyPerMillion: '1' },
    { inputCnyPerMillion: '1000000.000001', outputCnyPerMillion: '1' },
    { inputCnyPerMillion: '1.1234567', outputCnyPerMillion: '1' },
  ]) await assert.rejects(store.create(admin, { ...input, pricing: price }), { code: 'model_connection_invalid' });

  const frozenPrice = { inputCnyPerMillion: '0.123456', outputCnyPerMillion: '1000000.000000' };
  const priced = await store.create(admin, { ...input, name: 'Priced connection', pricing: frozenPrice });
  assert.deepEqual(priced.pricing, { inputCnyPerMillion: '0.123456', outputCnyPerMillion: '1000000' });
  const runtimeBeforeChange = await store.resolveForRun(admin.orgId, priced.id, priced.revision);
  assert.deepEqual(runtimeBeforeChange.pricing, priced.pricing);
  const retained = await store.patch(admin, priced.id, priced.revision, { name: 'Price retained when omitted' });
  assert.deepEqual(retained.pricing, priced.pricing);
  await assert.rejects(store.patch(admin, priced.id, priced.revision, { pricing: null }), { code: 'model_connection_changed' });
  const repriced = await store.patch(admin, priced.id, retained.revision, {
    pricing: { inputCnyPerMillion: '2.500000', outputCnyPerMillion: '3.000001' },
  });
  assert.deepEqual(repriced.pricing, { inputCnyPerMillion: '2.5', outputCnyPerMillion: '3.000001' });
  assert.deepEqual(runtimeBeforeChange.pricing, { inputCnyPerMillion: '0.123456', outputCnyPerMillion: '1000000' },
    'a resolved run keeps its original unit-price snapshot');
  assert.deepEqual((await store.resolveForRun(admin.orgId, priced.id, repriced.revision)).pricing, repriced.pricing);
  const clearedPrice = await store.patch(admin, priced.id, repriced.revision, { pricing: null });
  assert.equal('pricing' in clearedPrice, false);
  assert.equal('pricing' in await store.resolveForRun(admin.orgId, priced.id, clearedPrice.revision), false);
  const rawPrice = await pool.query('SELECT input_cny_per_million,output_cny_per_million FROM cloud_model_connections WHERE id=$1', [priced.id]);
  assert.deepEqual(rawPrice.rows[0], { input_cny_per_million: null, output_cny_per_million: null });
  await assert.rejects(pool.query('UPDATE cloud_model_connections SET input_cny_per_million=1 WHERE id=$1', [priced.id]),
    (error: { code?: string }) => error.code === '23514');
  await store.delete(admin, priced.id, clearedPrice.revision);

  const { rows: [privateRow] } = await pool.query('SELECT api_key_encrypted FROM cloud_model_connections WHERE id=$1', [connection.id]);
  assert.equal(typeof privateRow.api_key_encrypted, 'string');
  assert.ok(!privateRow.api_key_encrypted.includes(apiKey));
  const restarted = new ModelSettingsRepository(pool, options);
  assert.equal(await restarted.hasSelectable(admin.orgId), true);
  const oldRuntime = await restarted.resolveForRun(admin.orgId, connection.id, connection.revision);
  assert.equal(oldRuntime.key, apiKey);
  assert.deepEqual(await (await oldRuntime.fetchImpl(oldRuntime.url, send)).json(), { ok: true });
  await assert.rejects(store.patch(admin, connection.id, connection.revision, { endpoint: origin + '/different' }),
    { code: 'model_endpoint_credential_required' });
  const changed = await store.patch(admin, connection.id, connection.revision, { name: 'Updated model', requestMaxTokens: 400, tokenBudget: 2000 });
  assert.equal(changed.id, connection.id);
  assert.equal(changed.endpointId, connection.endpointId);
  assert.equal(changed.revision, connection.revision + 1);
  await assert.rejects(oldRuntime.fetchImpl(oldRuntime.url, send), { code: 'model_connection_changed' });
  assert.equal(dispatched, 1);
  await assert.rejects(store.delete(admin, connection.id, connection.revision), { code: 'model_connection_changed' });

  const second = await store.create(other, { ...input, name: 'Different org' });
  await pool.query('UPDATE cloud_model_connections SET api_key_encrypted=$2 WHERE id=$1', [second.id, privateRow.api_key_encrypted]);
  assert.equal((await store.get(other, second.id)).credentialConfigured, true);
  assert.equal((await store.get(other, second.id)).selectable, false);
  await assert.rejects(store.resolveForRun(other.orgId, second.id), { code: 'model_settings_encryption_unavailable' });
  const policyChanged = new ModelSettingsRepository(pool, { ...options, allowedOrigins: [] });
  assert.equal((await policyChanged.get(admin, connection.id)).selectable, false);
  await assert.rejects(policyChanged.resolveForRun(admin.orgId, connection.id), { code: 'model_endpoint_denied' });

  const archived = await store.archive(admin, connection.id, changed.revision);
  assert.equal(archived.archived, true);
  assert.deepEqual(await store.listSelectable(admin), []);
  await assert.rejects(store.resolveForRun(admin.orgId, connection.id), { code: 'model_connection_not_found' });
  const restored = await store.archive(admin, connection.id, archived.revision, false);
  const cleared = await store.patch(admin, connection.id, restored.revision, { apiKey: null, endpoint: origin + '/external' });
  assert.equal(cleared.credentialConfigured, false);
  assert.equal(cleared.selectable, false);
  assert.notEqual(cleared.endpointId, connection.endpointId);
  await store.delete(admin, connection.id, cleared.revision);
  await assert.rejects(store.get(admin, connection.id), { code: 'model_connection_not_found' });
});
