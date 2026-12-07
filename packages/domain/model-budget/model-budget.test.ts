import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { MAX_WORKSPACE_MODEL_TOKEN_BUDGET } from '../../contracts/model-budget.ts';
import { migrate } from '../../storage/index.ts';
import { ModelBudgetStore } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const first: Principal = { orgId: 'token-budget-alpha', actorId:'admin-alpha', role:'admin' };
const second: Principal = { orgId: 'token-budget-beta', actorId:'admin-beta', role:'admin' };

async function fixture(t: TestContext, oldAudit = false) {
  const schema = 'workspace_model_budget_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options:`-c search_path=${schema} -c TimeZone=Pacific/Kiritimati`, max:4 });
  const peer = new Pool({ connectionString, options:`-c search_path=${schema} -c TimeZone=America/Adak`, max:4 });
  t.after(async () => {
    try {
      await Promise.all([pool.end(), peer.end()]);
      await control.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  if (oldAudit) {
    for (const file of ['../operations/009-operations.sql', '../operations/011-operations-import.sql',
      '../../storage/042-workspace-browser-capacity.sql']) {
      await pool.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
  } else await migrate(pool);
  return { pool, a:new ModelBudgetStore(pool), b:new ModelBudgetStore(peer) };
}

test('monthly settings default to unlimited and use admin-only CAS, documented bounds, and atomic audit', { skip }, async t => {
  const { pool, a, b } = await fixture(t);
  const utcBefore = new Date().toISOString().slice(0,7);
  const initial = await a.get(first.orgId);
  assert.ok(initial.month === utcBefore || initial.month === new Date().toISOString().slice(0,7));
  assert.deepEqual(initial, { month:initial.month, limit:null, reportedTokens:0, reservedTokens:0, revision:0, updatedAt:null });
  assert.deepEqual(await b.set(first, 0, null), initial);
  await assert.rejects(a.set({ ...first, role:'external' }, 0, 200), { code:'permission_denied', status:403 });
  for (const bad of [-1, 1.5, Infinity, MAX_WORKSPACE_MODEL_TOKEN_BUDGET + 1]) {
    await assert.rejects(a.set(first, 0, bad), { code:'invalid_args', status:400 });
  }
  for (const bad of [-1, 0.5, Number.NaN]) await assert.rejects(b.set(first, bad, 10), { code:'invalid_args' });

  const updates = await Promise.allSettled([a.set(first, 0, 0), b.set(first, 0, MAX_WORKSPACE_MODEL_TOKEN_BUDGET)]);
  const [won] = updates.filter(result => result.status === 'fulfilled');
  const [lost] = updates.filter(result => result.status === 'rejected');
  assert.equal(updates.filter(result => result.status === 'fulfilled').length,1);
  assert.equal(lost.reason.code, 'workspace_model_budget_revision_conflict');
  assert.equal(lost.reason.status,409);
  const limit = won.value.limit!;
  assert.equal(won.value.revision,1);
  assert.ok(won.value.updatedAt);
  await assert.rejects(a.set(first, 0, limit), { code:'workspace_model_budget_revision_conflict' });
  assert.deepEqual(await a.set(first, 1, limit), won.value);

  const zero = limit === 0 ? won.value : await b.set(first, 1, 0);
  await assert.rejects(a.reserve(first.orgId, 1), { code:'workspace_model_budget_exhausted', status:429 });
  const disabled = await a.set(first, zero.revision, null);
  assert.equal(disabled.limit,null);
  assert.equal(disabled.revision,zero.revision+1);
  assert.equal((await b.get(second.orgId)).revision,0);

  const { rows } = await pool.query(`SELECT org_id,actor_id,action,detail FROM cloud_operations_audit ORDER BY id`);
  assert.equal(rows.length,disabled.revision);
  assert.ok(rows.every(row => row.org_id === first.orgId && row.actor_id === first.actorId && row.action === 'model.budget.updated'));
  assert.deepEqual(rows[0].detail, { previousLimit:null, limit, previousRevision:0, revision:1 });
  assert.deepEqual(rows.at(-1)?.detail, { previousLimit:0,limit:null,previousRevision:zero.revision,revision:disabled.revision });
});

test('parallel reservations consume exact budget per workspace, unlimited budgets still account and settlement runs once', { skip }, async t => {
  const { pool, a, b } = await fixture(t);
  await a.set(first,0,150);
  const trials = await Promise.allSettled(Array.from({ length:8 }, (_, index) => (index % 2 ? a : b).reserve(first.orgId,25)));
  const allowed = trials.filter(result => result.status === 'fulfilled').map(result => result.value);
  assert.equal(allowed.length,6);
  assert.ok(trials.filter(result => result.status === 'rejected').every(result => result.reason.code === 'workspace_model_budget_exhausted'));
  assert.equal((await b.get(first.orgId)).reservedTokens,150);
  assert.equal((await a.get(second.orgId)).reservedTokens,0);
  const unlimited = await b.reserve(second.orgId,1000);
  assert.equal((await a.get(second.orgId)).reservedTokens,1000);
  await unlimited.record(1200);
  assert.equal((await b.get(second.orgId)).reportedTokens,1200);

  const [recorded,released,unknown] = allowed;
  await Promise.all([recorded.record(70),recorded.record(70)]);
  await recorded.release();
  await Promise.all([released.release(),released.release()]);
  await released.record(1000);
  await assert.rejects(unknown.record(-1), { code:'invalid_args' });
  await assert.rejects(a.reserve(first.orgId,0), { code:'invalid_args' });
  assert.deepEqual(await a.get(first.orgId), { ...await b.get(first.orgId), reportedTokens:70, reservedTokens:100 });
  const { rows } = await pool.query(`SELECT org_id,count(*)::int AS open FROM cloud_workspace_model_token_reservations GROUP BY org_id`);
  assert.deepEqual(rows,[{ org_id:first.orgId,open:4 }]);

  await a.set(first,1,200);
  const next = await b.reserve(first.orgId,30);
  await next.record(0);
  await a.set(first,2,100);
  await assert.rejects(b.reserve(first.orgId,1), { code:'workspace_model_budget_exhausted' });
});

test('unknown delivery stays reserved across connections, and late receipt reports the original UTC month', { skip }, async t => {
  const { pool, a, b } = await fixture(t);
  await a.set(first,0,100);
  await a.reserve(first.orgId,60); // The caller disappears without trustworthy usage.
  const late = await b.reserve(first.orgId,30);
  const original = await b.get(first.orgId);
  assert.equal(original.reservedTokens,90);
  await assert.rejects(b.reserve(first.orgId,11), { code:'workspace_model_budget_exhausted' });

  // Place both durable reservations in the preceding UTC month. This simulates
  // crossing month-end without changing system clocks or production code.
  const historicalDate = new Date(original.month + '-01T00:00:00.000Z');
  historicalDate.setUTCMonth(historicalDate.getUTCMonth()-1);
  const dates = [first.orgId, original.month + '-01', historicalDate.toISOString().slice(0,10)];
  const migration = await pool.connect();
  try {
    await migration.query('BEGIN');
    await migration.query(`INSERT INTO cloud_workspace_model_budget_months SELECT org_id,$3::date,reported_tokens,reserved_tokens
      FROM cloud_workspace_model_budget_months WHERE org_id=$1 AND month=$2`, dates);
    await migration.query('UPDATE cloud_workspace_model_token_reservations SET month=$3 WHERE org_id=$1 AND month=$2', dates);
    await migration.query('DELETE FROM cloud_workspace_model_budget_months WHERE org_id=$1 AND month=$2', dates.slice(0,2));
    await migration.query('COMMIT');
  } catch (error) {
    await migration.query('ROLLBACK');
    throw error;
  } finally { migration.release(); }

  const now = await a.get(first.orgId);
  assert.equal(now.reservedTokens,0);
  assert.equal(now.reportedTokens,0);
  assert.equal(now.limit,100);
  await b.reserve(first.orgId,100);
  await late.record(80);
  assert.equal((await a.get(first.orgId)).reservedTokens,100);
  assert.equal((await a.get(first.orgId)).reportedTokens,0);
  const { rows:[old] } = await pool.query(`SELECT reported_tokens::text AS reported,reserved_tokens::text AS reserved
    FROM cloud_workspace_model_budget_months WHERE org_id=$1 AND month=$2`, [first.orgId,dates[2]]);
  assert.deepEqual(old,{ reported:'80',reserved:'60' });
});

test('a database settlement failure rolls back the deletion and surfaces to the caller', { skip }, async t => {
  const { pool, a, b } = await fixture(t);
  const reserved = await a.reserve(first.orgId,40);
  await pool.query(`ALTER TABLE cloud_workspace_model_budget_months
    ADD CONSTRAINT fixture_reporting_constraint CHECK (reported_tokens<=50)`);
  await assert.rejects(reserved.record(51), { code:'23514' });
  assert.equal((await b.get(first.orgId)).reservedTokens,40);
  assert.equal((await b.get(first.orgId)).reportedTokens,0);
  await reserved.record(50);
  assert.equal((await b.get(first.orgId)).reservedTokens,0);
  assert.equal((await b.get(first.orgId)).reportedTokens,50);
});

test('migration upgrades an existing v3 audit and safely replays without replacing settings or usage', { skip }, async t => {
  const { pool, a } = await fixture(t,true);
  await pool.query(`INSERT INTO cloud_workspace_browser_capacity (org_id,browser_limit,revision) VALUES ($1,7,2)`, [first.orgId]);
  await pool.query(`INSERT INTO cloud_operations_audit (org_id,actor_id,action) VALUES ($1,$2,'browser.capacity.updated'),($1,$2,'backup.applied')`,
    [first.orgId,first.actorId]);
  await migrate(pool);
  await a.set(first,0,75);
  const reserved = await a.reserve(first.orgId,10);
  await reserved.record(9);
  await migrate(pool);
  const current = await a.get(first.orgId);
  assert.equal(current.limit,75);
  assert.equal(current.reportedTokens,9);
  assert.equal(current.revision,1);
  assert.deepEqual((await pool.query('SELECT action FROM cloud_operations_audit ORDER BY id')).rows,
    [{ action:'browser.capacity.updated' },{ action:'backup.applied' },{ action:'model.budget.updated' }]);
  assert.deepEqual((await pool.query('SELECT browser_limit,revision FROM cloud_workspace_browser_capacity')).rows,[{ browser_limit:7,revision:2 }]);
});
