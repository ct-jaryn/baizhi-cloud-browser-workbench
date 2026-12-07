import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser } from '../../packages/browser/index.ts';
import type { BrowserConnection } from '../../packages/browser/index.ts';
import type { BrowserWait, ClaimedJob, Principal } from '../../packages/contracts/index.ts';
import { MIAOXIANG_BATCH_OPEN_REQUEST_ID, MIAOXIANG_GENERATE_TOOL, MIAOXIANG_STATUS_TOOL, MIAOXIANG_STUDIO_URL } from '../../packages/contracts/miaoxiang.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { createBrowsers, RetryJob } from './browser.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'workspace-capacity', actorId: 'admin', role: 'admin' };
const sessions = '/openapi/v1/browser/sessions';

function providerFixture({ slowSecond = true } = {}) {
  const data = new Map<string, { status: 'starting' | 'ready' | 'released'; human: boolean }>();
  const keys: string[] = [], reads: string[] = [], stops: string[] = [];
  let throttledKey: string | undefined;
  let throttleNextCreate = false;
  const provider = new CapyBrowser({ apiKey: 'local-fixture-only', fetchImpl: async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    assert.equal(url.origin, 'https://capybrowser.app.baizhi.cloud');
    const reply = (id: string) => {
      const run = data.get(id);
      assert.ok(run);
      return Response.json({ code: 'ok', data: { session_id: id, status: run.status,
        control_state: run.human ? 'human' : 'agent', human_action_status: run.human ? 'in_progress' : 'none' } });
    };
    if (method === 'POST' && url.pathname === sessions) {
      const key = new Headers(init?.headers).get('idempotency-key');
      assert.ok(key && !keys.includes(key), 'a deferred job must not create a second provider session');
      if (throttleNextCreate) {
        throttleNextCreate = false;
        throttledKey = key;
        return Response.json({ code: 'account_creation_rate_exceeded', retry_after_seconds: 7 }, { status: 429 });
      }
      keys.push(key);
      const id = 'fixture-session-' + keys.length;
      data.set(id, { status: slowSecond && keys.length === 2 ? 'starting' : 'ready', human: false });
      return reply(id);
    }
    const id = url.pathname.slice(sessions.length + 1).split('/')[0];
    const run = data.get(id);
    assert.ok(run);
    if (method === 'GET' && url.pathname === sessions + '/' + id) {
      reads.push(id);
      return reply(id);
    }
    if (method === 'POST' && url.pathname === sessions + '/' + id + '/control') {
      return Response.json({ code: 'ok', data: { cdp_url: 'wss://fixture.baizhi.cloud/' + id } });
    }
    if (method === 'DELETE' && url.pathname === sessions + '/' + id) {
      assert.equal(run.human, false);
      stops.push(id);
      run.status = 'released';
      return reply(id);
    }
    assert.fail('Unexpected request in the offline provider fixture');
  } });
  async function connect(url: string): Promise<BrowserConnection> {
    const id = new URL(url).pathname.slice(1);
    assert.equal(data.get(id)?.status, 'ready');
    let closed = false;
    return {
      get closed() { return closed; },
      async close() { closed = true; },
      async execute(name, args) {
        assert.equal(closed, false);
        if (name === 'tabs_create') return { ok: true, text: 'Fixture original session', data: { tabId: 1, url: args.url } };
        assert.equal(name, 'tabs_list');
        return { ok: true, text: 'Fixture original session', data: [{ tabId: 1, active: true, url: 'about:blank' }] };
      },
    };
  }
  return { provider, connect, keys, reads, stops, data, get throttledKey() { return throttledKey; },
    throttleOnce() { throttleNextCreate = true; } };
}

test('running Workers retry the original job after quota increase and confirmed releases', { skip }, async t => {
  const schema = 'worker_capacity_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const options = '-c search_path=' + schema;
  const pools = [new Pool({ connectionString, options, max: 2 }), new Pool({ connectionString, options, max: 2 })];
  const [a, b] = pools.map(pool => new Repository(pool));
  const source = providerFixture();
  const makeWorker = (repo: Repository) => createBrowsers(repo, source.provider, {
    providerLimit: 5, maxSeconds: 120, activeActor: async () => true, connect: source.connect,
  });
  const workerA = makeWorker(a), workerB = makeWorker(b);
  t.after(async () => {
    try {
      await Promise.all([workerA.disconnectAll(), workerB.disconnectAll()]);
      await Promise.all(pools.map(pool => pool.end()));
      await control.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await migrate(pools[0]);
  const signal = new AbortController().signal;
  await a.setWorkspaceBrowserLimit(owner, 0, 1);

  const list = (name: string) => ({ kind: 'tool' as const, requestId: name, payload: { name: 'tabs_list', args: {} } });
  const enqueue = async (label: string) => {
    const { task } = await a.createTask(owner, { title: label, goal: 'fixture', idempotencyKey: label, mode: 'external' });
    return a.enqueue(owner, task.id, list(label));
  };
  const claim = async (repo: Repository, workerId: string, id: string) => {
    const job = await repo.claimJob(workerId, 40, 4);
    assert.equal(job?.id, id);
    assert.ok(job);
    return job;
  };
  const read = (worker: typeof workerA, job: ClaimedJob) => worker.execute(job, 'tabs_list', {}, signal);
  const defer = async (repo: Repository, worker: typeof workerA, job: ClaimedJob, expected: number, reason: BrowserWait['reason']) => {
    await assert.rejects(read(worker, job), error => {
      assert.ok(error instanceof RetryJob);
      assert.equal(error.seconds, expected);
      assert.equal(error.browserWaitReason, reason);
      return true;
    });
    await repo.deferJob(job, expected, reason);
    const queued = await repo.getJob(owner, job.taskId, job.id);
    assert.equal(queued?.status, 'queued');
    assert.equal(queued?.browserWait?.reason, reason);
    assert.deepEqual((await repo.getTask(owner, job.taskId))?.browserWait, queued.browserWait);
    const schedule = await pools[0].query<{ deferred: boolean }>(`SELECT available_at>clock_timestamp() AND
      available_at<=clock_timestamp()+make_interval(secs=>$2::double precision) AS deferred FROM cloud_jobs WHERE id=$1`, [job.id, expected]);
    assert.equal(schedule.rows[0].deferred, true);
  };
  const due = async (id: string) => {
    await pools[0].query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [id]);
  };

  const original = await enqueue('original');
  const first = await claim(a, 'worker-a', original.id);
  await a.completeJob(first, await read(workerA, first));
  assert.equal(source.keys.length, 1);
  assert.equal((await a.getBrowser(first.taskId))?.createKey, source.keys[0]);
  const older = await enqueue('older waiting');
  const newer = await enqueue('newer waiting');
  const olderAttempt = await claim(b, 'worker-b', older.id);
  await defer(b, workerB, olderAttempt, 3, 'browser_capacity');
  const newerAttempt = await claim(b, 'worker-b', newer.id);
  await defer(b, workerB, newerAttempt, 3, 'browser_capacity');
  assert.equal(await b.claimJob('worker-b', 40, 4), null);
  assert.equal(source.keys.length, 1);
  assert.equal(await b.getBrowser(older.taskId), null);
  assert.equal(await b.getBrowser(newer.taskId), null);

  await a.setWorkspaceBrowserLimit(owner, 1, 2);
  await due(older.id);
  await due(newer.id);
  const admitted = await claim(b, 'worker-b', older.id);
  assert.ok(admitted.fence > olderAttempt.fence);
  assert.equal(admitted.requestId, olderAttempt.requestId);
  source.throttleOnce();
  await defer(b, workerB, admitted, 7, 'provider_throttled');
  assert.equal(source.keys.length, 1);
  const deniedReservation = await b.getBrowser(admitted.taskId);
  assert.equal(deniedReservation?.createKey, source.throttledKey);
  assert.equal(deniedReservation?.sessionId, undefined);
  await due(older.id);
  await defer(b, workerB, await claim(b, 'worker-b', older.id), 2, 'session_starting');
  const originalReservation = await b.getBrowser(admitted.taskId);
  assert.equal(originalReservation?.createKey, source.keys[1]);
  assert.equal(originalReservation?.createKey, source.throttledKey);
  assert.equal(originalReservation?.status, 'starting');
  assert.equal((await a.workspaceBrowserCapacity(owner.orgId)).used, 2);

  await a.setWorkspaceBrowserLimit(owner, 2, 1);
  const originalRun = source.data.get('fixture-session-1')!;
  originalRun.human = true;
  await workerA.disconnect(first.taskId);
  const existing = await a.enqueue(owner, first.taskId, list('check human control'));
  // The older existing browser is still available to its owner even while new claims are denied.
  await due(older.id);
  const admittedRetry = await claim(b, 'worker-b', older.id);
  source.data.get('fixture-session-2')!.status = 'ready';
  await b.completeJob(admittedRetry, await read(workerB, admittedRetry));
  assert.equal((await b.getBrowser(admittedRetry.taskId))?.createKey, originalReservation?.createKey);
  const blocked = await claim(b, 'worker-b', newer.id);
  await defer(b, workerB, blocked, 3, 'browser_capacity');
  const existingJob = await claim(a, 'worker-a', existing.id);
  await assert.rejects(read(workerA, existingJob), { code: 'cloud_browser_handoff' });
  await a.completeJob(existingJob, { ok: false }, { failed: true });
  assert.equal(source.keys.length, 2);
  assert.equal((await a.workspaceBrowserCapacity(owner.orgId)).used, 2);

  const pendingTool = await a.enqueue(owner, first.taskId, list('older command on original task'));
  const closeOriginal = await a.enqueue(owner, first.taskId, { kind: 'close', requestId: 'close-original', payload: { status: 'cancelled' } });
  const close = await claim(a, 'worker-a', closeOriginal.id);
  await workerA.closeTask(close, signal);
  assert.equal((await a.getBrowser(first.taskId))?.status, 'release_pending');
  const queuedClose = await a.getJob(owner, first.taskId, closeOriginal.id);
  assert.equal(queuedClose?.status, 'queued');
  assert.equal(queuedClose.browserWait?.reason, 'release_confirmation');
  assert.deepEqual((await a.getTask(owner, first.taskId))?.browserWait, queuedClose.browserWait);
  assert.equal((await a.workspaceBrowserCapacity(owner.orgId)).used, 2);
  assert.deepEqual(source.stops, []);
  originalRun.human = false;
  await due(closeOriginal.id);
  await workerA.closeTask(await claim(a, 'worker-a', closeOriginal.id), signal);
  assert.equal((await a.getJob(owner, first.taskId, closeOriginal.id))?.browserWait, undefined);
  assert.equal((await a.getTask(owner, first.taskId))?.browserWait, undefined);
  assert.equal((await a.getJob(owner, first.taskId, pendingTool.id))?.status, 'failed');
  assert.equal((await a.workspaceBrowserCapacity(owner.orgId)).used, 1);
  await due(newer.id);
  await defer(b, workerB, await claim(b, 'worker-b', newer.id), 3, 'browser_capacity');
  assert.equal(source.keys.length, 2, 'a release that leaves usage at the limit grants no new slot');

  const closeOlder = await b.enqueue(owner, older.taskId, { kind: 'close', requestId: 'close-older', payload: { status: 'done' } });
  await workerB.closeTask(await claim(b, 'worker-b', closeOlder.id), signal);
  await due(newer.id);
  const final = await claim(b, 'worker-b', newer.id);
  assert.equal(final.requestId, newerAttempt.requestId);
  assert.ok(final.fence > newerAttempt.fence);
  const result = await read(workerB, final);
  assert.equal(result.ok, true);
  await b.completeJob(final, result);
  assert.equal((await b.getBrowser(final.taskId))?.createKey, source.keys[2]);
  assert.equal(source.keys.length, 3);
  assert.deepEqual(source.stops, ['fixture-session-1', 'fixture-session-2']);
});

test('a deferred close frees the Worker connection while keeping the original cloud slot', { skip }, async t => {
  const schema = 'worker_close_affinity_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const options = '-c search_path=' + schema;
  const pools = [new Pool({ connectionString, options }), new Pool({ connectionString, options })];
  const [a, b] = pools.map(pool => new Repository(pool));
  const source = providerFixture({ slowSecond: false });
  const connections = new Map<string, BrowserConnection>();
  const makeWorker = (repo: Repository) => createBrowsers(repo, source.provider, {
    providerLimit: 2, maxSeconds: 120, activeActor: async () => true,
    connect: async url => {
      const connection = await source.connect(url);
      connections.set(new URL(url).pathname.slice(1), connection);
      return connection;
    },
  });
  const workerA = makeWorker(a), workerB = makeWorker(b);
  const signal = new AbortController().signal;
  t.after(async () => {
    try {
      await Promise.all([workerA.disconnectAll(), workerB.disconnectAll()]);
      await Promise.all(pools.map(pool => pool.end()));
      await control.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await migrate(pools[0]);
  await a.setWorkspaceBrowserLimit(owner, 0, 2);

  const open = async (key: string) => {
    const { task } = await a.createTask(owner, { title: key, goal: 'fixture', idempotencyKey: key, mode: 'external' });
    return a.enqueue(owner, task.id, { kind: 'tool', requestId: key, payload: { name: 'tabs_list', args: {} } });
  };
  const finish = (taskId: string) => a.enqueue(owner, taskId, { kind: 'close', requestId: 'finish', payload: { status: 'done' } });
  const openOnA = async (job: ClaimedJob) => a.completeJob(job, await workerA.execute(job, 'tabs_list', {}, signal));
  const checkClaim = (job: ClaimedJob | null, id: string) => {
    assert.equal(job?.id, id);
    assert.ok(job);
    return job;
  };
  const original = await open('original');
  await openOnA(checkClaim(await a.claimJob('worker-a', 40, 1), original.id));
  const originalId = 'fixture-session-1';
  assert.equal(connections.get(originalId)?.closed, false);
  assert.equal(await a.heartbeat('worker-a', 40, []), 1);

  const successor = await open('successor');
  assert.equal(await a.claimJob('worker-a', 40, 1), null);
  const closing = await finish(original.taskId);
  const close = checkClaim(await a.claimJob('worker-a', 40, 1), closing.id);
  const originalRun = source.data.get(originalId)!;
  originalRun.human = true;
  await workerA.closeTask(close, signal);

  assert.equal(connections.get(originalId)?.closed, true);
  const waiting = await a.getJob(owner, original.taskId, close.id);
  assert.equal(waiting?.status, 'queued');
  assert.equal(waiting.requestId, close.requestId);
  assert.equal(waiting.browserWait?.reason, 'release_confirmation');
  assert.deepEqual((await a.getTask(owner, original.taskId))?.browserWait, waiting.browserWait);
  const { rows: [timing] } = await pools[0].query<{ available_at: Date; future: boolean }>(`SELECT available_at,
    available_at>clock_timestamp() AS future FROM cloud_jobs WHERE id=$1`, [close.id]);
  assert.equal(timing.future, true);
  assert.equal(waiting.browserWait.retryAt, timing.available_at.toISOString());
  const pending = await a.getBrowser(original.taskId);
  assert.equal(pending?.sessionId, originalId);
  assert.equal(pending.status, 'release_pending');
  assert.equal((await a.workspaceBrowserCapacity(owner.orgId)).used, 1);
  assert.deepEqual(source.stops, []);

  const heartbeats = await a.heartbeat('worker-a', 40, []);
  await openOnA(checkClaim(await a.claimJob('worker-a', 40, 1), successor.id));
  assert.equal(heartbeats, 0);
  assert.equal(await a.heartbeat('worker-a', 40, []), 1);
  assert.equal(await b.claimJob('worker-b', 40, 1), null);
  const successorId = 'fixture-session-2';
  assert.equal(connections.get(successorId)?.closed, false);
  assert.equal((await a.workspaceBrowserCapacity(owner.orgId)).used, 2);

  await pools[0].query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [close.id]);
  const retry = checkClaim(await b.claimJob('worker-b', 40, 1), close.id);
  assert.equal(retry.requestId, close.requestId);
  assert.equal(retry.task.browser?.status, 'release_pending');
  assert.ok(retry.fence > close.fence);
  const readCount = source.reads.length;
  await assert.rejects(workerA.closeTask(close, signal), { code: 'lease_lost' });
  assert.equal(source.reads.length, readCount);
  assert.deepEqual(source.stops, []);

  originalRun.human = false;
  await workerB.closeTask(retry, signal);
  assert.deepEqual(source.reads.slice(readCount), [originalId]);
  assert.deepEqual(source.stops, [originalId]);
  const released = await b.getBrowser(original.taskId);
  assert.equal(released?.sessionId, originalId);
  assert.equal(released.status, 'released');
  const closed = await b.getJob(owner, original.taskId, close.id);
  assert.deepEqual(closed?.result, { ok: true, cleanup: { status: 'released' } });
  assert.equal(closed?.browserWait, undefined);
  assert.equal((await b.getTask(owner, original.taskId))?.browserWait, undefined);
  assert.equal((await b.workspaceBrowserCapacity(owner.orgId)).used, 1);
  const remaining = await a.getBrowser(successor.taskId);
  assert.equal(remaining?.sessionId, successorId);
  assert.equal(remaining.status, 'ready');
  assert.equal(connections.get(successorId)?.closed, false);
  assert.equal(source.keys.length, 2);

  const successorClose = await finish(successor.taskId);
  await workerA.closeTask(checkClaim(await a.claimJob('worker-a', 40, 1), successorClose.id), signal);
  assert.deepEqual(source.stops, [originalId, successorId]);
  assert.equal((await a.workspaceBrowserCapacity(owner.orgId)).used, 0);
});

test('worker queues a second Miaoxiang session before supplier dispatch and admits it after the original release', { skip }, async t => {
  const schema = 'worker_miaoxiang_site_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema });
  const repo = new Repository(pool);
  const source = providerFixture({ slowSecond: false });
  const connect = () => createBrowsers(repo, source.provider, {
    providerLimit: 100, maxSeconds: 120, activeActor: async () => true, connect: source.connect,
  });
  const firstWorker = connect(), secondWorker = connect();
  const signal = new AbortController().signal;
  t.after(async () => {
    try {
      await Promise.all([firstWorker.disconnectAll(), secondWorker.disconnectAll()]);
      await pool.end();
      await control.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await migrate(pool);

  const open = async (key: string, url: string) => {
    const { task } = await repo.createTask(owner, { title: key, goal: key, idempotencyKey: key, mode: 'external' });
    return repo.enqueue(owner, task.id, { kind: 'tool', requestId: key, payload: { name: 'tabs_create', args: { url } } });
  };
  const claim = async (worker: string, id: string) => {
    const job = await repo.claimJob(worker, 40, 4);
    assert.ok(job);
    assert.equal(job.id, id);
    return job;
  };
  const makeDue = (id: string) => pool.query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [id]);
  const exec = async (worker: typeof firstWorker, job: ClaimedJob, url: string) =>
    repo.completeJob(job, await worker.execute(job, 'tabs_create', { url }, signal));
  const close = (taskId: string) => repo.enqueue(owner, taskId, { kind: 'close', requestId: 'finish-task', payload: { status: 'done' } });

  const original = await open('original music', MIAOXIANG_STUDIO_URL);
  const first = await claim('first-worker', original.id);
  await exec(firstWorker, first, MIAOXIANG_STUDIO_URL);

  const waiting = await open('waiting music', MIAOXIANG_STUDIO_URL);
  const wait = async () => {
    const job = await claim('second-worker', waiting.id);
    await assert.rejects(secondWorker.execute(job, 'tabs_create', { url: MIAOXIANG_STUDIO_URL }, signal),
      { browserWaitReason: 'site_busy', seconds: 3 });
    await repo.deferJob(job, 3, 'site_busy');
    assert.equal((await repo.getTask(owner, waiting.taskId))?.browserWait?.reason, 'site_busy');
    assert.equal(await repo.getBrowser(waiting.taskId), null);
    return job;
  };
  const waitingFence = (await wait()).fence;
  assert.equal(source.keys.length, 1);
  assert.equal((await repo.capacity()).used, 1);

  const ordinaryUrl = 'https://example.com/';
  const ordinary = await open('independent browser', ordinaryUrl);
  await exec(secondWorker, await claim('second-worker', ordinary.id), ordinaryUrl);
  assert.equal(source.keys.length, 2);
  assert.equal((await repo.capacity()).used, 2);

  const reporting = await repo.enqueue(owner, original.taskId, { kind: 'tool', requestId: 'uncertain original result',
    payload: { name: 'tabs_list', args: {} } });
  await repo.completeJob(await claim('first-worker', reporting.id), { ok: false, code: 'miaoxiang_generation_unknown' },
    { failed: true, taskStatus: 'unknown' });
  const finish = await repo.claimJob('first-worker', 40, 4);
  assert.ok(finish);
  assert.equal(finish.taskId, original.taskId);
  assert.equal(finish.kind, 'close');
  const sessionId = 'fixture-session-1';
  const originalRun = source.data.get(sessionId)!;
  originalRun.human = true;
  const firstRead = source.reads.length;
  await firstWorker.closeTask(finish, signal);
  await migrate(pool);
  const expectReleaseWaiting = async () => {
    const pending = await repo.getTask(owner, original.taskId);
    assert.equal(pending?.status, 'unknown');
    assert.equal(pending.browser?.status, 'release_pending');
    const queued = await repo.getJob(owner, original.taskId, finish.id);
    assert.equal(queued?.status, 'queued');
    assert.equal(queued.requestId, finish.requestId);
    const waiting = queued.browserWait;
    assert.equal(waiting?.reason, 'release_confirmation');
    assert.deepEqual(pending.browserWait, waiting);
    const timing = await pool.query<{ available_at: Date; future: boolean }>(`SELECT available_at,
      available_at>clock_timestamp() AS future FROM cloud_jobs WHERE id=$1`, [finish.id]);
    assert.equal(timing.rows[0].future, true);
    assert.equal(waiting.retryAt, timing.rows[0].available_at.toISOString());
    assert.equal((await repo.getBrowser(original.taskId))?.sessionId, sessionId);
    assert.equal((await repo.capacity()).used, 2);
  };
  await expectReleaseWaiting();
  const pendingEvents = await repo.listEvents(owner, original.taskId);
  const deferred = pendingEvents.find(event => event.type === 'task.deferred' && event.data.reason === 'release_confirmation');
  assert.equal(deferred?.data.jobId, finish.id);
  assert.equal(deferred?.data.retryAt, (await repo.getJob(owner, original.taskId, finish.id))?.browserWait?.retryAt);
  const observerCursor = pendingEvents.at(-1)?.id;
  assert.ok(observerCursor);

  let fence = finish.fence;
  for (const status of ['starting', 'ready'] as const) {
    originalRun.status = status;
    await makeDue(finish.id);
    const retry = await claim('first-worker', finish.id);
    assert.ok(retry.fence > fence);
    fence = retry.fence;
    await firstWorker.closeTask(retry, signal);
    await expectReleaseWaiting();
  }
  const events = await repo.listEvents(owner, original.taskId, observerCursor);
  assert.equal(events.some(event => event.type === 'browser.updated' && ['starting', 'ready'].includes(String(event.data.status))), false);
  assert.deepEqual(source.reads.slice(firstRead), [sessionId, sessionId, sessionId]);
  await makeDue(waiting.id);
  await wait();
  assert.deepEqual(source.stops, []);

  originalRun.human = false;
  await makeDue(finish.id);
  await firstWorker.closeTask(await claim('first-worker', finish.id), signal);
  const released = await repo.getTask(owner, original.taskId);
  assert.equal(released?.status, 'unknown');
  assert.equal(released?.browser?.status, 'released');
  assert.equal(released.browserWait, undefined);
  assert.equal((await repo.getBrowser(original.taskId))?.sessionId, sessionId);
  const closed = await repo.getJob(owner, original.taskId, finish.id);
  assert.equal(closed?.status, 'done');
  assert.equal(closed.browserWait, undefined);
  assert.deepEqual(closed.result, { ok: true, cleanup: { status: 'released' } });
  assert.equal((await repo.capacity()).used, 1);
  await makeDue(waiting.id);
  const admitted = await claim('second-worker', waiting.id);
  assert.ok(admitted.fence > waitingFence);
  assert.equal(admitted.requestId, waiting.requestId);
  await exec(secondWorker, admitted, MIAOXIANG_STUDIO_URL);
  assert.equal(source.keys.length, 3);
  assert.equal((await repo.getJob(owner, waiting.taskId, waiting.id))?.browserWait, undefined);

  for (const id of [ordinary.taskId, waiting.taskId]) {
    const closure = await close(id);
    await secondWorker.closeTask(await claim('second-worker', closure.id), signal);
  }
  assert.deepEqual(source.stops, ['fixture-session-1', 'fixture-session-2', 'fixture-session-3']);
  assert.equal((await repo.capacity()).used, 0);
});

test('batch reconnect follows the original native page through renumbering and rejects a replacement', { skip }, async t => {
  const schema = 'worker_miaoxiang_batch_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema });
  const repo = new Repository(pool);
  const source = providerFixture({ slowSecond: false });
  const signal = new AbortController().signal;
  const lyrics = 'original lyrics', style = 'original style';
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  let originalTab = 1;
  let generated = 0;
  const worker = createBrowsers(repo, source.provider, {
    providerLimit: 100, maxSeconds: 120, activeActor: async () => true,
    connect: async url => {
      const original = await source.connect(url);
      return {
        get closed() { return original.closed; },
        close: () => original.close(),
        async nativeTargetId(tabId) { return tabId === originalTab ? 'original-native-target' : 'replacement-target'; },
        async execute(name, args) {
          if (name === 'tabs_list') return { ok: true, text: '', data: [1, 2].map(tabId => ({ tabId, url: MIAOXIANG_STUDIO_URL })) };
          if (name === MIAOXIANG_GENERATE_TOOL) {
            assert.equal(args.tabId, 2, 'execution uses the current number of the original page');
            generated++;
            return { ok: true, text: '', data: { generationId: 'group-a', lyricsSha256: digest(lyrics) } };
          }
          return original.execute(name, args);
        },
      };
    },
  });
  t.after(async () => {
    try {
      await worker.disconnectAll();
      await pool.end();
      await control.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await migrate(pool);
  const { task } = await repo.createTask(owner, { title: 'batch', goal: 'batch', idempotencyKey: 'batch', mode: 'external',
    miaoxiangBatch: [{ lyricsSha256: digest(lyrics), styleSha256: digest(style) }] });
  const tool = async (name: string, requestId: string, args: Record<string, unknown>) => {
    const queued = await repo.enqueue(owner, task.id, { kind: 'tool', requestId, payload: { name, args } });
    const job = await repo.claimJob('batch-worker', 40, 4);
    assert.equal(job?.id, queued.id);
    assert.ok(job);
    return job;
  };
  const openArgs = { url: MIAOXIANG_STUDIO_URL, reuse: false };
  const open = await tool('tabs_create', MIAOXIANG_BATCH_OPEN_REQUEST_ID, openArgs);
  await repo.completeJob(open, await worker.execute(open, 'tabs_create', openArgs, signal));

  await worker.disconnect(task.id);
  originalTab = 2;
  const args = { tabId: 1, songIndex: 1, lyrics, style };
  const generate = await tool(MIAOXIANG_GENERATE_TOOL, 'generate', args);
  await repo.completeJob(generate, await worker.execute(generate, MIAOXIANG_GENERATE_TOOL, args, signal));
  assert.equal(generated, 1);

  originalTab = -1;
  const observation = { tabId: 1, generationId: 'group-a', lyricsSha256: digest(lyrics) };
  const status = await tool(MIAOXIANG_STATUS_TOOL, 'observe', observation);
  await assert.rejects(worker.execute(status, MIAOXIANG_STATUS_TOOL, observation, signal), { code: 'miaoxiang_batch_tab_unbound' });
  await repo.completeJob(status, { ok: false, code: 'miaoxiang_batch_tab_unbound' }, { failed: true });
  const close = await repo.enqueue(owner, task.id, { kind: 'close', requestId: 'close', payload: { status: 'unknown' } });
  const cleanup = await repo.claimJob('batch-worker', 40, 4);
  assert.equal(cleanup?.id, close.id);
  assert.ok(cleanup);
  await worker.closeTask(cleanup, signal);
  assert.equal((await repo.getTask(owner, task.id))?.browser?.status, 'released');
  assert.deepEqual(source.stops, ['fixture-session-1']);
  assert.equal((await repo.capacity()).used, 0);
});
