import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import type { BrowserBudgetQuote } from '../../contracts/browser-budget.ts';
import type { Principal } from '../../contracts/index.ts';
import { migrate, Repository } from '../../storage/index.ts';
import { assertFreeBrowserEgressSwitch, BrowserBudgetStore } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const first: Principal = { orgId: 'browser-credit-alpha', actorId: 'admin-a', role: 'admin' };
const second: Principal = { orgId: 'browser-credit-beta', actorId: 'admin-b', role: 'admin' };
const quote = (estimateCentipoints = 60, egressLineId = 'line-fixed'): BrowserBudgetQuote =>
  ({ estimateCentipoints, egressLineId, pricingVersion: 'catalog-2026.11', egressPricingVersion: 'line-v2' });

async function fixture(t: TestContext, historical = false) {
  const schema = 'workspace_browser_budget_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, application_name:`${schema}_a`, options: `-c search_path=${schema} -c TimeZone=Pacific/Kiritimati` });
  const peer = new Pool({ connectionString, options: `-c search_path=${schema} -c TimeZone=America/Adak` });
  t.after(async () => {
    try {
      await Promise.all([pool.end(), peer.end()]);
      await control.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  if (historical) {
    for (const file of ['../../storage/001-foundation.sql', '../../storage/007-browser-reconciliation.sql',
      '../operations/009-operations.sql', '../operations/011-operations-import.sql',
      '../../storage/042-workspace-browser-capacity.sql', '../model-budget/043-workspace-model-budget.sql']) {
      await pool.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
  } else await migrate(pool);
  return { pool, peer, schema, a: new Repository(pool), b: new Repository(peer), budget: new BrowserBudgetStore(pool), outsider: new BrowserBudgetStore(peer) };
}

async function seed(repo: Repository, principal: Principal, line?: string, lease = 30) {
  const key = randomUUID();
  const { task } = await repo.createTask(principal, { title: 'Fixture Browser', goal: 'Read', idempotencyKey:key, mode:'agent',
    ...(line ? { egressLineId:line } : {}) });
  const job = await repo.claimJob('credit-' + key, lease, 12);
  assert.ok(job && task.id === job.taskId);
  const reserved = await repo.reserveBrowser(job, 100, 120);
  assert.ok(reserved);
  return { job, reserved };
}

async function due(pool: Pool, taskId: string) {
  await pool.query(`UPDATE cloud_browser_runs SET next_billing_check_at=clock_timestamp()-interval '1 sec'
    WHERE task_id=$1 AND next_billing_check_at IS NOT NULL`, [taskId]);
}

function oldMonth(month: string) {
  const previous = new Date(month + '-01T00:00:00.000Z');
  previous.setUTCMonth(previous.getUTCMonth()-1);
  return previous.toISOString().slice(0,10);
}

async function moveMonthlyFixture(pool: Pool, orgId: string, month: string) {
  const history = oldMonth(month);
  const args = [orgId, month + '-01', history];
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`INSERT INTO cloud_workspace_browser_budget_months SELECT org_id,$3::date,settled_centipoints,reserved_centipoints,unpriced_runs
      FROM cloud_workspace_browser_budget_months WHERE org_id=$1 AND month=$2`, args);
    await db.query('UPDATE cloud_workspace_browser_budget_runs SET month=$3 WHERE org_id=$1 AND month=$2', args);
    await db.query('DELETE FROM cloud_workspace_browser_budget_months WHERE org_id=$1 AND month=$2', args.slice(0,2));
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { db.release(); }
  return history;
}

test('browser budget admin CAS, zero admission and free egress enforce the same workspace setting', { skip }, async t => {
  const { pool, a, budget, outsider } = await fixture(t);
  const current = await budget.get(first.orgId);
  assert.match(current.month,/^[0-9]{4}-[0-9]{2}$/);
  assert.deepEqual(current, { month:current.month,limitCentipoints:null,settledCentipoints:0,reservedCentipoints:0,unpricedRuns:0,revision:0,updatedAt:null });
  assert.deepEqual(await budget.set(first,0,null),current);
  await assert.rejects(budget.set({...first,role:'external'},0,100),{ code:'permission_denied' });
  await assert.rejects(budget.set(first,0,1.5),{ code:'invalid_args' });
  const concurrency = await Promise.allSettled([budget.set(first,0,20),outsider.set(first,0,0)]);
  const successful = concurrency.filter(result => result.status === 'fulfilled');
  assert.equal(successful.length,1);
  assert.equal(concurrency.find(result => result.status === 'rejected')?.reason.code,'workspace_browser_budget_revision_conflict');
  const chosen = successful[0].value;
  const stopped = chosen.limitCentipoints === 0 ? chosen : await budget.set(first,chosen.revision,0);
  assert.deepEqual(await budget.set(first,stopped.revision,0),stopped);
  const { job } = await seed(a,first);
  await assert.rejects(a.updateBrowser(job,{createDispatched:true}),{ code:'workspace_browser_budget_exhausted' });
  await assert.rejects(a.updateBrowser(job,{createDispatched:true},quote(0)),{ code:'workspace_browser_budget_exhausted' });
  assert.equal((await a.getBrowser(job.taskId))?.createDispatched,false);

  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await assert.rejects(assertFreeBrowserEgressSwitch(db,first.orgId,undefined),{ code:'workspace_browser_budget_egress_unpriced' });
    await assert.rejects(assertFreeBrowserEgressSwitch(db,first.orgId,25),{ code:'workspace_browser_budget_egress_unpriced' });
    await assertFreeBrowserEgressSwitch(db,first.orgId,0);
    await assertFreeBrowserEgressSwitch(db,second.orgId,25);
    await db.query('COMMIT');
  } finally { db.release(); }
  const { rows } = await pool.query(`SELECT org_id,actor_id,action,detail FROM cloud_operations_audit ORDER BY id`);
  assert.equal(rows.length,stopped.revision);
  assert.ok(rows.every(row => row.org_id===first.orgId && row.actor_id===first.actorId && row.action==='browser.budget.updated'));
  assert.deepEqual(rows[0].detail,{ previousLimit:null,limit:chosen.limitCentipoints,previousRevision:0,revision:1 });
});

test('parallel first dispatches respect tenant limits, repeat idempotently, and freeze the original egress', { skip }, async t => {
  const { a,b,budget,outsider } = await fixture(t);
  await budget.set(first,0,100);
  const firstJob = await seed(a,first);
  const secondJob = await seed(b,first);
  const another = await seed(a,second,'explicit-line');
  await assert.rejects(a.updateBrowser(another.job,{createDispatched:true},quote(40)),{ code:'workspace_browser_budget_unpriced' });
  await a.updateBrowser(another.job,{createDispatched:true},quote(40,'explicit-line'));
  const jobs = [firstJob,secondJob];
  const requests = await Promise.allSettled(jobs.map(({job},index) =>
    (index ? b : a).updateBrowser(job,{createDispatched:true},quote())));
  assert.equal(requests.filter(result => result.status==='fulfilled').length,1);
  assert.equal(requests.find(result => result.status==='rejected')?.reason.code,'workspace_browser_budget_exhausted');
  const admitted = jobs[requests.findIndex(result => result.status==='fulfilled')];
  assert.equal((await a.getBrowser(admitted.job.taskId))?.egressLineId,'line-fixed');
  await a.updateBrowser(admitted.job,{createDispatched:true,createChecks:2},quote(99,'unrelated-line'));
  assert.equal((await a.getBrowser(admitted.job.taskId))?.egressLineId,'line-fixed');
  assert.equal((await budget.get(first.orgId)).reservedCentipoints,60);
  assert.equal((await outsider.get(second.orgId)).reservedCentipoints,40);

  await a.updateBrowser(admitted.job,{status:'ready',sessionId:'verified-id'});
  await a.updateBrowser(admitted.job,{createDispatched:false});
  assert.equal((await a.getBrowser(admitted.job.taskId))?.createDispatched,true);
  assert.equal((await budget.get(first.orgId)).reservedCentipoints,60);
  await a.updateBrowser(admitted.job,{status:'released',billingStatus:'settled',actualChargeCentipoints:120});
  await a.updateBrowser(admitted.job,{status:'released',billingStatus:'settling'});
  assert.equal((await budget.get(first.orgId)).reservedCentipoints,0);
  assert.equal((await budget.get(first.orgId)).settledCentipoints,120);
  assert.equal((await a.getBrowser(admitted.job.taskId))?.billingStatus,'settled');
  await assert.rejects(b.updateBrowser(jobs.find(value => value !== admitted)!.job,{createDispatched:true},quote(1)),
    { code:'workspace_browser_budget_exhausted' });
});

test('exact no-create releases a hold and retry keeps its frozen line with a fresh UTC quote', { skip }, async t => {
  const { pool,a,budget } = await fixture(t);
  await budget.set(first,0,100);
  const { job,reserved } = await seed(a,first);
  await a.updateBrowser(job,{createDispatched:true,createChecks:1},quote(70,'default'));
  const history = await moveMonthlyFixture(pool,first.orgId,(await budget.get(first.orgId)).month);
  await a.updateBrowser(job,{createDispatched:false}); // Definitive 429 / pre-send cancellation.
  assert.equal((await a.getBrowser(job.taskId))?.egressLineId,'default');
  const old = await pool.query(`SELECT reserved_centipoints FROM cloud_workspace_browser_budget_months WHERE org_id=$1 AND month=$2`,
    [first.orgId,history]);
  assert.equal(old.rows[0].reserved_centipoints,'0');
  await assert.rejects(a.updateBrowser(job,{createDispatched:true},quote(60,'different')), { code:'workspace_browser_budget_unpriced' });
  await a.updateBrowser(job,{createDispatched:true,createChecks:2},quote(60,'default'));
  assert.equal((await a.getBrowser(job.taskId))?.createKey,reserved.createKey);
  assert.equal((await budget.get(first.orgId)).reservedCentipoints,60);
  await a.updateBrowser(job,{status:'release_pending'});
  await assert.rejects(a.updateBrowser(job,{createDispatched:false}),{ code:'browser_state_conflict' });
  assert.equal((await budget.get(first.orgId)).reservedCentipoints,60);
});

test('a dispatch waiting for its workspace lock cannot allocate a hold under an expired task lease', { skip }, async t => {
  const { pool,peer,schema,a,b,budget } = await fixture(t);
  const independent = await seed(b,second);
  const owner = await pool.connect();
  try {
    await owner.query('BEGIN');
    await owner.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`cloud_workspace_browser_budget:${first.orgId}`]);
    const { job } = await seed(a,first,undefined,2);
    const pending = a.updateBrowser(job,{createDispatched:true},quote());
    void pending.catch(() => {});
    let blocked = false;
    for (let attempt=0; attempt<50 && !blocked; attempt++) {
      const result = await peer.query(`SELECT 1 FROM pg_stat_activity WHERE application_name=$1
        AND wait_event='advisory' AND query LIKE 'SELECT pg_advisory_xact_lock%'`, [`${schema}_a`]);
      blocked = Boolean(result.rowCount);
      if (!blocked) await delay(20);
    }
    assert.equal(blocked,true);
    await b.updateBrowser(independent.job,{createDispatched:true},quote());
    await owner.query('SELECT pg_sleep(greatest(0,extract(epoch from (lease_until-clock_timestamp())))+0.05) FROM cloud_tasks WHERE id=$1',
      [job.taskId]);
    await owner.query('COMMIT');
    await assert.rejects(pending,{code:'lease_lost'});
    assert.equal((await a.getBrowser(job.taskId))?.createDispatched,false);
    assert.equal((await budget.get(first.orgId)).reservedCentipoints,0);
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  } finally { owner.release(); }
});

test('unpriced admission, late actual and failed runs settle idempotently through exact background identity', { skip }, async t => {
  const { pool,a,b,budget } = await fixture(t);
  const prior = await seed(a,first);
  await a.updateBrowser(prior.job,{createDispatched:true});
  assert.equal((await budget.get(first.orgId)).unpricedRuns,1);
  await budget.set(first,0,100);
  const next = await seed(b,first);
  await assert.rejects(b.updateBrowser(next.job,{createDispatched:true},quote(20)),{ code:'workspace_browser_budget_unpriced' });
  await a.updateBrowser(prior.job,{status:'released',sessionId:'old-known',billingStatus:'settled'});
  await due(pool,prior.job.taskId);
  assert.deepEqual(await b.claimBillingChecks(),[{ taskId:prior.job.taskId,sessionId:'old-known' }]);
  await b.updateBilling(prior.job.taskId,'other-id',{ billingStatus:'settled',actualChargeCentipoints:1 });
  assert.equal((await budget.get(first.orgId)).unpricedRuns,1);

  const history = await moveMonthlyFixture(pool,first.orgId,(await budget.get(first.orgId)).month);
  await b.updateBrowser(next.job,{createDispatched:true},quote(50));
  // Old receipt accounts its original month even when it exceeds today's limit.
  await b.updateBilling(prior.job.taskId,'old-known',{ billingStatus:'settled',actualChargeCentipoints:3_000_000_000 });
  await a.updateBilling(prior.job.taskId,'old-known',{ billingStatus:'settled',actualChargeCentipoints:5 });
  assert.equal((await a.getBrowser(prior.job.taskId))?.actualChargeCentipoints,3_000_000_000);
  const { rows:[old] } = await pool.query(`SELECT settled_centipoints,unpriced_runs FROM cloud_workspace_browser_budget_months
    WHERE org_id=$1 AND month=$2`, [first.orgId,history]);
  assert.deepEqual(old,{ settled_centipoints:'3000000000',unpriced_runs:0 });

  await b.updateBrowser(next.job,{status:'failed',sessionId:'startup-failed',billingStatus:'waived',actualChargeCentipoints:12});
  assert.equal((await budget.get(first.orgId)).reservedCentipoints,50);
  await due(pool,next.job.taskId);
  assert.deepEqual(await a.claimBillingChecks(),[{ taskId:next.job.taskId,sessionId:'startup-failed' }]);
  await a.updateBilling(next.job.taskId,'startup-failed',{ billingStatus:'waived',actualChargeCentipoints:0 });
  assert.equal((await budget.get(first.orgId)).reservedCentipoints,0);
  assert.equal((await budget.get(first.orgId)).settledCentipoints,0);
  assert.equal((await a.getBrowser(next.job.taskId))?.actualChargeCentipoints,0);
  assert.deepEqual(await a.claimBillingChecks(),[]);
});

test('historical paid and unknown runs backfill once, with replay preserving suspended billing lookups', { skip }, async t => {
  const { pool,budget } = await fixture(t,true);
  for (const [name,status,session,billing,amount,flag] of [
    ['complete','released','legacy-paid','settled',137,true],
    ['waived','released','legacy-free','waived',null,true],
    ['unknown','failed','legacy-ambiguous','settled',null,true],
    ['unused','starting',null,null,null,false],
  ] as const) {
    const id = randomUUID();
    await pool.query(`INSERT INTO cloud_tasks(id,org_id,actor_id,idempotency_key,title,goal,mode,status)
      VALUES($1,$2,$3,$4,'Legacy','Fixture','agent','done')`, [id,first.orgId,first.actorId,name]);
    await pool.query(`INSERT INTO cloud_browser_runs(task_id,slot,status,create_key,max_seconds,session_id,billing_status,actual_charge_centipoints,create_dispatched)
      VALUES($1,$2,$3,$4,120,$5,$6,$7,$8)`, [id,status==='starting' ? 1 : null,status,randomUUID(),session,billing,amount,flag]);
  }
  await pool.query(`INSERT INTO cloud_operations_audit (org_id,actor_id,action) VALUES ($1,$2,'model.budget.updated')`, [first.orgId,first.actorId]);
  await migrate(pool);
  const before = await budget.get(first.orgId);
  assert.equal(before.settledCentipoints,137);
  assert.equal(before.unpricedRuns,1);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM cloud_workspace_browser_budget_runs')).rows[0].count,3);
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM cloud_browser_runs WHERE next_billing_check_at IS NOT NULL`)).rows[0].count,1);
  await budget.set(first,0,150);
  await pool.query('UPDATE cloud_browser_runs SET next_billing_check_at=NULL');
  await migrate(pool);
  assert.equal((await budget.get(first.orgId)).settledCentipoints,137);
  assert.equal((await budget.get(first.orgId)).revision,1);
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM cloud_browser_runs WHERE next_billing_check_at IS NOT NULL`)).rows[0].count,0);
  assert.deepEqual((await pool.query('SELECT action FROM cloud_operations_audit ORDER BY id')).rows,
    [{action:'model.budget.updated'},{action:'browser.budget.updated'}]);
});
