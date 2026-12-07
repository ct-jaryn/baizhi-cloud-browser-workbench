import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import pg from 'pg';
import type { ClaimedJob, Principal } from '../contracts/index.ts';
import { TaskExecutionStore } from '../domain/task-execution/index.ts';
import { migrate, Repository } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const operator: Principal = { orgId: 'model-retry-test', actorId: 'operator', role: 'admin' };
const external: Principal = { ...operator, actorId: 'external', role: 'external' };
const input = { title: 'Retry fixture', goal: 'Read a test page', idempotencyKey: 'model-retry' };

async function fixture(t: TestContext) {
  const schema = `jaryn_model_retry_${randomUUID().replaceAll('-', '')}`;
  const control = new pg.Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const execution = new TaskExecutionStore(pool, { encryptionKey: 'isolated-model-retry-checkpoint-key' });
  return { pool, repo, execution };
}

async function claim(repo: Repository, workerId = 'worker-a'): Promise<ClaimedJob> {
  const job = await repo.claimJob(workerId, 35, 1);
  assert.ok(job);
  return job;
}

async function makeRetryDue(pool: pg.Pool, job: ClaimedJob) {
  await pool.query('UPDATE cloud_jobs SET available_at=clock_timestamp(),model_retry_at=clock_timestamp() WHERE id=$1', [job.id]);
}

test('model retries keep the same job across Workers, release only the unused reservation and publish bounded data', { skip }, async t => {
  const { pool, repo } = await fixture(t);
  const { task } = await repo.createDelegatedModelTask(external, input, {
    defaultEnabled: true, modelConfigured: true, browserConfigured: true,
  });
  const first = await claim(repo);
  assert.equal(first.taskId, task.id);
  assert.equal(first.modelRetryPending, undefined);
  assert.ok(await repo.reserveBrowser(first, 100, 180));
  assert.equal((await repo.capacity()).used, 1);
  assert.equal(await repo.deferModelJob(first, 61), false);
  const both = await Promise.allSettled([repo.deferModelJob(first, 15), repo.deferModelJob(first, 15)]);
  assert.equal(both.filter(result => result.status === 'fulfilled' && result.value).length, 1);
  const duplicate = both.find(result => result.status === 'rejected');
  assert.equal(duplicate?.reason.code, 'lease_lost');
  assert.equal(await repo.getBrowser(task.id), null);
  assert.equal((await repo.capacity()).used, 0);
  const firstDelay = await repo.listExternalEvents(external, task.id);
  assert.equal(firstDelay.events.filter(event => event.type === 'browser.reservation_released').length, 1);
  const retry = firstDelay.events.find(event => event.type === 'agent.model.retry_scheduled');
  assert.ok(retry);
  assert.equal(retry.data.retryCount, 1);
  const delay = Date.parse(String(retry.data.retryAt)) - Date.parse(retry.createdAt);
  assert.ok(delay >= 14_000 && delay <= 16_500);

  // A reschedule of available_at cannot override the provider's lower bound.
  await pool.query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [first.id]);
  assert.equal(await repo.claimJob('worker-b', 35, 1), null);
  await makeRetryDue(pool, first);
  const second = await claim(repo, 'worker-b');
  assert.equal(second.id, first.id);
  assert.equal(second.modelRetryPending, true);
  assert.equal(second.requestId, first.requestId);
  assert.ok(second.fence > first.fence);
  assert.equal(await repo.deferModelJob(second), true);
  await makeRetryDue(pool, second);
  const third = await claim(repo, 'worker-c');
  assert.equal(third.id, first.id);
  assert.equal(await repo.deferModelJob(third, 0), false);
  assert.equal((await repo.getExternalTask(external, task.id))?.browserWait, undefined);

  await repo.appendEvent(third, 'agent.model.retry_scheduled', {
    retryCount: 3, retryAt: '2026-02-31T00:00:00.000Z', code: 'private_model_reason', sessionId: 'private-session',
  });
  const { events } = await repo.listExternalEvents(external, task.id);
  const retries = events.filter(event => event.type === 'agent.model.retry_scheduled');
  assert.deepEqual(retries.map(event => event.data.retryCount), [1, 2, undefined]);
  assert.deepEqual(retries[2].data, {});
  const fallback = Date.parse(String(retries[1].data.retryAt)) - Date.parse(retries[1].createdAt);
  assert.ok(fallback >= 5_000 && fallback <= 7_500);
});

test('a live browser needs a checkpoint and enough time, and pause/resume cannot skip the retry delay', { skip }, async t => {
  const { pool, repo, execution } = await fixture(t);
  const { task } = await repo.createTask(operator, { ...input, mode: 'agent' });
  const first = await claim(repo);
  const reservation = await repo.reserveBrowser(first, 100, 180);
  assert.ok(reservation);
  await repo.updateBrowser(first, { createDispatched: true });
  await repo.updateBrowser(first, { status: 'ready', sessionId: 'isolated-browser', expiresAt: new Date(Date.now() + 120_000).toISOString() });
  assert.equal(await repo.deferModelJob(first, 12), false);

  const checkpoint = await execution.checkpoint(first, { completedAction: true });
  await pool.query("UPDATE cloud_browser_runs SET expires_at=clock_timestamp()+interval '10 seconds' WHERE task_id=$1", [task.id]);
  assert.equal(await repo.deferModelJob(first, 12), false);
  await pool.query("UPDATE cloud_browser_runs SET expires_at=clock_timestamp()+interval '120 seconds' WHERE task_id=$1", [task.id]);
  await pool.query("SELECT setval(pg_get_serial_sequence('cloud_task_events','id'),8)");
  assert.equal(await repo.deferModelJob(first, 12), true);
  assert.equal((await repo.getBrowser(task.id))?.createKey, reservation.createKey);
  assert.equal((await repo.capacity()).used, 1);
  assert.equal(await repo.claimJob('worker-a', 35, 1), null);
  const pause = await execution.requestPause(operator, task.id, { requestId: 'pause-during-retry', expectedRevision: checkpoint.revision });
  assert.equal(pause.execution.phase, 'pausing');
  const parking = await claim(repo);
  assert.equal(parking.id, first.id);
  const parked = await execution.park(parking);
  assert.equal(parked.phase, 'paused');
  const resume = await execution.requestResume(operator, task.id, { requestId: 'resume-during-retry', expectedRevision: parked.revision });
  assert.equal(resume.execution.phase, 'resuming');
  assert.equal(await repo.claimJob('worker-b', 35, 1), null);
  await makeRetryDue(pool, first);
  const resumed = await claim(repo, 'worker-b');
  assert.equal(resumed.id, first.id);
  assert.equal((await repo.getBrowser(task.id))?.sessionId, 'isolated-browser');
  assert.deepEqual((await execution.load(resumed)).checkpoint, { completedAction: true });

  const active = await execution.activate(resumed);
  await execution.requestPause(operator, task.id, { requestId: 'pause-before-model-reply', expectedRevision: active.revision });
  assert.equal(await repo.deferModelJob(resumed, 61), false);
  assert.equal(await repo.deferModelJob(resumed, 12), true);
  const pausing = await claim(repo, 'worker-b');
  const paused = await execution.park(pausing);
  await execution.requestResume(operator, task.id, { requestId: 'resume-after-model-reply', expectedRevision: paused.revision });
  assert.equal(await repo.claimJob('worker-b', 35, 1), null);
  const events = await repo.listEvents(operator, task.id);
  const retries = events.filter(event => event.type === 'agent.model.retry_scheduled');
  assert.deepEqual(retries.map(event => event.data.retryCount), [1, 2]);
  assert.equal(retries[0].id, '9');
  assert.ok(BigInt(retries[1].id) >= 10n);
  const afterFirst = await repo.listEvents(operator, task.id, retries[0].id);
  assert.deepEqual(afterFirst.filter(event => event.type === 'agent.model.retry_scheduled'), [retries[1]]);
  await makeRetryDue(pool, pausing);
  const third = await claim(repo, 'worker-b');
  assert.equal(third.id, first.id);
  assert.equal(await repo.deferModelJob(third, 1), false);
});

test('a stop queued during the model call takes priority without consuming a retry', { skip }, async t => {
  const { repo } = await fixture(t);
  const { task } = await repo.createTask(operator, { ...input, mode: 'agent' });
  const first = await claim(repo);
  const close = await repo.enqueue(operator, task.id, { kind: 'close', requestId: 'stop-model-task', payload: { status: 'cancelled' } });
  assert.equal(await repo.deferModelJob(first, 15), true);
  assert.equal((await claim(repo)).id, close.id);
  const events = await repo.listEvents(operator, task.id);
  assert.ok(events.every(event => event.type !== 'agent.model.retry_scheduled'));
});
