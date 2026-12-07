import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser } from '../../packages/browser/index.ts';
import type { BrowserConnection, RunStatus } from '../../packages/browser/index.ts';
import { AppError, BROWSER_START_JOB, BROWSER_TARGET } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { createBrowsers, RetryJob } from './browser.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'fixture-browser-start', actorId: 'fixture-external', role: 'external' };
const sessions = '/openapi/v1/browser/sessions';
const sessionId = 'fixture-original-session';
const sessionPath = sessions + '/' + sessionId;
const controlUrl = 'wss://fixture.baizhi.cloud/' + sessionId;
const startSpec = { kind: 'tool', requestId: 'browser:start', payload: { name: BROWSER_START_JOB, args: {}, target: BROWSER_TARGET } } as const;

type StartupFailure = { status: 'ending_review_required' | 'failed'; platformCleanup?: boolean };
type FixtureOptions = {
  beforeCreate?: Parameters<typeof createBrowsers>[2]['beforeCreate'];
  onCreate?: (signal: AbortSignal) => Promise<'starting' | 'ready'>;
  createThrottles?: Readonly<Partial<Record<number, number>>>;
  providerTimeoutMs?: number;
  stopFailure?: StartupFailure;
  onStop?: (options: { attempt: number; setStatus(status: RunStatus): void;
    reply(httpStatus?: number, reportedStatus?: RunStatus): Response }) => Response;
};

function providerFixture({ onCreate, createThrottles, providerTimeoutMs, stopFailure, onStop }: FixtureOptions) {
  const creates: Array<{ key: string; body: unknown }> = [];
  const reads: string[] = [];
  const stops: string[] = [];
  const controls: string[] = [];
  const connections: string[] = [];
  const commands: string[] = [];
  let status: RunStatus | undefined;
  let startupFailed = false;
  let platformCleanup = false;
  let closedConnections = 0;
  const reply = (httpStatus = 200, reportedStatus = status) => Response.json({ code: 'ok',
    data: { session_id: sessionId, status: reportedStatus, control_state: 'agent',
    human_action_status: 'none', ...(startupFailed ? { startup_state: 'failed' } : {}),
    ...(platformCleanup ? { cleanup_managed_by: 'platform' } : {}) } }, { status: httpStatus });
  function setStatus(next: RunStatus) {
    assert.ok(status && status !== 'released');
    status = next;
  }
  function reportStartupFailure(failure: StartupFailure) {
    assert.ok(status && status !== 'released');
    status = failure.status;
    startupFailed = true;
    platformCleanup = failure.platformCleanup === true;
  }
  const provider = new CapyBrowser({ apiKey: 'fixture-only', timeoutMs: providerTimeoutMs, fetchImpl: async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://capybrowser.app.baizhi.cloud');
    const method = init?.method ?? 'GET';
    if (method === 'POST' && url.pathname === sessions) {
      const key = new Headers(init?.headers).get('idempotency-key');
      assert.ok(key);
      const payload = init?.body;
      assert.ok(typeof payload === 'string');
      const body: unknown = JSON.parse(payload);
      const request = { key, body };
      creates.push(request);
      assert.deepEqual(request, creates[0], 'Retry must use the original create key and parameters.');
      const retryAfter = createThrottles?.[creates.length];
      if (retryAfter !== undefined) {
        return Response.json({ code: 'account_creation_rate_exceeded' }, { status: 429, headers: { 'retry-after': String(retryAfter) } });
      }
      if (!status) {
        if (onCreate) {
          assert.ok(init?.signal);
          status = await onCreate(init.signal);
          return reply();
        }
        status = 'ready';
        return Response.json({ code: 'fixture_create_reply_lost', request_id: 'req-fixture-first-create' }, { status: 503 });
      }
      return reply();
    }
    assert.ok(status, 'Fixture must receive a create request before operating the session.');
    if (method === 'GET' && url.pathname === sessionPath) {
      reads.push(url.pathname);
      return reply();
    }
    if (method === 'POST' && url.pathname === sessionPath + '/control') {
      assert.equal(status, 'ready');
      controls.push(url.pathname);
      return Response.json({ code: 'ok', data: { cdp_url: controlUrl } });
    }
    if (method === 'DELETE' && url.pathname === sessionPath) {
      assert.ok(status === 'ready' || status === 'starting');
      stops.push(url.pathname);
      if (onStop) return onStop({ attempt: stops.length, setStatus, reply });
      if (stopFailure) reportStartupFailure(stopFailure);
      else status = 'stopping';
      return reply();
    }
    assert.fail('Unexpected simulated provider operation: ' + method + ' ' + url.pathname);
  } });
  async function connect(url: string): Promise<BrowserConnection> {
    assert.equal(url, controlUrl);
    assert.equal(status, 'ready');
    connections.push(url);
    let closed = false;
    return {
      get closed() { return closed; },
      async close() {
        assert.equal(closed, false);
        closed = true;
        closedConnections++;
      },
      async execute(name) {
        assert.equal(closed, false);
        commands.push(name);
        assert.equal(name, 'tabs_list');
        return { ok: true, text: 'Fixture original browser', data: [{ tabId: 1, active: true, url: 'about:blank' }] };
      },
    };
  }
  return { provider, connect, creates, reads, stops, controls, connections, commands, get closedConnections() { return closedConnections; },
    get status() { return status; }, setStatus,
    reportStartupFailure,
    confirmRelease() {
      assert.ok(status === 'stopping' || status === 'ending_review_required' || status === 'failed' && startupFailed);
      status = 'released';
    },
  };
}

async function fixture(t: TestContext, { beforeCreate, ...providerOptions }: FixtureOptions = {}) {
  const schema = 'worker_browser_start_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const options = '-c search_path=' + schema;
  const pools = [new Pool({ connectionString, options, connectionTimeoutMillis: 3500 }),
    new Pool({ connectionString, options, connectionTimeoutMillis: 3500 })];
  const upstream = providerFixture(providerOptions);
  const contexts = pools.map((pool, index) => {
    const repo = new Repository(pool);
    const workerId = 'browser-start-fixture-worker-' + index;
    const browsers = createBrowsers(repo, upstream.provider, { providerLimit: 5, maxSeconds: 120, connect: upstream.connect, beforeCreate,
      activeActor: async job => job.orgId === owner.orgId && job.actorId === owner.actorId });
    return { repo, browsers, claim: () => repo.claimJob(workerId, 30, 2) };
  });
  t.after(async () => {
    try {
      await Promise.all(contexts.map(context => context.browsers.disconnectAll()));
      await Promise.all(pools.map(pool => pool.end()));
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pools[0]);
  const [first, replacement] = contexts;
  const { task } = await first.repo.createTask(owner, {
    title: 'Browser start fixture', goal: 'Start and close one simulated browser', idempotencyKey: 'browser-start-fixture', mode: 'external',
  });
  const enqueueStart = () => first.repo.enqueue(owner, task.id, startSpec);
  const expireLease = () => pools[0].query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [task.id]);
  const makeDue = (jobId: string) => pools[0].query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [jobId]);
  const makeBrowserRetryDue = () => pools[0].query('UPDATE cloud_browser_runs SET create_retry_at=clock_timestamp() WHERE task_id=$1', [task.id]);
  const setLegacyCreateChecks = () => pools[0].query('UPDATE cloud_browser_runs SET create_checks=1 WHERE task_id=$1 AND NOT create_dispatched', [task.id]);
  const getLastDispatchTime = async () => {
    const { rows: [record] } = await pools[0].query<{ created_at: Date }>(`SELECT created_at FROM cloud_task_events
      WHERE task_id=$1 AND type='browser.create_dispatched' ORDER BY id DESC LIMIT 1`, [task.id]);
    return record?.created_at.toISOString();
  };
  return { first, replacement, upstream, task, enqueueStart, expireLease, makeDue, makeBrowserRetryDue, setLegacyCreateChecks, getLastDispatchTime,
    signal: new AbortController().signal };
}

test('explicit browser start recovers its original create receipt after lease loss and observes release of that session',
  { skip, timeout: 45_000 }, async t => {
    const { first, replacement, upstream, task, enqueueStart, expireLease, makeDue, signal } = await fixture(t);
    assert.equal(await first.repo.getBrowser(task.id), null);
    const queued = await enqueueStart();
    assert.equal((await enqueueStart()).id, queued.id);
    const claimed = await first.claim();
    assert.ok(claimed);
    assert.equal(claimed.id, queued.id);
    await assert.rejects(first.browsers.start(claimed, signal), RetryJob);
    const unconfirmed = await first.repo.getBrowser(task.id);
    assert.ok(unconfirmed);
    assert.equal(unconfirmed.createDispatched, true);
    assert.equal(unconfirmed.createChecks, 1);
    assert.equal(unconfirmed.createKey, upstream.creates[0]?.key);
    assert.equal(unconfirmed.sessionId, undefined);
    assert.equal(upstream.status, 'ready');
    assert.deepEqual(upstream.connections, []);
    assert.equal((await first.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);

    assert.equal(await replacement.claim(), null);
    await expireLease();
    const recovered = await replacement.claim();
    assert.ok(recovered?.recovered);
    assert.equal(recovered.id, claimed.id);
    assert.ok(recovered.fence > claimed.fence);
    await assert.rejects(first.browsers.start(claimed, signal), { code: 'lease_lost' });
    const started = await replacement.browsers.start(recovered, signal);
    assert.equal(started.ok, true);
    await replacement.repo.completeJob(recovered, started);
    assert.equal(upstream.creates.length, 2);
    assert.deepEqual(upstream.connections, [controlUrl]);
    assert.deepEqual(upstream.commands, [], 'An explicit start must not operate any tabs.');
    assert.equal((await replacement.repo.getBrowser(task.id))?.sessionId, sessionId);
    assert.equal((await replacement.repo.getTask(owner, task.id))?.browser?.status, 'ready');
    assert.equal((await enqueueStart()).status, 'done');

    const tabs = await first.repo.enqueue(owner, task.id, { kind: 'tool', requestId: 'list-original-tabs',
      payload: { name: 'tabs_list', args: {}, target: BROWSER_TARGET } });
    const pageJob = await replacement.claim();
    assert.ok(pageJob);
    assert.equal(pageJob.id, tabs.id);
    const pageResult = await replacement.browsers.execute(pageJob, 'tabs_list', {}, signal);
    assert.equal(pageResult.ok, true);
    await replacement.repo.completeJob(pageJob, pageResult);
    assert.deepEqual(upstream.commands, ['tabs_list']);
    assert.deepEqual(upstream.connections, [controlUrl]);

    const finish = await first.repo.enqueue(owner, task.id, { kind: 'close', requestId: 'close-original',
      payload: { status: 'done' } });
    const close = await replacement.claim();
    assert.ok(close);
    assert.equal(close.id, finish.id);
    const readCount = upstream.reads.length;
    await replacement.browsers.closeTask(close, signal);
    assert.deepEqual(upstream.reads.slice(readCount), [sessionPath]);
    assert.deepEqual(upstream.stops, [sessionPath]);
    assert.equal(upstream.closedConnections, 1);
    assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);
    assert.equal((await replacement.repo.getTask(owner, task.id))?.browser?.status, 'release_pending');
    assert.equal((await replacement.repo.getJob(owner, task.id, close.id))?.status, 'queued');

    upstream.confirmRelease();
    await makeDue(close.id);
    const review = await replacement.claim();
    assert.ok(review);
    assert.equal(review.id, close.id);
    await replacement.browsers.closeTask(review, signal);
    assert.deepEqual(upstream.reads.slice(readCount), [sessionPath, sessionPath]);
    assert.deepEqual(upstream.stops, [sessionPath]);
    const closed = await replacement.repo.getJob(owner, task.id, close.id);
    assert.equal(closed?.status, 'done');
    assert.deepEqual(closed?.result, { ok: true, cleanup: { status: 'released' } });
    const complete = await replacement.repo.getTask(owner, task.id);
    assert.equal(complete?.status, 'done');
    assert.equal(complete?.browser?.status, 'released');
    assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 0);
  });

async function startBeforeClose({ first, task, enqueueStart, signal }: Awaited<ReturnType<typeof fixture>>) {
  const queued = await enqueueStart(), start = await first.claim();
  assert.ok(start);
  assert.equal(start.id, queued.id);
  await first.repo.completeJob(start, await first.browsers.start(start, signal));
  const finish = await first.repo.enqueue(owner, task.id, { kind: 'close', requestId: 'close-original-receipt', payload: { status: 'cancelled' } });
  const close = await first.claim();
  assert.ok(close);
  assert.equal(close.id, finish.id);
  return close;
}

test('an original 202 stop receipt survives Worker replacement without proving release', { skip, timeout: 45_000 }, async t => {
  for (const bodyStatus of ['ready', 'released'] as const) await t.test(`202 with ${bodyStatus} body`, async sub => {
    const setup = await fixture(sub, { onCreate: async () => 'ready', onStop: ({ reply }) => reply(202, bodyStatus) });
    const { first, replacement, upstream, task, expireLease, makeDue, signal } = setup;
    const close = await startBeforeClose(setup);
    const readCount = upstream.reads.length;
    const assertWaiting = async (repo: Repository) => {
      const run = await repo.getBrowser(task.id);
      assert.equal(run?.sessionId, sessionId);
      assert.equal(run.status, 'release_pending');
      assert.equal(run.stopRequested, true);
      const waiting = await repo.getJob(owner, task.id, close.id);
      assert.equal(waiting?.status, 'queued');
      assert.equal(waiting.browserWait?.reason, 'release_confirmation');
      assert.equal(waiting.result, undefined);
      assert.equal((await repo.workspaceBrowserCapacity(owner.orgId)).used, 1);
    };
    await first.browsers.closeTask(close, signal);
    await assertWaiting(first.repo);
    assert.deepEqual(upstream.stops, [sessionPath]);

    await expireLease();
    await makeDue(close.id);
    const review = await replacement.claim();
    assert.ok(review);
    assert.equal(review.id, close.id);
    assert.ok(review.fence > close.fence);
    await assert.rejects(first.browsers.closeTask(close, signal), { code: 'lease_lost' });
    await replacement.browsers.closeTask(review, signal);
    await assertWaiting(replacement.repo);
    assert.deepEqual(upstream.stops, [sessionPath]);

    upstream.setStatus('released');
    await makeDue(close.id);
    const released = await replacement.claim();
    assert.ok(released);
    assert.equal(released.id, close.id);
    await replacement.browsers.closeTask(released, signal);
    assert.deepEqual(upstream.reads.slice(readCount), [sessionPath, sessionPath, sessionPath]);
    assert.deepEqual(upstream.stops, [sessionPath]);
    assert.equal(upstream.creates.length, 1);
    assert.equal((await replacement.repo.getBrowser(task.id))?.sessionId, sessionId);
    assert.equal((await replacement.repo.getJob(owner, task.id, close.id))?.status, 'done');
    assert.deepEqual((await replacement.repo.getJob(owner, task.id, close.id))?.result, { ok: true, cleanup: { status: 'released' } });
    assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 0);
  });
});

test('after a lost stop response the original read decides whether to repeat the idempotent request', { skip, timeout: 45_000 }, async t => {
  for (const observed of ['stopping', 'ending_review_required', 'ready'] as const) await t.test(observed, async sub => {
    const setup = await fixture(sub, { onCreate: async () => 'ready', onStop: ({ attempt, setStatus, reply }) => {
      if (attempt === 1) {
        setStatus(observed);
        throw new Error('Fixture lost the stop response');
      }
      setStatus('stopping');
      return reply();
    } });
    const { first, replacement, upstream, task, expireLease, makeDue, signal } = setup;
    const close = await startBeforeClose(setup);
    const readCount = upstream.reads.length;
    await first.browsers.closeTask(close, signal);
    assert.deepEqual(upstream.stops, [sessionPath]);
    assert.equal((await first.repo.getBrowser(task.id))?.stopRequested, false);
    assert.equal((await first.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);

    await expireLease();
    await makeDue(close.id);
    const retry = await replacement.claim();
    assert.ok(retry);
    assert.equal(retry.id, close.id);
    await replacement.browsers.closeTask(retry, signal);
    const expectedStops = observed === 'ready' ? [sessionPath, sessionPath] : [sessionPath];
    assert.deepEqual(upstream.stops, expectedStops);
    assert.equal((await replacement.repo.getBrowser(task.id))?.stopRequested, true);
    assert.equal((await replacement.repo.getJob(owner, task.id, close.id))?.browserWait?.reason, 'release_confirmation');
    assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);

    upstream.confirmRelease();
    await makeDue(close.id);
    const released = await replacement.claim();
    assert.ok(released);
    assert.equal(released.id, close.id);
    await replacement.browsers.closeTask(released, signal);
    assert.equal(upstream.creates.length, 1);
    assert.deepEqual(upstream.reads.slice(readCount), [sessionPath, sessionPath, sessionPath]);
    assert.deepEqual(upstream.stops, expectedStops);
    assert.deepEqual((await replacement.repo.getJob(owner, task.id, close.id))?.result, { ok: true, cleanup: { status: 'released' } });
    assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 0);
  });
});

for (const throttleRecheck of [false, true]) {
  test(`two definite create throttles leave one receipt check when that check ${throttleRecheck ? 'is throttled' : 'succeeds'}`,
    { skip, timeout: 45_000 }, async t => {
      const { first, replacement, upstream, task, enqueueStart, expireLease, makeDue, makeBrowserRetryDue, setLegacyCreateChecks, signal } = await fixture(t, {
        createThrottles: { 1: 3, 2: 7, ...(throttleRecheck ? { 4: 11 } : {}) },
      });
      const queued = await enqueueStart();
      let job = await first.claim();
      assert.ok(job);
      for (const seconds of [3, 7]) {
        const error: unknown = await first.browsers.start(job, signal).then(() => assert.fail('the first dispatch was throttled'), (reason: unknown) => reason);
        assert.ok(error instanceof RetryJob);
        assert.equal(error.seconds, seconds);
        assert.equal(error.browserWaitReason, 'provider_throttled');
        assert.equal(error.rejectedBrowserCreateKey, upstream.creates[0]?.key);
        assert.equal((await first.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);
        await first.repo.deferJob(job, seconds, error.browserWaitReason, error.rejectedBrowserCreateKey);
        const waiting = await first.repo.getBrowser(task.id);
        assert.equal(waiting?.status, 'starting');
        assert.equal(waiting.reacquireCapacity, true);
        assert.equal(waiting.createDispatched, false);
        assert.equal(waiting.createChecks, 0);
        assert.equal(waiting.createKey, upstream.creates[0]?.key);
        assert.equal(upstream.status, undefined, 'A definite throttle does not create a provider session.');
        assert.equal((await first.repo.workspaceBrowserCapacity(owner.orgId)).used, 0);
        assert.equal((await first.repo.getJob(owner, task.id, job.id))?.browserWait?.reason, 'provider_throttled');
        await makeBrowserRetryDue();
        await makeDue(job.id);
        const next = await first.claim();
        assert.ok(next);
        assert.equal(next.id, queued.id);
        assert.ok(next.fence > job.fence);
        job = next;
      }

      // Older workers could leave one check on a reservation with no dispatched create.
      assert.ok(await first.repo.reserveBrowser(job, 5, 120));
      await setLegacyCreateChecks();
      await assert.rejects(first.browsers.start(job, signal), error => error instanceof RetryJob && error.seconds === 2);
      assert.equal(upstream.status, 'ready');
      const pending = await first.repo.getBrowser(task.id);
      assert.equal(pending?.createDispatched, true);
      assert.equal(pending.createChecks, 1);
      assert.equal(pending.sessionId, undefined);
      assert.equal(upstream.creates.length, 3);
      await first.repo.deferJob(job, 2);
      await expireLease();
      await makeDue(job.id);
      const recheck = await replacement.claim();
      assert.ok(recheck);
      assert.equal(recheck.id, queued.id);
      assert.ok(recheck.fence > job.fence);

      if (throttleRecheck) {
        await assert.rejects(replacement.browsers.start(recheck, signal), { code: 'account_creation_rate_exceeded', httpStatus: 429 });
        const ambiguous = await replacement.repo.getBrowser(task.id);
        assert.equal(ambiguous?.createDispatched, true);
        assert.equal(ambiguous.createChecks, 2);
        assert.equal(ambiguous.createKey, pending.createKey);
        assert.equal(ambiguous.sessionId, undefined);
        assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);
        await assert.rejects(replacement.browsers.start(recheck, signal), { code: 'cloud_browser_create_unknown' });
        assert.equal(upstream.creates.length, 4);
        assert.deepEqual(upstream.connections, []);
        return;
      }

      const started = await replacement.browsers.start(recheck, signal);
      assert.equal(started.ok, true);
      await replacement.repo.completeJob(recheck, started);
      assert.equal((await replacement.repo.getBrowser(task.id))?.sessionId, sessionId);
      assert.equal(upstream.creates.length, 4);
      assert.deepEqual(upstream.connections, [controlUrl]);
      assert.deepEqual(upstream.commands, []);

      const stop = await replacement.repo.enqueue(owner, task.id, { kind: 'close', requestId: 'close-after-throttle', payload: { status: 'done' } });
      const close = await replacement.claim();
      assert.equal(close?.id, stop.id);
      await replacement.browsers.closeTask(close, signal);
      assert.deepEqual(upstream.stops, [sessionPath]);
      assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);
      upstream.confirmRelease();
      await makeDue(stop.id);
      const review = await replacement.claim();
      assert.equal(review?.id, stop.id);
      await replacement.browsers.closeTask(review, signal);
      assert.equal((await replacement.repo.getBrowser(task.id))?.status, 'released');
      assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 0);
    });
}

test('external cancellation takes priority over an unclaimed explicit browser start', { skip, timeout: 45_000 }, async t => {
  const { first, upstream, task, enqueueStart, signal } = await fixture(t);
  const start = await enqueueStart();
  const stop = await first.repo.enqueue(owner, task.id, { kind: 'close', requestId: 'cancel-before-start',
    payload: { status: 'cancelled' } });
  const job = await first.claim();
  assert.ok(job);
  assert.equal(job.id, stop.id);
  await first.browsers.closeTask(job, signal);
  assert.deepEqual((await first.repo.getJob(owner, task.id, stop.id))?.result, { ok: true, cleanup: { status: 'not_started' } });
  assert.equal((await first.repo.getJob(owner, task.id, start.id))?.status, 'failed');
  assert.equal((await first.repo.getTask(owner, task.id))?.status, 'cancelled');
  assert.equal(await first.repo.getBrowser(task.id), null);
  assert.equal(await first.claim(), null);
  assert.deepEqual(upstream.creates, []);
  assert.deepEqual(upstream.connections, []);
  assert.deepEqual(upstream.stops, []);
});

test('ending a task prevents a recovered explicit start from sending a second create', { skip, timeout: 45_000 }, async t => {
  let preparedAt: string | undefined;
  const { first, replacement, upstream, task, enqueueStart, expireLease, signal, getLastDispatchTime } = await fixture(t, {
    beforeCreate: async () => { preparedAt = await getLastDispatchTime(); },
  });
  const start = await enqueueStart();
  const claimed = await first.claim();
  assert.ok(claimed);
  assert.equal(claimed.id, start.id);
  await assert.rejects(first.browsers.start(claimed, signal), RetryJob);
  const { runs: [pending] } = await first.repo.listBrowserRuns({ ...owner, role: 'admin' }, { scope: 'review' });
  assert.ok(preparedAt);
  assert.equal(pending.review?.lastDispatchRecordedAt, preparedAt);
  assert.equal(pending.review?.maxSeconds, 120);
  assert.ok(pending.review?.lastUnconfirmedAt);
  assert.deepEqual(pending.review.providerRequest, {
    id: 'req-fixture-first-create', receivedAt: pending.review.lastUnconfirmedAt, httpStatus: 503,
  });
  const close = await first.repo.enqueue(owner, task.id, { kind: 'close', requestId: 'finish-before-recovery',
    payload: { status: 'done' } });
  await expireLease();
  const recovered = await replacement.claim();
  assert.ok(recovered?.recovered);
  assert.equal(recovered.id, start.id);
  await assert.rejects(replacement.browsers.start(recovered, signal), { code: 'task_closing' });
  await replacement.repo.completeJob(recovered, { ok: false, code: 'task_closing' }, { failed: true });
  const finish = await replacement.claim();
  assert.ok(finish);
  assert.equal(finish.id, close.id);
  await replacement.browsers.closeTask(finish, signal);
  assert.equal(upstream.creates.length, 1);
  assert.deepEqual(upstream.connections, []);
  assert.deepEqual(upstream.stops, []);
  assert.equal((await replacement.repo.getBrowser(task.id))?.createChecks, 1);
  assert.equal((await replacement.repo.getTask(owner, task.id))?.browser?.status, 'release_pending');
  assert.equal((await replacement.repo.getJob(owner, task.id, close.id))?.status, 'queued');
  assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);
});

test('a late create receipt after lease loss identifies the original session for the waiting close', { skip, timeout: 45_000 }, async t => {
  const sent = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<'ready'>();
  const { first, replacement, upstream, task, enqueueStart, expireLease, makeDue, signal } = await fixture(t, {
    onCreate: async () => { sent.resolve(); return reply.promise; },
  });
  const start = await enqueueStart();
  const original = await first.claim();
  assert.ok(original);
  assert.equal(original.id, start.id);
  const starting = first.browsers.start(original, signal);
  try {
    await Promise.race([sent.promise, starting.then(() => assert.fail('Start settled before the provider returned its receipt.'))]);
    const reserved = await first.repo.getBrowser(task.id);
    assert.ok(reserved);
    assert.equal(upstream.creates.length, 1);
    assert.equal(reserved.createKey, upstream.creates[0].key);
    assert.equal(reserved.createDispatched, true);
    assert.equal(reserved.sessionId, undefined);
    const stop = await first.repo.enqueue(owner, task.id, { kind: 'close', requestId: 'stop-before-late-create-receipt',
      payload: { status: 'cancelled' } });

    await expireLease();
    const recovered = await replacement.claim();
    assert.ok(recovered?.recovered);
    assert.equal(recovered.id, original.id);
    assert.ok(recovered.fence > original.fence);
    await assert.rejects(replacement.browsers.start(recovered, signal), { code: 'task_cancelled' });
    await replacement.repo.completeJob(recovered, { ok: false, code: 'task_cancelled' }, { failed: true });

    const close = await replacement.claim();
    assert.ok(close);
    assert.equal(close.id, stop.id);
    await replacement.browsers.closeTask(close, signal);
    const waiting = await replacement.repo.getJob(owner, task.id, stop.id);
    assert.equal(waiting?.status, 'queued');
    assert.deepEqual(waiting.browserWait, { reason: 'release_confirmation', awaitingCreateReceipt: true });
    assert.deepEqual((await replacement.repo.getTask(owner, task.id))?.browserWait, waiting.browserWait);
    const pending = await replacement.repo.getBrowser(task.id);
    assert.equal(pending?.status, 'release_pending');
    assert.equal(pending.sessionId, undefined);
    assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);
    assert.deepEqual(upstream.reads, []);
    assert.deepEqual(upstream.stops, []);
    await first.repo.rememberBrowserCreateReceipt(original, randomUUID(), sessionId);
    assert.equal((await replacement.repo.getBrowser(task.id))?.sessionId, undefined);
    assert.equal(await replacement.claim(), null);

    reply.resolve('ready');
    await assert.rejects(starting, { code: 'lease_lost' });
    const originalReceipt = await replacement.repo.getBrowser(task.id);
    assert.equal(originalReceipt?.sessionId, sessionId);
    assert.equal(originalReceipt.createKey, reserved.createKey);
    assert.equal(originalReceipt.createChecks, 1);
    assert.equal(originalReceipt.status, 'release_pending');
    await first.repo.rememberBrowserCreateReceipt(original, reserved.createKey, sessionId);
    const recoveredEvents = (await replacement.repo.listEvents(owner, task.id)).filter(event => event.type === 'browser.create_receipt_recovered');
    assert.deepEqual(recoveredEvents.map(event => event.data), [{ jobId: original.id }]);
    const awakened = await replacement.repo.getJob(owner, task.id, stop.id);
    assert.equal(awakened?.status, 'queued');
    assert.equal(awakened.browserWait?.reason, 'release_confirmation');
    assert.equal(awakened.browserWait.awaitingCreateReceipt, undefined);
    assert.ok(awakened.browserWait.retryAt && Date.parse(awakened.browserWait.retryAt) <= Date.now());
    assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);
    assert.deepEqual(upstream.reads, []);
    assert.deepEqual(upstream.stops, []);

    const retry = await replacement.claim();
    assert.ok(retry);
    assert.equal(retry.id, stop.id);
    assert.equal(retry.requestId, stop.requestId);
    assert.ok(retry.fence > close.fence);
    await replacement.browsers.closeTask(retry, signal);
    assert.deepEqual(upstream.reads, [sessionPath]);
    assert.deepEqual(upstream.stops, [sessionPath]);
    assert.equal((await replacement.repo.getBrowser(task.id))?.status, 'release_pending');
    assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);

    upstream.confirmRelease();
    await makeDue(stop.id);
    const review = await replacement.claim();
    assert.ok(review);
    assert.equal(review.id, stop.id);
    await replacement.browsers.closeTask(review, signal);
    const released = await replacement.repo.getBrowser(task.id);
    assert.equal(released?.sessionId, sessionId);
    assert.equal(released.status, 'released');
    const closed = await replacement.repo.getJob(owner, task.id, stop.id);
    assert.equal(closed?.status, 'done');
    assert.deepEqual(closed.result, { ok: true, cleanup: { status: 'released' } });
    assert.equal((await replacement.repo.getTask(owner, task.id))?.status, 'cancelled');
    assert.equal((await replacement.repo.workspaceBrowserCapacity(owner.orgId)).used, 0);
    assert.equal(upstream.creates.length, 1);
    assert.deepEqual(upstream.reads, [sessionPath, sessionPath]);
    assert.deepEqual(upstream.stops, [sessionPath]);
    assert.deepEqual(upstream.controls, []);
    assert.deepEqual(upstream.connections, []);
    assert.deepEqual(upstream.commands, []);
  } finally {
    reply.resolve('ready');
    await starting.catch(() => {});
  }
});

for (const initialStatus of ['starting', 'ready'] as const) {
  test('cancelling after dispatch preserves the original ' + initialStatus + ' create receipt for release',
    { skip, timeout: 45_000 }, async t => {
      const sent = Promise.withResolvers<AbortSignal>();
      const reply = Promise.withResolvers<typeof initialStatus>();
      const { first, replacement, upstream, task, enqueueStart, makeDue, signal } = await fixture(t, {
        onCreate: async providerSignal => {
          sent.resolve(providerSignal);
          const aborted = Promise.withResolvers<never>();
          const reject = () => aborted.reject(providerSignal.reason);
          providerSignal.addEventListener('abort', reject, { once: true });
          try { return await Promise.race([reply.promise, aborted.promise]); }
          finally { providerSignal.removeEventListener('abort', reject); }
        },
      });
      const queued = await enqueueStart();
      const job = await first.claim();
      assert.ok(job);
      assert.equal(job.id, queued.id);
      const controller = new AbortController();
      const cancelled = new AppError('task_cancelled', 'Fixture task stopped', 409);
      const starting = first.browsers.start(job, controller.signal);
      try {
        const providerSignal = await Promise.race([sent.promise,
          starting.then(() => assert.fail('Browser start completed before the provider fixture replied.'))]);
        assert.equal(upstream.creates.length, 1);
        assert.equal((await first.repo.getBrowser(task.id))?.sessionId, undefined);
        const stop = await first.repo.enqueue(owner, task.id, { kind: 'close', requestId: 'stop-after-dispatch',
          payload: { status: 'cancelled' } });
        assert.equal(await first.repo.cancellationRequested(job), true);
        controller.abort(cancelled);
        assert.equal(providerSignal.aborted, false);
        assert.deepEqual(upstream.controls, []);
        assert.deepEqual(upstream.connections, []);
        assert.equal(await first.claim(), null);
        assert.equal(await replacement.claim(), null);
        assert.equal((await first.repo.getJob(owner, task.id, stop.id))?.status, 'queued');

        reply.resolve(initialStatus);
        await assert.rejects(starting, { code: 'task_cancelled' });
        assert.equal((await first.repo.getBrowser(task.id))?.sessionId, sessionId);
        assert.equal((await first.repo.getBrowser(task.id))?.status, initialStatus);
        assert.equal((await first.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);
        assert.deepEqual(upstream.controls, []);
        assert.deepEqual(upstream.connections, []);
        assert.deepEqual(upstream.commands, []);

        await first.repo.completeJob(job, { ok: false, code: cancelled.code }, { failed: true });
        const close = await first.claim();
        assert.ok(close);
        assert.equal(close.id, stop.id);
        await first.browsers.closeTask(close, signal);
        assert.deepEqual(upstream.stops, [sessionPath]);
        assert.equal((await first.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);
        upstream.confirmRelease();
        await makeDue(close.id);
        const review = await first.claim();
        assert.ok(review);
        assert.equal(review.id, close.id);
        await first.browsers.closeTask(review, signal);
        assert.deepEqual(upstream.stops, [sessionPath]);
        assert.equal(upstream.creates.length, 1);
        const browser = await first.repo.getBrowser(task.id);
        assert.equal(browser?.sessionId, sessionId);
        assert.equal(browser?.status, 'released');
        assert.equal((await first.repo.getTask(owner, task.id))?.status, 'cancelled');
        assert.deepEqual((await first.repo.getJob(owner, task.id, stop.id))?.result, { ok: true, cleanup: { status: 'released' } });
        assert.equal((await first.repo.workspaceBrowserCapacity(owner.orgId)).used, 0);
      } finally {
        reply.resolve(initialStatus);
        await starting.catch(() => {});
      }
    });
}

test('cancelling before provider dispatch rolls back the create marker and closes without a cloud session',
  { skip, timeout: 45_000 }, async t => {
    const marked = Promise.withResolvers<void>();
    const continueDispatch = Promise.withResolvers<void>();
    const { first, upstream, task, enqueueStart, signal } = await fixture(t, {
      beforeCreate: async () => {
        marked.resolve();
        await continueDispatch.promise;
      },
    });
    const queued = await enqueueStart();
    const job = await first.claim();
    assert.ok(job);
    assert.equal(job.id, queued.id);
    const controller = new AbortController();
    const cancelled = new AppError('task_cancelled', 'Fixture task stopped', 409);
    const starting = first.browsers.start(job, controller.signal);
    try {
      await Promise.race([marked.promise, starting.then(() => assert.fail('Browser start completed before the dispatch barrier.'))]);
      assert.equal((await first.repo.getBrowser(task.id))?.createDispatched, true);
      assert.equal(upstream.creates.length, 0);
      const stop = await first.repo.enqueue(owner, task.id, { kind: 'close', requestId: 'stop-before-provider',
        payload: { status: 'cancelled' } });
      controller.abort(cancelled);
      continueDispatch.resolve();
      await assert.rejects(starting, { code: 'task_cancelled' });
      assert.equal((await first.repo.getBrowser(task.id))?.createDispatched, false);
      assert.equal((await first.repo.getBrowser(task.id))?.sessionId, undefined);
      assert.deepEqual(upstream.creates, []);
      assert.deepEqual(upstream.controls, []);
      assert.deepEqual(upstream.connections, []);

      await first.repo.completeJob(job, { ok: false, code: cancelled.code }, { failed: true });
      const close = await first.claim();
      assert.ok(close);
      assert.equal(close.id, stop.id);
      await first.browsers.closeTask(close, signal);
      assert.deepEqual((await first.repo.getJob(owner, task.id, stop.id))?.result, { ok: true, cleanup: { status: 'not_started' } });
      assert.equal((await first.repo.getTask(owner, task.id))?.status, 'cancelled');
      assert.equal((await first.repo.workspaceBrowserCapacity(owner.orgId)).used, 0);
      assert.deepEqual(upstream.stops, []);
    } finally {
      continueDispatch.resolve();
      await starting.catch(() => {});
    }
  });

test('a dispatched create remains subject to the provider deadline after task cancellation', { skip, timeout: 45_000 }, async t => {
  const sent = Promise.withResolvers<AbortSignal>();
  const { first, upstream, task, enqueueStart } = await fixture(t, {
    providerTimeoutMs: 1000,
    onCreate: providerSignal => new Promise((_, reject) => {
      const pending = AbortSignal.any([providerSignal, t.signal]);
      const abort = () => reject(pending.reason);
      if (pending.aborted) abort();
      else pending.addEventListener('abort', abort, { once: true });
      sent.resolve(providerSignal);
    }),
  });
  const queued = await enqueueStart();
  const job = await first.claim();
  assert.ok(job);
  assert.equal(job.id, queued.id);
  const controller = new AbortController();
  const starting = first.browsers.start(job, controller.signal);
  const failure = assert.rejects(starting);
  const providerSignal = await Promise.race([sent.promise,
    starting.then(() => assert.fail('Browser start completed without an in-flight provider operation.'))]);
  await first.repo.enqueue(owner, task.id, { kind: 'close', requestId: 'stop-before-provider-timeout', payload: { status: 'cancelled' } });
  controller.abort(new AppError('task_cancelled', 'Fixture task stopped', 409));
  assert.equal(providerSignal.aborted, false);
  await failure;
  assert.equal(providerSignal.aborted, true);
  assert.equal(providerSignal.reason?.name, 'TimeoutError');
  assert.deepEqual(upstream.connections, []);
  assert.equal((await first.repo.getBrowser(task.id))?.createDispatched, true);
});

const startupFailures = [
  { name: 'ending review', failure: { status: 'ending_review_required' }, pending: true },
  { name: 'platform cleanup', failure: { status: 'failed', platformCleanup: true }, pending: true },
  { name: 'confirmed startup failure', failure: { status: 'failed' }, pending: false },
] as const;

for (const method of ['GET', 'DELETE'] as const) {
  for (const { name, failure, pending } of startupFailures) {
    test(`cancelling a starting browser handles ${name} from the original session ${method}`, { skip, timeout: 45_000 }, async t => {
      const { first, upstream, task, enqueueStart, makeDue, signal } = await fixture(t, {
        onCreate: async () => 'starting',
        ...(method === 'DELETE' ? { stopFailure: failure } : {}),
      });
      const start = await enqueueStart();
      const job = await first.claim();
      assert.ok(job);
      assert.equal(job.id, start.id);
      await assert.rejects(first.browsers.start(job, signal), (error: unknown) =>
        error instanceof RetryJob && error.browserWaitReason === 'session_starting');
      await first.repo.deferJob(job, 2, 'session_starting');
      assert.equal((await first.repo.getBrowser(task.id))?.sessionId, sessionId);
      assert.equal((await first.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);

      const cancel = await first.repo.enqueue(owner, task.id, { kind: 'close', requestId: 'cancel-startup-failure',
        payload: { status: 'cancelled' } });
      if (method === 'GET') upstream.reportStartupFailure(failure);
      const close = async () => {
        const claimed = await first.claim();
        assert.ok(claimed);
        assert.equal(claimed.id, cancel.id);
        await first.browsers.closeTask(claimed, signal);
      };
      await close();
      const expectedStops = method === 'DELETE' ? [sessionPath] : [];
      assert.deepEqual(upstream.stops, expectedStops);
      assert.deepEqual(upstream.reads, [sessionPath]);

      if (pending) {
        const expectPending = async () => {
          const run = await first.repo.getBrowser(task.id);
          assert.equal(run?.sessionId, sessionId);
          assert.equal(run?.status, 'release_pending');
          assert.equal((await first.repo.getTask(owner, task.id))?.status, 'running');
          const queuedClose = await first.repo.getJob(owner, task.id, cancel.id);
          assert.equal(queuedClose?.status, 'queued');
          assert.equal(queuedClose?.result, undefined);
          assert.equal((await first.repo.workspaceBrowserCapacity(owner.orgId)).used, 1);
        };
        await expectPending();
        if ('platformCleanup' in failure) upstream.reportStartupFailure({ status: 'failed' });
        await makeDue(cancel.id);
        await close();
        await expectPending();
        assert.deepEqual(upstream.stops, expectedStops);
        upstream.confirmRelease();
        await makeDue(cancel.id);
        await close();
        assert.deepEqual(upstream.reads, [sessionPath, sessionPath, sessionPath]);
      }

      assert.deepEqual(upstream.stops, expectedStops);
      assert.equal(upstream.creates.length, 1);
      assert.deepEqual(upstream.controls, []);
      assert.deepEqual(upstream.connections, []);
      assert.deepEqual(upstream.commands, []);
      const browser = await first.repo.getBrowser(task.id);
      assert.equal(browser?.sessionId, sessionId);
      assert.equal(browser?.status, pending ? 'released' : 'failed');
      assert.equal((await first.repo.getTask(owner, task.id))?.status, 'cancelled');
      assert.equal((await first.repo.getJob(owner, task.id, start.id))?.status, 'failed');
      const finished = await first.repo.getJob(owner, task.id, cancel.id);
      assert.equal(finished?.status, 'done');
      assert.deepEqual(finished?.result, { ok: true, cleanup: { status: pending ? 'released' : 'not_started' } });
      assert.equal((await first.repo.workspaceBrowserCapacity(owner.orgId)).used, 0);
    });
  }
}
