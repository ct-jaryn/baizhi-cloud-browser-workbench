import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser } from '../../packages/browser/index.ts';
import type { BrowserConnection } from '../../packages/browser/index.ts';
import { BROWSER_START_JOB } from '../../packages/contracts/index.ts';
import type { ClaimedJob, Principal } from '../../packages/contracts/index.ts';
import { BrowserBudgetStore } from '../../packages/domain/browser-budget/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { createBrowsers, RetryJob } from './browser.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = !connectionString && 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'browser-readmission-workspace', actorId: 'fixture-admin', role: 'admin' };
const sessions = '/openapi/v1/browser/sessions';
const startSpec = { kind: 'tool', requestId: 'browser-start', payload: { name: BROWSER_START_JOB, args: {} } } as const;
const charge = 20;

type CreateResult = 'ready' | 'refused' | 'lost';
type Run = { id: string; status: 'ready' | 'released' };

async function fixture(t: TestContext, results: readonly CreateResult[], { initialQuote = true } = {}) {
  const schema = 'browser_readmission_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const pools = [0, 1].map(() => new Pool({ connectionString, options: '-c search_path=' + schema, connectionTimeoutMillis: 3500 }));
  const budget = new BrowserBudgetStore(pools[0]);
  const creates: Array<{ key: string; body: string; reserved: number; unpriced: number }> = [];
  const byKey = new Map<string, Run>();
  const byId = new Map<string, Run>();
  const reads: string[] = [];
  const stops: string[] = [];
  const reply = (data: object) => Response.json({ code: 'ok', data });
  const replyRun = (run: Run) => reply({ session_id: run.id, status: run.status, control_state: 'agent', human_action_status: 'none',
    billing: run.status === 'released' ? { status: 'settled', actual_charge_centipoints: charge } : { status: 'reserved' } });
  const provider = new CapyBrowser({ apiKey: 'local-readmission-fixture', fetchImpl: async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://capybrowser.app.baizhi.cloud');
    if (init?.method === 'POST' && url.pathname === sessions) {
      const key = new Headers(init.headers).get('idempotency-key');
      assert.ok(key && typeof init.body === 'string');
      const { reservedCentipoints, unpricedRuns } = await budget.get(owner.orgId);
      creates.push({ key, body: init.body, reserved: reservedCentipoints, unpriced: unpricedRuns });
      const outcome = results[creates.length - 1];
      assert.ok(outcome, 'unexpected new supplier create');
      if (outcome === 'refused') return Response.json({ code: 'egress_capacity_exceeded' },
        { status: 429, headers: { 'retry-after': '73' } });
      let run = byKey.get(key);
      if (!run) {
        run = { id: 'fixture-run-' + (byKey.size + 1), status: 'ready' };
        byKey.set(key, run);
        byId.set(run.id, run);
      }
      if (outcome === 'lost') return Response.json({ code: 'fixture_create_receipt_lost' }, { status: 503 });
      return replyRun(run);
    }
    const id = url.pathname.slice(sessions.length + 1).split('/')[0];
    const run = byId.get(id);
    assert.ok(run, 'all control and release operations must address an original session');
    if (init?.method === 'GET' && url.pathname === sessions + '/' + id) {
      reads.push(id);
      return replyRun(run);
    }
    if (init?.method === 'DELETE' && url.pathname === sessions + '/' + id) {
      assert.equal(run.status, 'ready');
      stops.push(id);
      run.status = 'released';
      return replyRun(run);
    }
    if (init?.method === 'POST' && url.pathname === sessions + '/' + id + '/control') {
      assert.equal(run.status, 'ready');
      return reply({ cdp_url: 'wss://fixture.baizhi.cloud/' + id });
    }
    assert.fail('unexpected offline supplier request');
  } });
  const contexts = pools.map((pool, index) => {
    const repo = new Repository(pool);
    const workerId = 'readmission-worker-' + index;
    const browser = createBrowsers(repo, provider, { providerLimit: 1, maxSeconds: index ? 140 : 90,
      activeActor: async () => true,
      quoteRun: async (_provider, record) => {
        if (!initialQuote && !creates.length) return undefined;
        return { egressLineId: record.egressLineId ?? 'default', estimateCentipoints: 200 + index,
          pricingVersion: 'readmission-fixture-price' };
      },
      async connect(url): Promise<BrowserConnection> {
        assert.equal(byId.get(new URL(url).pathname.slice(1))?.status, 'ready');
        return { closed: false, async close() {}, async execute() { return { ok: true, text: 'fixture tab' }; } };
      },
    });
    return { repo, browser, claim: () => repo.claimJob(workerId, 30, 2) };
  });
  const [first, second] = contexts;
  t.after(async () => {
    try {
      await Promise.all(contexts.map(({ browser }) => browser.disconnectAll()));
      await Promise.all(pools.map(pool => pool.end()));
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pools[0]);
  const signal = new AbortController().signal;
  async function enqueue(label: string, egressLineId?: string) {
    const { task } = await first.repo.createTask(owner, { title: label, goal: 'Browser readmission fixture', mode: 'external',
      idempotencyKey: label, profileId: 'profile-' + label, egressLineId });
    const start = await first.repo.enqueue(owner, task.id, startSpec);
    return { task, start };
  }
  async function claim(context: typeof first, expectedId: string) {
    const job = await context.claim();
    assert.ok(job);
    assert.equal(job.id, expectedId);
    return job;
  }
  async function defer(context: typeof first, job: ClaimedJob) {
    const error = await context.browser.start(job, signal).then(() => assert.fail('expected a deferred start'), error => error as unknown);
    assert.ok(error instanceof RetryJob);
    await context.repo.deferJob(job, error.seconds, error.browserWaitReason, error.rejectedBrowserCreateKey);
    return error;
  }
  async function finish(context: typeof first, taskId: string, status: 'done' | 'cancelled' = 'done') {
    const close = await context.repo.enqueue(owner, taskId, { kind: 'close', requestId: 'browser-close', payload: { status } });
    await context.browser.closeTask(await claim(context, close.id), signal);
    return context.repo.getJob(owner, taskId, close.id);
  }
  const makeJobDue = (jobId: string) => pools[0].query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [jobId]);
  async function makeDue(jobId: string) {
    await pools[0].query(`UPDATE cloud_browser_runs b SET create_retry_at=clock_timestamp() FROM cloud_jobs j
      WHERE j.id=$1 AND j.task_id=b.task_id AND b.create_retry_at IS NOT NULL`, [jobId]);
    await makeJobDue(jobId);
  }
  async function lease(taskId: string) {
    const { rows: [row] } = await pools[0].query(`SELECT worker_id,lease_until FROM cloud_tasks WHERE id=$1`, [taskId]);
    return row;
  }
  return { first, second, budget, signal, creates, byKey, reads, stops, enqueue, claim, defer, finish, makeDue, makeJobDue, lease };
}

for (const originalRoute of ['line-a', undefined]) {
  test(`definite 429 frees one slot until the original ${originalRoute ? 'pinned' : 'omitted'} route can readmit`,
    { skip, timeout: 15_000 }, async t => {
      const run = await fixture(t, ['refused', 'ready', 'ready'], { initialQuote: Boolean(originalRoute) });
      const a = await run.enqueue('run-a', originalRoute);
      const aOriginal = await run.claim(run.first, a.start.id);
      const deferral = await run.defer(run.first, aOriginal);
      assert.equal(deferral.rejectedBrowserCreateKey, run.creates[0].key);
      assert.equal(deferral.seconds, 73);
      assert.deepEqual(await run.lease(a.task.id), { worker_id: null, lease_until: null });
      const waiting = await run.first.repo.getJob(owner, a.task.id, a.start.id);
      assert.equal(waiting?.status, 'queued');
      assert.equal(waiting.browserWait?.reason, 'provider_throttled');
      assert.ok(Date.parse(waiting.browserWait.retryAt) - Date.now() > 60_000);
      const parked = await run.first.repo.getBrowser(a.task.id);
      assert.equal(parked?.reacquireCapacity, true);
      assert.equal(parked.createDispatched, false);
      assert.equal(parked.createChecks, 0);
      assert.equal(parked.createKey, run.creates[0].key);
      assert.equal(parked.maxSeconds, 90);
      assert.equal(parked.profileId, 'profile-run-a');
      assert.equal(parked.egressLineId, originalRoute);
      assert.equal(parked.createRequest?.egressLineId, originalRoute);
      assert.equal((await run.first.repo.capacity()).used, 0);
      assert.equal((await run.first.repo.workspaceBrowserCapacity(owner.orgId)).used, 0);
      assert.equal((await run.first.repo.listBrowserRuns(owner, { scope: 'history' })).runs.length, 0);
      assert.equal(run.creates[0].reserved, originalRoute ? 200 : 0);
      assert.equal(run.creates[0].unpriced, originalRoute ? 0 : 1);
      assert.equal((await run.budget.get(owner.orgId)).reservedCentipoints, 0);
      assert.equal((await run.budget.get(owner.orgId)).unpricedRuns, 0);

      await run.makeJobDue(a.start.id);
      const early = await run.defer(run.second, await run.claim(run.second, a.start.id));
      assert.equal(early.browserWaitReason, 'provider_throttled');
      assert.equal(early.rejectedBrowserCreateKey, undefined);
      assert.equal(run.creates.length, 1, 'an early queue wakeup must not bypass the original provider retry time');
      assert.equal((await run.second.repo.capacity()).used, 0);

      const b = await run.enqueue('run-b', 'line-b');
      const bJob = await run.claim(run.second, b.start.id);
      await run.second.repo.completeJob(bJob, await run.second.browser.start(bJob, run.signal));
      assert.equal((await run.second.repo.capacity()).used, 1);
      assert.equal(run.creates.length, 2);
      assert.equal(JSON.parse(run.creates[1].body).egress_line_id, 'line-b');
      assert.equal(await run.first.claim(), null, 'the other line does not make the original provider wait due early');

      await run.makeDue(a.start.id);
      const blocked = await run.claim(run.second, a.start.id);
      assert.ok(blocked.fence > aOriginal.fence);
      const capacityWait = await run.defer(run.second, blocked);
      assert.equal(capacityWait.browserWaitReason, 'browser_capacity');
      assert.equal(capacityWait.rejectedBrowserCreateKey, undefined);
      assert.equal(run.creates.length, 2, 'readmission must pass the current capacity gate before attempting the provider');
      assert.equal((await run.second.repo.getBrowser(a.task.id))?.createKey, parked.createKey);
      assert.deepEqual(await run.lease(a.task.id), { worker_id: null, lease_until: null });

      const bClosed = await run.finish(run.second, b.task.id);
      assert.deepEqual(bClosed?.result, { ok: true, cleanup: { status: 'released' }, billingStatus: 'settled' });
      assert.equal((await run.second.repo.capacity()).used, 0);
      await run.makeDue(a.start.id);
      const aRetry = await run.claim(run.second, a.start.id);
      assert.equal(aRetry.requestId, aOriginal.requestId);
      assert.ok(aRetry.fence > blocked.fence);
      await run.second.repo.completeJob(aRetry, await run.second.browser.start(aRetry, run.signal));
      assert.equal((await run.second.repo.enqueue(owner, a.task.id, startSpec)).id, a.start.id);
      assert.equal(run.creates[2].key, run.creates[0].key);
      assert.equal(run.creates[2].body, run.creates[0].body);
      assert.deepEqual(JSON.parse(run.creates[2].body), { max_seconds: 90, profile_id: 'profile-run-a',
        ...(originalRoute ? { egress_line_id: originalRoute } : {}) });
      assert.equal(run.creates[2].reserved, 201);
      assert.equal(run.byKey.size, 2);
      assert.equal((await run.second.repo.getBrowser(a.task.id))?.sessionId, run.byKey.get(parked.createKey)?.id);
      assert.equal((await run.second.repo.capacity()).used, 1);
      await run.finish(run.second, a.task.id);
      assert.equal((await run.second.repo.getBrowser(a.task.id))?.status, 'released');
      assert.deepEqual(run.stops, ['fixture-run-1', 'fixture-run-2']);
      assert.equal((await run.second.repo.capacity()).used, 0);
      assert.equal((await run.budget.get(owner.orgId)).reservedCentipoints, 0);
      assert.equal((await run.budget.get(owner.orgId)).settledCentipoints, 2 * charge);
    });
}

test('a budget enabled during backoff requires a quote that binds the original Profile route', { skip, timeout: 15_000 }, async t => {
  const run = await fixture(t, ['refused', 'ready'], { initialQuote: false });
  const { task, start } = await run.enqueue('omitted-profile');
  await run.defer(run.first, await run.claim(run.first, start.id));
  assert.ok((await run.first.repo.getBrowser(task.id))?.createRequest);
  assert.equal(Object.hasOwn(JSON.parse(run.creates[0].body), 'egress_line_id'), false);
  await run.budget.set(owner, 0, 10_000);
  await run.makeDue(start.id);

  const next = await run.claim(run.second, start.id);
  await assert.rejects(run.second.browser.start(next, run.signal), { code: 'workspace_browser_budget_unpriced' });
  assert.equal(run.creates.length, 1);
  assert.equal((await run.budget.get(owner.orgId)).reservedCentipoints, 0);
  await run.second.repo.completeJob(next, { ok: false, code: 'workspace_browser_budget_unpriced' }, { failed: true, taskStatus: 'failed' });
  const close = await run.second.claim();
  assert.equal(close?.kind, 'close');
  assert.equal(close.taskId, task.id);
  await run.second.browser.closeTask(close, run.signal);
  assert.equal((await run.second.repo.capacity()).used, 0);
  assert.equal(run.stops.length, 0);
});

test('an unknown create and a 429 during its receipt check keep the original slot and budget', { skip, timeout: 15_000 }, async t => {
  const run = await fixture(t, ['lost', 'refused']);
  const { task, start } = await run.enqueue('unknown-run', 'line-a');
  const original = await run.claim(run.first, start.id);
  const uncertain = await run.defer(run.first, original);
  assert.equal(uncertain.rejectedBrowserCreateKey, undefined);
  const before = await run.first.repo.getBrowser(task.id);
  assert.equal(before?.createDispatched, true);
  assert.equal(before.createKey, run.creates[0].key);
  assert.equal(before.sessionId, undefined);
  assert.equal((await run.first.repo.capacity()).used, 1);
  assert.equal((await run.budget.get(owner.orgId)).reservedCentipoints, 200);
  await run.makeDue(start.id);
  const check = await run.claim(run.first, start.id);
  await assert.rejects(run.first.browser.start(check, run.signal), { code: 'egress_capacity_exceeded', httpStatus: 429 });
  await assert.rejects(run.first.repo.deferJob(check, 73, 'provider_throttled', before.createKey));
  const checked = await run.first.repo.getBrowser(task.id);
  assert.equal(checked?.createDispatched, true);
  assert.equal(checked.createChecks, 2);
  assert.notEqual(checked.reacquireCapacity, true);
  assert.equal((await run.first.repo.capacity()).used, 1);
  assert.equal((await run.budget.get(owner.orgId)).reservedCentipoints, 200);
  assert.deepEqual(run.creates[1], run.creates[0]);

  await run.first.repo.completeJob(check, { ok: false, code: 'egress_capacity_exceeded' }, { failed: true });
  const close = await run.finish(run.first, task.id, 'cancelled');
  assert.equal(close?.browserWait?.reason, 'release_confirmation');
  assert.deepEqual(run.reads, []);
  assert.deepEqual(run.stops, []);
  const accepted = run.byKey.get(before.createKey);
  assert.ok(accepted);
  await run.second.repo.rememberBrowserCreateReceipt(original, before.createKey, accepted.id);
  assert.equal((await run.second.repo.getBrowser(task.id))?.sessionId, accepted.id);
  assert.ok(close);
  await run.makeDue(close.id);
  await run.second.browser.closeTask(await run.claim(run.second, close.id), run.signal);
  assert.deepEqual(run.stops, [accepted.id]);
  assert.equal((await run.second.repo.capacity()).used, 0);
  assert.equal(run.creates.length, 2);
});

test('cancelling a slotless throttled start does not create or delete a supplier session', { skip, timeout: 15_000 }, async t => {
  const run = await fixture(t, ['refused']);
  const { task, start } = await run.enqueue('cancelled-run', 'line-a');
  await run.defer(run.first, await run.claim(run.first, start.id));
  const receipt = await run.finish(run.second, task.id, 'cancelled');
  assert.deepEqual(receipt?.result, { ok: true, cleanup: { status: 'not_started' } });
  assert.equal((await run.second.repo.getTask(owner, task.id))?.status, 'cancelled');
  assert.equal((await run.second.repo.getJob(owner, task.id, start.id))?.status, 'failed');
  assert.equal((await run.second.repo.getBrowser(task.id))?.status, 'failed');
  assert.equal((await run.second.repo.capacity()).used, 0);
  assert.equal((await run.budget.get(owner.orgId)).reservedCentipoints, 0);
  await run.makeDue(start.id);
  assert.equal(await run.first.claim(), null);
  assert.equal(run.creates.length, 1);
  assert.equal(run.byKey.size, 0);
  assert.deepEqual(run.reads, []);
  assert.deepEqual(run.stops, []);
});
