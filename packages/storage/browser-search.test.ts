import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import type { Principal } from '../contracts/index.ts';
import { BrowserSearchSettingsStore } from '../domain/browser-search/index.ts';
import { TaskExecutionStore } from '../domain/task-execution/index.ts';
import { webSearchName } from '../contracts/internal-browser-search.ts';
import type { BrowserSearchTarget } from '../contracts/internal-browser-search.ts';
import { migrate, Repository } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { orgId: 'fixture-search-workspace', actorId: 'fixture-admin', role: 'admin' };

async function fixture(t: TestContext) {
  const schema = 'search_storage_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString });
  const applicationName = schema + '_repo';
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, application_name: applicationName });
  t.after(async () => {
    try {
      await pool.end();
      await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await control.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  return { pool, repo: new Repository(pool), settings: new BrowserSearchSettingsStore(pool), applicationName };
}

async function createAgent(repo: Repository, idempotencyKey: string, workerId: string) {
  const { task } = await repo.createTask(admin, { title: '检索夹具', goal: '查公开资料', mode: 'agent', idempotencyKey });
  const job = await repo.claimJob(workerId, 45, 12);
  assert.ok(job && job.taskId === task.id && job.kind === 'agent');
  return job;
}

async function searchTarget(repo: Repository, job: Awaited<ReturnType<typeof createAgent>>): Promise<BrowserSearchTarget> {
  const sessionId = `search-session-${job.taskId}`;
  assert.ok(await repo.reserveBrowser(job, 100, 120));
  await repo.updateBrowser(job, { status: 'ready', sessionId });
  return { sessionId, targetId: `search_target_${job.taskId}` };
}

async function searchState(pool: Pool, taskId: string) {
  const { rows: [row] } = await pool.query<{ attempts: number; blocked: boolean; pending: boolean; sessionId: string | null; targetId: string | null }>(`SELECT
    browser_search_attempts AS attempts,browser_search_blocked AS blocked,browser_search_in_flight AS pending,
    browser_search_session_id AS "sessionId",browser_search_target_id AS "targetId" FROM cloud_tasks WHERE id=$1`, [taskId]);
  return row;
}

async function expire(pool: Pool, taskId: string) {
  await pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [taskId]);
}

test('search is off by default and the two attempts survive a fenced worker replacement', { skip }, async t => {
  const { pool, repo, settings } = await fixture(t);
  const original = await createAgent(repo, 'stable-search-task', 'first-worker');
  const firstTarget = await searchTarget(repo, original);
  await assert.rejects(repo.beginBrowserSearch(original, firstTarget), { code: 'search_unavailable' });
  assert.deepEqual(await searchState(pool, original.taskId), { attempts: 0, blocked: false, pending: false, sessionId: null, targetId: null });

  const enabled = await settings.update(admin, { enabled: true, engine: 'baidu', expectedRevision: 0 });
  assert.deepEqual(await repo.beginBrowserSearch(original, firstTarget), enabled);
  assert.deepEqual(await repo.pendingBrowserSearch(original, firstTarget.sessionId), { targetId: firstTarget.targetId });
  await repo.finishBrowserSearch(original, firstTarget, false);
  assert.deepEqual(await searchState(pool, original.taskId), { attempts: 1, blocked: false, pending: false, sessionId: null, targetId: null });
  await expire(pool, original.taskId);
  await assert.rejects(repo.beginBrowserSearch(original, firstTarget), { code: 'lease_lost' });
  const replacement = new Repository(pool);
  const next = await replacement.claimJob('replacement-worker', 45, 12);
  assert.ok(next?.recovered && next.id === original.id && next.fence > original.fence);
  await assert.rejects(repo.finishBrowserSearch(original, firstTarget, true), { code: 'lease_lost' });
  const secondTarget = { ...firstTarget, targetId: `search_target2_${original.taskId}` };
  assert.deepEqual(await replacement.beginBrowserSearch(next, secondTarget), enabled);
  await replacement.finishBrowserSearch(next, secondTarget, false);
  await assert.rejects(replacement.beginBrowserSearch(next, secondTarget), { code: 'search_limit' });
  assert.deepEqual(await searchState(pool, original.taskId), { attempts: 2, blocked: false, pending: false, sessionId: null, targetId: null });
});

test('a search challenge survives engine changes and worker replacement in only the original task', { skip }, async t => {
  const { pool, repo, settings } = await fixture(t);
  await settings.update(admin, { enabled: true, engine: 'bing', expectedRevision: 0 });
  const challenged = await createAgent(repo, 'challenged-search', 'first-worker');
  const challengedTarget = await searchTarget(repo, challenged);
  await repo.beginBrowserSearch(challenged, challengedTarget);
  await repo.finishBrowserSearch(challenged, challengedTarget, true);
  const switched = await settings.update(admin, { enabled: true, engine: 'baidu', expectedRevision: 1 });
  await expire(pool, challenged.taskId);
  const replacement = new Repository(pool);
  const restored = await replacement.claimJob('replacement-worker', 45, 12);
  assert.ok(restored?.recovered && restored.id === challenged.id);
  await assert.rejects(replacement.beginBrowserSearch(restored, challengedTarget), { code: 'search_unavailable' });
  assert.deepEqual(await searchState(pool, challenged.taskId), { attempts: 1, blocked: true, pending: false, sessionId: null, targetId: null });

  const separate = await createAgent(repo, 'separate-search', 'another-worker');
  const separateTarget = await searchTarget(repo, separate);
  assert.deepEqual(await repo.beginBrowserSearch(separate, separateTarget), switched);
  assert.deepEqual(await searchState(pool, separate.taskId), { attempts: 1, blocked: false, pending: true,
    sessionId: separateTarget.sessionId, targetId: separateTarget.targetId });
});

test('a replacement worker can settle only the exact in-flight target and original session', { skip }, async t => {
  const { pool, repo, settings } = await fixture(t);
  await settings.update(admin, { enabled: true, engine: 'bing', expectedRevision: 0 });
  const interrupted = await createAgent(repo, 'interrupted-search', 'first-worker');
  const target = await searchTarget(repo, interrupted);
  await repo.beginBrowserSearch(interrupted, target);
  await expire(pool, interrupted.taskId);
  await assert.rejects(repo.finishBrowserSearch(interrupted, target, true), { code: 'lease_lost' });
  const replacement = new Repository(pool);
  const recovered = await replacement.claimJob('replacement-worker', 45, 12);
  assert.ok(recovered?.recovered && recovered.id === interrupted.id);
  assert.deepEqual(await replacement.pendingBrowserSearch(recovered, target.sessionId), { targetId: target.targetId });
  await assert.rejects(replacement.pendingBrowserSearch(recovered, 'different-session'), { code: 'search_unavailable' });
  await assert.rejects(replacement.finishBrowserSearch(recovered, { ...target, targetId: 'wrong_target' }, true), { code: 'search_unavailable' });
  await assert.rejects(replacement.finishBrowserSearch(recovered, { ...target, sessionId: 'different-session' }, true), { code: 'search_unavailable' });
  assert.deepEqual(await searchState(pool, interrupted.taskId), { attempts: 1, blocked: false, pending: true,
    sessionId: target.sessionId, targetId: target.targetId });
  await replacement.finishBrowserSearch(recovered, target, true);
  assert.equal(await replacement.pendingBrowserSearch(recovered, target.sessionId), null);
  assert.deepEqual(await searchState(pool, interrupted.taskId), { attempts: 1, blocked: true, pending: false, sessionId: null, targetId: null });
  await assert.rejects(replacement.beginBrowserSearch(recovered, { ...target, targetId: 'search_target3' }), { code: 'search_unavailable' });
});

test('search journals a read-only delivery and stops admitting during pause', { skip }, async t => {
  const { pool, repo, settings } = await fixture(t);
  await settings.update(admin, { enabled: true, engine: 'bing', expectedRevision: 0 });
  const job = await createAgent(repo, 'pause-search', 'pause-worker');
  const target = await searchTarget(repo, job);
  const store = new TaskExecutionStore(pool, { encryptionKey: 'isolated-fixture-key-task-execution-32-bytes' });
  await store.checkpoint(job, { step: 1 });
  await assert.rejects(store.beginTool(job, 'search/1', webSearchName, true), { code: 'invalid_args' });
  await store.beginTool(job, 'search/1', webSearchName, false);
  await repo.beginBrowserSearch(job, target);
  const paused = await store.requestPause(admin, job.taskId, { requestId: 'pause-search-active', expectedRevision: 0 });
  assert.equal(paused.execution.phase, 'pausing');
  await assert.rejects(repo.beginBrowserSearch(job, target), { code: 'task_execution_changed' });
  assert.equal((await store.park(job)).phase, 'paused');
  const delivered = await pool.query('SELECT status,mutating FROM cloud_task_tool_deliveries WHERE task_id=$1', [job.taskId]);
  assert.deepEqual(delivered.rows, [{ status: 'replan', mutating: false }]);
  assert.deepEqual(await searchState(pool, job.taskId), { attempts: 1, blocked: false, pending: true,
    sessionId: target.sessionId, targetId: target.targetId });
});

test('a lease that expires while settings are locked cannot charge an attempt', { skip, timeout: 12_000 }, async t => {
  const { pool, repo, settings, applicationName } = await fixture(t);
  await settings.update(admin, { enabled: true, engine: 'bing', expectedRevision: 0 });
  const job = await createAgent(repo, 'lease-expiration-search', 'short-lease-worker');
  const target = await searchTarget(repo, job);
  const locker = await pool.connect();
  let completed: Promise<PromiseSettledResult<unknown>[]> | undefined;
  try {
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE cloud_workspace_browser_search IN ACCESS EXCLUSIVE MODE');
    await pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()+interval '2 seconds' WHERE id=$1", [job.taskId]);
    completed = Promise.allSettled([repo.beginBrowserSearch(job, target)]);
    let observedWait = false;
    for (let index = 0; index < 120; index++) {
      const { rows: [status] } = await pool.query<{ waiting: boolean; expired: boolean }>(`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE application_name=$2 AND wait_event_type='Lock'
          AND query LIKE '%FROM cloud_workspace_browser_search WHERE%') AS waiting,
        lease_until<=clock_timestamp() AS expired FROM cloud_tasks WHERE id=$1`, [job.taskId, applicationName]);
      observedWait ||= status.waiting;
      if (status.expired) {
        assert.ok(observedWait, 'admission must reach the settings lock before the lease expires');
        break;
      }
      assert.notEqual(index, 119, 'lease did not expire during the controlled lock wait');
      await delay(25);
    }
  } finally {
    await locker.query('ROLLBACK');
    locker.release();
  }
  assert.ok(completed);
  const [result] = await completed;
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason?.code, 'lease_lost');
  assert.deepEqual(await searchState(pool, job.taskId), { attempts: 0, blocked: false, pending: false, sessionId: null, targetId: null });
});

test('legacy in-flight search stays unknown until the original run is released', { skip }, async t => {
  const { pool, repo, settings } = await fixture(t);
  await settings.update(admin, { enabled: true, engine: 'bing', expectedRevision: 0 });
  const job = await createAgent(repo, 'legacy-search-flight', 'legacy-worker');
  const target = await searchTarget(repo, job);
  await pool.query('UPDATE cloud_tasks SET browser_search_attempts=1,browser_search_in_flight=true WHERE id=$1', [job.taskId]);
  assert.deepEqual(await repo.pendingBrowserSearch(job, target.sessionId), { targetId: null });
  await assert.rejects(repo.beginBrowserSearch(job, target), { code: 'search_unavailable' });
  assert.deepEqual(await searchState(pool, job.taskId), { attempts: 1, blocked: false, pending: true, sessionId: null, targetId: null });
  await repo.updateBrowser(job, { status: 'released' });
  assert.equal(await repo.pendingBrowserSearch(job, target.sessionId), null);
  assert.deepEqual(await searchState(pool, job.taskId), { attempts: 1, blocked: true, pending: false, sessionId: null, targetId: null });
});

test('search admission binds a valid target to the current original browser session', { skip }, async t => {
  const { pool, repo, settings } = await fixture(t);
  await settings.update(admin, { enabled: true, engine: 'bing', expectedRevision: 0 });
  const job = await createAgent(repo, 'wrong-search-target', 'target-worker');
  const target = await searchTarget(repo, job);
  await assert.rejects(repo.beginBrowserSearch(job, { ...target, sessionId: 'other-session' }), { code: 'search_unavailable' });
  await assert.rejects(repo.beginBrowserSearch(job, { ...target, targetId: 'bad target id' }), { code: 'invalid_args' });
  assert.deepEqual(await searchState(pool, job.taskId), { attempts: 0, blocked: false, pending: false, sessionId: null, targetId: null });
  await repo.beginBrowserSearch(job, target);
  await repo.updateBrowser(job, { status: 'released' });
  assert.deepEqual(await searchState(pool, job.taskId), { attempts: 1, blocked: true, pending: false, sessionId: null, targetId: null });
});
