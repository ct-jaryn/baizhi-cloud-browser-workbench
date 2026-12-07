import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import type { Principal } from '../contracts/index.ts';
import { migrate, Repository } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const first: Principal = { orgId: 'capacity-alpha', actorId: 'admin', role: 'admin' };
const second: Principal = { ...first, orgId: 'capacity-beta' };
const capacityLock = 19460832;

async function fixture(t: TestContext) {
  const schema = 'workspace_capacity_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const options = '-c search_path=' + schema;
  const pool = new Pool({ connectionString, options, max: 4, application_name: schema + '_a' });
  const peer = new Pool({ connectionString, options, max: 4, application_name: schema + '_b' });
  t.after(async () => {
    try {
      await Promise.all([pool.end(), peer.end()]);
      await control.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await migrate(pool);
  return { pool, peer, schema, control, a: new Repository(pool), b: new Repository(peer) };
}

async function enqueue(repo: Repository, owner: Principal, label: string, profileId?: string) {
  const { task } = await repo.createTask(owner, { title: label, goal: 'fixture', idempotencyKey: label, mode: 'external', profileId });
  return repo.enqueue(owner, task.id, { kind: 'tool', requestId: 'list-tabs', payload: { name: 'tabs_list', args: {} } });
}

async function claim(repo: Repository, workerId: string, leaseSeconds = 45) {
  const job = await repo.claimJob(workerId, leaseSeconds, 12);
  assert.ok(job);
  return job;
}

test('workspace capacity CAS and independent workspace admissions serialize across pools', { skip }, async t => {
  const { a, b } = await fixture(t);
  const unset = await a.workspaceBrowserCapacity(first.orgId);
  assert.deepEqual({ limit: unset.limit, used: unset.used, revision: unset.revision,
    deploymentLimit: unset.deploymentLimit, deploymentUsed: unset.deploymentUsed },
  { limit: 100, used: 0, revision: 0, deploymentLimit: 100, deploymentUsed: 0 });
  await assert.rejects(a.setWorkspaceBrowserLimit({ ...first, role: 'external' }, 0, 3), { code: 'permission_denied' });
  for (const invalid of [0, 101, 1.5]) {
    await assert.rejects(a.setWorkspaceBrowserLimit(first, 0, invalid), { code: 'invalid_args' });
  }

  const changes = await Promise.allSettled([a.setWorkspaceBrowserLimit(first, 0, 3), b.setWorkspaceBrowserLimit(first, 0, 4)]);
  const successful = changes.filter(result => result.status === 'fulfilled');
  const conflicts = changes.filter(result => result.status === 'rejected');
  assert.equal(successful.length, 1);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].reason.code, 'workspace_capacity_revision_conflict');
  const chosen = await b.workspaceBrowserCapacity(first.orgId);
  assert.equal(chosen.revision, 1);
  assert.ok(chosen.limit === 3 || chosen.limit === 4);
  assert.ok(chosen.updatedAt && Number.isFinite(Date.parse(chosen.updatedAt)));
  if (chosen.limit === 4) await a.setWorkspaceBrowserLimit(first, chosen.revision, 3);
  await b.setWorkspaceBrowserLimit(second, 0, 1);

  const queued = await Promise.all(
    [first, second, first, second, first, second, first, first].map((owner, index) => enqueue(index % 2 ? b : a, owner, `claim-${index}`)),
  );
  const jobs = await Promise.all(queued.map((_, index) => claim(index % 2 ? b : a, `parallel-worker-${index}`)));
  assert.deepEqual(new Set(jobs.map(job => job.id)), new Set(queued.map(job => job.id)));
  const attempts = await Promise.all(jobs.map(async (job, index) => {
    const repo = index % 2 ? b : a;
    return { repo, job, reservation: await repo.reserveBrowser(job, 100, 120) };
  }));
  const owned = attempts.filter(({ reservation, job }) => reservation && job.orgId === first.orgId);
  assert.equal(owned.length, 3);
  assert.equal(attempts.filter(({ reservation, job }) => reservation && job.orgId === second.orgId).length, 1);
  assert.equal((await a.workspaceBrowserCapacity(first.orgId)).used, 3);
  assert.equal((await b.workspaceBrowserCapacity(second.orgId)).used, 1);
  assert.equal((await b.workspaceBrowserCapacity(second.orgId)).deploymentUsed, 4);

  const [starting, ready, pending] = owned;
  await ready.repo.updateBrowser(ready.job, { status: 'ready', sessionId: 'fixture-ready' });
  await pending.repo.updateBrowser(pending.job, { status: 'release_pending', sessionId: 'fixture-pending', stopRequested: true });
  const latest = await a.workspaceBrowserCapacity(first.orgId);
  await b.setWorkspaceBrowserLimit(first, latest.revision, 1);
  const lowered = await a.workspaceBrowserCapacity(first.orgId);
  assert.deepEqual({ limit: lowered.limit, used: lowered.used, deployment: lowered.deploymentUsed }, { limit: 1, used: 3, deployment: 4 });
  const waits = attempts.find(({ reservation, job }) => !reservation && job.orgId === first.orgId);
  assert.ok(waits);
  assert.equal(await waits.repo.reserveBrowser(waits.job, 100, 120), null);
  for (const [attempt, status, sessionId] of [[starting, 'starting', undefined], [ready, 'ready', 'fixture-ready'],
    [pending, 'release_pending', 'fixture-pending']] as const) {
    const retained = await attempt.repo.reserveBrowser(attempt.job, 100, 60);
    assert.equal(retained?.createKey, attempt.reservation?.createKey);
    assert.equal(retained?.status, status);
    assert.equal(retained?.sessionId, sessionId);
    assert.equal(retained?.maxSeconds, 120);
  }
  await starting.repo.updateBrowser(starting.job, { status: 'failed' });
  await pending.repo.updateBrowser(pending.job, { status: 'released' });
  assert.equal((await a.workspaceBrowserCapacity(first.orgId)).used, 1);
  assert.equal(await waits.repo.reserveBrowser(waits.job, 100, 120), null);
  await ready.repo.updateBrowser(ready.job, { status: 'released' });
  assert.ok(await waits.repo.reserveBrowser(waits.job, 100, 120));
  assert.equal((await b.workspaceBrowserCapacity(second.orgId)).used, 1);
});

test('workspace room preserves provider and cross-workspace Profile ceilings', { skip }, async t => {
  const { a, b } = await fixture(t);
  await a.setWorkspaceBrowserLimit(first, 0, 1);
  await b.setWorkspaceBrowserLimit(second, 0, 2);
  await enqueue(a, first, 'owner', 'Shared-profile');
  await enqueue(b, second, 'same-profile', 'Shared-profile');
  await enqueue(a, second, 'distinct-profile', 'Distinct-profile');
  const initial = await claim(a, 'upstream-owner');
  const collision = await claim(b, 'upstream-collision');
  const independent = await claim(a, 'upstream-independent');
  assert.ok(await a.reserveBrowser(initial, 1, 120));
  assert.equal(await a.reserveBrowser(independent, 1, 120), null);
  assert.equal(await b.reserveBrowser(collision, 5, 120), null);
  assert.ok(await a.reserveBrowser(independent, 5, 120));
  assert.equal((await b.workspaceBrowserCapacity(second.orgId)).used, 1);
  await a.updateBrowser(initial, { status: 'failed' });
  assert.ok(await b.reserveBrowser(collision, 5, 120));
  assert.equal((await b.workspaceBrowserCapacity(second.orgId)).used, 2);
});

test('a reservation waiting for the global lock cannot allocate after its lease expires', { skip }, async t => {
  const { a, b, control, pool, peer, schema } = await fixture(t);
  await enqueue(a, first, 'lease-expiry');
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock($1::bigint)', [capacityLock]);
    const job = await claim(b, 'expired-worker', 3);
    const attempt = b.reserveBrowser(job, 100, 120);
    void attempt.catch(() => {});
    const deadline = performance.now() + 7_000;
    let waiting = false, expired = false;
    while (performance.now() < deadline) {
      const state = await control.query<{ waiting: boolean }>(`SELECT EXISTS (
        SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
        WHERE l.locktype='advisory' AND l.classid=0 AND l.objid=$1::oid AND NOT l.granted AND a.application_name=$2
      ) AS waiting`, [capacityLock, schema + '_b']);
      waiting ||= state.rows[0].waiting;
      const clock = await peer.query<{ expired: boolean }>('SELECT lease_until <= clock_timestamp() AS expired FROM cloud_tasks WHERE id=$1', [job.taskId]);
      expired = clock.rows[0].expired;
      if (waiting && expired) break;
      await delay(25);
    }
    assert.ok(waiting, 'reservation must have reached the contested global lock');
    assert.ok(expired, 'original lease must expire before releasing the lock');
    await blocker.query('COMMIT');
    await assert.rejects(attempt, { code: 'lease_lost' });
    assert.equal((await a.workspaceBrowserCapacity(first.orgId)).used, 0);
    assert.equal(await b.getBrowser(job.taskId), null);
    const replacement = await claim(a, 'replacement-worker');
    assert.equal(replacement.id, job.id);
    assert.ok(replacement.fence > job.fence);
    assert.ok(await a.reserveBrowser(replacement, 100, 120));
  } finally {
    await blocker.query('ROLLBACK').catch(() => {});
    blocker.release();
  }
});
