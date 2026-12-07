import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser } from '../../packages/browser/index.ts';
import type { BrowserConnection, ToolResult } from '../../packages/browser/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { createBrowsers, RetryJob } from './browser.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const sessions = '/openapi/v1/browser/sessions';
const owner: Principal = { orgId: randomUUID(), actorId: 'capacity-fixture-admin', role: 'admin' };
const taskCount = 200;
const targetCapacity = 100;
const workerCount = 10;
const workerConnectionLimit = 12;

type FixtureRun = { id: string; status: 'ready' | 'released'; createPayload: unknown };

function providerFixture() {
  const byKey = new Map<string, FixtureRun>();
  const byId = new Map<string, FixtureRun>();
  const createKeys: string[] = [];
  const stops: string[] = [];
  let lostReplyKey: string | undefined;
  let lostReplySent = false;
  let activeConnections = 0;
  let peakConnections = 0;
  const provider = new CapyBrowser({
    apiKey: 'local-capacity-fixture-only',
    fetchImpl: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const method = init?.method ?? 'GET';
      assert.equal(url.origin, 'https://capybrowser.app.baizhi.cloud');
      const reply = (run: FixtureRun) => Response.json({ code: 'ok', data: {
        session_id: run.id, status: run.status, control_state: 'agent', human_action_status: 'none',
      } });

      if (method === 'POST' && url.pathname === sessions) {
        const key = new Headers(init?.headers).get('idempotency-key');
        assert.ok(key);
        assert.match(key, /^[a-zA-Z0-9_-]{8,128}$/);
        const rawBody = typeof init?.body === 'string' ? init.body : '';
        const payload: unknown = JSON.parse(rawBody);
        createKeys.push(key);
        let run = byKey.get(key);
        if (run) {
          assert.deepEqual(payload, run.createPayload, 'an idempotency retry must preserve its original parameters');
        } else {
          run = { id: 'fixture-session-' + (byKey.size + 1), status: 'ready', createPayload: payload };
          byKey.set(key, run);
          byId.set(run.id, run);
        }
        if (!lostReplySent) {
          lostReplySent = true;
          lostReplyKey = key;
          return Response.json({ code: 'fixture_create_reply_lost' }, { status: 503 });
        }
        return reply(run);
      }

      const id = url.pathname.slice(sessions.length + 1).split('/')[0];
      const run = byId.get(id);
      assert.ok(run, 'provider calls must address a created fixture run');
      if (method === 'GET' && url.pathname === sessions + '/' + id) return reply(run);
      if (method === 'POST' && url.pathname === sessions + '/' + id + '/control') {
        assert.equal(run.status, 'ready');
        return Response.json({ code: 'ok', data: { cdp_url: 'wss://fixture.baizhi.cloud/' + id } });
      }
      if (method === 'DELETE' && url.pathname === sessions + '/' + id) {
        stops.push(id);
        run.status = 'released';
        return reply(run);
      }
      assert.fail('Unexpected request in the simulated provider fixture: ' + method + ' ' + url.pathname);
    },
  });

  async function connect(url: string): Promise<BrowserConnection> {
    const id = new URL(url).pathname.slice(1);
    const run = byId.get(id);
    assert.ok(run && run.status === 'ready', 'only a provider-ready run may open a control connection');
    activeConnections++;
    peakConnections = Math.max(peakConnections, activeConnections);
    let closed = false;
    return {
      get closed() { return closed; },
      async close() {
        if (!closed) {
          closed = true;
          activeConnections--;
        }
      },
      async execute(name): Promise<ToolResult> {
        assert.equal(closed, false);
        assert.equal(name, 'tabs_list');
        return { ok: true, text: 'ready fixture session ' + id,
          data: [{ tabId: 1, active: true, url: 'about:blank' }] };
      },
    };
  }

  return {
    provider, connect, byKey, byId, createKeys, stops,
    get lostReplyKey() { return lostReplyKey; },
    get activeConnections() { return activeConnections; },
    get peakConnections() { return peakConnections; },
  };
}

test('100-session capacity admits 100 ready runs, queues the 101st, and retries a lost create receipt by original key',
  { skip, timeout: 120_000 }, async t => {
    const schema = 'capacity_load_' + randomUUID().replaceAll('-', '');
    const control = new Pool({ connectionString, max: 2 });
    await control.query('CREATE SCHEMA ' + schema);
    const options = '-c search_path=' + schema;
    const pools = Array.from({ length: workerCount }, (_, index) => new Pool({
      connectionString, options, max: 2, application_name: schema + '_worker_' + index,
    }));
    const repos = pools.map(pool => new Repository(pool));
    const source = providerFixture();
    const contexts = repos.map((repo, index) => ({
      id: 'capacity-worker-' + index,
      repo,
      worker: createBrowsers(repo, source.provider, {
        providerLimit: targetCapacity, maxSeconds: 120, activeActor: async () => true, connect: source.connect,
      }),
    }));
    const recovery = {
      id: 'capacity-recovery-worker',
      repo: repos[0],
      worker: createBrowsers(repos[0], source.provider, {
        providerLimit: targetCapacity, maxSeconds: 120, activeActor: async () => true, connect: source.connect,
      }),
    };
    t.after(async () => {
      try {
        await Promise.all([...contexts.map(context => context.worker.disconnectAll()), recovery.worker.disconnectAll()]);
        await Promise.all(pools.map(pool => pool.end()));
        await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      } finally { await control.end(); }
    });

    await migrate(pools[0]);
    const tasks: Array<{ taskId: string; jobId: string }> = [];
    for (let index = 0; index < taskCount; index++) {
      const { task } = await repos[0].createTask(owner, {
        title: 'Capacity fixture ' + index,
        goal: 'Read a simulated browser tab',
        idempotencyKey: 'capacity-load-' + index,
        mode: 'external',
      });
      const job = await repos[0].enqueue(owner, task.id, {
        kind: 'tool', requestId: 'tabs-list-' + index, payload: { name: 'tabs_list', args: {} },
      });
      tasks.push({ taskId: task.id, jobId: job.id });
    }

    const positions = new Map(tasks.map(({ jobId }, index) => [jobId, index]));
    const parallelClaims = await Promise.all(contexts.map(async (context, index) => {
      const entries = [];
      for (let position = index; position <= targetCapacity; position += workerCount) {
        const job = await context.repo.claimJob(context.id, 90, workerConnectionLimit);
        assert.ok(job, 'parallel Worker clients must claim the queued fixture tasks');
        entries.push({ context, job });
      }
      return entries;
    }));
    const claimed = parallelClaims.flat().sort((a, b) => positions.get(a.job.id)! - positions.get(b.job.id)!);
    assert.deepEqual(claimed.map(({ job }) => job.id), tasks.slice(0, targetCapacity + 1).map(({ jobId }) => jobId));

    const firstHundred = claimed.slice(0, targetCapacity);
    const attempts = await Promise.allSettled(firstHundred.map(async entry => {
      const result = await entry.context.worker.execute(entry.job!, 'tabs_list', {}, new AbortController().signal);
      await entry.context.repo.completeJob(entry.job!, result);
      return result;
    }));
    const lost = firstHundred[attempts.findIndex(result => result.status === 'rejected')];
    assert.ok(lost, 'the simulator must drop exactly one create reply');
    const rejected = attempts.filter(result => result.status === 'rejected');
    assert.equal(rejected.length, 1);
    const failure = (rejected[0] as PromiseRejectedResult).reason;
    assert.ok(failure instanceof RetryJob);
    assert.equal(failure.seconds, 2);

    const uncertain = await lost.context.repo.getBrowser(lost.job!.taskId);
    assert.ok(uncertain);
    assert.equal(uncertain.createDispatched, true);
    assert.equal(uncertain.createChecks, 1);
    assert.equal(uncertain.sessionId, undefined);
    assert.equal(uncertain.createKey, source.lostReplyKey);
    assert.equal(source.byKey.size, targetCapacity, 'the lost response still represents one provider-side run');
    assert.equal((await repos[0].workspaceBrowserCapacity(owner.orgId)).used, targetCapacity);

    // The provider created the run, then the Worker died before persisting its retry.
    await pools[0].query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [lost.job!.taskId]);
    const recovered = await recovery.repo.claimJob(recovery.id, 90, workerConnectionLimit);
    assert.ok(recovered);
    assert.equal(recovered.id, lost.job!.id);
    assert.equal(recovered.requestId, lost.job!.requestId);
    assert.equal(recovered.recovered, true);
    assert.ok(recovered.fence > lost.job!.fence);
    const retried = await recovery.worker.execute(recovered, 'tabs_list', {}, new AbortController().signal);
    await recovery.repo.completeJob(recovered, retried);
    assert.equal(source.byKey.size, targetCapacity, 'same key must recover the original run without creating a duplicate');
    assert.equal(source.createKeys.filter(key => key === uncertain.createKey).length, 2);

    const readyRows = await Promise.all(firstHundred.map(entry => entry.context.repo.getBrowser(entry.job!.taskId)));
    assert.equal(readyRows.filter(row => row?.status === 'ready' && row.sessionId).length, targetCapacity);
    assert.equal(new Set(readyRows.map(row => row?.sessionId)).size, targetCapacity);
    assert.equal(source.activeConnections, targetCapacity);
    assert.equal(source.peakConnections, targetCapacity);

    const waiting = claimed[targetCapacity];
    const waitingRecord = await waiting.context.repo.getBrowser(waiting.job!.taskId);
    assert.equal(waitingRecord, null);
    let capacityError: unknown;
    try {
      await waiting.context.worker.execute(waiting.job!, 'tabs_list', {}, new AbortController().signal);
      assert.fail('the 101st task must wait while all 100 slots are occupied');
    } catch (error) {
      capacityError = error;
    }
    assert.ok(capacityError instanceof RetryJob);
    assert.equal(capacityError.seconds, 3);
    assert.equal(capacityError.browserWaitReason, 'browser_capacity');
    assert.equal(source.byKey.size, targetCapacity, 'a waiting task must not reach the provider create endpoint');
    await waiting.context.repo.deferJob(waiting.job!, capacityError.seconds, capacityError.browserWaitReason);
    const queued = await waiting.context.repo.getJob(owner, waiting.job!.taskId, waiting.job!.id);
    assert.equal(queued?.status, 'queued');
    assert.equal(queued?.browserWait?.reason, 'browser_capacity');
    assert.deepEqual((await waiting.context.repo.getTask(owner, waiting.job!.taskId))?.browserWait, queued.browserWait);

    const released = firstHundred.find(entry => entry.job!.taskId !== lost.job!.taskId);
    assert.ok(released);
    const backlog = tasks[targetCapacity + 1];
    const due = await pools[0].query<{ due: boolean }>(`SELECT status='queued' AND available_at<=clock_timestamp() AS due
      FROM cloud_jobs WHERE id=$1`, [backlog.jobId]);
    assert.equal(due.rows[0].due, true, 'an earlier queued task remains eligible while all slots are occupied');
    const closeRequest = await released.context.repo.enqueue(owner, released.job!.taskId, {
      kind: 'close', requestId: 'close-for-capacity-slot', payload: { status: 'cancelled' },
    });
    const closeJob = await released.context.repo.claimJob(released.context.id, 90, workerConnectionLimit);
    assert.ok(closeJob);
    assert.equal(closeJob.id, closeRequest.id);
    await released.context.worker.closeTask(closeJob, new AbortController().signal);
    const releasedRecord = await released.context.repo.getBrowser(released.job!.taskId);
    assert.equal(releasedRecord?.status, 'released');
    assert.equal(source.stops.length, 1);
    assert.equal(source.stops[0], releasedRecord?.sessionId);
    assert.equal((await repos[0].workspaceBrowserCapacity(owner.orgId)).used, targetCapacity - 1);

    await pools[0].query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [waiting.job!.id]);
    const resumed = await waiting.context.repo.claimJob(waiting.context.id, 90, workerConnectionLimit);
    assert.ok(resumed);
    assert.equal(resumed.id, waiting.job!.id);
    assert.ok(resumed.fence > waiting.job!.fence);
    assert.equal((await waiting.context.repo.getTask(owner, resumed.taskId))?.browserWait, undefined);
    assert.equal((await waiting.context.repo.getJob(owner, resumed.taskId, resumed.id))?.browserWait, undefined);
    const filled = await waiting.context.worker.execute(resumed, 'tabs_list', {}, new AbortController().signal);
    await waiting.context.repo.completeJob(resumed, filled);

    assert.equal(source.byKey.size, targetCapacity + 1);
    assert.equal(new Set([...source.byKey.values()].map(run => run.id)).size, targetCapacity + 1);
    assert.equal([...source.byKey.values()].filter(run => run.status === 'ready').length, targetCapacity);
    assert.equal(source.activeConnections, targetCapacity);
    assert.equal((await repos[0].workspaceBrowserCapacity(owner.orgId)).used, targetCapacity);
    assert.equal((await repos[0].capacity()).used, targetCapacity);

    const activeEntries = firstHundred
      .filter(entry => entry.job!.taskId !== released.job!.taskId)
      .map(entry => entry.job!.taskId === lost.job!.taskId
        ? { context: recovery, job: recovered }
        : { context: entry.context, job: entry.job! })
      .concat([{ context: waiting.context, job: resumed }]);
    const cleanupRequests = [];
    for (const entry of activeEntries) {
      const close = await entry.context.repo.enqueue(owner, entry.job.taskId, {
        kind: 'close', requestId: 'capacity-cleanup-' + entry.job.taskId, payload: { status: 'cancelled' },
      });
      cleanupRequests.push({ context: entry.context, taskId: entry.job.taskId, jobId: close.id });
    }
    for (const context of [recovery, ...contexts]) {
      for (const request of cleanupRequests.filter(item => item.context.id === context.id)) {
        const close = await context.repo.claimJob(context.id, 90, workerConnectionLimit);
        assert.ok(close);
        assert.equal(close.id, request.jobId);
        await context.worker.closeTask(close, new AbortController().signal);
      }
    }
    assert.equal(source.byId.size, targetCapacity + 1);
    assert.equal(new Set(source.stops).size, targetCapacity + 1);
    assert.equal(source.stops.length, targetCapacity + 1);
    assert.ok([...source.byId.values()].every(run => run.status === 'released'));
    assert.equal(source.activeConnections, 0);
    assert.equal((await repos[0].workspaceBrowserCapacity(owner.orgId)).used, 0);
    assert.equal((await repos[0].capacity()).used, 0);
  });

test('a task waiting for capacity can move to another Worker after the original one fills up', { skip }, async t => {
  const schema = 'capacity_handoff_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, max: 2 });
  await control.query('CREATE SCHEMA ' + schema);
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, max: 3 });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const secondWorkspace = { ...owner, orgId: randomUUID() };
  const workerA = 'filled-worker', workerB = 'worker-with-room';
  await repo.setWorkspaceBrowserLimit(owner, 0, 1);

  async function queue(principal: Principal, label: string) {
    const { task } = await repo.createTask(principal, { title: label, goal: 'Capacity queue fixture', mode: 'external', idempotencyKey: label });
    return repo.enqueue(principal, task.id, { kind: 'tool', requestId: 'list-' + label, payload: { name: 'tabs_list', args: {} } });
  }

  const claim = (worker: string) => repo.claimJob(worker, 35, 1);
  async function keepBrowser(principal: Principal, worker: string, label: string) {
    const queued = await queue(principal, label);
    const job = await claim(worker);
    assert.ok(job);
    assert.equal(job.id, queued.id);
    assert.ok(await repo.reserveBrowser(job, targetCapacity, 120));
    const sessionId = 'fixture-' + label;
    await repo.updateBrowser(job, { status: 'ready', sessionId });
    await repo.completeJob(job, { ok: true });
    return { taskId: job.taskId, sessionId };
  }

  const occupied = await keepBrowser(owner, workerB, 'first-workspace');
  const queued = await queue(owner, 'waiting-workspace');
  const before = await claim(workerA);
  assert.ok(before);
  assert.equal(before.id, queued.id);
  assert.equal(await repo.reserveBrowser(before, targetCapacity, 120), null);
  const { rows: [original] } = await pool.query<{ lease_until: Date }>('SELECT lease_until FROM cloud_tasks WHERE id=$1', [before.taskId]);
  await repo.deferJob(before, 60, 'browser_capacity');
  const waiting = await repo.getJob(owner, queued.taskId, queued.id);
  assert.equal(waiting?.browserWait?.reason, 'browser_capacity');
  assert.ok(waiting?.browserWait?.retryAt);
  assert.equal(await claim(workerB), null, 'a Worker with an existing reservation cannot claim unrelated work at its limit');

  await keepBrowser(secondWorkspace, workerA, 'second-workspace');
  const close = await repo.enqueue(owner, occupied.taskId, {
    kind: 'close', requestId: 'close-first-workspace', payload: { status: 'cancelled' },
  });
  const closing = await claim(workerB);
  assert.ok(closing);
  assert.equal(closing.id, close.id);
  await repo.updateBrowser(closing, { status: 'released', sessionId: occupied.sessionId });
  await repo.completeJob(closing, { ok: true }, { taskStatus: 'cancelled' });
  await pool.query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [queued.id]);

  assert.equal(await claim(workerA), null, 'the originally assigned Worker now holds the other workspace reservation');
  const next = await claim(workerB);
  assert.ok(next, 'the newly free Worker can claim the waiting job during the original lease window');
  assert.ok(original.lease_until.getTime() > Date.now(), 'the old lease would still be valid without the capacity deferral');
  assert.equal(next.id, before.id);
  assert.equal(next.requestId, before.requestId);
  assert.ok(next.fence > before.fence);
  await assert.rejects(repo.reserveBrowser(before, targetCapacity, 120), { code: 'lease_lost' });
  assert.ok(await repo.reserveBrowser(next, targetCapacity, 120));
  assert.equal((await repo.getJob(owner, queued.taskId, queued.id))?.browserWait, undefined);
});
