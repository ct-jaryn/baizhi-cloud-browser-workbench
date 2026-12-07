import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import pg from 'pg';
import { BROWSER_TARGET } from '../contracts/index.ts';
import type { ClaimedJob, Principal } from '../contracts/index.ts';
import { migrate, Repository } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'test-org', actorId: 'test-agent', role: 'external' };
const admin: Principal = { orgId: owner.orgId, actorId: 'test-admin', role: 'admin' };
const outsider: Principal = { orgId: 'other-org', actorId: owner.actorId, role: 'admin' };

async function fixture(t: TestContext) {
  const schema = `jaryn_storage_${randomUUID().replaceAll('-', '')}`;
  const control = new pg.Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}`, max: 12 });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  return { pool, repo: new Repository(pool) };
}

async function claim(repo: Repository, workerId: string, connectionLimit = 12): Promise<ClaimedJob> {
  const value = await repo.claimJob(workerId, 10, connectionLimit);
  assert.ok(value);
  return value;
}

test('reapplying migrations preserves manual browser session history', { skip }, async t => {
  const { pool, repo } = await fixture(t);
  const { task } = await repo.createManualSession(admin, {
    idempotencyKey: 'manual-session-test', title: 'Manual session', goal: 'Open a browser manually',
  });
  const start = await repo.enqueue(admin, task.id, {
    kind: 'tool', requestId: 'manual-session:start', payload: { name: 'browser_start', args: {}, target: BROWSER_TARGET },
  });
  const opening = await claim(repo, 'worker-manual');
  assert.equal(opening.id, start.id);
  await repo.completeJob(opening, { ok: true });
  const end = await repo.enqueue(admin, task.id, {
    kind: 'close', requestId: 'manual-session:end', payload: { status: 'done' },
  });
  const closing = await claim(repo, 'worker-manual');
  assert.equal(closing.id, end.id);
  await repo.completeJob(closing, { released: true }, { taskStatus: 'done' });

  await migrate(pool);

  const preserved = await repo.getTask(admin, task.id);
  assert.equal(preserved?.purpose, 'manual_session');
  assert.equal(preserved?.status, 'done');
  assert.equal((await repo.getJob(admin, task.id, start.id))?.status, 'done');
  assert.equal((await repo.getJob(admin, task.id, end.id))?.status, 'done');
});

test('repository enforces access, idempotency, fencing and cleanup across worker replacement', { skip }, async t => {
  const { repo, pool } = await fixture(t);
  const input = { title: 'fixture', goal: 'read page', mode: 'external', idempotencyKey: 'task-1' } as const;
  const { task, created } = await repo.createTask(owner, input);
  assert.equal(created, true);
  assert.deepEqual(await repo.createTask(owner, input), { task, created: false });
  await assert.rejects(repo.createTask(owner, { ...input, goal: 'different' }), { code: 'idempotency_conflict' });
  await assert.rejects(repo.createTask(owner, { ...input, mode: 'agent' }), { code: 'permission_denied' });
  await assert.rejects(repo.createTask(owner, { ...input, profileId: 'profile-1' }), { code: 'permission_denied' });
  assert.equal((await repo.listTasks(admin))[0].id, task.id);
  assert.equal(await repo.getTask(outsider, task.id), null);
  assert.equal(await repo.getTask({ ...owner, actorId: 'another' }, task.id), null);
  await assert.rejects(repo.listEvents(outsider, task.id), { code: 'task_not_found' });

  const tool = { kind: 'tool', requestId: 'tool-1', payload: { name: 'read_page', args: {} } } as const;
  const queued = await repo.enqueue(owner, task.id, tool);
  assert.equal((await repo.enqueue(owner, task.id, { ...tool, payload: { args: {}, name: 'read_page' } })).id, queued.id);
  await assert.rejects(repo.enqueue(owner, task.id, { ...tool, payload: {} }), { code: 'idempotency_conflict' });
  const first = await claim(repo, 'worker-a');
  assert.equal(first.recovered, false);
  const reservation = await repo.reserveBrowser(first, 100, 600);
  assert.ok(reservation);
  assert.equal(reservation.createDispatched, false);
  assert.deepEqual(await repo.capacity(), { limit: 100, used: 1 });
  assert.equal(await repo.claimJob('worker-b', 10, 12), null);

  await pool.query("UPDATE cloud_tasks SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1", [task.id]);
  const resumed = await claim(repo, 'worker-b');
  assert.equal(resumed.id, first.id);
  assert.equal(resumed.recovered, true);
  assert.ok(resumed.fence > first.fence);
  assert.equal((await repo.reserveBrowser(resumed, 100, 120))?.createKey, reservation.createKey);
  assert.equal((await repo.getBrowser(task.id))?.maxSeconds, 600);
  await assert.rejects(repo.appendEvent(first, 'stale', {}), { code: 'lease_lost' });
  await repo.updateBrowser(resumed, { createDispatched: true });
  await repo.updateBrowser(resumed, { status: 'ready', sessionId: 'upstream-private' });
  const close = await repo.enqueue(admin, task.id, { kind: 'close', requestId: 'stop-1', payload: { status: 'cancelled' } });
  assert.equal(await repo.cancellationRequested(resumed), true);
  await repo.completeJob(resumed, { ok: false }, { failed: true });
  const stopping = await claim(repo, 'worker-b');
  assert.equal(stopping.id, close.id);
  await repo.updateBrowser(stopping, { status: 'release_pending', stopRequested: true });
  await repo.deferJob(stopping, 0);
  assert.equal((await repo.capacity()).used, 1);
  assert.equal(await repo.claimJob('worker-a', 10, 12), null);
  const retry = await claim(repo, 'worker-b');
  assert.equal(retry.id, close.id);
  assert.equal((await repo.getBrowser(task.id))?.stopRequested, true);
  await repo.updateBrowser(retry, { status: 'released', billingStatus: 'settled', actualChargeCentipoints: 0 });
  await repo.completeJob(retry, { released: true }, { taskStatus: 'cancelled' });
  assert.equal((await repo.capacity()).used, 0);
  assert.deepEqual((await repo.getTask(owner, task.id))?.browser, { status: 'released', billingStatus: 'settled', actualChargeCentipoints: 0 });
  assert.equal((await repo.getJob(owner, task.id, close.id))?.status, 'done');
  const events = await repo.listEvents(owner, task.id);
  assert.equal((await repo.listEvents(owner, task.id, events[0].id)).length, events.length - 1);
  assert.doesNotMatch(JSON.stringify(events), /upstream-private|createKey/);
});

test('repository reserves at most 100 resource slots under concurrent PostgreSQL claims', { skip }, async t => {
  const { repo } = await fixture(t);
  await Promise.all(Array.from({ length: 101 }, async (_, index) => {
    const { task } = await repo.createTask(owner, { title: `Fixture ${index}`, goal: 'test', mode: 'external', idempotencyKey: `t-${index}` });
    await repo.enqueue(owner, task.id, { kind: 'tool', requestId: 'ready', payload: { name: 'tabs_list' } });
  }));
  const jobs = await Promise.all(Array.from({ length: 101 }, (_, index) => claim(repo, `parallel-${index}`)));
  const reservations = await Promise.all(jobs.map(job => repo.reserveBrowser(job, 100, 600)));
  assert.equal(reservations.filter(Boolean).length, 100);
  assert.equal(new Set(reservations.flatMap(value => value ? [value.createKey] : [])).size, 100);
  assert.deepEqual(await repo.capacity(), { limit: 100, used: 100 });
});

test('repository fences a never-sent create and queues terminal cleanup transactionally', { skip }, async t => {
  const { repo } = await fixture(t);
  const { task } = await repo.createTask(admin, {
    title: 'model test', goal: 'read', mode: 'agent', idempotencyKey: 'model-1', profileId: 'admin-private-profile',
  });
  const agent = await claim(repo, 'worker-a');
  assert.equal(agent.kind, 'agent');
  const reserved = await repo.reserveBrowser(agent, 1, 600);
  assert.equal(reserved?.profileId, 'admin-private-profile');
  assert.equal(reserved?.createDispatched, false);
  await repo.enqueue(admin, task.id, { kind: 'close', requestId: 'cancel', payload: { status: 'cancelled' } });
  assert.equal(await repo.cancellationRequested(agent), true);
  await assert.rejects(repo.updateBrowser(agent, { createDispatched: true }), { code: 'task_closing' });
  await repo.completeJob(agent, { ok: false }, { failed: true, taskStatus: 'cancelled' });
  const cancelled = await claim(repo, 'worker-a');
  assert.equal(cancelled.requestId, 'cancel');
  await repo.updateBrowser(cancelled, { status: 'failed' });
  await repo.completeJob(cancelled, { ok: true });
  assert.deepEqual(await repo.capacity(), { limit: 100, used: 0 });

  const { task: second } = await repo.createTask(admin, { title: 'next', goal: 'read', mode: 'agent', idempotencyKey: 'model-2' });
  const completed = await claim(repo, 'worker-a');
  await repo.reserveBrowser(completed, 1, 600);
  await repo.updateBrowser(completed, { createDispatched: true });
  await repo.updateBrowser(completed, { status: 'ready', sessionId: 'original' });
  await repo.completeJob(completed, { ok: true }, { taskStatus: 'done', summary: 'original result' });
  const cleanup = await claim(repo, 'worker-a');
  assert.equal(cleanup.taskId, second.id);
  assert.equal(cleanup.requestId, 'internal:reconcile-close');
  assert.equal((await repo.capacity()).used, 1);
  await repo.updateBrowser(cleanup, { status: 'released' });
  await repo.completeJob(cleanup, { ok: true }, { taskStatus: 'cancelled', summary: 'cleanup must not alter result' });
  assert.equal((await repo.getTask(admin, second.id))?.status, 'done');
  assert.equal((await repo.getTask(admin, second.id))?.summary, 'original result');
  assert.deepEqual(await repo.capacity(), { limit: 100, used: 0 });
});
