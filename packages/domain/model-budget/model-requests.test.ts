import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import type { ModelRequestContext, ModelRequestQuery } from '../../contracts/model-requests.ts';
import { migrate } from '../../storage/index.ts';
import { ModelBudgetStore } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const first: Principal = { orgId: 'requests-alpha', actorId: 'admin-alpha', role: 'admin' };
const second: Principal = { orgId: 'requests-beta', actorId: 'admin-beta', role: 'admin' };
const context: ModelRequestContext = { source: 'agent', model: 'fixture-model' };

async function fixture(t: TestContext) {
  const schema = 'workspace_model_requests_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 4 });
  t.after(async () => {
    try {
      await pool.end();
      await control.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await migrate(pool);
  return { pool, store: new ModelBudgetStore(pool) };
}

test('request logs project only defined fields and budget settlement remains independent of the first finish report', { skip }, async t => {
  const { pool, store } = await fixture(t);
  const legacy = await store.reserve(first.orgId, 5);
  assert.equal(legacy.finish, undefined);
  await migrate(pool);
  assert.deepEqual((await store.listRequests(first, {})).requests, []);

  const connection = { id: randomUUID(), revision: 3, name: 'Fixture connection', key: 'private-credential' };
  const taskId = randomUUID();
  const details = { ...context, connection, taskId, prompt: 'private-prompt' };
  const receipt = await store.reserve(first.orgId, 80, details);
  assert.ok(receipt.finish);
  const [pending] = (await store.listRequests(first, {})).requests;
  const { rows: [reservation] } = await pool.query(`SELECT id FROM cloud_workspace_model_token_reservations
    WHERE org_id=$1 AND estimated_tokens=80`, [first.orgId]);
  assert.equal(pending.id, reservation.id);
  assert.deepEqual(pending, { id: pending.id, createdAt: pending.createdAt, source: 'agent', model: 'fixture-model',
    connection: { id: connection.id, revision: connection.revision, name: connection.name },
    taskId, estimatedTokens: 80, reservedTokens: 80, outcome: 'pending' });

  const result = { outcome: 'incomplete', httpStatus: 200, durationMs: 10, reason: 'model_output_length',
    usage: { totalTokens: 62, inputTokens: 40, outputTokens: 22, prompt: 'private-usage' }, raw: 'private-model-output' } as const;
  await Promise.all([receipt.finish(result), receipt.finish(result)]);
  await receipt.finish({ outcome: 'completed', durationMs: 1 });
  assert.deepEqual((await store.listRequests(first, {})).requests[0], { ...pending, outcome: 'incomplete',
    httpStatus: 200, durationMs: 10, reason: 'model_output_length', usage: { totalTokens: 62, inputTokens: 40, outputTokens: 22 } });
  assert.equal((await store.get(first.orgId)).reservedTokens, 85);
  await receipt.record(62);
  assert.equal((await store.listRequests(first, {})).requests[0].reservedTokens, 0);
  assert.equal((await store.get(first.orgId)).reportedTokens, 62);
  assert.equal((await store.get(first.orgId)).reservedTokens, 5);

  const declined = await store.reserve(first.orgId, 15, context);
  assert.ok(declined.finish);
  await declined.finish({ outcome: 'rate_limited', httpStatus: 429, durationMs: 0, reason: 'model_rate_limited' });
  assert.equal((await store.listRequests(first, { outcome: 'rate_limited' })).requests[0].reservedTokens, 15);

  const unsent = await store.reserve(first.orgId, 7, context);
  assert.ok(unsent.finish);
  await unsent.release();
  await unsent.finish({ outcome: 'not_sent', durationMs: 0, reason: 'model_request_not_sent' });
  const [released] = (await store.listRequests(first, { outcome: 'not_sent' })).requests;
  assert.equal(released.estimatedTokens, 7);
  assert.equal(released.reservedTokens, 0);
  assert.equal(released.usage, undefined);
  assert.doesNotMatch(JSON.stringify(await store.listRequests(first, {})), /private-/);
});

test('workspace filtering and keyset pagination remain exact above JS safe-integer precision', { skip }, async t => {
  const { pool, store } = await fixture(t);
  await pool.query("SELECT setval(pg_get_serial_sequence('cloud_workspace_model_requests','seq'),9007199254740991)");
  for (let index = 0; index < 51; index++) await store.reserve(first.orgId, 10, context);
  await store.reserve(second.orgId, 15, context);
  const distinct = await store.reserve(first.orgId, 55, { source: 'goal_polish', model: '%literal' });
  await distinct.finish?.({ outcome: 'completed', durationMs: 0 });

  const page = await store.listRequests(first, {});
  assert.equal(page.requests.length, 50);
  assert.equal(page.nextBefore, '9007199254740994');
  const older = await store.listRequests(first, { before: page.nextBefore });
  assert.equal(older.requests.length, 2);
  assert.equal(older.nextBefore, undefined);
  assert.equal(new Set([...page.requests, ...older.requests].map(request => request.id)).size, 52);
  assert.equal((await store.listRequests(second, {})).requests.length, 1);
  assert.equal((await store.listRequests(second, { before: page.nextBefore })).requests.length, 0);
  await assert.rejects(store.listRequests({ ...first, role: 'external' }, {}), { code: 'permission_denied' });
  for (const query of [{ limit: 51 }, { limit: 0 }, { before: '0' }, { before: '.1' }, { before: ' 1' },
    { before: '9223372036854775808' }, { model: ' ' }, { model: 'x'.repeat(513) }, { source: 'unknown' }, { outcome: 'unknown' }]) {
    await assert.rejects(store.listRequests(first, query as ModelRequestQuery), { code: 'invalid_args' });
  }
  const match = await store.listRequests(first, { source: 'goal_polish', model: '%literal', outcome: 'completed' });
  assert.deepEqual(match.requests.map(request => request.estimatedTokens), [55]);
  assert.equal((await store.listRequests(first, { model: '%' })).requests.length, 0);
  const unicodeModel = '模' + '😀'.repeat(511);
  await store.reserve(first.orgId, 10, { source: 'agent', model: unicodeModel });
  assert.deepEqual((await store.listRequests(first, { model: unicodeModel })).requests.map(request => request.model), [unicodeModel]);
});

test('a request log insert failure rolls back its corresponding budget reservation', { skip }, async t => {
  const { pool, store } = await fixture(t);
  await pool.query('ALTER TABLE cloud_workspace_model_requests ADD CONSTRAINT fixture_price CHECK (estimated_tokens<>13)');
  await assert.rejects(store.reserve(first.orgId, 13, context), { code: '23514' });
  assert.deepEqual((await store.listRequests(first, {})).requests, []);
  assert.equal((await store.get(first.orgId)).reservedTokens, 0);
  assert.equal((await pool.query('SELECT id FROM cloud_workspace_model_token_reservations')).rowCount, 0);
});

test('a burst of 101 requests keeps log admission and the workspace budget aligned', { skip }, async t => {
  const { pool, store } = await fixture(t);
  const priced = { ...context, connection: { id: randomUUID(), revision: 1 },
    pricing: { inputCnyPerMillion: '1.000001', outputCnyPerMillion: '2.000003' } };
  await store.set(first, 0, 1000);
  const burst = await Promise.allSettled(Array.from({ length: 101 }, () => store.reserve(first.orgId, 10, priced)));
  const admitted = burst.filter(result => result.status === 'fulfilled').map(result => result.value);
  const rejected = burst.filter(result => result.status === 'rejected');
  assert.equal(admitted.length, 100);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, 'workspace_model_budget_exhausted');
  assert.equal((await store.get(first.orgId)).reservedTokens, 1000);

  await Promise.all(admitted.map(async receipt => {
    await receipt.record(6);
    await receipt.finish?.({ outcome: 'completed', durationMs: 20, httpStatus: 200,
      usage: { totalTokens: 6, inputTokens: 4, outputTokens: 2 } });
  }));
  const { rows: [log] } = await pool.query(`SELECT count(*)::int AS records, sum(total_tokens)::int AS tokens
    FROM cloud_workspace_model_requests WHERE org_id=$1 AND outcome='completed'`, [first.orgId]);
  assert.deepEqual(log, { records: 100, tokens: 600 });
  const budget = await store.get(first.orgId);
  assert.equal(budget.reportedTokens, 600);
  assert.equal(budget.reservedTokens, 0);
  assert.deepEqual(await store.getCost(first), { month: budget.month, configuredRequests: 100, estimatedRequests: 100,
    estimatedCostCny: '0.000800001' });
});

test('cost uses captured rates and exact split usage, and duplicate terminal receipts cannot add cost twice', { skip }, async t => {
  const { store } = await fixture(t);
  const month = (await store.get(first.orgId)).month;
  assert.deepEqual(await store.getCost(first), { month, configuredRequests: 0, estimatedRequests: 0, estimatedCostCny: '0' });
  await assert.rejects(store.getCost({ ...first, role: 'external' }), { code: 'permission_denied' });
  const pricing = { inputCnyPerMillion: '0.123457', outputCnyPerMillion: '1.000001' };
  await assert.rejects(store.reserve(first.orgId, 30, { ...context, pricing }), { code: 'invalid_args' });
  const connection = { id: randomUUID(), revision: 1 };
  const priced = { ...context, connection, pricing };
  for (const bad of ['-0.1', '1e-6', '0.1234567', '1000000.000001']) {
    await assert.rejects(store.reserve(first.orgId, 30, { ...priced, pricing: { ...pricing, inputCnyPerMillion: bad } }),
      { code: 'invalid_args' });
  }

  const snapshot = await store.reserve(first.orgId, 30, priced);
  assert.ok(snapshot.finish);
  pricing.inputCnyPerMillion = '1000000';
  pricing.outputCnyPerMillion = '0.000000';
  const response = { outcome: 'incomplete', durationMs: 10, usage: { totalTokens: 5, inputTokens: 3, outputTokens: 2 } } as const;
  await Promise.all([snapshot.finish(response), snapshot.finish(response)]);
  await snapshot.record(5);
  const firstRecord = (await store.listRequests(first, {})).requests[0];
  assert.equal(firstRecord.estimatedCostCny, '0.000002370373');
  assert.deepEqual(firstRecord.pricing, { inputCnyPerMillion: '0.123457', outputCnyPerMillion: '1.000001' });
  assert.equal(firstRecord.reservedTokens, 0);

  const newRevision = { ...priced, connection: { ...connection, revision: 2 } };
  const zero = await store.reserve(first.orgId, 15, newRevision);
  await zero.finish?.({ outcome: 'completed', durationMs: 10, usage: { totalTokens: 1, inputTokens: 0, outputTokens: 1 } });
  const missingSplit = await store.reserve(first.orgId, 20, newRevision);
  await missingSplit.finish?.({ outcome: 'completed', durationMs: 10, usage: { totalTokens: 8, inputTokens: 8 } });
  const unpriced = await store.reserve(first.orgId, 10, context);
  await unpriced.finish?.({ outcome: 'completed', durationMs: 10, usage: { totalTokens: 8, inputTokens: 7, outputTokens: 1 } });
  const { requests } = await store.listRequests(first, {});
  assert.deepEqual(requests.map(request => request.estimatedCostCny), [undefined, undefined, '0', '0.000002370373']);
  assert.deepEqual(requests[2].pricing, { inputCnyPerMillion: '1000000', outputCnyPerMillion: '0' });
  assert.deepEqual(await store.getCost(first), { month, configuredRequests: 3, estimatedRequests: 2, estimatedCostCny: '0.000002370373' });
  assert.deepEqual(await store.getCost(second), { month, configuredRequests: 0, estimatedRequests: 0, estimatedCostCny: '0' });
});

test('late cost settles in the original UTC month and migration preserves the configured snapshots', { skip }, async t => {
  const { pool, store } = await fixture(t);
  const priced = { ...context, connection: { id: randomUUID(), revision: 1 },
    pricing: { inputCnyPerMillion: '0.000001', outputCnyPerMillion: '1' } };
  const receipt = await store.reserve(first.orgId, 70, priced);
  assert.ok(receipt.finish);
  const current = await store.getCost(first);
  const month = new Date(`${current.month}-01T00:00:00.000Z`);
  month.setUTCMonth(month.getUTCMonth() - 1);
  const previous = month.toISOString().slice(0, 10);
  const accountingDates = [first.orgId, `${current.month}-01`, previous];
  await pool.query(`INSERT INTO cloud_workspace_model_cost_months
    SELECT org_id,$3::date,configured_requests,estimated_requests,estimated_cost_cny
    FROM cloud_workspace_model_cost_months WHERE org_id=$1 AND month=$2`, accountingDates);
  await pool.query('UPDATE cloud_workspace_model_requests SET cost_month=$3 WHERE org_id=$1 AND cost_month=$2', accountingDates);
  await pool.query('DELETE FROM cloud_workspace_model_cost_months WHERE org_id=$1 AND month=$2', accountingDates.slice(0, 2));
  await migrate(pool);
  const onTime = await store.reserve(first.orgId, 15, priced);
  await onTime.release();
  await onTime.finish?.({ outcome: 'not_sent', durationMs: 1, reason: 'model_request_not_sent' });
  await receipt.finish({ outcome: 'completed', durationMs: 10, usage: { totalTokens: 1, inputTokens: 1, outputTokens: 0 } });
  assert.deepEqual(await store.getCost(first), { month: current.month, configuredRequests: 1, estimatedRequests: 0, estimatedCostCny: '0' });
  const { rows: [old] } = await pool.query(`SELECT configured_requests::int,estimated_requests::int,estimated_cost_cny::text
    FROM cloud_workspace_model_cost_months WHERE org_id=$1 AND month=$2`, [first.orgId, previous]);
  assert.deepEqual(old, { configured_requests: 1, estimated_requests: 1, estimated_cost_cny: '0.000000000001' });
  assert.deepEqual((await store.listRequests(first, {})).requests.map(request => request.estimatedCostCny), [undefined, '0.000000000001']);
  assert.equal((await store.get(first.orgId)).reservedTokens, 70);
});
