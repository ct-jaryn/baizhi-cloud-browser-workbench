import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser } from '../../packages/browser/index.ts';
import { BROWSER_DEPLOYMENT_LIMIT } from '../../packages/contracts/browser-capacity.ts';
import { BROWSER_START_JOB } from '../../packages/contracts/index.ts';
import type { BrowserWait, Principal } from '../../packages/contracts/index.ts';
import { BrowserBudgetStore } from '../../packages/domain/browser-budget/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { createBrowsers } from './browser.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const options = { skip: !connectionString && 'JARYN_TEST_DATABASE_URL 未配置', timeout: 90_000 };
const owner: Principal = { orgId: 'create-receipt-wait-fixture', actorId: 'fixture-admin', role: 'admin' };
const parkedWait = { reason: 'release_confirmation', awaitingCreateReceipt: true } satisfies BrowserWait;
const quote = { estimateCentipoints: 42, egressLineId: 'default', pricingVersion: 'receipt-wait-fixture' };
const actualCharge = 27;
const workerId = 'create-receipt-fixture-worker';
const replacementId = 'create-receipt-fixture-replacement';

async function fixture(t: TestContext) {
  const schema = 'create_receipt_wait_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, max: 1 });
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, max: 4 });
  const repo = new Repository(pool);
  const budget = new BrowserBudgetStore(pool);
  const runs = new Map<string, 'ready' | 'stopping' | 'released'>();
  const calls: Array<{ method: string; sessionId: string }> = [];
  const provider = new CapyBrowser({ apiKey: 'create-receipt-fixture-only', fetchImpl: async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://capybrowser.app.baizhi.cloud');
    const sessionId = /^\/openapi\/v1\/browser\/sessions\/([^/]+)$/.exec(url.pathname)?.[1];
    assert.ok(sessionId, 'only the exact existing supplier run can be read or closed');
    const method = init?.method ?? 'GET';
    calls.push({ method, sessionId });
    let status = runs.get(sessionId);
    assert.ok(status);
    if (method === 'DELETE') {
      assert.equal(status, 'ready');
      status = 'stopping';
    } else {
      assert.equal(method, 'GET');
      if (status === 'stopping') status = 'released';
    }
    runs.set(sessionId, status);
    return Response.json({ code: 'ok', data: { session_id: sessionId, status, control_state: 'agent',
      billing: status === 'released' ? { status: 'settled', actual_charge_centipoints: actualCharge } : { status: 'reserved' } } },
    { status: method === 'DELETE' ? 202 : 200 });
  } });
  const browsers = createBrowsers(repo, provider, { providerLimit: BROWSER_DEPLOYMENT_LIMIT, maxSeconds: 120,
    activeActor: async job => job.orgId === owner.orgId && job.actorId === owner.actorId,
    connect: async () => assert.fail('receipt settlement must not open a control connection') });
  t.after(async () => {
    try {
      await browsers.disconnectAll();
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const signal = new AbortController().signal;

  async function claim(jobId: string, worker = workerId) {
    const job = await repo.claimJob(worker, 60, 1);
    assert.equal(job?.id, jobId);
    assert.ok(job);
    return job;
  }

  async function originalClose(label: string) {
    const { task } = await repo.createTask(owner, {
      title: label, goal: 'Settle an original browser receipt', mode: 'external', idempotencyKey: label,
    });
    const start = await repo.enqueue(owner, task.id, { kind: 'tool', requestId: 'start', payload: { name: BROWSER_START_JOB, args: {} } });
    const original = await claim(start.id);
    const reservation = await repo.reserveBrowser(original, BROWSER_DEPLOYMENT_LIMIT, 120);
    assert.ok(reservation);
    // The supplier accepted a create whose response was lost before the worker could save its ID.
    await repo.updateBrowser(original, { createDispatched: true, createChecks: 1 }, quote);
    const sessionId = 'receipt-fixture-' + label;
    runs.set(sessionId, 'ready');
    await repo.completeJob(original, { ok: false, code: 'cloud_browser_create_unknown' }, { failed: true });
    const close = await repo.enqueue(owner, task.id, { kind: 'close', requestId: 'close', payload: { status: 'cancelled' } });
    return { taskId: task.id, original, closing: await claim(close.id), createKey: reservation.createKey, sessionId };
  }

  return { pool, repo, browsers, budget, calls, runs, originalClose, claim, signal };
}

test('100 missing create receipts park without Worker circulation and only the exact receipt reopens its original close', options, async t => {
  const f = await fixture(t);
  const originals: Awaited<ReturnType<typeof f.originalClose>>[] = [];
  for (let index = 0; index < BROWSER_DEPLOYMENT_LIMIT; index++) {
    const original = await f.originalClose('run-' + index);
    originals.push(original);
    await f.browsers.closeTask(original.closing, f.signal);
  }

  const untouchedReservations = BROWSER_DEPLOYMENT_LIMIT * quote.estimateCentipoints;
  assert.deepEqual(f.calls, []);
  assert.equal((await f.repo.capacity()).used, BROWSER_DEPLOYMENT_LIMIT);
  assert.equal((await f.budget.get(owner.orgId)).reservedCentipoints, untouchedReservations);
  assert.equal((await f.budget.get(owner.orgId)).settledCentipoints, 0);
  await f.pool.query("UPDATE cloud_tasks SET updated_at=clock_timestamp()-interval '1 day'");
  assert.equal(await f.repo.enqueueIdleClosures(1), 0);
  const { rows: [parked] } = await f.pool.query(`SELECT count(*)::integer AS total,
    count(*) FILTER (WHERE j.status='queued' AND j.browser_wait_reason='release_confirmation'
      AND j.available_at='infinity'::timestamptz AND t.worker_id IS NULL AND t.lease_until IS NULL)::integer AS waiting
    FROM cloud_jobs j JOIN cloud_tasks t ON t.id=j.task_id WHERE j.kind='close'`);
  assert.deepEqual(parked, { total: BROWSER_DEPLOYMENT_LIMIT, waiting: BROWSER_DEPLOYMENT_LIMIT });
  const polls = await Promise.all(Array.from({ length: 8 }, (_, index) => f.repo.claimJob(replacementId + index, 60, 1)));
  assert.deepEqual(polls, Array(8).fill(null));

  const [original, neighbor] = originals;
  assert.deepEqual((await f.repo.getJob(owner, original.taskId, original.closing.id))?.browserWait, parkedWait);
  assert.deepEqual((await f.repo.getTask(owner, original.taskId))?.browserWait, parkedWait);
  const { events } = await f.repo.listExternalEvents(owner, original.taskId);
  assert.deepEqual(events.find(event => event.type === 'task.deferred')?.data, { jobId: original.closing.id, ...parkedWait });
  await f.repo.rememberBrowserCreateReceipt(original.original, neighbor.createKey, original.sessionId);
  await f.repo.rememberBrowserCreateReceipt({ ...original.original, actorId: 'another-actor' }, original.createKey, original.sessionId);
  assert.equal(await f.repo.claimJob(replacementId, 60, 1), null);

  await f.repo.rememberBrowserCreateReceipt(original.original, original.createKey, original.sessionId);
  await f.repo.rememberBrowserCreateReceipt(neighbor.original, neighbor.createKey, original.sessionId);
  assert.deepEqual((await f.repo.getJob(owner, neighbor.taskId, neighbor.closing.id))?.browserWait, parkedWait);
  assert.equal((await f.repo.getBrowser(neighbor.taskId))?.sessionId, undefined);
  const close = await f.claim(original.closing.id, replacementId);
  assert.equal(close.requestId, original.closing.requestId);
  assert.ok(close.fence > original.closing.fence);
  assert.equal(await f.repo.claimJob(workerId, 60, 1), null);
  await f.browsers.closeTask(close, f.signal);
  const stopped = await f.repo.getJob(owner, original.taskId, original.closing.id);
  assert.equal(stopped?.browserWait?.reason, 'release_confirmation');
  assert.equal(stopped?.browserWait?.awaitingCreateReceipt, undefined);
  assert.ok(stopped?.browserWait?.retryAt);
  assert.equal((await f.repo.capacity()).used, BROWSER_DEPLOYMENT_LIMIT);
  assert.equal((await f.budget.get(owner.orgId)).reservedCentipoints, untouchedReservations);

  await f.pool.query("UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1", [close.id]);
  await f.browsers.closeTask(await f.claim(close.id), f.signal);
  assert.deepEqual(f.calls, ['GET', 'DELETE', 'GET'].map(method => ({ method, sessionId: original.sessionId })));
  const released = await f.repo.getBrowser(original.taskId);
  assert.equal(released?.createKey, original.createKey);
  assert.equal(released?.sessionId, original.sessionId);
  assert.equal(released?.status, 'released');
  assert.deepEqual((await f.repo.getJob(owner, original.taskId, close.id))?.result,
    { ok: true, cleanup: { status: 'released' }, billingStatus: 'settled' });
  assert.equal((await f.repo.getTask(owner, original.taskId))?.status, 'cancelled');
  assert.equal((await f.repo.capacity()).used, BROWSER_DEPLOYMENT_LIMIT - 1);
  const after = await f.budget.get(owner.orgId);
  assert.equal(after.reservedCentipoints, untouchedReservations - quote.estimateCentipoints);
  assert.equal(after.settledCentipoints, actualCharge);
  assert.equal(await f.repo.claimJob(replacementId, 60, 1), null);
});

test('a matching receipt recorded before parking keeps the original close due immediately', options, async t => {
  const f = await fixture(t);
  const { taskId, closing, original, createKey, sessionId } = await f.originalClose('before-park');
  const deferJob = f.repo.deferJob.bind(f.repo);
  f.repo.deferJob = async (job, delay, reason) => {
    assert.equal(job.id, closing.id);
    assert.equal(delay, 0);
    assert.equal(reason, 'release_confirmation');
    await f.repo.rememberBrowserCreateReceipt(original, createKey, sessionId);
    return deferJob(job, delay, reason);
  };
  try { await f.browsers.closeTask(closing, f.signal); }
  finally { f.repo.deferJob = deferJob; }

  assert.deepEqual(f.calls, []);
  const waiting = await f.repo.getJob(owner, taskId, closing.id);
  assert.equal(waiting?.browserWait?.reason, 'release_confirmation');
  assert.equal(waiting?.browserWait?.awaitingCreateReceipt, undefined);
  assert.ok(waiting?.browserWait?.retryAt);
  assert.equal((await f.claim(closing.id, replacementId)).requestId, closing.requestId);
  assert.equal((await f.repo.getBrowser(taskId))?.sessionId, sessionId);
  assert.equal((await f.repo.capacity()).used, 1);
  assert.equal((await f.budget.get(owner.orgId)).reservedCentipoints, quote.estimateCentipoints);
});

test('migration parks legacy polling closes without an ID once and leaves known sessions timed', options, async t => {
  const f = await fixture(t);
  const legacy = await f.originalClose('legacy');
  await f.repo.updateBrowser(legacy.closing, { status: 'release_pending' });
  await f.pool.query(`UPDATE cloud_jobs SET status='queued',browser_wait_reason='release_confirmation',
    available_at=clock_timestamp()+interval '30 seconds' WHERE id=$1`, [legacy.closing.id]);
  await f.pool.query('UPDATE cloud_tasks SET worker_id=NULL,lease_until=NULL WHERE id=$1', [legacy.taskId]);
  const legacyWait = (await f.repo.getJob(owner, legacy.taskId, legacy.closing.id))?.browserWait;
  assert.ok(legacyWait?.retryAt);

  const known = await f.originalClose('known');
  await f.repo.rememberBrowserCreateReceipt(known.original, known.createKey, known.sessionId);
  await f.repo.updateBrowser(known.closing, { status: 'release_pending' });
  await f.repo.deferJob(known.closing, 30, 'release_confirmation');
  const timedWait = (await f.repo.getJob(owner, known.taskId, known.closing.id))?.browserWait;
  assert.ok(timedWait?.retryAt);

  await migrate(f.pool);
  await migrate(f.pool);
  assert.deepEqual((await f.repo.getJob(owner, known.taskId, known.closing.id))?.browserWait, timedWait);
  assert.deepEqual((await f.repo.getJob(owner, legacy.taskId, legacy.closing.id))?.browserWait, parkedWait);
  const { events } = await f.repo.listExternalEvents(owner, legacy.taskId);
  assert.deepEqual(events.filter(event => event.type === 'task.deferred').map(event => event.data),
    [{ jobId: legacy.closing.id, ...parkedWait }]);
  assert.equal((await f.repo.capacity()).used, 2);
  assert.equal((await f.budget.get(owner.orgId)).reservedCentipoints, 2 * quote.estimateCentipoints);
});
