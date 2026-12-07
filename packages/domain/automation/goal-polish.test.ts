import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { migrate } from '../../storage/index.ts';
import { GoalPolishStore } from './goal-polish.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const admin: Principal = { role: 'admin', orgId: 'polish-workspace', actorId: 'owner' };

test('goal previews are isolated, independently claimed, and never re-dispatched after an uncertain completion', {
  skip: !connectionString && 'JARYN_TEST_DATABASE_URL 未配置',
}, async t => {
  const schema = 'goal_polish_' + randomUUID().replaceAll('-', '');
  const db = new Pool({ connectionString });
  await db.query('CREATE SCHEMA ' + schema);
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema });
  t.after(async () => {
    await pool.end();
    try { await db.query('DROP SCHEMA ' + schema + ' CASCADE'); }
    finally { await db.end(); }
  });
  await migrate(pool);
  const store = new GoalPolishStore(pool);
  let validations = 0;
  const validate = async () => { validations++; };
  const input = { requestId: randomUUID(), goal: '只读检查标题', modelId: randomUUID(), modelRevision: 7 };
  assert.deepEqual(await Promise.all([store.create(admin, input, validate), store.create(admin, input, validate)]),
    Array.from({ length: 2 }, () => ({ id: input.requestId, status: 'queued' })));
  assert.equal(validations, 1);
  await assert.rejects(store.create(admin, { ...input, goal: '不同目标' }, validate), { code: 'idempotency_conflict' });
  await assert.rejects(store.get({ ...admin, orgId: 'other-workspace' }, input.requestId), { code: 'goal_polish_not_found' });
  await assert.rejects(store.get({ ...admin, actorId: 'other-admin' }, input.requestId), { code: 'goal_polish_not_found' });
  await assert.rejects(store.get({ ...admin, role: 'external' }, input.requestId), { code: 'permission_denied' });

  const claims = await Promise.all([store.claim('worker-one'), store.claim('worker-two')]);
  const claim = claims.find(value => value !== null);
  assert.ok(claim);
  assert.equal(claim.goal, input.goal);
  assert.equal(claim.modelId, input.modelId);
  assert.equal(claim.modelRevision, 7);
  assert.equal(claims.filter(value => value !== null).length, 1);
  assert.equal(await store.isClaimCurrent(claim), true);
  assert.equal(await store.complete({ ...claim, workerId: 'other-worker' }, { status: 'done', suggestion: '过期回执' }), false);
  assert.equal(await store.complete(claim, { status: 'done', suggestion: '打开目标网页并只读核对标题' }), true);
  assert.deepEqual(await store.create(admin, input, async () => assert.fail('replay cannot validate or claim again')),
    { id: input.requestId, status: 'done', suggestion: '打开目标网页并只读核对标题' });
  assert.equal((await pool.query('SELECT goal FROM cloud_automation_goal_polishes WHERE id=$1', [input.requestId])).rows[0].goal, null);

  const lostId = randomUUID();
  await store.create(admin, { ...input, requestId: lostId }, validate);
  const lost = await store.claim('lost-worker');
  assert.ok(lost);
  await pool.query("UPDATE cloud_automation_goal_polishes SET deadline_at=clock_timestamp()-interval '1 second' WHERE id=$1", [lostId]);
  const unknown = { id: lostId, status: 'unknown', code: 'goal_polish_unconfirmed' };
  assert.deepEqual(await store.get(admin, lostId), unknown);
  assert.equal(await store.isClaimCurrent(lost), false);
  assert.equal(await store.complete(lost, { status: 'done', suggestion: '迟到的回执' }), false);
  assert.equal(await store.claim('replacement'), null);
  await store.maintain();
  assert.deepEqual(await store.create(admin, { ...input, requestId: lostId }, validate), unknown);
  assert.equal((await pool.query('SELECT goal FROM cloud_automation_goal_polishes WHERE id=$1', [lostId])).rows[0].goal, null);

  const ids = Array.from({ length: 4 }, () => randomUUID());
  await Promise.all(ids.map(requestId => store.create(admin, { ...input, requestId }, validate)));
  await assert.rejects(store.create(admin, { ...input, requestId: randomUUID() }, validate), { code: 'goal_polish_queue_full' });
  await pool.query("UPDATE cloud_automation_goal_polishes SET deadline_at=clock_timestamp()-interval '1 second' WHERE status='queued'");
  assert.equal(await store.claim('replacement'), null);
  assert.deepEqual(await store.get(admin, ids[0]), { id: ids[0], status: 'failed', code: 'goal_polish_expired' });
  await store.maintain();
  await pool.query("UPDATE cloud_automation_goal_polishes SET retain_until=clock_timestamp()-interval '1 second'");
  await store.maintain();
  await assert.rejects(store.get(admin, input.requestId), { code: 'goal_polish_not_found' });
  const { rows: [counts] } = await pool.query(`SELECT (SELECT count(*)::int FROM cloud_tasks) AS tasks,
    (SELECT count(*)::int FROM cloud_jobs) AS jobs, (SELECT count(*)::int FROM cloud_browser_runs) AS browsers,
    (SELECT count(*)::int FROM cloud_schedules) AS schedules`);
  assert.deepEqual(counts, { tasks: 0, jobs: 0, browsers: 0, schedules: 0 });
});
