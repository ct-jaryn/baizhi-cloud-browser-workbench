import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import pg from 'pg';
import type { ClaimedJob, Principal, TaskInput } from '../contracts/index.ts';
import { migrate, Repository } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'external-page-open-fixture', actorId: 'owner', role: 'external' };

async function fixture(t: TestContext, extras: Partial<TaskInput> = {}) {
  const schema = `external_page_open_${randomUUID().replaceAll('-', '')}`;
  const control = new pg.Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    try {
      await pool.end();
      await control.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const { task } = await repo.createTask(owner, { title: 'Open page fixture', goal: 'Open one page in the original browser',
    idempotencyKey: 'page-open-fixture', mode: 'external', ...extras });
  const enqueue = (name = 'tabs_create') => repo.enqueueExternal(owner, task.id, { kind: 'tool', requestId: 'open-fixture-page',
    payload: { name, args: name === 'tabs_create' ? { url: 'https://example.test/fixture', reuse: false } : {} } });
  const expire = () => pool.query('UPDATE cloud_tasks SET lease_until=clock_timestamp() WHERE id=$1', [task.id]);
  return { repo, pool, task, enqueue, expire };
}

async function claim(repo: Repository, id: string, workerId: string): Promise<ClaimedJob> {
  const job = await repo.claimJob(workerId, 35, 4);
  assert.ok(job);
  assert.equal(job.id, id);
  return job;
}

test('a protected page open follows the original job across Worker leases until its first dispatch', { skip }, async t => {
  const { repo, task, enqueue, expire } = await fixture(t);
  const queued = await enqueue();
  const initial = await claim(repo, queued.id, 'initial-worker');
  assert.equal(initial.recovered, false);
  assert.equal(initial.externalPageOpenPhase, 'before_dispatch');
  await repo.reserveBrowser(initial, 100, 180);
  await repo.updateBrowser(initial, { status: 'ready', sessionId: 'fixture-original-session' });
  await expire();

  const replacement = await claim(repo, queued.id, 'replacement-worker');
  assert.equal(replacement.recovered, true);
  assert.equal(replacement.externalPageOpenPhase, 'before_dispatch');
  assert.ok(replacement.fence > initial.fence);
  assert.equal((await repo.getBrowser(task.id))?.sessionId, 'fixture-original-session');
  await assert.rejects(repo.markExternalPageOpenDispatched(initial), { code: 'lease_lost' });
  await expire();

  const next = await claim(repo, queued.id, 'next-worker');
  assert.equal(next.externalPageOpenPhase, 'before_dispatch');
  await repo.markExternalPageOpenDispatched(next);
  await assert.rejects(repo.markExternalPageOpenDispatched(next), { code: 'lease_lost' });
  await expire();

  const interrupted = await claim(repo, queued.id, 'receipt-worker');
  assert.equal(interrupted.externalPageOpenPhase, 'dispatched');
  await assert.rejects(repo.markExternalPageOpenDispatched(interrupted), { code: 'lease_lost' });
  // A job may be returned to the queue deliberately. Never arm a marked dispatch as a fresh open.
  await repo.deferJob(interrupted, 0);
  const requeued = await claim(repo, queued.id, 'receipt-worker');
  assert.equal(requeued.recovered, false);
  assert.equal(requeued.externalPageOpenPhase, 'dispatched');
  for (const visible of [await repo.getJob(owner, task.id, queued.id), await repo.getExternalJob(owner, task.id, queued.id), await enqueue()]) {
    assert.equal(visible?.id, queued.id);
    assert.doesNotMatch(JSON.stringify(visible), /externalPageOpenPhase|external_page_open|fixture-original-session/);
  }
  await repo.completeJob(requeued, { ok: false, code: 'device_command_unconfirmed' }, { failed: true });
  const replay = await enqueue();
  assert.equal(replay.id, queued.id);
  assert.equal(replay.status, 'failed');
  assert.deepEqual(replay.result, { ok: false, code: 'device_command_unconfirmed' });
  assert.deepEqual((await repo.getExternalTask(owner, task.id))?.externalWriteReview, { jobId: queued.id, name: 'tabs_create' });
});

test('an old Worker can supersede the marker and may have started the page in an existing session', { skip }, async t => {
  const { repo, pool, task, enqueue } = await fixture(t);
  const queued = await enqueue();
  const initial = await claim(repo, queued.id, 'initial-worker');
  await repo.reserveBrowser(initial, 100, 180);
  await repo.updateBrowser(initial, { status: 'ready', sessionId: 'fixture-existing-session' });
  // The old claim changes the task fence while leaving the newer job marker untouched.
  await pool.query("UPDATE cloud_tasks SET worker_id='old-worker',fence=fence+1,lease_until=clock_timestamp() WHERE id=$1", [task.id]);
  const replacement = await claim(repo, queued.id, 'replacement-worker');
  assert.equal(replacement.recovered, true);
  assert.equal(replacement.externalPageOpenPhase, undefined);
  await assert.rejects(repo.markExternalPageOpenDispatched(replacement), { code: 'lease_lost' });
});

test('a legacy pre-session page open can be armed before continuing the original reservation', { skip }, async t => {
  const { repo, pool, task, enqueue, expire } = await fixture(t);
  const queued = await enqueue();
  const initial = await claim(repo, queued.id, 'initial-worker');
  const run = await repo.reserveBrowser(initial, 100, 180);
  assert.ok(run);
  // A pre-upgrade worker could reserve a session without marking the page open.
  await pool.query('UPDATE cloud_jobs SET external_page_open_fence=NULL WHERE id=$1', [queued.id]);
  await expire();
  const replacement = await claim(repo, queued.id, 'replacement-worker');
  assert.equal(replacement.recovered, true);
  assert.equal(replacement.externalPageOpenPhase, 'before_dispatch');
  assert.equal((await repo.getBrowser(task.id))?.createKey, run.createKey);
  await repo.updateBrowser(replacement, { status: 'ready', sessionId: 'fixture-restored-session' });
  await repo.markExternalPageOpenDispatched(replacement);
  await expire();
  assert.equal((await claim(repo, queued.id, 'receipt-worker')).externalPageOpenPhase, 'dispatched');
});

test('the page-open marker applies only to ordinary external tabs_create jobs', { skip }, async t => {
  const readFixture = await fixture(t);
  const read = await readFixture.enqueue('tabs_list');
  const claimedRead = await claim(readFixture.repo, read.id, 'reader');
  assert.equal(claimedRead.externalPageOpenPhase, undefined);
  await assert.rejects(readFixture.repo.markExternalPageOpenDispatched(claimedRead), { code: 'lease_lost' });

  const batch = await fixture(t, { miaoxiangBatch: [{ lyricsSha256: 'a'.repeat(64), styleSha256: 'b'.repeat(64) }] });
  const open = await batch.enqueue();
  const claimedOpen = await claim(batch.repo, open.id, 'batch-worker');
  assert.equal(claimedOpen.externalPageOpenPhase, undefined);
  await assert.rejects(batch.repo.markExternalPageOpenDispatched(claimedOpen), { code: 'lease_lost' });
});
