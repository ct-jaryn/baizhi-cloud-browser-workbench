import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import pg from 'pg';
import type { ClaimedJob, Principal } from '../contracts/index.ts';
import { migrate, Repository } from './index.ts';
import { WorkerRuntimeStore } from './worker-runtime.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'runtime-org-a', actorId: 'runtime-owner', role: 'external' };
const otherOwner: Principal = { orgId: 'runtime-org-b', actorId: 'runtime-owner', role: 'external' };

async function fixture(t: TestContext) {
  const schema = `jaryn_worker_runtime_${randomUUID().replaceAll('-', '')}`;
  const control = new pg.Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}`, max: 12 });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  return { pool, repo: new Repository(pool), runtime: new WorkerRuntimeStore(pool) };
}

async function runningBrowser(repo: Repository, principal: Principal, workerId: string, index: number): Promise<ClaimedJob> {
  const { task } = await repo.createTask(principal, {
    title: `runtime browser ${index}`, goal: 'fixture', mode: 'external', idempotencyKey: `runtime-${index}`,
  });
  await repo.enqueue(principal, task.id, {
    kind: 'tool', requestId: `runtime-${index}`, payload: { name: 'tabs_list', args: {} },
  });
  const job = await repo.claimJob(workerId, 60, 10);
  assert.ok(job);
  assert.equal(job.taskId, task.id);
  assert.ok(await repo.reserveBrowser(job, 100, 600));
  return job;
}

test('runtime includes idle workers and estimates browser capacity without double counting leases', { skip }, async t => {
  const { repo, runtime } = await fixture(t);
  await runtime.report('idle-worker', { connectionLimit: 3, activeJobs: 0, browserConfigured: true });

  await runningBrowser(repo, owner, 'busy-worker', 1);
  await runningBrowser(repo, owner, 'busy-worker', 2);
  await runtime.report('busy-worker', { connectionLimit: 4, activeJobs: 1, browserConfigured: true });

  let state = await runtime.get(owner.orgId);
  assert.equal(state.onlineWorkers, 2);
  assert.equal(state.browserWorkers, 2);
  assert.equal(state.acceptingBrowserWorkers, 2);
  assert.equal(state.browserConnectionLimit, 7);
  assert.equal(state.availableBrowserConnections, 5, 'busy worker uses max(snapshot 1, leased slots 2), not their sum');
  assert.ok(state.lastHeartbeatAt);

  await runtime.report('busy-worker', { connectionLimit: 4, activeJobs: 3, browserConfigured: true });
  await runtime.report('api-only-worker', { connectionLimit: 8, activeJobs: 0, browserConfigured: false });
  state = await runtime.get(owner.orgId);
  assert.equal(state.onlineWorkers, 3);
  assert.equal(state.browserWorkers, 2);
  assert.equal(state.browserConnectionLimit, 7);
  assert.equal(state.availableBrowserConnections, 4, 'snapshot above the lease count is still charged, clamped by limit');
  assert.equal(state.acceptingBrowserWorkers, 2);
});

test('withdrawal retains last heartbeat, cannot be revived, and old history is pruned on report', { skip }, async t => {
  const { pool, runtime } = await fixture(t);
  await runtime.report('worker-withdrawn', { connectionLimit: 2, activeJobs: 0, browserConfigured: true });
  const before = await runtime.get(owner.orgId);
  assert.equal(before.onlineWorkers, 1);
  assert.ok(before.lastHeartbeatAt);

  await runtime.withdraw('worker-withdrawn');
  let state = await runtime.get(owner.orgId);
  assert.equal(state.onlineWorkers, 0);
  assert.equal(state.browserWorkers, 0);
  assert.equal(state.lastHeartbeatAt, before.lastHeartbeatAt, 'withdrawal does not overwrite the last heartbeat');

  await runtime.report('worker-withdrawn', { connectionLimit: 2, activeJobs: 0, browserConfigured: true });
  assert.equal((await runtime.get(owner.orgId)).onlineWorkers, 0, 'a stopped process id is never reactivated');

  await pool.query(`UPDATE cloud_worker_runtime SET started_at=clock_timestamp()-interval '26 hours',
      last_heartbeat_at=clock_timestamp()-interval '26 hours',stopped_at=clock_timestamp()-interval '25 hours'
    WHERE worker_id='worker-withdrawn'`);
  await runtime.report('worker-current', { connectionLimit: 1, activeJobs: 0, browserConfigured: false });
  const rows = await pool.query<{ worker_id: string }>('SELECT worker_id FROM cloud_worker_runtime ORDER BY worker_id');
  assert.deepEqual(rows.rows.map(row => row.worker_id), ['worker-current']);

  await pool.query(`UPDATE cloud_worker_runtime SET last_heartbeat_at=clock_timestamp()-interval '26 seconds'
    WHERE worker_id='worker-current'`);
  state = await runtime.get(owner.orgId);
  assert.equal(state.onlineWorkers, 0, 'a stale heartbeat is not considered online');
  assert.ok(state.lastHeartbeatAt, 'stale heartbeat remains visible as last-seen history');
});

test('workspace waiting and release counts are scoped, and only the head browser wait is counted', { skip }, async t => {
  const { repo, pool, runtime } = await fixture(t);

  const { task: occupiedTask } = await repo.createTask(owner, {
    title: 'release pending', goal: 'fixture', mode: 'external', idempotencyKey: 'release-pending',
  });
  await repo.enqueue(owner, occupiedTask.id, {
    kind: 'tool', requestId: 'reserve', payload: { name: 'tabs_list', args: {} },
  });
  const occupied = await repo.claimJob('release-worker', 60, 2);
  assert.ok(occupied);
  assert.ok(await repo.reserveBrowser(occupied, 100, 600));
  await repo.updateBrowser(occupied, { status: 'release_pending', stopRequested: true });

  for (const [principal, suffix] of [[owner, 'a'], [otherOwner, 'b']] as const) {
    const { task } = await repo.createTask(principal, {
      title: `wait ${suffix}`, goal: 'fixture', mode: 'external', idempotencyKey: `wait-${suffix}`,
    });
    await repo.enqueue(principal, task.id, {
      kind: 'tool', requestId: `wait-${suffix}`, payload: { name: 'tabs_list', args: {} },
    });
    const waiting = await repo.claimJob(`wait-worker-${suffix}`, 60, 2);
    assert.ok(waiting);
    await repo.deferJob(waiting, 60, 'browser_capacity');
  }

  const { task: headTask } = await repo.createTask(owner, {
    title: 'head is running', goal: 'fixture', mode: 'external', idempotencyKey: 'head-running',
  });
  await repo.enqueue(owner, headTask.id, {
    kind: 'tool', requestId: 'head-running', payload: { name: 'tabs_list', args: {} },
  });
  const runningHead = await repo.claimJob('head-worker', 60, 2);
  assert.ok(runningHead);
  const queued = await repo.enqueue(owner, headTask.id, {
    kind: 'tool', requestId: 'queued-browser-wait', payload: { name: 'tabs_list', args: { second: true } },
  });
  await pool.query(`UPDATE cloud_jobs SET browser_wait_reason='browser_capacity',available_at=clock_timestamp()
    WHERE id=$1`, [queued.id]);

  const stateA = await runtime.get(owner.orgId);
  const stateB = await runtime.get(otherOwner.orgId);
  assert.equal(stateA.workspaceWaitingForCapacity, 1, 'a queued wait behind the running head is not counted');
  assert.equal(stateB.workspaceWaitingForCapacity, 1, 'another org gets only its own wait count');
  assert.equal(stateA.workspaceReleasePending, 1);
  assert.equal(stateB.workspaceReleasePending, 0);
});
