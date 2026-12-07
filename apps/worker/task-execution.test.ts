import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { requestTaskControl } from '../api/task-execution.ts';
import { finalizeStoppedScheduleLoop, runAgent } from '../../packages/agent/index.ts';
import { CapyBrowser } from '../../packages/browser/index.ts';
import type { BrowserConnection } from '../../packages/browser/index.ts';
import { attachBrowserSearch, unconfirmedSearchCleanup } from '../../packages/browser/search-execution.ts';
import { BrowserSearchSettingsStore } from '../../packages/domain/browser-search/index.ts';
import { isTerminal } from '../../packages/contracts/index.ts';
import type { ClaimedJob, JsonObject, Principal, ToolResult } from '../../packages/contracts/index.ts';
import type { ScheduleLoop } from '../../packages/contracts/schedule-loop.ts';
import { AutomationStore } from '../../packages/domain/automation/index.ts';
import { TaskExecutionStore } from '../../packages/domain/task-execution/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { createBrowsers, InterruptedDelivery } from './browser.ts';
import { continuationLimits, createAgentExecution } from './task-execution.ts';
import { assertActiveScheduleLoop, completedScheduleLoopBoundary, scheduleLoopHooks } from './schedule-loop.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { role: 'admin', orgId: 'integration-fixture', actorId: 'admin' };
const signal = new AbortController().signal;
const sessionId = 'fixture-browser-session';
const pageUrl = 'https://example.test/task';
const controlUrl = 'wss://fixture.baizhi.cloud/control/' + sessionId;
const sessionsPath = '/openapi/v1/browser/sessions';
const browserPath = sessionsPath + '/' + sessionId;
type Model = Parameters<typeof runAgent>[0]['model'];
type Turn = Awaited<ReturnType<Model['step']>>;
type Execution = NonNullable<Parameters<typeof runAgent>[0]['execution']>;

const tool = (id: string, name: string, args: JsonObject = {}) => ({
  id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) },
});
const turn = (tools: Turn['tools'], tokens: number, content = ''): Turn => ({ tools, usage: { total_tokens: tokens }, content });

test('continuation token and step ceilings stay fixed after worker recovery', () => {
  const childId = '11111111-1111-4111-8111-111111111111';
  const source = { version: 1, steps: 8, spent: 500 } satisfies JsonObject;
  assert.deepEqual(continuationLimits(source, childId, 200, 6), { tokenBudget: 700, maxSteps: 14 });
  const progressed = { ...source, steps: 11, spent: 590, continuationId: childId,
    continuationBase: { steps: 8, spent: 500 } } satisfies JsonObject;
  assert.deepEqual(continuationLimits(progressed, childId, 200, 6), { tokenBudget: 700, maxSteps: 14 });
  const nextChild = { ...progressed } satisfies JsonObject;
  assert.deepEqual(continuationLimits(nextChild, '22222222-2222-4222-8222-222222222222', 200, 6),
    { tokenBudget: 790, maxSteps: 17 });
});

async function settleFailure(
  operation: Promise<unknown>, expected: { code: string } | typeof InterruptedDelivery, worker: ReturnType<typeof createAgentExecution>,
) {
  let failure: unknown;
  await assert.rejects(operation.catch(error => { failure = error; throw error; }), expected);
  assert.equal(await worker.settle(failure), true);
}

function browserFixture(address = pageUrl) {
  const upstream: string[] = [];
  const commands: Array<{ connection: number; name: string; args: JsonObject }> = [];
  const disconnected: number[] = [];
  const appliedWrites: unknown[] = [];
  let connections = 0;
  let status: 'ready' | 'released' = 'ready';
  let human = false;
  let controlRace = false;
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  let idleControl: string | undefined = 'agent';
  let idleAction: string | undefined = 'none';
  let reportedExpiry: string | undefined = expiresAt;
  let reportedSession = sessionId;
  const provider = new CapyBrowser({
    apiKey: 'isolated-worker-fixture',
    fetchImpl: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const method = init?.method;
      upstream.push(method + ' ' + url.pathname);
      assert.equal(url.origin, 'https://capybrowser.app.baizhi.cloud');
      if (method === 'POST' && url.pathname === browserPath + '/control') {
        if (controlRace) {
          controlRace = false;
          human = true;
          return Response.json({ code: 'human_control_active' }, { status: 409 });
        }
        return Response.json({ code: 'ok', data: { cdp_url: controlUrl, expires_at: expiresAt } });
      }
      if (method === 'DELETE' && url.pathname === browserPath) status = 'released';
      else assert.ok(method === 'POST' && url.pathname === sessionsPath || method === 'GET' && url.pathname === browserPath);
      if (method === 'GET') {
        const response = await fixture.onSessionRead();
        if (response) return response;
      }
      return Response.json({ code: 'ok', data: {
        session_id: reportedSession, status, expires_at: reportedExpiry, control_state: human ? 'human' : idleControl,
        human_action_status: human ? 'in_progress' : idleAction, billing: { status: status === 'released' ? 'settled' : 'reserved' },
      } });
    },
  });
  const fixture = {
    upstream, commands, disconnected, appliedWrites, provider,
    setHuman(value: boolean) { human = value; },
    takeControlDuringGrant() { controlRace = true; },
    reportIdleWithoutController() { idleControl = 'none'; },
    reportAuthority(control: string | undefined, action: string | undefined) { idleControl = control; idleAction = action; },
    reportExpiry(value?: string) { reportedExpiry = value; },
    reportSession(value: string) { reportedSession = value; },
    onSessionRead: async (): Promise<Response | void> => {},
    onClick: async (_args: JsonObject): Promise<ToolResult> => ({ ok: true, text: 'Click confirmed' }),
    onConnect: (_browser: BrowserConnection, _connection: number) => {},
    connect: async (url: string) => {
      assert.equal(url, controlUrl);
      const connection = ++connections;
      const tabId = connection === 1 ? 31 : 82;
      let closed = false;
      const browser: BrowserConnection = {
        get closed() { return closed; },
        async close() { closed = true; disconnected.push(connection); },
        async execute(name: string, args: JsonObject): Promise<ToolResult> {
          assert.equal(closed, false);
          commands.push({ connection, name, args });
          if (name === 'tabs_list') return {
            ok: true, text: 'Active tab ' + tabId, data: [{ active: true, tabId, url: address }],
          };
          if (name === 'read_page') return {
            ok: true, text: 'Current receipt page. Applied writes: ' + appliedWrites.join(', ') + '. New element reference fresh-82.',
            data: { url: address, tabId, ref: 'fresh-82' },
          };
          if (name === 'click') {
            appliedWrites.push(args.ref);
            return fixture.onClick(args);
          }
          throw new Error('Unexpected fixture browser command ' + name);
        },
      };
      fixture.onConnect(browser, connection);
      return browser;
    },
  };
  return fixture;
}

async function fixture(t: TestContext, { scheduledLoop = false } = {}) {
  const schema = 'worker_exec_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, connectionTimeoutMillis: 3500 });
  let created = false;
  const repo = new Repository(pool);
  const automation = new AutomationStore(pool);
  const store = new TaskExecutionStore(pool, { encryptionKey: 'isolated-worker-checkpoint-fixture-key-32-bytes' });
  const mock = browserFixture(scheduledLoop ? 'https://www.douyin.com/video/7290012334567890001' : undefined);
  const browsers = createBrowsers(repo, mock.provider, {
    providerLimit: 4, maxSeconds: 120, activeActor: async () => true, connect: mock.connect,
    async beforeCreate(job) {
      if (scheduledLoop) await assertActiveScheduleLoop(job, job.payload.scheduleLoop as ScheduleLoop, automation);
    },
  });
  t.after(async () => {
    try {
      await browsers.disconnectAll();
      await pool.end();
      if (created) await control.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally {
      await control.end();
    }
  });
  await control.query('CREATE SCHEMA ' + schema);
  created = true;
  await migrate(pool);
  const task = await (async () => {
    if (!scheduledLoop) return (await repo.createTask(admin, {
      title: 'Worker execution fixture', goal: 'Confirm changes on the fixture page', mode: 'agent', idempotencyKey: 'worker-fixture-task',
    })).task;
    const schedule = await automation.create(admin, {
      title: 'Worker scheduled loop fixture', goal: '只浏览抖音视频页面并报告看到的视频', timezone: 'Asia/Shanghai',
      cadence: { kind: 'interval', minutes: 60 }, taskModeId: 'douyin', loopTokenBudget: 20_000,
    });
    await automation.runNow(admin, schedule.id, 'worker-scheduled-loop');
    assert.equal((await automation.dispatchDue((input, principal, client) => repo.createTask(principal, input, client))).dispatched, 1);
    const [created] = await repo.listTasks(admin);
    assert.ok(created);
    return created;
  })();
  async function claim(kind: ClaimedJob['kind'], worker = 'fixture-worker') {
    const job = await repo.claimJob(worker, 35, 2);
    assert.ok(job);
    assert.equal(job.kind, kind);
    assert.equal(job.taskId, task.id);
    return job;
  }
  const runtime = (job: ClaimedJob) => createAgentExecution(store, repo, browsers, job, signal);
  const request = (action: 'pause' | 'resume', requestId: string, expectedRevision: number) => requestTaskControl({
    action, executions: store, repo, provider: mock.provider, principal: admin, taskId: task.id,
    body: async () => ({ requestId, expectedRevision }), signal,
  });
  async function run(job: ClaimedJob, execution: Execution, model: Model, originalSessionId?: string) {
    const worker = runtime(job);
    if (!originalSessionId) await browsers.reserve(job);
    return runAgent({
      goal: task.goal, model, execution, signal, tokenBudget: 30,
      execute: (name, args, activeSignal, delivery) => {
        const gate = delivery && worker.gate(name, delivery);
        return originalSessionId ? browsers.executeVerification(job, originalSessionId, name, args, activeSignal, gate)
          : browsers.execute(job, name, args, activeSignal, undefined, gate);
      },
      event: (type, data) => repo.appendEvent(job, type, data),
    });
  }
  async function close(job: ClaimedJob) {
    const execution = await store.get(admin, task.id);
    await browsers.closeTask(job, signal, execution?.phase === 'verification_required');
    assert.equal((await repo.getBrowser(task.id))?.sessionId, sessionId);
    assert.equal((await repo.getBrowser(task.id))?.status, 'released');
    assert.equal((await repo.capacity()).used, 0);
  }
  async function deliveries() {
    const result = await pool.query<{ call_id: string; status: string }>(
      'SELECT call_id,status FROM cloud_task_tool_deliveries WHERE task_id=$1 ORDER BY seq', [task.id],
    );
    return result.rows.map(({ call_id, status }) => [call_id, status]);
  }
  return { pool, repo, store, mock, task, claim, runtime, request, run, close, deliveries, browsers, automation };
}

test('a replacement Worker closes the original search target before exposing browser tools on the same run', { skip }, async t => {
  const { pool, repo, mock, task, claim, close, browsers } = await fixture(t);
  const searchSettings = new BrowserSearchSettingsStore(pool);
  await searchSettings.update(admin, { enabled: true, engine: 'bing', expectedRevision: 0 });
  const targetId = 'fixture-original-search-target', otherId = 'fixture-later-search-target';
  const recovery: string[] = [];
  mock.onConnect = (browser, number) => attachBrowserSearch(browser, {
    async run(input) {
      if (number === 1) {
        await input.admit(targetId);
        throw unconfirmedSearchCleanup();
      }
      await input.admit(otherId);
      return { ok: true, text: 'An unexpectedly admitted fixture search' };
    },
    async recover(id, _signal, beforeClose) {
      assert.equal(id, targetId);
      assert.equal(mock.commands.length, 0);
      await beforeClose?.();
      assert.equal(number, 2);
      recovery.push(id);
    },
  });
  const before = await claim('agent');
  const searchAccess = { settings: () => searchSettings.get(admin.orgId), assertActive: async () => {} };
  await assert.rejects(browsers.search(before, { query: 'public fixture' }, searchAccess, signal), { code: 'search_cleanup_unconfirmed' });
  assert.deepEqual(mock.disconnected, [1]);
  assert.deepEqual(await repo.pendingBrowserSearch(before, sessionId), { targetId });
  await pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [task.id]);
  const after = await claim('agent', 'replacement-search-worker');
  assert.ok(after.fence > before.fence);
  assert.deepEqual(await repo.pendingBrowserSearch(after, sessionId), { targetId });
  assert.match(await browsers.observeForResume(after, signal), /Active tab 82/);
  assert.deepEqual(recovery, [targetId]);
  assert.deepEqual(mock.commands.map(call => [call.connection, call.name]), [[2, 'tabs_list'], [2, 'read_page']]);
  assert.equal(await repo.pendingBrowserSearch(after, sessionId), null);
  assert.equal(mock.upstream.filter(command => command === 'POST ' + sessionsPath).length, 1);
  await assert.rejects(browsers.search(after, { query: 'public fixture again' }, searchAccess, signal), { code: 'search_unavailable' });
  await repo.completeJob(after, { ok: true }, { taskStatus: 'done', summary: '原会话仍可读取' });
  await close(await claim('close', 'replacement-search-worker'));
});

test('scheduled Douyin rounds share one browser, pause an idle plan and release its original slot', { skip }, async t => {
  const { repo, mock, task, claim, runtime, close, deliveries, browsers, automation } = await fixture(t, { scheduledLoop: true });
  const job = await claim('agent');
  const source = job.payload.scheduleLoop as ScheduleLoop;
  assert.equal(source.tokenBudget, 20_000);
  assert.equal(await automation.loopActive(job, source), true);
  const worker = runtime(job);
  const execution = await worker.prepare(await worker.load());
  assert.ok(execution);
  let step = 0;
  const model: Model = { vision: false, async step() {
    step++;
    if (step === 1) return turn([tool('tab', 'tabs_list'), tool('video', 'read_page', { tabId: 31 })], 180);
    if (step === 3 || step === 5) return turn([tool('video', 'read_page', { tabId: 31 })], 180);
    assert.ok(step <= 6, 'the idle plan stopped after two rounds with the same video');
    return turn([], 180, '已核对页面。');
  } };
  await browsers.reserve(job);
  const outcome = await runAgent({ goal: task.goal, model, execution, signal, taskModeId: 'douyin', tokenBudget: source.tokenBudget,
    loop: scheduleLoopHooks(job, source, signal, automation, repo, browsers),
    execute: (name, args, operationSignal, delivery) =>
      browsers.execute(job, name, args, operationSignal, undefined, delivery && worker.gate(name, delivery)),
    event: (type, data) => repo.appendEvent(job, type, data),
  });
  assert.equal(step, 6);
  assert.equal((await automation.get(admin, source.scheduleId))?.enabled, false);
  assert.equal((await repo.getBrowser(task.id))?.sessionId, sessionId);
  const stopped = (await repo.listEvents(admin, task.id)).find(event => event.type === 'agent.loop.stopped');
  assert.equal(stopped?.data.reason, 'no_progress');
  assert.equal(stopped?.data.tokens, 1080);
  assert.deepEqual(await deliveries(), [['step/1/tool/0', 'recorded'], ['step/1/tool/1', 'recorded'],
    ['step/3/tool/0', 'recorded'], ['step/5/tool/0', 'recorded']]);
  await repo.completeJob(job, { ok: true }, { taskStatus: outcome.status, summary: outcome.summary, requireActiveExecution: true });
  await close(await claim('close'));
  assert.deepEqual(mock.upstream.filter(line => line === 'POST ' + sessionsPath || line.startsWith('DELETE ')),
    ['POST ' + sessionsPath, 'DELETE ' + browserPath]);
});

test('a plan stopped during the provider check cannot start another round after re-enabling', { skip }, async t => {
  const { repo, mock, claim, browsers, automation } = await fixture(t, { scheduledLoop: true });
  const job = await claim('agent');
  const source = job.payload.scheduleLoop as ScheduleLoop;
  await browsers.execute(job, 'tabs_list', {}, signal);
  mock.onSessionRead = async () => {
    await automation.toggle(admin, source.scheduleId, false);
    await automation.toggle(admin, source.scheduleId, true);
  };
  assert.equal(await scheduleLoopHooks(job, source, signal, automation, repo, browsers).beforeNextRound({ zeroProgress: false }), 'schedule_stopped');
  assert.equal((await automation.get(admin, source.scheduleId))?.enabled, true);
});

test('recovery cannot replay a pending cloud create after the original plan has stopped', { skip }, async t => {
  const { repo, mock, claim, browsers, automation } = await fixture(t, { scheduledLoop: true });
  const job = await claim('agent');
  const source = job.payload.scheduleLoop as ScheduleLoop;
  await browsers.reserve(job);
  await repo.updateBrowser(job, { createDispatched: true, createChecks: 1 });
  await automation.toggle(admin, source.scheduleId, false);
  await assert.rejects(browsers.observeForResume(job, signal), { code: 'task_cancelled' });
  assert.deepEqual(mock.upstream, []);
});

test('a worker reclaimed after the idle pause finalizes its checkpoint without reopening the browser', { skip }, async t => {
  const { pool, repo, store, mock, task, claim, runtime, automation } = await fixture(t, { scheduledLoop: true });
  const original = await claim('agent', 'idle-loop-worker');
  const source = original.payload.scheduleLoop as ScheduleLoop;
  await store.checkpoint(original, { version: 1, steps: 2, spent: 360, browserActions: 0,
    messages: [{ role: 'system', content: '系统' }, { role: 'user', content: task.goal }],
    scheduleLoop: { round: 2, startSteps: 1, startActions: 0, idleRounds: 1, witnessedNewVideo: false, recentVideoIds: [], ending: true },
  });
  assert.equal(await automation.pauseIdleLoop(original, source), true);
  await pool.query('UPDATE cloud_tasks SET lease_until=clock_timestamp() WHERE id=$1', [task.id]);
  const recovered = await claim('agent', 'replacement-idle-loop-worker');
  assert.equal(recovered.recovered, true);
  assert.equal(await automation.loopActive(recovered, source), false);
  const worker = runtime(recovered);
  const journal = await worker.load();
  assert.equal(completedScheduleLoopBoundary(journal), true);
  const execution = await worker.prepare(journal, { finalizeOnly: true });
  assert.ok(execution);
  const outcome = await finalizeStoppedScheduleLoop(execution, signal, (type, data) => repo.appendEvent(recovered, type, data));
  assert.equal(outcome.status, 'done');
  assert.deepEqual(mock.upstream, []);
  assert.equal((await repo.listEvents(admin, task.id)).find(event => event.type === 'agent.loop.stopped')?.data.reason, 'no_progress');
});

test('acknowledged first write parks the original browser, then resumes using current page evidence', { skip }, async t => {
  const { repo, store, mock, task, claim, runtime, request, run, close, deliveries } = await fixture(t);
  const first = await claim('agent', 'original-worker');
  const original = runtime(first);
  const execution = await original.prepare(await original.load());
  assert.ok(execution);

  let modelSteps = 0;
  mock.onClick = async args => {
    if (args.ref === 'old-31') {
      const pause = await request('pause', 'pause-during-click', 0);
      assert.equal(pause.execution.phase, 'pausing');
      return { ok: true, text: 'Original click has a confirmed receipt' };
    }
    return { ok: true, text: 'Fresh element click verified' };
  };
  await settleFailure(run(first, execution, {
    vision: false,
    step: async () => {
      if (++modelSteps === 1) return turn([tool('list-before', 'tabs_list')], 4);
      return turn([
        tool('confirmed-original', 'click', { tabId: 31, ref: 'old-31' }),
        tool('stale-followup', 'press_key', { tabId: 31, key: 'Enter' }),
      ], 5);
    },
  }), { code: 'task_execution_changed' }, original);
  assert.equal(modelSteps, 2);
  const parked = await store.get(admin, task.id);
  assert.equal(parked?.phase, 'paused');
  assert.deepEqual(mock.disconnected, [1]);
  assert.equal((await repo.getJob(admin, task.id, first.id))?.status, 'queued');
  assert.equal((await repo.getBrowser(task.id))?.sessionId, sessionId);
  assert.equal((await repo.capacity()).used, 1);
  assert.equal(await repo.claimJob('polling-worker', 35, 2), null);
  assert.deepEqual(await deliveries(), [['step/1/tool/0', 'recorded'], ['step/2/tool/0', 'recorded']]);
  assert.deepEqual(mock.commands.map(({ name }) => name), ['tabs_list', 'click']);
  assert.deepEqual(mock.appliedWrites, ['old-31']);

  mock.setHuman(true);
  const guardReads = mock.upstream.length;
  await assert.rejects(request('resume', 'resume-same-session', parked.revision), { code: 'cloud_browser_handoff' });
  assert.deepEqual(mock.upstream.slice(guardReads), ['GET ' + browserPath]);
  assert.equal((await store.get(admin, task.id))?.phase, 'paused');
  mock.setHuman(false);
  assert.equal((await request('resume', 'resume-same-session', parked.revision)).execution.phase, 'resuming');

  const resumed = await claim('agent', 'resumed-worker');
  assert.equal(resumed.id, first.id);
  assert.ok(resumed.fence > first.fence);
  const resumedRuntime = runtime(resumed);
  const continued = await resumedRuntime.prepare(await resumedRuntime.load());
  assert.ok(continued);
  assert.equal(continued.reconciling, true);
  assert.equal((await store.get(admin, task.id))?.phase, 'active');
  const outcome = await run(resumed, continued, {
    vision: false,
    step: async (messages, budget) => {
      if (++modelSteps === 3) {
        assert.equal(budget, 21);
        assert.match(String(messages.at(-1)?.content), /Active tab 82[\s\S]+Applied writes: old-31\. New element reference fresh-82/);
        const receipt = messages.find(message => message.tool_call_id === 'confirmed-original');
        const skipped = messages.find(message => message.tool_call_id === 'stale-followup');
        assert.match(String(receipt?.content), /Original click has a confirmed receipt/);
        assert.equal(JSON.parse(String(skipped?.content)).code, 'tool_not_replayed');
        return turn([tool('fresh-action', 'click', { tabId: 82, ref: 'fresh-82' })], 2);
      }
      assert.equal(budget, 19);
      assert.match(String(messages.at(-1)?.content), /Fresh element click verified/);
      return turn([], 1, 'Changes verified on the original page');
    },
  });
  assert.deepEqual(outcome, { status: 'done', summary: 'Changes verified on the original page' });
  assert.deepEqual(mock.commands, [
    { connection: 1, name: 'tabs_list', args: {} },
    { connection: 1, name: 'click', args: { tabId: 31, ref: 'old-31' } },
    { connection: 2, name: 'tabs_list', args: {} },
    { connection: 2, name: 'read_page', args: { tabId: 82, maxChars: 2400 } },
    { connection: 2, name: 'click', args: { tabId: 82, ref: 'fresh-82' } },
  ]);
  assert.deepEqual(await deliveries(), [['step/1/tool/0', 'recorded'], ['step/2/tool/0', 'recorded'], ['step/3/tool/0', 'recorded']]);
  assert.deepEqual(mock.appliedWrites, ['old-31', 'fresh-82']);
  await repo.completeJob(resumed, { ok: true }, { taskStatus: outcome.status, summary: outcome.summary, requireActiveExecution: true });
  await close(await claim('close', 'resumed-worker'));
  assert.deepEqual(mock.disconnected, [1, 2]);
  assert.equal(mock.upstream.filter(value => value === 'POST ' + sessionsPath).length, 1);
  assert.equal(mock.upstream.filter(value => value === 'POST ' + browserPath + '/control').length, 2);
  assert.equal(mock.upstream.filter(value => value === 'DELETE ' + browserPath).length, 1);
  assert.equal((await repo.getTask(admin, task.id))?.summary, outcome.summary);
});

test('a write with a lost receipt is parked before close can overtake reconciliation', { skip }, async t => {
  const { repo, store, mock, task, claim, runtime, request, run, close, deliveries } = await fixture(t);
  const first = await claim('agent');
  const original = runtime(first);
  const execution = await original.prepare(await original.load());
  assert.ok(execution);
  let modelSteps = 0;
  mock.onClick = async () => {
    throw new Error('Fixture connection broke after the browser applied the click');
  };
  await settleFailure(run(first, execution, {
    vision: false,
    step: async () => {
      if (++modelSteps === 1) return turn([tool('list-before', 'tabs_list')], 4);
      return turn([tool('missing-receipt', 'click', { tabId: 31, ref: 'old-31' }),
        tool('later-write', 'press_key', { tabId: 31, key: 'Enter' })], 5);
    },
  }), InterruptedDelivery, original);
  assert.deepEqual(mock.appliedWrites, ['old-31']);
  assert.deepEqual(await deliveries(), [['step/1/tool/0', 'recorded'], ['step/2/tool/0', 'uncertain']]);
  const recovered = await store.get(admin, task.id);
  assert.equal(recovered?.phase, 'verification_required');
  assert.equal(recovered.reason, 'unconfirmed_tool');
  assert.equal((await repo.getJob(admin, task.id, first.id))?.status, 'queued');
  assert.equal((await repo.capacity()).used, 1);
  const upstreamBefore = mock.upstream.length;
  await assert.rejects(request('resume', 'blocked-unsafe-resume', recovered.revision), { code: 'task_verification_required' });
  assert.equal(mock.upstream.length, upstreamBefore);
  assert.equal(await repo.claimJob('another-worker', 35, 2), null);
  assert.equal((await store.get(admin, task.id))?.phase, 'verification_required');
  const stop = await repo.enqueue(admin, task.id, { kind: 'close', requestId: 'verify-stop', payload: { status: 'cancelled' } });
  const closeJob = await claim('close', 'close-worker');
  assert.equal(closeJob.id, stop.id);
  await close(closeJob);
  assert.equal((await repo.getTask(admin, task.id))?.status, 'unknown');
  assert.equal((await repo.getJob(admin, task.id, first.id))?.status, 'failed');
  assert.deepEqual(await deliveries(), [['step/1/tool/0', 'recorded'], ['step/2/tool/0', 'uncertain']]);
  assert.deepEqual(mock.appliedWrites, ['old-31']);
  assert.equal(modelSteps, 2);
  assert.deepEqual(mock.commands.map(command => command.name), ['tabs_list', 'click']);
});

test('verified continuation only reads the original session and preserves its final outcome on restart', { skip }, async t => {
  const { pool, repo, store, mock, task, claim, runtime, run, close, deliveries, browsers } = await fixture(t);
  const first = await claim('agent');
  const original = runtime(first);
  const initial = await original.prepare(await original.load());
  assert.ok(initial);
  let initialTurns = 0;
  mock.onClick = async () => { throw new Error('Fixture applied the write without returning its receipt'); };
  await settleFailure(run(first, initial, {
    vision: false,
    step: async () => ++initialTurns === 1 ? turn([tool('before', 'tabs_list')], 4)
      : turn([tool('lost-click', 'click', { tabId: 31, ref: 'old-31' }), tool('unexecuted', 'press_key')], 5),
  }), InterruptedDelivery, original);
  const pending = await store.getVerification(admin, task.id);
  assert.ok(pending);
  const note = '人工在原页面确认按钮已生效';
  await store.resolveVerification(admin, task.id, { expectedCallId: pending.callId, expectedRevision: pending.revision,
    requestId: 'verified-fixture-decision', action: 'continue_read_only', outcome: 'applied', note });
  assert.equal(await repo.claimJob('worker-without-checkpoint-key', 35, 2, { checkpointEnabled: false }), null);
  const resumed = await claim('agent', 'verification-worker');
  assert.equal(resumed.id, first.id);
  const verificationWorker = runtime(resumed);
  const loaded = await verificationWorker.load();
  assert.deepEqual(loaded.verification, { callId: 'step/2/tool/0', tool: 'click', outcome: 'applied', note, sessionId });

  const beforeObservation = mock.upstream.length;
  await assert.rejects(browsers.executeVerification(resumed, sessionId, 'click', { tabId: 82 }, signal), { code: 'task_verification_read_only' });
  await assert.rejects(browsers.executeVerification(resumed, 'unrelated-session', 'tabs_list', {}, signal), { code: 'task_verification_session_unavailable' });
  const originalBrowser = await repo.getBrowser(task.id);
  assert.ok(originalBrowser?.expiresAt);
  await pool.query("UPDATE cloud_browser_runs SET expires_at=clock_timestamp()-interval '2 seconds' WHERE task_id=$1", [task.id]);
  await assert.rejects(verificationWorker.prepare(loaded), { code: 'task_verification_session_unavailable' });
  assert.equal(mock.upstream.length, beforeObservation);
  await pool.query('UPDATE cloud_browser_runs SET expires_at=$2 WHERE task_id=$1', [task.id, originalBrowser.expiresAt]);

  for (const changed of [
    () => mock.reportSession('fixture-other-session'),
    () => mock.reportExpiry(),
    () => mock.reportExpiry(new Date(Date.now() - 1000).toISOString()),
    () => mock.reportAuthority(undefined, 'none'),
    () => mock.reportAuthority('agent', undefined),
  ]) {
    const upstream = mock.upstream.length;
    const commands = mock.commands.length;
    changed();
    await assert.rejects(verificationWorker.prepare(loaded), { code: 'task_verification_session_unavailable' });
    assert.deepEqual(mock.upstream.slice(upstream), ['GET ' + browserPath]);
    assert.equal(mock.commands.length, commands);
    mock.reportSession(sessionId);
    mock.reportExpiry(originalBrowser.expiresAt);
    mock.reportAuthority('agent', 'none');
  }

  let authorityReads = 0;
  mock.onSessionRead = async () => {
    authorityReads++;
    if (authorityReads === 1) throw new TypeError('Fixture connection failed before receiving authority');
    if (authorityReads === 3) return new Response('Bad gateway', { status: 502 });
  };
  const authorityStart = mock.upstream.length;
  const execution = await verificationWorker.prepare(loaded);
  assert.ok(execution);
  assert.deepEqual(mock.upstream.slice(authorityStart), [
    'GET ' + browserPath, 'GET ' + browserPath, 'POST ' + browserPath + '/control',
    'GET ' + browserPath, 'GET ' + browserPath, 'GET ' + browserPath,
  ]);
  assert.equal(execution.reconciling, true);
  assert.ok(execution.observation?.includes('Applied writes: old-31'));
  let observationTurns = 0;
  const outcome = await run(resumed, execution, {
    vision: false,
    step: async (messages, budget, _signal, toolMode) => {
      assert.equal(toolMode, 'observational');
      if (++observationTurns === 1) {
        assert.equal(budget, 21);
        assert.match(String(messages.at(-1)?.content), /管理员登记的人工核验意见[\s\S]+人工在原页面确认按钮已生效/);
        return turn([tool('new-model-write-id', 'click', { tabId: 82, ref: 'fresh-82' }),
          tool('new-tab', 'tabs_create', { url: pageUrl }), tool('read', 'read_page', { tabId: 82 })], 5);
      }
      assert.equal(budget, 16);
      assert.equal(JSON.parse(String(messages.find(message => message.tool_call_id === 'new-model-write-id')?.content)).code,
        'task_verification_read_only');
      return turn([], 1, '核验原页面目前可见的已保存标记');
    },
  }, sessionId);
  assert.equal(outcome.status, 'unknown');
  assert.match(outcome.summary, /原任务整体结果仍待确认[\s\S]+核验原页面目前可见的已保存标记/);
  assert.deepEqual(mock.appliedWrites, ['old-31']);
  assert.equal(mock.upstream.filter(value => value === 'POST ' + sessionsPath).length, 1);
  assert.deepEqual(mock.commands.map(command => command.name), ['tabs_list', 'click', 'tabs_list', 'read_page', 'read_page']);
  assert.deepEqual(await deliveries(), [['step/1/tool/0', 'recorded'], ['step/2/tool/0', 'uncertain'], ['step/3/tool/2', 'recorded']]);
  assert.doesNotMatch(JSON.stringify(await repo.listEvents(admin, task.id)), /人工在原页面确认按钮已生效/);

  await browsers.disconnect(task.id);
  await pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [task.id]);
  const restarted = await claim('agent', 'restart-worker');
  assert.ok(restarted.recovered);
  const restartWorker = runtime(restarted);
  const saved = await restartWorker.load();
  assert.equal(saved.checkpoint?.verificationCallId, pending.callId);
  assert.equal(saved.checkpoint?.spent, 15);
  const callsBeforeRestart = mock.upstream.length;
  const continued = await restartWorker.prepare(saved);
  assert.ok(continued);
  assert.equal(continued.reconciling, false);
  assert.deepEqual(await run(restarted, continued, {
    vision: false, step: async () => assert.fail('durable verification outcome needs no new model request'),
  }, sessionId), outcome);
  assert.equal(mock.upstream.length, callsBeforeRestart);
  await repo.completeJob(restarted, { ok: false, summary: outcome.summary }, { taskStatus: outcome.status, requireActiveExecution: true });
  await close(await claim('close', 'restart-worker'));
  assert.equal((await repo.getTask(admin, task.id))?.status, 'unknown');
});

test('verification authority only rereads transient failures within the original lease and session', { skip }, async t => {
  const { pool, repo, mock, task, claim, browsers } = await fixture(t);
  const job = await claim('agent');
  assert.ok((await browsers.execute(job, 'tabs_list', {}, signal)).ok);
  const original = await repo.getBrowser(task.id);
  assert.ok(original?.expiresAt);
  const unchangedCommands = mock.commands.length;
  const unavailable = { code: 'task_verification_session_unavailable' };

  for (const [status, code, reads] of [
    [503, 'gateway_error', 2],
    [503, 'runtime_unavailable', 1],
    [404, 'not_found', 1],
    [429, 'rate_limited', 1],
  ] as const) {
    mock.onSessionRead = async () => Response.json({ code }, { status });
    const start = mock.upstream.length;
    await assert.rejects(browsers.observeForResume(job, signal, sessionId), unavailable);
    assert.deepEqual(mock.upstream.slice(start), Array(reads).fill('GET ' + browserPath));
  }

  let start = mock.upstream.length;
  mock.onSessionRead = async () => new Response('Gateway timeout', { status: 504, headers: { 'retry-after': '30' } });
  await assert.rejects(browsers.observeForResume(job, signal, sessionId), unavailable);
  assert.deepEqual(mock.upstream.slice(start), ['GET ' + browserPath]);

  start = mock.upstream.length;
  const controller = new AbortController();
  const cancelled = new Error('Fixture aborted the authority read');
  mock.onSessionRead = async () => {
    controller.abort(cancelled);
    throw new TypeError('Fixture connection failed during cancellation');
  };
  await assert.rejects(browsers.observeForResume(job, controller.signal, sessionId), error => error === cancelled);
  assert.deepEqual(mock.upstream.slice(start), ['GET ' + browserPath]);

  start = mock.upstream.length;
  mock.onSessionRead = async () => {
    await pool.query("UPDATE cloud_browser_runs SET expires_at=clock_timestamp()-interval '1 second' WHERE task_id=$1", [task.id]);
    throw new TypeError('Fixture connection failed after the original session expired');
  };
  await assert.rejects(browsers.observeForResume(job, signal, sessionId), unavailable);
  assert.deepEqual(mock.upstream.slice(start), ['GET ' + browserPath]);
  await pool.query('UPDATE cloud_browser_runs SET expires_at=$2 WHERE task_id=$1', [task.id, original.expiresAt]);

  start = mock.upstream.length;
  mock.onSessionRead = async () => {
    await repo.updateBrowser(job, { stopRequested: true });
    throw new TypeError('Fixture connection failed while the original session was stopping');
  };
  await assert.rejects(browsers.observeForResume(job, signal, sessionId), unavailable);
  assert.deepEqual(mock.upstream.slice(start), ['GET ' + browserPath]);
  await pool.query('UPDATE cloud_browser_runs SET stop_requested=false WHERE task_id=$1', [task.id]);

  start = mock.upstream.length;
  mock.onSessionRead = async () => {
    await pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [task.id]);
    throw new TypeError('Fixture connection failed after the original lease expired');
  };
  await assert.rejects(browsers.observeForResume(job, signal, sessionId), { code: 'lease_lost' });
  assert.deepEqual(mock.upstream.slice(start), ['GET ' + browserPath]);
  assert.equal(mock.commands.length, unchangedCommands);
  assert.equal((await repo.getBrowser(task.id))?.sessionId, sessionId);
});

test('verification rejects ambiguous attached control and parks when the provider reports human control', { skip }, async t => {
  const { repo, store, mock, task, claim, runtime, browsers } = await fixture(t);
  const job = await claim('agent');
  assert.ok((await browsers.execute(job, 'tabs_list', {}, signal)).ok);
  assert.equal((await repo.getBrowser(task.id))?.sessionId, sessionId);
  const commands = mock.commands.length;
  mock.reportAuthority('agent', undefined);
  let requests = mock.upstream.length;
  await assert.rejects(browsers.executeVerification(job, sessionId, 'read_page', { tabId: 31 }, signal),
    { code: 'task_verification_session_unavailable' });
  assert.deepEqual(mock.upstream.slice(requests), ['GET ' + browserPath]);
  assert.equal(mock.commands.length, commands);
  assert.deepEqual(mock.disconnected, [1]);

  mock.reportAuthority('none', 'none');
  requests = mock.upstream.length;
  await assert.rejects(browsers.observeForResume(job, signal, sessionId), { code: 'task_verification_session_unavailable' });
  assert.deepEqual(mock.upstream.slice(requests), ['GET ' + browserPath, 'POST ' + browserPath + '/control', 'GET ' + browserPath]);
  assert.equal(mock.commands.length, commands);
  assert.deepEqual(mock.disconnected, [1, 2]);

  mock.reportAuthority('agent', 'none');
  requests = mock.upstream.length;
  await browsers.observeForResume(job, signal, sessionId);
  assert.deepEqual(mock.upstream.slice(requests), [
    'GET ' + browserPath, 'POST ' + browserPath + '/control', 'GET ' + browserPath, 'GET ' + browserPath,
  ]);
  const rereadCommands = mock.commands.length;
  mock.reportAuthority('agent', 'waiting');
  requests = mock.upstream.length;
  await settleFailure(browsers.executeVerification(job, sessionId, 'read_page', { tabId: 82 }, signal),
    { code: 'cloud_browser_handoff' }, runtime(job));
  assert.deepEqual(mock.upstream.slice(requests), ['GET ' + browserPath]);
  assert.equal(mock.commands.length, rereadCommands);
  assert.deepEqual(mock.disconnected, [1, 2, 3]);
  assert.equal((await store.get(admin, task.id))?.phase, 'paused');
  assert.equal((await repo.getJob(admin, task.id, job.id))?.status, 'queued');
  assert.equal((await repo.getBrowser(task.id))?.sessionId, sessionId);
  assert.equal(mock.upstream.filter(value => value === 'POST ' + sessionsPath).length, 1);
});

test('a pause committed after the final model answer fences the terminal job write', { skip }, async t => {
  const { repo, store, task, claim, runtime, request, run } = await fixture(t);
  const job = await claim('agent');
  const worker = runtime(job);
  const execution = await worker.prepare(await worker.load());
  assert.ok(execution);
  const outcome = await run(job, execution, { vision: false, step: async () => turn([], 1, 'Answer before pause') });
  assert.ok(isTerminal(outcome.status));
  assert.equal((await request('pause', 'pause-races-terminal', 0)).execution.phase, 'pausing');
  await settleFailure(
    repo.completeJob(job, { ok: true }, { taskStatus: outcome.status, summary: outcome.summary, requireActiveExecution: true }),
    { code: 'task_execution_changed' }, worker,
  );
  assert.equal((await store.get(admin, task.id))?.phase, 'paused');
  assert.equal((await repo.getTask(admin, task.id))?.summary, undefined);
  assert.equal((await repo.getTask(admin, task.id))?.status, 'running');
  assert.equal((await repo.getJob(admin, task.id, job.id))?.status, 'queued');
  assert.equal((await repo.capacity()).used, 0);
});

test('a worker restart completes a durably recorded final answer within the original model budget', { skip }, async t => {
  const { pool, repo, task, claim, runtime, run } = await fixture(t);
  const first = await claim('agent');
  const initial = runtime(first);
  const initialExecution = await initial.prepare(await initial.load());
  assert.ok(initialExecution);
  const original = await run(first, initialExecution, { vision: false,
    step: async () => turn([], 30, 'Durable answer') });
  await pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [task.id]);
  const resumed = await claim('agent', 'replacement-after-final');
  assert.equal(resumed.id, first.id);
  assert.equal(resumed.recovered, true);
  const worker = runtime(resumed);
  const resumedExecution = await worker.prepare(await worker.load());
  assert.ok(resumedExecution);
  const recovered = await run(resumed, resumedExecution, {
    vision: false, step: async () => assert.fail('cannot spend a second model request'),
  });
  assert.deepEqual(recovered, original);
  await repo.completeJob(resumed, { ok: true }, { taskStatus: recovered.status, summary: recovered.summary, requireActiveExecution: true });
  assert.equal((await repo.getTask(admin, task.id))?.summary, 'Durable answer');
});

test('human control acquired during resume parks the same run again before any browser action', { skip }, async t => {
  const { repo, store, task, claim, runtime, request, mock } = await fixture(t);
  const first = await claim('agent');
  await repo.reserveBrowser(first, 5, 120);
  await repo.updateBrowser(first, { status: 'ready', sessionId });
  await request('pause', 'park-for-human-race', 0);
  const parked = await store.park(first);
  mock.reportIdleWithoutController();
  await request('resume', 'attempt-resume-race', parked.revision);
  const resumed = await claim('agent', 'human-race-replacement');
  const worker = runtime(resumed);
  const loaded = await worker.load();
  mock.takeControlDuringGrant();
  await settleFailure(worker.prepare(loaded), { code: 'cloud_browser_handoff' }, worker);
  assert.equal((await store.get(admin, task.id))?.phase, 'paused');
  assert.equal((await repo.getBrowser(task.id))?.sessionId, sessionId);
  assert.equal((await repo.capacity()).used, 1);
  assert.equal(mock.commands.length, 0);
  assert.equal(await repo.claimJob('other-worker', 35, 2), null);
});
