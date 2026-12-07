import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { ClaimedJob, Principal } from '../contracts/index.ts';
import { MIAOXIANG_GENERATE_TOOL } from '../contracts/miaoxiang.ts';
import { migrate, Repository } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const orgA: Principal = { orgId: 'miaoxiang-site-a', actorId: 'site-fixture-admin', role: 'admin' };
const orgB: Principal = { ...orgA, orgId: 'miaoxiang-site-b' };

async function fixture(t: TestContext) {
  const schema = 'miaoxiang_site_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const options = '-c search_path=' + schema;
  const pools = [new Pool({ connectionString, options, max: 12 }), new Pool({ connectionString, options, max: 12 })];
  const repos = pools.map(pool => new Repository(pool));
  t.after(async () => {
    try {
      await Promise.all(pools.map(pool => pool.end()));
      await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await control.query(`CREATE SCHEMA ${schema}`);
  await migrate(pools[0]);
  return { control, pools, repos };
}

async function taskJob(repo: Repository, principal: Principal, label: string, profileId?: string, miaoxiang = true) {
  const { task } = await repo.createTask(principal, {
    title: label, goal: 'Isolated site-lane fixture', mode: 'external', idempotencyKey: label,
    ...(profileId ? { profileId } : {}),
  });
  const job = await repo.enqueue(principal, task.id, {
    kind: 'tool', requestId: 'action-' + label,
    payload: { name: miaoxiang ? MIAOXIANG_GENERATE_TOOL : 'tabs_list', args: {}, target: 'capybrowser' },
  });
  return { task, job };
}

async function claim(repo: Repository, workerId: string): Promise<ClaimedJob> {
  const job = await repo.claimJob(workerId, 60, 20);
  assert.ok(job);
  return job;
}

const reserveMiaoxiang = (repo: Repository, job: ClaimedJob) => repo.reserveBrowser(job, 100, 120, 'miaoxiang');

test('Miaoxiang lane scopes to workspace account identity while other profiles, workspaces and ordinary work remain concurrent',
  { skip }, async t => {
    const { pools: [pool], repos: [a, b] } = await fixture(t);

    const source = await taskJob(a, orgA, 'source-profile-a', 'profile-a');
    const sourceJob = await claim(a, 'source-worker');
    assert.equal(sourceJob.id, source.job.id);
    const original = await reserveMiaoxiang(a, sourceJob);
    assert.ok(original);
    await a.updateBrowser(sourceJob, { status: 'ready', sessionId: 'source-session' });

    const ordinaryExisting = await taskJob(a, orgA, 'ordinary-existing-profile-c', 'profile-c', false);
    const ordinaryExistingJob = await claim(a, 'ordinary-existing-worker');
    const ordinaryReservation = await a.reserveBrowser(ordinaryExistingJob, 100, 120);
    assert.ok(ordinaryReservation, 'an independent ordinary profile can use a browser while the Miao profile is active');
    const upgradedReservation = await reserveMiaoxiang(a, ordinaryExistingJob);
    assert.equal(upgradedReservation?.createKey, ordinaryReservation.createKey,
      'an existing task adopts the site lane without replacing its original slot');
    assert.equal((await pool.query<{ exclusive_site: string | null }>(
      'SELECT exclusive_site FROM cloud_browser_runs WHERE task_id=$1', [ordinaryExisting.task.id])).rows[0].exclusive_site, 'miaoxiang');

    const upgradedProfileCollision = await taskJob(b, orgA, 'blocked-upgraded-profile-c', 'profile-c');
    const upgradedProfileCollisionJob = await claim(b, 'upgraded-profile-worker');
    assert.equal(upgradedProfileCollisionJob.id, upgradedProfileCollision.job.id);
    await assert.rejects(reserveMiaoxiang(b, upgradedProfileCollisionJob), { code: 'browser_site_busy' });

    const otherProfile = await taskJob(b, orgA, 'independent-profile-b', 'profile-b');
    const otherProfileJob = await claim(b, 'other-profile-worker');
    assert.equal(otherProfileJob.id, otherProfile.job.id);
    assert.ok(await reserveMiaoxiang(b, otherProfileJob));

    const otherWorkspace = await taskJob(a, orgB, 'independent-workspace-unprofiled');
    const otherWorkspaceJob = await claim(a, 'other-workspace-worker');
    assert.equal(otherWorkspaceJob.id, otherWorkspace.job.id);
    assert.ok(await reserveMiaoxiang(a, otherWorkspaceJob));

    const sameProfile = await taskJob(b, orgA, 'blocked-same-profile', 'profile-a');
    const sameProfileJob = await claim(b, 'same-profile-worker');
    assert.equal(sameProfileJob.id, sameProfile.job.id);
    await assert.rejects(reserveMiaoxiang(b, sameProfileJob), { code: 'browser_site_busy' });

    const noProfile = await taskJob(a, orgA, 'blocked-no-profile');
    const noProfileJob = await claim(a, 'no-profile-worker');
    assert.equal(noProfileJob.id, noProfile.job.id);
    await assert.rejects(reserveMiaoxiang(a, noProfileJob), { code: 'browser_site_busy' });

    const ordinary = await taskJob(a, orgA, 'ordinary-tool-same-workspace', undefined, false);
    const ordinaryJob = await claim(a, 'ordinary-worker');
    assert.equal(ordinaryJob.id, ordinary.job.id);
    assert.ok(await a.reserveBrowser(ordinaryJob, 100, 120));

    assert.equal((await a.workspaceBrowserCapacity(orgA.orgId)).used, 4);
    assert.equal((await a.workspaceBrowserCapacity(orgB.orgId)).used, 1);

    await pool.query('UPDATE cloud_browser_runs SET exclusive_site=NULL WHERE task_id=$1', [source.task.id]);
    await pool.query('UPDATE cloud_jobs SET browser_site=NULL WHERE id=$1', [sourceJob.id]);
    await migrate(pool);
    const { rows: [upgraded] } = await pool.query(`SELECT b.exclusive_site,j.browser_site,b.create_key
      FROM cloud_browser_runs b JOIN cloud_jobs j ON j.task_id=b.task_id WHERE j.id=$1`, [sourceJob.id]);
    assert.deepEqual(upgraded, { exclusive_site: 'miaoxiang', browser_site: 'miaoxiang', create_key: original.createKey });

    await pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [source.task.id]);
    const recovered = await claim(b, 'source-recovery-worker');
    assert.equal(recovered.id, sourceJob.id);
    assert.equal(recovered.recovered, true);
    assert.ok(recovered.fence > sourceJob.fence);
    const retained = await reserveMiaoxiang(b, recovered);
    assert.equal(retained?.createKey, original.createKey);
    assert.equal(retained?.sessionId, 'source-session');
    assert.equal(retained?.status, 'ready');
  });

test('confirmed release admits the oldest site waiter, preserves it across retry delay, and cancellation hands off to the next waiter',
  { skip }, async t => {
    const { pools: [pool], repos: [a, b] } = await fixture(t);
    const source = await taskJob(a, orgA, 'unprofiled-source');
    const sourceJob = await claim(a, 'lane-source-worker');
    assert.equal(sourceJob.id, source.job.id);
    assert.ok(await reserveMiaoxiang(a, sourceJob));
    await a.updateBrowser(sourceJob, { status: 'ready', sessionId: 'lane-source-session' });

    const earlier = await taskJob(b, orgA, 'earlier-waiter', 'profile-x');
    const earlierAttempt = await claim(b, 'earlier-worker');
    assert.equal(earlierAttempt.id, earlier.job.id);
    await assert.rejects(reserveMiaoxiang(b, earlierAttempt), { code: 'browser_site_busy' });
    await b.deferJob(earlierAttempt, 600, 'site_busy');
    assert.equal((await b.getJob(orgA, earlier.task.id, earlier.job.id))?.browserWait?.reason, 'site_busy');

    const later = await taskJob(a, orgA, 'later-waiter', 'profile-x');
    const laterAttempt = await claim(a, 'later-worker');
    assert.equal(laterAttempt.id, later.job.id);
    await assert.rejects(reserveMiaoxiang(a, laterAttempt), { code: 'browser_site_busy' });
    await a.deferJob(laterAttempt, 3, 'site_busy');
    assert.equal((await a.getTask(orgA, later.task.id))?.browserWait?.reason, 'site_busy');
    assert.equal((await a.capacity()).used, 1, 'waiting site-lane jobs have no browser slots');

    await a.updateBrowser(sourceJob, { status: 'release_pending', stopRequested: true });
    assert.equal((await a.capacity()).used, 1, 'release_pending retains the source reservation');
    const sourceStillOwnsOriginal = await reserveMiaoxiang(a, sourceJob);
    assert.equal(sourceStillOwnsOriginal?.createKey, (await a.getBrowser(source.task.id))?.createKey);
    assert.equal(sourceStillOwnsOriginal?.status, 'release_pending');

    await pool.query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [later.job.id]);
    const retryDuringRelease = await claim(a, 'later-during-release-worker');
    assert.equal(retryDuringRelease.id, later.job.id);
    assert.ok(retryDuringRelease.fence > laterAttempt.fence);
    await assert.rejects(reserveMiaoxiang(a, retryDuringRelease), { code: 'browser_site_busy' },
      'release_pending continues to hold the account lane');
    await a.deferJob(retryDuringRelease, 600, 'site_busy');
    assert.equal((await a.capacity()).used, 1);

    await a.updateBrowser(sourceJob, { status: 'released' });
    assert.equal((await a.capacity()).used, 0);
    await a.completeJob(sourceJob, { ok: true, data: { generationId: 'fixture-generation-done' } });
    await pool.query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [later.job.id]);
    const retryLater = await claim(a, 'later-retry-worker');
    assert.equal(retryLater.id, later.job.id);
    assert.ok(retryLater.fence > retryDuringRelease.fence);
    await assert.rejects(reserveMiaoxiang(a, retryLater), { code: 'browser_site_busy' },
      'a later due retry cannot pass an earlier site waiter whose retry time has not arrived');
    await a.deferJob(retryLater, 600, 'site_busy');

    const cancel = await b.enqueue(orgA, earlier.task.id, {
      kind: 'close', requestId: 'cancel-earlier-site-waiter', payload: { status: 'cancelled' },
    });
    const cancelJob = await claim(b, 'cancel-earlier-worker');
    assert.equal(cancelJob.id, cancel.id);
    await b.completeJob(cancelJob, { ok: true, cleanup: { status: 'not_started' } }, { taskStatus: 'cancelled' });
    assert.equal((await b.getTask(orgA, earlier.task.id))?.status, 'cancelled');
    assert.equal((await b.capacity()).used, 0, 'a cancelled waiter does not consume a browser slot');

    await pool.query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [later.job.id]);
    const next = await claim(a, 'next-site-worker');
    assert.equal(next.id, later.job.id);
    assert.ok(next.fence > retryLater.fence);
    assert.ok(await reserveMiaoxiang(a, next));
    assert.equal((await a.capacity()).used, 1);

    const failedLaneWaiter = await taskJob(b, orgA, 'after-confirmed-failed', 'profile-x');
    const failedLaneWaiterAttempt = await claim(b, 'after-failed-waiter');
    assert.equal(failedLaneWaiterAttempt.id, failedLaneWaiter.job.id);
    await assert.rejects(reserveMiaoxiang(b, failedLaneWaiterAttempt), { code: 'browser_site_busy' });
    await b.deferJob(failedLaneWaiterAttempt, 600, 'site_busy');
    await a.updateBrowser(next, { status: 'failed' });
    await a.completeJob(next, { ok: false, code: 'provider_confirmed_not_started' }, { failed: true, taskStatus: 'failed' });
    assert.equal((await a.capacity()).used, 0, 'a provider-confirmed failed start releases its slot');
    await pool.query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [failedLaneWaiter.job.id]);
    const afterFailed = await claim(a, 'after-failed-retry');
    assert.equal(afterFailed.id, failedLaneWaiter.job.id);
    assert.ok(afterFailed.fence > failedLaneWaiterAttempt.fence);
    assert.ok(await reserveMiaoxiang(a, afterFailed));
    assert.equal((await a.capacity()).used, 1);
  });
