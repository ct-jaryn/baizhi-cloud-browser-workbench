import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Pool } from 'pg';
import { ZodError } from 'zod';
import { BROWSER_START_JOB, BROWSER_TARGET } from '../../packages/contracts/index.ts';
import type { BrowserWait, Principal, Task, TaskEvent } from '../../packages/contracts/index.ts';
import type { ExternalTaskReport } from '../../packages/contracts/external-results.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { catalog, dispatch } from './external.ts';
import { handleMcp } from './mcp.ts';
import { createBrowsers } from '../worker/browser.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'fixture-tasks-org', actorId: 'fixture-owner', role: 'external' };
const sibling: Principal = { ...owner, actorId: 'fixture-sibling' };
const foreign: Principal = { ...owner, orgId: 'fixture-other-org' };
const settings = { browserConfigured: false };
type List = { tasks: Task[]; nextCursor?: string };
type Events = { events: TaskEvent[]; nextAfter: string };
type ExternalItem = ExternalTaskReport['items'][number];

async function finishQueuedCloseWithoutBrowser(repo: Repository, pool: Pool, taskId: string, requestId: string, workerId: string) {
  const closeRow = await queuedJob(pool, taskId, requestId);
  assert.equal(closeRow.kind, 'close');
  const job = await repo.claimJob(workerId, 45, 12);
  assert.ok(job);
  assert.equal(job.id, closeRow.id);
  const browsers = createBrowsers(repo, undefined, { providerLimit: 5, maxSeconds: 60, activeActor: async () => true });
  await browsers.closeTask(job, new AbortController().signal);
  return closeRow;
}

async function enqueueWait(repo: Repository, principal: Principal, taskId: string, workerId: string, requestId: string,
  delaySeconds: number, reason: BrowserWait['reason']) {
  const job = await repo.enqueue(principal, taskId, { kind: 'tool', requestId,
    payload: { name: 'tabs_list', args: {}, target: BROWSER_TARGET } });
  const claimed = await repo.claimJob(workerId, 45, 12);
  assert.ok(claimed);
  assert.equal(claimed.id, job.id);
  await repo.deferJob(claimed, delaySeconds, reason);
  return job;
}

async function reclaimWait(repo: Repository, pool: Pool, taskId: string, jobId: string, workerId: string,
  delaySeconds: number, reason: BrowserWait['reason']) {
  await pool.query('UPDATE cloud_jobs SET available_at=clock_timestamp()-interval \'1 second\' WHERE id=$1 AND task_id=$2', [jobId, taskId]);
  const claimed = await repo.claimJob(workerId, 45, 12);
  assert.ok(claimed);
  assert.equal(claimed.id, jobId);
  await repo.deferJob(claimed, delaySeconds, reason);
}

async function fixture(t: TestContext) {
  const schema = 'external_report_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 3500, options: '-c search_path=' + schema });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const repo = new Repository(pool);
  const start = async (principal: Principal, name: string) => {
    const response = await dispatch(repo, principal, 'external.task.begin', { title: name, idempotencyKey: name }, settings);
    assert.ok('task' in response && response.task);
    return response.task;
  };
  return { repo, pool, start };
}

async function connectMcp(repo: Repository, principal: Principal, browserConfigured: boolean) {
  const local = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      await handleMcp(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
        repo, principal, browserConfigured);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    local.once('error', reject);
    local.listen(0, '127.0.0.1', resolve);
  });
  const address = local.address();
  assert.ok(address && typeof address === 'object');
  const client = new Client({ name: 'fixture-external', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
  let closed = false;
  return {
    client,
    async close() {
      if (closed) return;
      closed = true;
      await client.close().catch(() => {});
      if (local.listening) await new Promise<void>(resolve => {
        local.close(() => resolve());
        local.closeAllConnections();
      });
    },
  };
}

async function queuedJob(pool: Pool, taskId: string, requestId: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const { rows } = await pool.query<{ id: string; kind: string; status: string; request_id: string; payload: unknown }>(
      'SELECT id::text AS id,kind,status,request_id,payload FROM cloud_jobs WHERE task_id=$1 AND request_id=$2', [taskId, requestId]);
    if (rows[0]) return rows[0];
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`job ${requestId} was not enqueued`);
}

async function prepareFinishedTaskWithPendingBrowser(pool: Pool,
  start: (principal: Principal, name: string) => Promise<Task>, name: string) {
  const task = await start(owner, name);
  const sessionId = 'private-provider-session-release-check';
  await pool.query("UPDATE cloud_tasks SET status='done',summary='business result is final' WHERE id=$1", [task.id]);
  await pool.query(`INSERT INTO cloud_browser_runs
    (task_id,slot,status,create_key,max_seconds,session_id,create_dispatched,stop_requested,billing_status)
    VALUES($1,1,'release_pending',$2,60,$3,true,true,'review_required')`, [task.id, randomUUID(), sessionId]);
  return { task, sessionId };
}

async function deferCloseForReleaseConfirmation(repo: Repository, taskId: string, jobId: string, workerId: string) {
  const claimed = await repo.claimJob(workerId, 45, 12);
  assert.ok(claimed);
  assert.equal(claimed.id, jobId);
  assert.equal(claimed.kind, 'close');
  await repo.deferJob(claimed, 45, 'release_confirmation');
}

async function confirmCloseReleased(repo: Repository, pool: Pool, taskId: string, jobId: string,
  sessionId: string, workerId: string) {
  await pool.query("UPDATE cloud_jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1 AND task_id=$2", [jobId, taskId]);
  const claimed = await repo.claimJob(workerId, 45, 12);
  assert.ok(claimed);
  assert.equal(claimed.id, jobId);
  await repo.updateBrowser(claimed, { status: 'released', sessionId });
  await repo.completeJob(claimed, { ok: true, cleanup: { status: 'released' } }, { taskStatus: 'done' });
}

test('external reporting pages actor-scoped work and keeps business, browser and billing states distinct', { skip }, async t => {
  const { repo, pool, start } = await fixture(t);
  const current = await start(owner, 'Own running task');
  const finished = await start(owner, 'Own finished task');
  const hiddenSibling = await start(sibling, 'Sibling task');
  const hiddenOrg = await start(foreign, 'Foreign org task');
  const hiddenManaged = await start(owner, 'Managed task');
  const hiddenAgent = (await repo.createTask({ ...owner, role: 'admin' }, { title: 'Model task', goal: 'Do work', mode: 'agent',
    idempotencyKey: 'fixture-model-task' })).task;
  await pool.query(`UPDATE cloud_tasks SET status=CASE WHEN id=$2 THEN 'done' ELSE 'running' END,
    created_at=CASE WHEN id=$2 THEN timestamptz '2026-11-17 03:00:00.123456+00'
      ELSE timestamptz '2026-11-17 03:00:00.123457+00' END WHERE id IN ($1,$2)`, [current.id, finished.id]);
  await pool.query("UPDATE cloud_tasks SET purpose='publication' WHERE id=$1", [hiddenManaged.id]);
  await pool.query(`INSERT INTO cloud_browser_runs(task_id,slot,status,create_key,max_seconds,session_id,billing_status)
    VALUES($1,1,'release_pending',$2,60,'source-provider-session-private','review_required')`, [finished.id, randomUUID()]);

  const one = await dispatch(repo, owner, 'external.task.list', { status: 'all', limit: 1 }, settings);
  assert.ok('tasks' in one);
  assert.deepEqual(one.tasks.map(task => task.id), [current.id]);
  assert.ok(one.nextCursor);
  await pool.query('UPDATE cloud_tasks SET updated_at=clock_timestamp() WHERE id=$1', [finished.id]);
  const two = await dispatch(repo, owner, 'external.task.list', { limit: 1, before: one.nextCursor }, settings);
  assert.ok('tasks' in two);
  assert.deepEqual(two.tasks.map(task => task.id), [finished.id]);
  assert.equal(two.nextCursor, undefined);
  assert.equal(two.tasks[0].status, 'done');
  assert.equal(two.tasks[0].browser?.status, 'release_pending');
  assert.equal(two.tasks[0].browser?.billingStatus, 'review_required');
  assert.doesNotMatch(JSON.stringify(two), /source-provider-session-private|createKey/);
  const filtered = await dispatch(repo, { ...owner, role: 'admin' }, 'external.task.list', { status: 'done' }, settings);
  assert.ok('tasks' in filtered);
  assert.deepEqual(filtered.tasks.map(task => task.id), [finished.id]);
  const allAsAdmin = await dispatch(repo, { ...owner, role: 'admin' }, 'external.task.list', {}, settings);
  assert.ok('tasks' in allAsAdmin);
  assert.deepEqual(allAsAdmin.tasks.map(task => task.id), [current.id, finished.id]);
  assert.equal(catalog(false).commands.includes('external.task.list'), true);
  assert.equal(catalog(false).commands.includes('external.task.events'), true);
  await assert.rejects(dispatch(repo, owner, 'external.task.list', { limit: 101 }, settings), ZodError);
  await assert.rejects(dispatch(repo, owner, 'external.task.events', { externalTaskId: current.id, after: 'NaN' }, settings), ZodError);
  await assert.rejects(dispatch(repo, owner, 'external.task.events', { externalTaskId: current.id, after: '9223372036854775808' }, settings), ZodError);
  for (const task of [hiddenSibling, hiddenOrg, hiddenManaged, hiddenAgent]) {
    await assert.rejects(dispatch(repo, { ...owner, role: 'admin' }, 'external.task.events', { externalTaskId: task.id }, settings),
      { code: 'task_not_found' });
  }
});

test('MCP discovers reporting tools and pages safe event summaries through the actual SDK transport', { skip }, async t => {
  const { repo, pool, start } = await fixture(t);
  const task = await start(owner, 'Owner MCP task');
  const hidden = await start(sibling, 'Sibling MCP task');
  await pool.query(`INSERT INTO cloud_task_events (task_id,type,data) VALUES
    ($1,'tool.started',$2::jsonb),($1,'tool.completed',$3::jsonb),($1,'browser.updated',$4::jsonb)`,
  [task.id, JSON.stringify({ name: 'read_page', url: 'https://secret-fixture.test/token=fixture-secret' }),
    JSON.stringify({ name: 'read_page', ok: true, code: 'fixture_ok', text: 'private-screen-output',
      args: { secret: 'fixture-secret' }, image: { mimeType: 'image/png', data: 'fixture-screenshot-token' } }),
    JSON.stringify({ status: 'released', billingStatus: 'settled', actualChargeCentipoints: 100,
      profileId: 'private-profile', controlUrl: 'wss://fixture.baizhi.cloud/cdp?token=fixture-secret' })]);
  const session = await connectMcp(repo, owner, false);
  const { client } = session;
  try {
    const { tools } = await client.listTools();
    assert.ok(tools.some(tool => tool.name === 'tasks_list'));
    assert.ok(tools.some(tool => tool.name === 'task_events'));
    assert.ok(tools.some(tool => tool.name === 'task_status'));
    const listed = await client.callTool({ name: 'tasks_list', arguments: { status: 'queued' } });
    assert.equal(listed.isError, false);
    assert.deepEqual((listed.structuredContent as List).tasks.map(entry => entry.id), [task.id]);

    const first = await client.callTool({ name: 'task_events', arguments: { externalTaskId: task.id, limit: 2 } });
    assert.equal(first.isError, false);
    const firstPage = first.structuredContent as Events;
    assert.deepEqual(firstPage.events.map(event => event.type), ['task.created', 'tool.started']);
    assert.equal(firstPage.nextAfter, firstPage.events.at(-1)?.id);
    const second = await client.callTool({ name: 'task_events', arguments: { externalTaskId: task.id, after: firstPage.nextAfter } });
    assert.equal(second.isError, false);
    const secondPage = second.structuredContent as Events;
    assert.deepEqual(secondPage.events.map(event => event.type), ['tool.completed', 'browser.updated']);
    assert.equal(secondPage.events[0].data.name, 'read_page');
    assert.equal(secondPage.events[1].data.status, 'released');
    assert.equal(secondPage.events[1].data.billingStatus, 'settled');
    assert.doesNotMatch(JSON.stringify([first, second]), /secret-fixture|fixture-secret|private-screen-output|fixture-screenshot-token|private-profile|wss:/);
    const empty = await client.callTool({ name: 'task_events', arguments: { externalTaskId: task.id, after: secondPage.nextAfter } });
    assert.deepEqual((empty.structuredContent as Events).events, []);
    assert.equal((empty.structuredContent as Events).nextAfter, secondPage.nextAfter);
    const denied = await client.callTool({ name: 'task_events', arguments: { externalTaskId: hidden.id } });
    assert.equal(denied.isError, true);
  } finally { await session.close(); }
});

test('HTTP task and job queries expose the latest browser wait and deduplicate repeated defer events', { skip }, async t => {
  const { repo, pool, start } = await fixture(t);
  const task = await start(owner, 'Deferred browser task');
  const workerId = 'fixture-wait-worker';
  const job = await enqueueWait(repo, owner, task.id, workerId, 'wait-browser-capacity', 30, 'browser_capacity');
  const firstJob = await repo.getJob(owner, task.id, job.id);
  assert.ok(firstJob?.browserWait);
  const firstWait = firstJob.browserWait;
  assert.equal(firstWait.reason, 'browser_capacity');
  assert.ok(Number.isFinite(Date.parse(firstWait.retryAt)));

  const pending = await dispatch(repo, owner, 'external.job.get', { externalTaskId: task.id, jobId: job.id }, settings);
  assert.ok('pending' in pending);
  assert.equal(pending.pending, true);
  assert.equal(pending.status, 'queued');
  assert.deepEqual(pending.browserWait, firstWait);
  const taskStatus = await dispatch(repo, owner, 'external.task.get', { externalTaskId: task.id }, settings);
  assert.ok('task' in taskStatus && taskStatus.task);
  assert.deepEqual(taskStatus.task.browserWait, firstWait);
  const listed = await dispatch(repo, owner, 'external.task.list', {}, settings);
  assert.ok('tasks' in listed);
  assert.deepEqual(listed.tasks.find(entry => entry.id === task.id)?.browserWait, firstWait);

  await reclaimWait(repo, pool, task.id, job.id, workerId, 90, 'browser_capacity');
  const latestJob = await repo.getJob(owner, task.id, job.id);
  assert.ok(latestJob?.browserWait);
  const latestWait = latestJob.browserWait;
  assert.equal(latestWait.reason, 'browser_capacity');
  assert.ok(Date.parse(latestWait.retryAt) > Date.parse(firstWait.retryAt));
  const latestStatus = await dispatch(repo, owner, 'external.task.get', { externalTaskId: task.id }, settings);
  assert.ok('task' in latestStatus && latestStatus.task);
  assert.deepEqual(latestStatus.task.browserWait, latestWait);
  const latestPending = await dispatch(repo, owner, 'external.job.get', { externalTaskId: task.id, jobId: job.id }, settings);
  assert.ok('pending' in latestPending);
  assert.deepEqual(latestPending.browserWait, latestWait);

  const events = await dispatch(repo, owner, 'external.task.events', { externalTaskId: task.id }, settings);
  assert.ok('events' in events && events.events);
  const deferred = events.events.filter(event => event.type === 'task.deferred');
  assert.equal(deferred.length, 1, 'a continuous wait with the same reason emits its first event once');
  assert.deepEqual(deferred[0].data, { jobId: job.id, reason: 'browser_capacity', retryAt: firstWait.retryAt });

  await reclaimWait(repo, pool, task.id, job.id, workerId, 60, 'provider_throttled');
  const changed = await repo.getJob(owner, task.id, job.id);
  assert.ok(changed?.browserWait);
  assert.equal(changed.browserWait.reason, 'provider_throttled');
  const changedEvents = await dispatch(repo, owner, 'external.task.events', { externalTaskId: task.id }, settings);
  assert.ok('events' in changedEvents && changedEvents.events);
  const changedDeferrals = changedEvents.events.filter(event => event.type === 'task.deferred');
  assert.equal(changedDeferrals.length, 2, 'a distinct wait reason begins a new deferred event');
  assert.deepEqual(changedDeferrals[1].data, { jobId: job.id, reason: 'provider_throttled', retryAt: changed.browserWait.retryAt });

  const close = await repo.enqueue(owner, task.id, { kind: 'close', requestId: 'stop-waited-browser',
    payload: { status: 'cancelled', summary: 'cancel the deferred task' } });
  const closeJob = await repo.claimJob(workerId, 45, 12);
  assert.ok(closeJob);
  assert.equal(closeJob.id, close.id);
  await repo.completeJob(closeJob, { ok: true }, { taskStatus: 'cancelled', summary: 'cancelled' });
  const stopped = await repo.getTask(owner, task.id);
  assert.ok(stopped);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.browserWait, undefined);
  const stoppedAction = await repo.getJob(owner, task.id, job.id);
  assert.ok(stoppedAction);
  assert.equal(stoppedAction.status, 'failed');
  assert.equal(stoppedAction.browserWait, undefined);
  const stoppedStatus = await dispatch(repo, owner, 'external.task.get', { externalTaskId: task.id }, settings);
  assert.ok('task' in stoppedStatus && stoppedStatus.task);
  assert.equal(stoppedStatus.task.browserWait, undefined);
  const stoppedList = await dispatch(repo, owner, 'external.task.list', {}, settings);
  assert.ok('tasks' in stoppedList);
  assert.equal(stoppedList.tasks.find(entry => entry.id === task.id)?.browserWait, undefined);
  const stoppedPending = await dispatch(repo, owner, 'external.job.get', { externalTaskId: task.id, jobId: job.id }, settings);
  assert.equal('pending' in stoppedPending, false);
  assert.equal('browserWait' in stoppedPending, false);
});

test('MCP task, list, job and event queries expose one consistent browser wait object', { skip }, async t => {
  const { repo, start } = await fixture(t);
  const task = await start(owner, 'MCP deferred browser task');
  const workerId = 'fixture-mcp-wait-worker';
  const job = await enqueueWait(repo, owner, task.id, workerId, 'wait-control-pending', 45, 'control_pending');
  const stored = await repo.getJob(owner, task.id, job.id);
  assert.ok(stored?.browserWait);
  const expectedWait = stored.browserWait;

  const session = await connectMcp(repo, owner, false);
  const { client } = session;
  try {
    const taskResult = await client.callTool({ name: 'task_status', arguments: { externalTaskId: task.id } });
    assert.equal(taskResult.isError, false);
    const taskResponse = taskResult.structuredContent as { task: Task };
    assert.deepEqual(taskResponse.task.browserWait, expectedWait);

    const listResult = await client.callTool({ name: 'tasks_list', arguments: { status: 'running' } });
    assert.equal(listResult.isError, false);
    const listed = (listResult.structuredContent as List).tasks.find(entry => entry.id === task.id);
    assert.deepEqual(listed?.browserWait, expectedWait);

    const jobResult = await client.callTool({ name: 'job_status', arguments: { externalTaskId: task.id, jobId: job.id } });
    assert.equal(jobResult.isError, false);
    const pending = jobResult.structuredContent as { pending: boolean; jobId: string; status: string; browserWait?: unknown };
    assert.equal(pending.pending, true);
    assert.equal(pending.status, 'queued');
    assert.equal(pending.jobId, job.id);
    assert.deepEqual(pending.browserWait, expectedWait);

    const eventResult = await client.callTool({ name: 'task_events', arguments: { externalTaskId: task.id } });
    assert.equal(eventResult.isError, false);
    const eventPage = eventResult.structuredContent as Events;
    const deferred = eventPage.events.filter(event => event.type === 'task.deferred');
    assert.equal(deferred.length, 1);
    assert.deepEqual(deferred[0].data, { jobId: job.id, reason: 'control_pending', retryAt: expectedWait.retryAt });
  } finally { await session.close(); }
});

test('HTTP task_end and original job expose release confirmation consistently until release is confirmed', { skip }, async t => {
  const { repo, pool, start } = await fixture(t);
  const { task, sessionId } = await prepareFinishedTaskWithPendingBrowser(pool, start, 'HTTP release confirmation');
  const request = { externalTaskId: task.id, status: 'done', summary: 'saved result', requestId: 'http-close-release-check' };
  const initial = await dispatch(repo, owner, 'external.task.end', request, { ...settings, timeoutMs: 0 });
  const initialReceipt = initial as { pending?: boolean; jobId?: string; status?: string; browserWait?: BrowserWait; task?: Task };
  assert.equal(initialReceipt.pending, true);
  assert.equal(initialReceipt.status, 'queued');
  assert.ok(initialReceipt.jobId);
  assert.equal(initialReceipt.task?.id, task.id);
  assert.equal(initialReceipt.task?.status, 'done');
  assert.equal(initialReceipt.task?.browser?.status, 'release_pending');
  assert.equal(initialReceipt.browserWait, undefined, 'a queued close has no retry time until the first release attempt is deferred');
  assert.equal(initialReceipt.task?.browserWait, undefined);
  const closeRow = await queuedJob(pool, task.id, request.requestId);
  assert.equal(closeRow.id, initialReceipt.jobId);
  assert.equal(closeRow.kind, 'close');

  await deferCloseForReleaseConfirmation(repo, task.id, closeRow.id, 'http-release-worker');
  const pendingEnd = await dispatch(repo, owner, 'external.task.end', request, { ...settings, timeoutMs: 0 });
  const endReceipt = pendingEnd as { pending?: boolean; jobId?: string; status?: string; browserWait?: BrowserWait; task?: Task };
  assert.equal(endReceipt.jobId, closeRow.id, 'an idempotent end call keeps pointing at the original close job');
  assert.equal(endReceipt.pending, true);
  assert.equal(endReceipt.status, 'queued');
  const expectedWait = endReceipt.browserWait;
  assert.ok(expectedWait);
  assert.equal(expectedWait.reason, 'release_confirmation');
  assert.ok(expectedWait.retryAt);
  assert.ok(Number.isFinite(Date.parse(expectedWait.retryAt)));
  assert.deepEqual(endReceipt.task?.browserWait, expectedWait);

  const pendingJob = await dispatch(repo, owner, 'external.job.get', { externalTaskId: task.id, jobId: closeRow.id }, settings);
  const jobReceipt = pendingJob as { pending?: boolean; jobId?: string; status?: string; browserWait?: BrowserWait };
  assert.equal(jobReceipt.pending, true);
  assert.equal(jobReceipt.jobId, closeRow.id);
  assert.equal(jobReceipt.status, 'queued');
  assert.deepEqual(jobReceipt.browserWait, expectedWait);

  const taskStatus = await dispatch(repo, owner, 'external.task.get', { externalTaskId: task.id }, settings);
  assert.ok('task' in taskStatus && taskStatus.task);
  assert.equal(taskStatus.task.status, 'done');
  assert.equal(taskStatus.task.browser?.status, 'release_pending');
  assert.deepEqual(taskStatus.task.browserWait, expectedWait);
  const listed = await dispatch(repo, owner, 'external.task.list', { status: 'done' }, settings);
  assert.ok('tasks' in listed);
  const listedTask = listed.tasks.find(entry => entry.id === task.id);
  assert.ok(listedTask);
  assert.deepEqual(listedTask.browserWait, expectedWait);
  const history = await dispatch(repo, owner, 'external.task.events', { externalTaskId: task.id }, settings);
  assert.ok('events' in history && history.events);
  const waitingEvent = history.events.find(event => event.type === 'task.deferred' && event.data.reason === 'release_confirmation');
  assert.ok(waitingEvent);
  assert.deepEqual(waitingEvent.data, { jobId: closeRow.id, reason: 'release_confirmation', retryAt: expectedWait.retryAt });
  assert.doesNotMatch(JSON.stringify([initial, pendingEnd, pendingJob, taskStatus, listed, history]),
    /private-provider-session-release-check|createKey|sessionId|create_key/);

  await confirmCloseReleased(repo, pool, task.id, closeRow.id, sessionId, 'http-release-worker');
  const finishedEnd = await dispatch(repo, owner, 'external.task.end', request, { ...settings, timeoutMs: 0 });
  const finishedReceipt = finishedEnd as { pending?: boolean; jobId?: string; cleanup?: { status?: string }; task?: Task };
  assert.equal(finishedReceipt.pending, undefined);
  assert.equal(finishedReceipt.jobId, closeRow.id);
  assert.equal(finishedReceipt.cleanup?.status, 'released');
  assert.equal(finishedReceipt.task?.browser?.status, 'released');
  assert.equal(finishedReceipt.task?.browserWait, undefined);
  const finishedJob = await dispatch(repo, owner, 'external.job.get', { externalTaskId: task.id, jobId: closeRow.id }, settings);
  assert.equal((finishedJob as { cleanup?: { status?: string } }).cleanup?.status, 'released');
  const finishedTask = await dispatch(repo, owner, 'external.task.get', { externalTaskId: task.id }, settings);
  assert.ok('task' in finishedTask && finishedTask.task);
  assert.equal(finishedTask.task.browser?.status, 'released');
  assert.equal(finishedTask.task.browserWait, undefined);
  const finishedList = await dispatch(repo, owner, 'external.task.list', { status: 'done' }, settings);
  assert.ok('tasks' in finishedList);
  assert.equal(finishedList.tasks.find(entry => entry.id === task.id)?.browserWait, undefined);
  const finishedHistory = await dispatch(repo, owner, 'external.task.events', { externalTaskId: task.id }, settings);
  assert.ok('events' in finishedHistory && finishedHistory.events);
  assert.ok(finishedHistory.events.some(event => event.type === 'browser.updated' && event.data.status === 'released'));
  assert.ok(finishedHistory.events.some(event => event.type === 'task.deferred' && event.data.reason === 'release_confirmation'),
    'event history retains the wait event while current task/job state clears it');
  assert.doesNotMatch(JSON.stringify([finishedEnd, finishedJob, finishedTask, finishedList, finishedHistory]),
    /private-provider-session-release-check|createKey|sessionId|create_key/);
});

test('HTTP and MCP expose an event-driven close without inventing a retry time or a supplier release', { skip, timeout: 30_000 }, async t => {
  const { repo, pool, start } = await fixture(t);
  const task = await start(owner, 'waiting for original create');
  const openJob = await repo.enqueueExternal(owner, task.id, { kind: 'tool', requestId: 'missing-create-receipt',
    payload: { name: BROWSER_START_JOB, args: {}, target: BROWSER_TARGET } });
  const opening = await repo.claimJob('original-dispatch', 30, 1);
  assert.equal(opening?.id, openJob.id);
  const original = await repo.reserveBrowser(opening, 1, 120);
  assert.ok(original);
  await repo.updateBrowser(opening, { createDispatched: true, createChecks: 1 });
  await repo.completeJob(opening, { ok: false, code: 'cloud_browser_create_unknown' }, { failed: true });

  const input = { externalTaskId: task.id, status: 'cancelled', requestId: 'close-missing-create' };
  await dispatch(repo, owner, 'external.task.end', input, { ...settings, timeoutMs: 0 });
  const closeRow = await queuedJob(pool, task.id, input.requestId);
  const closing = await repo.claimJob(opening.workerId, 30, 1);
  assert.equal(closing?.id, closeRow.id);
  const browsers = createBrowsers(repo, undefined, { providerLimit: 1, maxSeconds: 120, activeActor: async () => true });
  await browsers.closeTask(closing, new AbortController().signal);
  assert.equal(await repo.claimJob('other-close', 30, 1), null);
  assert.equal((await repo.capacity()).used, 1);

  const expected = { reason: 'release_confirmation', awaitingCreateReceipt: true };
  const http = await dispatch(repo, owner, 'external.task.end', input, { ...settings, timeoutMs: 30_000 });
  const receipt = http as { pending?: boolean; jobId?: string; cleanup?: unknown; browserWait?: BrowserWait; task?: Task };
  assert.equal(receipt.pending, true);
  assert.equal(receipt.jobId, closeRow.id);
  assert.equal(receipt.cleanup, undefined);
  assert.deepEqual(receipt.browserWait, expected);
  assert.deepEqual(receipt.task?.browserWait, expected);

  const session = await connectMcp(repo, owner, false);
  t.after(() => session.close());
  const query = { externalTaskId: task.id, jobId: closeRow.id };
  const mcpJob = (await session.client.callTool({ name: 'job_status', arguments: query })).structuredContent as
    { pending?: boolean; browserWait?: BrowserWait } | undefined;
  assert.equal(mcpJob?.pending, true);
  assert.deepEqual(mcpJob.browserWait, expected);
  const mcpList = (await session.client.callTool({ name: 'tasks_list', arguments: {} })).structuredContent as List;
  assert.deepEqual(mcpList.tasks.find(item => item.id === task.id)?.browserWait, expected);
  const events = (await session.client.callTool({ name: 'task_events', arguments: { externalTaskId: task.id } })).structuredContent as Events;
  assert.deepEqual(events.events.find(event => event.type === 'task.deferred')?.data, { jobId: closeRow.id, ...expected });

  const sessionId = 'private-late-create-receipt';
  await repo.rememberBrowserCreateReceipt(opening, original.createKey, sessionId);
  const due = await repo.claimJob('awakened-close', 30, 1);
  assert.equal(due?.id, closeRow.id);
  assert.equal((await repo.capacity()).used, 1);
  await repo.updateBrowser(due, { status: 'released', sessionId });
  await repo.completeJob(due, { ok: true, cleanup: { status: 'released' } }, { taskStatus: 'cancelled' });
  const finished = (await session.client.callTool({ name: 'job_status', arguments: query })).structuredContent as
    { cleanup?: { status: string }; browserWait?: BrowserWait } | undefined;
  assert.deepEqual(finished?.cleanup, { status: 'released' });
  assert.equal(finished.browserWait, undefined);
  assert.equal((await repo.capacity()).used, 0);
  const output = JSON.stringify([http, mcpJob, mcpList, events, finished]);
  assert.ok(!output.includes(sessionId) && !output.includes(original.createKey));
});

test('MCP task_end and task/job/list/event queries share release confirmation and clear current wait after release', { skip }, async t => {
  const { repo, pool, start } = await fixture(t);
  const { task, sessionId } = await prepareFinishedTaskWithPendingBrowser(pool, start, 'MCP release confirmation');
  const requestId = 'mcp-close-release-check';
  const session = await connectMcp(repo, owner, false);
  try {
    const endPromise = session.client.callTool({ name: 'task_end', arguments: {
      externalTaskId: task.id, status: 'done', requestId,
    } });
    const closeRow = await queuedJob(pool, task.id, requestId);
    assert.equal(closeRow.kind, 'close');
    await deferCloseForReleaseConfirmation(repo, task.id, closeRow.id, 'mcp-release-worker');
    const endResult = await endPromise;
    assert.equal(endResult.isError, false);
    const endedPending = endResult.structuredContent as { pending?: boolean; jobId?: string; status?: string;
      browserWait?: BrowserWait; task?: Task };
    assert.equal(endedPending.pending, true);
    assert.equal(endedPending.jobId, closeRow.id);
    assert.equal(endedPending.status, 'queued');
    assert.equal(endedPending.browserWait?.reason, 'release_confirmation');
    assert.equal(endedPending.task?.status, 'done');
    assert.equal(endedPending.task?.browser?.status, 'release_pending');
    assert.deepEqual(endedPending.task?.browserWait, endedPending.browserWait);

    const stored = await repo.getJob(owner, task.id, closeRow.id);
    assert.ok(stored?.browserWait);
    const expectedWait = stored.browserWait;
    assert.equal(expectedWait.reason, 'release_confirmation');

    const jobResult = await session.client.callTool({ name: 'job_status', arguments: { externalTaskId: task.id, jobId: closeRow.id } });
    assert.equal(jobResult.isError, false);
    const job = jobResult.structuredContent as { pending?: boolean; jobId?: string; status?: string; browserWait?: BrowserWait };
    assert.equal(job.pending, true);
    assert.equal(job.jobId, closeRow.id);
    assert.equal(job.status, 'queued');
    assert.deepEqual(job.browserWait, expectedWait);

    const taskResult = await session.client.callTool({ name: 'task_status', arguments: { externalTaskId: task.id } });
    assert.equal(taskResult.isError, false);
    const taskResponse = taskResult.structuredContent as { task: Task };
    assert.equal(taskResponse.task.status, 'done');
    assert.equal(taskResponse.task.browser?.status, 'release_pending');
    assert.deepEqual(taskResponse.task.browserWait, expectedWait);
    const listResult = await session.client.callTool({ name: 'tasks_list', arguments: { status: 'done' } });
    assert.equal(listResult.isError, false);
    const listed = (listResult.structuredContent as List).tasks.find(entry => entry.id === task.id);
    assert.deepEqual(listed?.browserWait, expectedWait);
    const eventResult = await session.client.callTool({ name: 'task_events', arguments: { externalTaskId: task.id } });
    assert.equal(eventResult.isError, false);
    const eventPage = eventResult.structuredContent as Events;
    const waitingEvent = eventPage.events.find(event => event.type === 'task.deferred' && event.data.reason === 'release_confirmation');
    assert.ok(waitingEvent);
    assert.deepEqual(waitingEvent.data, { jobId: closeRow.id, reason: 'release_confirmation', retryAt: expectedWait.retryAt });
    assert.doesNotMatch(JSON.stringify([jobResult, taskResult, listResult, eventResult]),
      /private-provider-session-release-check|createKey|sessionId|create_key/);

    await confirmCloseReleased(repo, pool, task.id, closeRow.id, sessionId, 'mcp-release-worker');
    const finishedEndResult = await session.client.callTool({ name: 'task_end', arguments: {
      externalTaskId: task.id, status: 'done', requestId,
    } });
    assert.equal(finishedEndResult.isError, false);
    const ended = finishedEndResult.structuredContent as { pending?: boolean; jobId?: string; cleanup?: { status?: string }; task?: Task };
    assert.equal(ended.pending, undefined);
    assert.equal(ended.jobId, closeRow.id, 'task_end returns the same close job that was observed while pending');
    assert.equal(ended.cleanup?.status, 'released');
    assert.equal(ended.task?.browser?.status, 'released');
    assert.equal(ended.task?.browserWait, undefined);

    const finalJobResult = await session.client.callTool({ name: 'job_status', arguments: { externalTaskId: task.id, jobId: closeRow.id } });
    assert.equal(finalJobResult.isError, false);
    const finalJob = finalJobResult.structuredContent as { pending?: boolean; cleanup?: { status?: string }; browserWait?: BrowserWait };
    assert.equal(finalJob.pending, undefined);
    assert.equal(finalJob.cleanup?.status, 'released');
    assert.equal(finalJob.browserWait, undefined);
    const finalTaskResult = await session.client.callTool({ name: 'task_status', arguments: { externalTaskId: task.id } });
    assert.equal(finalTaskResult.isError, false);
    const finalTask = (finalTaskResult.structuredContent as { task: Task }).task;
    assert.equal(finalTask.browser?.status, 'released');
    assert.equal(finalTask.browserWait, undefined);
    const finalListResult = await session.client.callTool({ name: 'tasks_list', arguments: { status: 'done' } });
    assert.equal(finalListResult.isError, false);
    assert.equal((finalListResult.structuredContent as List).tasks.find(entry => entry.id === task.id)?.browserWait, undefined);
    const finalEvents = await session.client.callTool({ name: 'task_events', arguments: { externalTaskId: task.id } });
    assert.equal(finalEvents.isError, false);
    const finalEventPage = finalEvents.structuredContent as Events;
    assert.ok(finalEventPage.events.some(event => event.type === 'browser.updated' && event.data.status === 'released'));
    assert.ok(finalEventPage.events.some(event => event.type === 'task.deferred' && event.data.reason === 'release_confirmation'));
    assert.doesNotMatch(JSON.stringify([endResult, finishedEndResult, finalJobResult, finalTaskResult, finalListResult, finalEvents]),
      /private-provider-session-release-check|createKey|sessionId|create_key/);
  } finally {
    await session.close();
  }
});

test('HTTP and MCP explicitly record a later read against the original uncertain write', { skip, timeout: 45_000 }, async t => {
  const { repo, pool, start } = await fixture(t);
  const task = await start(owner, 'Verify an uncertain page action');
  const writeRequestId = 'uncertain-original-click';
  const write = await dispatch(repo, owner, 'agent.tool', {
    externalTaskId: task.id, name: 'click', args: { tabId: 1, selector: '#save' }, requestId: writeRequestId,
  }, { browserConfigured: true, timeoutMs: 0 });
  assert.ok('pending' in write && write.pending);
  const writeRow = await queuedJob(pool, task.id, writeRequestId);
  const writer = await repo.claimJob('external-write-review-worker', 45, 12);
  assert.ok(writer);
  assert.equal(writer.id, writeRow.id);
  await repo.completeJob(writer, { ok: false, code: 'click_uncertain', effect: { uncertain: true }, text: 'private click detail' }, { failed: true });

  const readRequestId = 'read-original-after-click';
  const readPending = await dispatch(repo, owner, 'agent.tool', {
    externalTaskId: task.id, name: 'read_page', args: { tabId: 1 }, requestId: readRequestId,
  }, { browserConfigured: true, timeoutMs: 0 });
  assert.ok('pending' in readPending && readPending.pending);
  const readRow = await queuedJob(pool, task.id, readRequestId);
  const reader = await repo.claimJob('external-write-review-worker', 45, 12);
  assert.ok(reader);
  assert.equal(reader.id, readRow.id);
  await repo.completeJob(reader, { ok: true, data: { url: 'https://example.invalid/original', title: 'Original page read' } });

  const unresolved = await repo.getExternalTask(owner, task.id);
  assert.deepEqual(unresolved?.externalWriteReview, { jobId: writeRow.id, name: 'click' },
    'a successful read receipt alone is not a verification record');
  const reviewArgs = { externalTaskId: task.id, jobId: writeRow.id, readJobId: readRow.id, outcome: 'applied', expectedAttempt: 1 };
  await assert.rejects(dispatch(repo, owner, 'external.task.verify_action', { ...reviewArgs, extra: 'not accepted' }, settings), ZodError);
  await assert.rejects(dispatch(repo, owner, 'external.task.verify_action', { ...reviewArgs, jobId: 'not-a-uuid' }, settings), ZodError);

  const otherTask = await start(owner, 'A different task cannot borrow the evidence');
  await assert.rejects(dispatch(repo, owner, 'external.task.verify_action', {
    ...reviewArgs, externalTaskId: otherTask.id,
  }, settings), { code: 'external_write_review_evidence_invalid' });
  await assert.rejects(dispatch(repo, sibling, 'external.task.verify_action', reviewArgs, settings), { code: 'task_not_found' });
  await assert.rejects(dispatch(repo, { ...owner, actorId: 'different-admin', role: 'admin' },
    'external.task.verify_action', reviewArgs, settings), { code: 'task_not_found' });

  // Admin HTTP may verify only when it is still the actor that created the task.
  const first = await dispatch(repo, { ...owner, role: 'admin' }, 'external.task.verify_action', reviewArgs, settings);
  const firstReceipt = first as { ok: boolean; event: string; jobId: string; readJobId: string; outcome: string; verifiedAt: string; replayed: boolean };
  assert.deepEqual(firstReceipt, { ok: true, event: 'external.write.verified', jobId: writeRow.id, readJobId: readRow.id,
    outcome: 'applied', verifiedAt: firstReceipt.verifiedAt, replayed: false });

  const session = await connectMcp(repo, owner, false);
  try {
    const { tools } = await session.client.listTools();
    const verifyTool = tools.find(tool => tool.name === 'task_verify_action');
    assert.ok(verifyTool, 'MCP advertises the verification action');
    assert.deepEqual(verifyTool.inputSchema.required, ['externalTaskId', 'jobId', 'readJobId', 'outcome']);
    assert.deepEqual(verifyTool.inputSchema.properties?.outcome, { type: 'string', enum: ['applied', 'not_applied'] });
    assert.equal(verifyTool.inputSchema.additionalProperties, false);

    const badMcp = await session.client.callTool({ name: 'task_verify_action', arguments: { ...reviewArgs, untrusted: true } });
    assert.equal(badMcp.isError, true);
    assert.equal((badMcp.structuredContent as { code?: string }).code, 'invalid_args');
    const replay = await session.client.callTool({ name: 'task_verify_action', arguments: reviewArgs });
    assert.equal(replay.isError, false);
    assert.deepEqual(replay.structuredContent, { ok: true, event: 'external.write.verified', jobId: writeRow.id,
      readJobId: readRow.id, outcome: 'applied', verifiedAt: firstReceipt.verifiedAt, replayed: true });
    const status = await session.client.callTool({ name: 'task_status', arguments: { externalTaskId: task.id } });
    assert.equal(status.isError, false);
    assert.equal((status.structuredContent as { task: Task }).task.externalWriteReview, undefined);
    const events = await session.client.callTool({ name: 'task_events', arguments: { externalTaskId: task.id } });
    assert.equal(events.isError, false);
    assert.ok((events.structuredContent as Events).events.some(event => event.type === 'external.write.verified' &&
      event.data.jobId === writeRow.id && event.data.readJobId === readRow.id && event.data.outcome === 'applied'));
    assert.doesNotMatch(JSON.stringify([status, events]), /private click detail/);
  } finally { await session.close(); }
});

test('task end still releases after an uncertain write even when no verification was recorded', { skip }, async t => {
  const { repo, pool, start } = await fixture(t);
  const task = await start(owner, 'Release despite an unresolved write');
  const action = await repo.enqueueExternal(owner, task.id, {
    kind: 'tool', requestId: 'unresolved-write-before-end', payload: { name: 'click', args: { tabId: 1, selector: '#save' } },
  });
  const writer = await repo.claimJob('external-write-release-worker', 45, 12);
  assert.ok(writer);
  assert.equal(writer.id, action.id);
  await repo.completeJob(writer, { ok: false, code: 'click_uncertain', effect: { uncertain: true } }, { failed: true });

  const request = { externalTaskId: task.id, status: 'done', requestId: 'end-with-unreviewed-write' };
  const pending = await dispatch(repo, owner, 'external.task.end', request, { ...settings, timeoutMs: 0 });
  assert.ok('pending' in pending && pending.pending);
  const closeRow = await queuedJob(pool, task.id, request.requestId);
  await finishQueuedCloseWithoutBrowser(repo, pool, task.id, request.requestId, 'external-write-release-worker');
  const completed = await dispatch(repo, owner, 'external.task.end', request, { ...settings, timeoutMs: 0 });
  const completedReceipt = completed as unknown as { ok: boolean; jobId: string; cleanup: { status: string }; task?: Task };
  assert.equal(completedReceipt.jobId, closeRow.id);
  assert.equal(completedReceipt.cleanup.status, 'not_started');
  assert.equal(completedReceipt.task?.status, 'unknown', 'closing does not convert the unresolved business result to success');
  assert.deepEqual(completedReceipt.task?.externalWriteReview, { jobId: action.id, name: 'click' });
  await assert.rejects(dispatch(repo, owner, 'external.task.verify_action', {
    externalTaskId: task.id, jobId: action.id, readJobId: randomUUID(), outcome: 'not_applied', expectedAttempt: 1,
  }, settings), { code: 'task_closed' });
});

test('HTTP explicit browser start is durable, idempotent, actor-scoped and returns the task with pending receipts', { skip }, async t => {
  const { repo, pool, start } = await fixture(t);
  const task = await start(owner, 'HTTP explicit browser start');
  const noWait = { browserConfigured: true, timeoutMs: 0 };

  const pending = await dispatch(repo, owner, 'external.task.start', { externalTaskId: task.id }, noWait);
  assert.ok('pending' in pending && pending.pending);
  assert.ok('task' in pending && pending.task);
  assert.equal(pending.status, 'queued');
  assert.equal(pending.task.id, task.id);
  const startJob = await repo.getJob(owner, task.id, pending.jobId);
  assert.ok(startJob);
  assert.equal(startJob.kind, 'tool');
  assert.equal(startJob.requestId, 'browser:start');
  assert.deepEqual(startJob.payload, { name: 'browser_start', args: {}, target: BROWSER_TARGET });
  assert.equal(await repo.getBrowser(task.id), null, 'the durable start command does not create a provider run in the API process');

  const replay = await dispatch(repo, owner, 'external.task.start', { externalTaskId: task.id }, noWait);
  assert.ok('pending' in replay && replay.pending);
  assert.equal(replay.jobId, pending.jobId);
  const count = await pool.query<{ count: number }>('SELECT count(*)::integer AS count FROM cloud_jobs WHERE task_id=$1', [task.id]);
  assert.equal(count.rows[0].count, 1);

  const parameterKeyTask = await start(owner, 'HTTP parameter request key');
  const parameterKey = await dispatch(repo, owner, 'external.task.start', {
    externalTaskId: parameterKeyTask.id, requestId: 'explicit-start-parameter',
  }, noWait);
  assert.ok('pending' in parameterKey && parameterKey.pending);
  const parameterJob = await repo.getJob(owner, parameterKeyTask.id, parameterKey.jobId);
  assert.equal(parameterJob?.requestId, 'explicit-start-parameter');
  const parameterReplay = await dispatch(repo, owner, 'external.task.start', {
    externalTaskId: parameterKeyTask.id, requestId: 'explicit-start-parameter',
  }, noWait);
  assert.ok('pending' in parameterReplay && parameterReplay.pending);
  assert.equal(parameterReplay.jobId, parameterKey.jobId);

  const bodyKeyTask = await start(owner, 'HTTP body request key');
  const bodyKey = await dispatch(repo, owner, 'external.task.start', { externalTaskId: bodyKeyTask.id }, {
    ...noWait, requestId: 'http-body-start-key',
  });
  assert.ok('pending' in bodyKey && bodyKey.pending);
  const bodyJob = await repo.getJob(owner, bodyKeyTask.id, bodyKey.jobId);
  assert.equal(bodyJob?.requestId, 'http-body-start-key');

  const hidden = await start(sibling, 'Sibling start must remain private');
  await assert.rejects(dispatch(repo, sibling, 'external.task.start', { externalTaskId: task.id }, noWait), { code: 'task_not_found' });
  assert.equal((await repo.getJob(owner, task.id, pending.jobId))?.id, pending.jobId);
  const hiddenJobs = await pool.query<{ count: number }>('SELECT count(*)::integer AS count FROM cloud_jobs WHERE task_id=$1', [hidden.id]);
  assert.equal(hiddenJobs.rows[0].count, 0);

  for (const [key, value] of [['profileId', 'external-profile'], ['egressLineId', 'external-egress']] as const) {
    await assert.rejects(dispatch(repo, owner, 'external.task.begin', {
      title: `External cannot select ${key}`, goal: 'fixture', idempotencyKey: `forbidden-${key}`, [key]: value,
    }, noWait), { code: 'permission_denied' });
  }
});

test('MCP task_start and task_stop keep scope, queue receipt and cancellation semantics over the SDK transport', { skip }, async t => {
  const { repo, pool, start } = await fixture(t);
  const session = await connectMcp(repo, owner, true);
  const { client } = session;
  try {
    const { tools } = await client.listTools();
    const startTool = tools.find(tool => tool.name === 'task_start');
    const stopTool = tools.find(tool => tool.name === 'task_stop');
    const beginTool = tools.find(tool => tool.name === 'task_begin');
    assert.ok(startTool);
    assert.ok(stopTool);
    assert.ok(beginTool);
    assert.deepEqual(startTool.inputSchema.required, ['externalTaskId']);
    assert.ok(startTool.inputSchema.properties?.requestId);
    assert.equal('profileId' in (beginTool.inputSchema.properties ?? {}), false);
    assert.equal('egressLineId' in (beginTool.inputSchema.properties ?? {}), false);

    const deniedBinding = await client.callTool({ name: 'task_begin', arguments: {
      title: 'MCP cannot choose vendor resources', goal: 'fixture', idempotencyKey: 'mcp-forbidden-resource-binding',
      profileId: 'mcp-external-profile', egressLineId: 'mcp-external-egress',
    } });
    assert.equal(deniedBinding.isError, true);
    assert.equal((deniedBinding.structuredContent as { code?: string }).code, 'permission_denied');

    const task = await start(owner, 'MCP explicit browser start then stop');
    const siblingTask = await start(sibling, 'MCP hidden sibling task');
    const hidden = await client.callTool({ name: 'task_start', arguments: { externalTaskId: siblingTask.id } });
    assert.equal(hidden.isError, true);
    assert.equal((hidden.structuredContent as { code?: string }).code, 'task_not_found');
    const hiddenJobs = await pool.query<{ count: number }>('SELECT count(*)::integer AS count FROM cloud_jobs WHERE task_id=$1', [siblingTask.id]);
    assert.equal(hiddenJobs.rows[0].count, 0);

    const startPromise = client.callTool({ name: 'task_start', arguments: { externalTaskId: task.id, requestId: 'mcp-browser-start' } });
    const startRow = await queuedJob(pool, task.id, 'mcp-browser-start');
    assert.equal(startRow.kind, 'tool');
    assert.equal(startRow.status, 'queued');
    assert.deepEqual(startRow.payload, { name: 'browser_start', args: {}, target: BROWSER_TARGET });

    const stopPromise = client.callTool({ name: 'task_stop', arguments: {
      externalTaskId: task.id, summary: 'cancel before browser startup', requestId: 'mcp-browser-stop',
    } });
    const stopRow = await queuedJob(pool, task.id, 'mcp-browser-stop');
    assert.equal(stopRow.kind, 'close');
    assert.deepEqual(stopRow.payload, { status: 'cancelled', summary: 'cancel before browser startup' });
    const closer = await repo.claimJob('mcp-start-stop-fixture-worker', 45, 12);
    assert.ok(closer);
    assert.equal(closer.id, stopRow.id);
    await repo.completeJob(closer, { ok: true, cleanup: { status: 'not_started' } }, {
      taskStatus: 'cancelled', summary: 'cancel before browser startup',
    });

    const [startResult, stopResult] = await Promise.all([startPromise, stopPromise]);
    assert.equal(startResult.isError, true);
    const failedStart = startResult.structuredContent as { task?: Task; pending?: boolean; code?: string };
    assert.equal(failedStart.code, 'task_closed');
    assert.equal(failedStart.pending, undefined);
    assert.equal(failedStart.task?.id, task.id);
    assert.equal(failedStart.task?.status, 'cancelled');
    assert.equal(stopResult.isError, false);
    const stopped = stopResult.structuredContent as { task?: Task; pending?: boolean; cleanup?: { status?: string } };
    assert.equal(stopped.pending, undefined);
    assert.equal(stopped.task?.id, task.id);
    assert.equal(stopped.task?.status, 'cancelled');
    assert.equal(stopped.cleanup?.status, 'not_started');
    assert.equal((await repo.getJob(owner, task.id, startRow.id))?.status, 'failed');
    assert.equal((await repo.getBrowser(task.id)), null);
  } finally { await session.close(); }
});

test('MCP promptly returns the original start receipt when provider throttling exceeds the wait budget', { skip, timeout: 36_000 }, async t => {
  const { repo, pool, start } = await fixture(t);
  const task = await start(owner, 'MCP start with a known throttle wait');
  const args = { externalTaskId: task.id, expectedAttempt: 1, requestId: 'throttled-browser-start' };
  const session = await connectMcp(repo, owner, true);
  try {
    const response = session.client.callTool({ name: 'task_start', arguments: args }, undefined, { timeout: 1500 });
    void response.catch(() => {});
    const startRow = await queuedJob(pool, task.id, args.requestId);
    const claimed = await repo.claimJob('mcp-throttle-fixture-worker', 45, 12);
    assert.ok(claimed);
    assert.equal(claimed.id, startRow.id);
    await repo.deferJob(claimed, 120, 'provider_throttled');
    const wait = (await repo.getExternalJob(owner, task.id, claimed.id))?.browserWait;
    assert.equal(wait?.reason, 'provider_throttled');
    assert.ok(Date.parse(wait.retryAt) > Date.now() + 90_000);

    const started = await response;
    assert.equal(started.isError, false);
    const receipt = { ok: true, pending: true, jobId: claimed.id, status: 'queued', attempt: 1, browserWait: wait };
    assert.deepEqual(started.structuredContent, { ...receipt, event: 'external.task', task: await repo.getExternalTask(owner, task.id) });
    const polled = await session.client.callTool({ name: 'job_status', arguments: { externalTaskId: task.id, jobId: claimed.id } });
    assert.equal(polled.isError, false);
    assert.deepEqual(polled.structuredContent, { ...receipt, event: 'external.job' });

    const replay = await dispatch(repo, owner, 'external.task.start', args, { browserConfigured: true, timeoutMs: 2000 });
    assert.deepEqual(replay, started.structuredContent);
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM cloud_jobs WHERE task_id=$1', [task.id]);
    assert.deepEqual(rows, [{ id: claimed.id }]);
  } finally { await session.close(); }
});

test('MCP returns queued work within its wait budget while HTTP can still wait for the result', { skip, timeout: 45_000 }, async t => {
  const { repo, pool, start } = await fixture(t);
  const task = await start(owner, 'MCP start with no available Worker');
  const args = { externalTaskId: task.id, expectedAttempt: 1, requestId: 'queued-browser-start' };
  const session = await connectMcp(repo, owner, true);
  const controller = new AbortController();
  let http: Promise<unknown> | undefined;
  try {
    const response = session.client.callTool({ name: 'task_start', arguments: args }, undefined, { timeout: 8000 });
    void response.catch(() => {});
    const row = await queuedJob(pool, task.id, args.requestId);
    let httpSettled = false;
    http = dispatch(repo, owner, 'external.task.start', args, { browserConfigured: true, timeoutMs: 9000, signal: controller.signal })
      .finally(() => { httpSettled = true; });
    void http.catch(() => {});

    const pending = await response;
    assert.equal(pending.isError, false);
    const receipt = pending.structuredContent as { pending?: boolean; jobId?: string; attempt?: number; status?: string; browserWait?: BrowserWait };
    assert.equal(receipt.pending, true);
    assert.equal(receipt.jobId, row.id);
    assert.equal(receipt.attempt, 1);
    assert.equal(receipt.status, 'queued');
    assert.equal(receipt.browserWait, undefined);
    assert.equal(httpSettled, false);

    const claimed = await repo.claimJob('mcp-backlog-fixture-worker', 45, 12);
    assert.ok(claimed);
    assert.equal(claimed.id, row.id);
    const ready = { ok: true, text: 'fixture browser is ready' };
    await repo.completeJob(claimed, ready);
    assert.deepEqual(await http, { ...ready, event: 'external.task', jobId: row.id, attempt: 1, task: await repo.getExternalTask(owner, task.id) });

    const fast = { ...args, requestId: 'prompt-browser-start' };
    const fastResponse = session.client.callTool({ name: 'task_start', arguments: fast }, undefined, { timeout: 3000 });
    void fastResponse.catch(() => {});
    const fastRow = await queuedJob(pool, task.id, fast.requestId);
    const fastJob = await repo.claimJob('mcp-backlog-fixture-worker', 45, 12);
    assert.ok(fastJob);
    assert.equal(fastJob.id, fastRow.id);
    await repo.completeJob(fastJob, ready);
    const completed = await fastResponse;
    assert.equal(completed.isError, false);
    assert.deepEqual(completed.structuredContent, { ...ready, event: 'external.task', jobId: fastJob.id, attempt: 1,
      task: await repo.getExternalTask(owner, task.id) });
  } finally {
    controller.abort();
    await session.close();
    await http?.catch(() => {});
  }
});

test('MCP and HTTP expose delegated verification without leaking the original action', { skip, timeout: 45_000 }, async t => {
  const { pool, repo } = await fixture(t);
  const runtime = { browserConfigured: true, delegatedModel: { defaultEnabled: true, modelConfigured: true } };
  const started = await dispatch(repo, owner, 'agent.run',
    { title: '等待核对的委托任务', goal: '核对原动作', idempotencyKey: 'delegated-waiting' }, runtime);
  assert.ok('task' in started && started.task);
  const taskId = started.task.id;
  await pool.query("UPDATE cloud_tasks SET status='running' WHERE id=$1", [taskId]);
  await pool.query(`INSERT INTO cloud_browser_runs (task_id,slot,status,create_key,max_seconds,session_id)
    VALUES ($1,1,'ready',$2,60,'private-browser-session-marker')`, [taskId, randomUUID()]);
  await pool.query(`INSERT INTO cloud_task_execution (task_id,phase,revision,reason,checkpoint_ciphertext,updated_at)
    VALUES ($1,'verification_required',2,'unconfirmed_tool',convert_to(repeat('private-checkpoint-marker',3),'UTF8'),'2026-11-18T15:09:00Z')`,
  [taskId]);
  await pool.query(`INSERT INTO cloud_task_events (task_id,type,data) VALUES
    ($1,'agent.model.started','{"step":1,"content":"private-model-prompt","code":"private_model_reason"}'),
    ($1,'agent.usage','{"step":1,"tokens":21,"usage":{"total_tokens":21}}'),
    ($1,'agent.model.incomplete','{"step":1,"code":"model_output_length","content":"private-model-partial"}'),
    ($1,'agent.model.incomplete','{"step":-1,"code":"private_model_reason"}'),
    ($1,'task.execution.verification_required','{"phase":"verification_required","revision":2,"reason":"unconfirmed_tool","private":"private-event-marker"}'),
    ($1,'task.verification.ready','{"revision":2,"sessionId":"private-session-marker"}')`, [taskId]);

  const status = await dispatch(repo, owner, 'external.task.get', { externalTaskId: taskId }, runtime);
  assert.ok('task' in status && status.task);
  assert.equal(status.task.status, 'running');
  assert.equal(status.task.browser?.status, 'ready');
  assert.deepEqual(status.task.execution, {
    phase: 'verification_required', revision: 2, reason: 'unconfirmed_tool', updatedAt: '2026-11-18T15:09:00.000Z',
  });
  assert.doesNotMatch(JSON.stringify(status), /private-checkpoint-marker|checkpoint_ciphertext/);
  const history = await dispatch(repo, owner, 'external.task.events', { externalTaskId: taskId }, runtime);
  assert.ok('events' in history && history.events);
  assert.deepEqual(history.events.slice(-6).map(event => ({ type: event.type, data: event.data })), [
    { type: 'agent.model.started', data: { step: 1 } },
    { type: 'agent.usage', data: { step: 1, tokens: 21 } },
    { type: 'agent.model.incomplete', data: { step: 1, code: 'model_output_length' } },
    { type: 'agent.model.incomplete', data: {} },
    { type: 'task.execution.verification_required', data: { phase: 'verification_required', reason: 'unconfirmed_tool' } },
    { type: 'task.verification.ready', data: {} },
  ]);
  assert.doesNotMatch(JSON.stringify(history), /private-event-marker|private-session-marker/);

  const session = await connectMcp(repo, owner, true);
  try {
    const detail = await session.client.callTool({ name: 'task_status', arguments: { externalTaskId: taskId } });
    assert.equal(detail.isError, false);
    assert.deepEqual((detail.structuredContent as { task: Task }).task, status.task);
    const events = await session.client.callTool({ name: 'task_events', arguments: { externalTaskId: taskId } });
    assert.equal(events.isError, false);
    assert.deepEqual((events.structuredContent as Events).events, history.events);
    assert.doesNotMatch(JSON.stringify([detail, events]), /private-(?:browser|session|event|checkpoint|model)-|private_model_reason/);
  } finally { await session.close(); }
  await assert.rejects(dispatch(repo, sibling, 'external.task.get', { externalTaskId: taskId }, runtime), { code: 'task_not_found' });
  await assert.rejects(dispatch(repo, sibling, 'external.task.events', { externalTaskId: taskId }, runtime), { code: 'task_not_found' });
  await pool.query("UPDATE cloud_tasks SET status='unknown' WHERE id=$1", [taskId]);
  const ended = await dispatch(repo, owner, 'external.task.get', { externalTaskId: taskId }, runtime);
  assert.ok('task' in ended && ended.task);
  assert.equal(ended.task.status, 'unknown');
  assert.equal(ended.task.execution, undefined);
});

test('HTTP task_end validates item reports, preserves close idempotency and projects the final report only on task/job', { skip }, async t => {
  const { repo, pool, start } = await fixture(t);
  const invalidTask = await start(owner, 'Invalid item report');
  const invalidItems: unknown[] = [
    [{ title: '', status: 'done' }],
    [{ title: 'bad status', status: 'complete' }],
    [{ title: 'credentials', status: 'done', url: 'https://user:secret@result.invalid/' }],
    [{ title: 'long note', status: 'done', note: 'n'.repeat(201) }],
    [{ title: 'extra field', status: 'done', private: 'must reject' }],
    [{ title: 'long URL', status: 'done', url: 'https://result.invalid/' + 'x'.repeat(2048) }],
    Array.from({ length: 51 }, (_, index) => ({ title: `item ${index}`, status: 'done' })),
  ];
  for (let index = 0; index < invalidItems.length; index++) {
    await assert.rejects(dispatch(repo, owner, 'external.task.end', {
      externalTaskId: invalidTask.id, status: 'failed', requestId: `invalid-items-${index}`, items: invalidItems[index],
    }, settings), { code: 'invalid_items' });
  }
  await assert.rejects(dispatch(repo, owner, 'external.task.stop', {
    externalTaskId: invalidTask.id, requestId: 'stop-does-not-accept-items', items: [{ title: 'ignored', status: 'done' }],
  }, settings), { code: 'invalid_items' });
  const invalidCloseCount = await pool.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM cloud_jobs WHERE task_id=$1 AND kind='close'", [invalidTask.id]);
  assert.equal(invalidCloseCount.rows[0].count, 0, 'invalid reports and task_stop must not enqueue a close job');

  const task = await start(owner, 'Valid item report');
  const requestId = 'http-external-report-close';
  const items: ExternalItem[] = [
    { title: 'first verified result marker', status: 'done', url: 'https://results.invalid/item/1', note: 'read back' },
    { title: 'second failed result marker', status: 'failed' },
    { title: 'third unresolved result marker', status: 'unknown', url: 'http://results.invalid/item/3' },
  ];
  await assert.rejects(dispatch(repo, sibling, 'external.task.end', {
    externalTaskId: task.id, status: 'done', requestId: 'sibling-report', items,
  }, { ...settings, timeoutMs: 0 }), { code: 'task_not_found' });

  const request = { externalTaskId: task.id, status: 'done', summary: 'assistant completed the checklist', requestId, items };
  const pending = await dispatch(repo, owner, 'external.task.end', request, { ...settings, timeoutMs: 0 });
  assert.ok('pending' in pending && pending.pending);
  assert.equal(pending.task?.id, task.id);
  const closeRow = await queuedJob(pool, task.id, requestId);
  assert.equal(pending.jobId, closeRow.id);
  const replay = await dispatch(repo, owner, 'external.task.end', request, { ...settings, timeoutMs: 0 });
  assert.equal((replay as { jobId?: string }).jobId, closeRow.id);
  await assert.rejects(dispatch(repo, owner, 'external.task.end', { ...request, items: items.slice(0, 2) }, settings),
    { code: 'idempotency_conflict' });
  const closeCount = await pool.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM cloud_jobs WHERE task_id=$1 AND kind='close'", [task.id]);
  assert.equal(closeCount.rows[0].count, 1);

  const sameClose = await finishQueuedCloseWithoutBrowser(repo, pool, task.id, requestId, 'http-report-close-worker');
  assert.equal(sameClose.id, closeRow.id);
  const expected: ExternalTaskReport = { source: 'assistant', items, counts: { done: 1, failed: 1, unknown: 1 } };
  const finished = await dispatch(repo, owner, 'external.task.end', request, { ...settings, timeoutMs: 0 });
  const finishedReceipt = finished as { jobId?: string; cleanup?: { status?: string }; task?: Task };
  assert.equal(finishedReceipt.jobId, closeRow.id);
  assert.deepEqual(finishedReceipt.cleanup, { status: 'not_started' });
  assert.deepEqual(finishedReceipt.task?.externalReport, expected);
  const job = await dispatch(repo, owner, 'external.job.get', { externalTaskId: task.id, jobId: closeRow.id }, settings);
  assert.deepEqual((job as { externalReport?: ExternalTaskReport }).externalReport, expected);
  const taskStatus = await dispatch(repo, owner, 'external.task.get', { externalTaskId: task.id }, settings);
  assert.ok('task' in taskStatus && taskStatus.task);
  assert.deepEqual(taskStatus.task.externalReport, expected);
  const listed = await dispatch(repo, owner, 'external.task.list', { status: 'done' }, settings);
  assert.ok('tasks' in listed && listed.tasks);
  assert.equal(listed.tasks.find(entry => entry.id === task.id)?.externalReport, undefined);
  const events = await dispatch(repo, owner, 'external.task.events', { externalTaskId: task.id }, settings);
  assert.ok('events' in events && events.events);
  assert.doesNotMatch(JSON.stringify(events), /first verified result marker|results\.invalid|second failed result marker/);
});

test('MCP task_end returns the same completed close receipt with the assistant report, while task_stop and history stay bounded', { skip, timeout: 45_000 }, async t => {
  const { repo, pool, start } = await fixture(t);
  const task = await start(owner, 'MCP item report');
  const requestId = 'mcp-external-report-close';
  const items: ExternalItem[] = [
    { title: 'MCP item one marker', status: 'done', url: 'https://results.invalid/mcp/1' },
    { title: 'MCP item two marker', status: 'unknown', note: 'awaiting confirmation' },
  ];
  const session = await connectMcp(repo, owner, false);
  try {
    const { tools } = await session.client.listTools();
    const endTool = tools.find(tool => tool.name === 'task_end');
    const stopTool = tools.find(tool => tool.name === 'task_stop');
    assert.ok(endTool);
    assert.ok(stopTool);
    assert.ok('items' in (endTool.inputSchema.properties ?? {}));
    assert.equal('items' in (stopTool.inputSchema.properties ?? {}), false);

    const stopTask = await start(owner, 'MCP stop rejects items');
    const badStop = await session.client.callTool({ name: 'task_stop', arguments: {
      externalTaskId: stopTask.id, requestId: 'mcp-stop-with-items', items: [{ title: 'not allowed', status: 'done' }],
    } });
    assert.equal(badStop.isError, true);
    assert.equal((badStop.structuredContent as { code?: string }).code, 'invalid_items');
    const stopJobs = await pool.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM cloud_jobs WHERE task_id=$1 AND kind='close'", [stopTask.id]);
    assert.equal(stopJobs.rows[0].count, 0);

    const endPromise = session.client.callTool({ name: 'task_end', arguments: {
      externalTaskId: task.id, status: 'failed', summary: 'assistant reported two outcomes', requestId, items,
    } });
    const closeRow = await queuedJob(pool, task.id, requestId);
    assert.equal(closeRow.kind, 'close');
    await finishQueuedCloseWithoutBrowser(repo, pool, task.id, requestId, 'mcp-report-close-worker');
    const endResult = await endPromise;
    assert.equal(endResult.isError, false);
    const expected: ExternalTaskReport = { source: 'assistant', items, counts: { done: 1, failed: 0, unknown: 1 } };
    const ended = endResult.structuredContent as { jobId?: string; cleanup?: { status?: string }; task?: Task };
    assert.equal(ended.jobId, closeRow.id);
    assert.deepEqual(ended.cleanup, { status: 'not_started' });
    assert.deepEqual(ended.task?.externalReport, expected);

    const jobResult = await session.client.callTool({ name: 'job_status', arguments: { externalTaskId: task.id, jobId: closeRow.id } });
    assert.equal(jobResult.isError, false);
    assert.deepEqual((jobResult.structuredContent as { externalReport?: ExternalTaskReport }).externalReport, expected);
    const taskResult = await session.client.callTool({ name: 'task_status', arguments: { externalTaskId: task.id } });
    assert.equal(taskResult.isError, false);
    assert.deepEqual((taskResult.structuredContent as { task: Task }).task.externalReport, expected);

    const replay = await session.client.callTool({ name: 'task_end', arguments: {
      externalTaskId: task.id, status: 'failed', summary: 'assistant reported two outcomes', requestId, items,
    } });
    assert.equal(replay.isError, false);
    assert.equal((replay.structuredContent as { jobId?: string }).jobId, closeRow.id);
    const conflict = await session.client.callTool({ name: 'task_end', arguments: {
      externalTaskId: task.id, status: 'failed', summary: 'assistant reported two outcomes', requestId, items: items.slice(0, 1),
    } });
    assert.equal(conflict.isError, true);
    assert.equal((conflict.structuredContent as { code?: string }).code, 'idempotency_conflict');

    const listResult = await session.client.callTool({ name: 'tasks_list', arguments: { status: 'failed' } });
    assert.equal(listResult.isError, false);
    const listed = (listResult.structuredContent as List).tasks.find(entry => entry.id === task.id);
    assert.equal(listed?.externalReport, undefined);
    const eventResult = await session.client.callTool({ name: 'task_events', arguments: { externalTaskId: task.id } });
    assert.equal(eventResult.isError, false);
    assert.doesNotMatch(JSON.stringify(eventResult), /MCP item one marker|MCP item two marker|results\.invalid/);
  } finally { await session.close(); }
});

test('item reports are unavailable for managed, delegated-model and batched music tasks', { skip }, async t => {
  const { repo, pool, start } = await fixture(t);
  const items: ExternalItem[] = [{ title: 'scope marker', status: 'done' }];
  const managed = await start(owner, 'managed report excluded');
  await pool.query("UPDATE cloud_tasks SET purpose='publication' WHERE id=$1", [managed.id]);

  const delegated = await dispatch(repo, owner, 'agent.run', {
    title: 'delegated report excluded', goal: 'fixture', idempotencyKey: 'delegated-report-excluded',
  }, { browserConfigured: true, delegatedModel: { defaultEnabled: true, modelConfigured: true } });
  assert.ok('task' in delegated && delegated.task);

  const music = await dispatch(repo, owner, 'external.task.begin', {
    title: 'music batch report excluded', idempotencyKey: 'music-report-excluded', miaoxiangBatch: [
      { lyricsSha256: 'a'.repeat(64), styleSha256: 'b'.repeat(64) },
    ],
  }, settings);
  assert.ok('task' in music && music.task);

  for (const task of [managed, delegated.task, music.task]) {
    await assert.rejects(dispatch(repo, owner, 'external.task.end', {
      externalTaskId: task.id, status: 'failed', requestId: `scope-report-${task.id}`, items,
    }, { ...settings, timeoutMs: 0 }), { code: 'external_task_items_unavailable' });
    const closes = await pool.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM cloud_jobs WHERE task_id=$1 AND kind='close'", [task.id]);
    assert.equal(closes.rows[0].count, 0);
  }
});

test('MCP resume keeps one external root while HTTP actions and old receipts stay bound to their attempts', { skip }, async t => {
  const { repo, pool } = await fixture(t);
  const session = await connectMcp(repo, owner, true);
  const { client } = session;
  const beginInput = { title: 'Cross-transport resumable task', goal: 'Run and verify two isolated attempts', idempotencyKey: 'mcp-resume-root-key' };
  const firstNavigation = { tabId: 7, url: 'https://example.test/round-one' };
  const workerId = 'external-resume-round-one-worker';
  try {
    const { tools } = await client.listTools();
    const resumeTool = tools.find(tool => tool.name === 'task_resume');
    assert.ok(resumeTool, 'the MCP catalog advertises task_resume');
    assert.deepEqual(resumeTool.inputSchema.required, ['externalTaskId', 'expectedAttempt', 'requestId']);
    assert.equal(resumeTool.inputSchema.properties?.reviewedPreviousOutcome !== undefined, true);

    const begunResult = await client.callTool({ name: 'task_begin', arguments: beginInput });
    assert.equal(begunResult.isError, false);
    const begun = begunResult.structuredContent as { created: boolean; task: Task };
    assert.equal(begun.created, true);
    const rootId = begun.task.id;
    assert.equal(begun.task.attempt, 1);

    const firstPending = await dispatch(repo, owner, 'agent.tool', {
      externalTaskId: rootId, name: 'navigate', args: firstNavigation, requestId: 'round-one-navigation', expectedAttempt: 1,
    }, { browserConfigured: true, timeoutMs: 0 });
    assert.ok('pending' in firstPending && firstPending.pending);
    assert.equal(firstPending.attempt, 1);
    const firstPhysicalId = await repo.externalTaskRunId(owner, rootId, 1);
    assert.equal(firstPhysicalId, rootId, 'the first attempt uses the root task row');
    const firstClaim = await repo.claimJob(workerId, 45, 12);
    assert.ok(firstClaim);
    assert.equal(firstClaim.id, firstPending.jobId);
    await repo.completeJob(firstClaim, { ok: true, data: { url: firstNavigation.url } });

    const firstJobResult = await client.callTool({ name: 'job_status', arguments: { externalTaskId: rootId, jobId: firstPending.jobId } });
    assert.equal(firstJobResult.isError, false);
    const firstJob = firstJobResult.structuredContent as { attempt?: number; jobId?: string; data?: { url?: string } };
    assert.equal(firstJob.attempt, 1);
    assert.equal(firstJob.jobId, firstPending.jobId);
    assert.equal(firstJob.data?.url, firstNavigation.url);

    const firstEndPromise = client.callTool({ name: 'task_end', arguments: {
      externalTaskId: rootId, status: 'failed', requestId: 'round-one-close', expectedAttempt: 1,
    } });
    const firstClose = await queuedJob(pool, firstPhysicalId!, 'round-one-close');
    assert.equal(firstClose.status, 'queued');
    await finishQueuedCloseWithoutBrowser(repo, pool, firstPhysicalId!, 'round-one-close', workerId);
    const firstEndResult = await firstEndPromise;
    assert.equal(firstEndResult.isError, false);
    const firstEnd = firstEndResult.structuredContent as { attempt?: number; cleanup?: { status?: string }; task?: Task };
    assert.equal(firstEnd.attempt, 1);
    assert.equal(firstEnd.cleanup?.status, 'not_started');
    assert.equal(firstEnd.task?.status, 'failed');
    assert.equal(firstEnd.task?.attempt, 1);

    const reviewRequired = await client.callTool({ name: 'task_resume', arguments: {
      externalTaskId: rootId, expectedAttempt: 1, requestId: 'resume-round-two',
    } });
    assert.equal(reviewRequired.isError, true);
    assert.equal((reviewRequired.structuredContent as { code?: string }).code, 'task_verification_required');
    const beforeResume = await pool.query<{ count: number }>(
      'SELECT count(*)::integer AS count FROM cloud_external_task_attempts WHERE root_task_id=$1', [rootId]);
    assert.equal(beforeResume.rows[0].count, 0, 'an unreviewed prior write did not create another attempt');

    const resumedResult = await client.callTool({ name: 'task_resume', arguments: {
      externalTaskId: rootId, expectedAttempt: 1, requestId: 'resume-round-two', reviewedPreviousOutcome: true,
    } });
    assert.equal(resumedResult.isError, false);
    const resumed = resumedResult.structuredContent as { created: boolean; task: Task };
    assert.equal(resumed.created, true);
    assert.equal(resumed.task.id, rootId, 'the public task ID stays the original root ID');
    assert.equal(resumed.task.attempt, 2);
    assert.equal(resumed.task.status, 'queued');

    const resumeReplay = await dispatch(repo, owner, 'external.task.resume', {
      externalTaskId: rootId, expectedAttempt: 1, requestId: 'resume-round-two', reviewedPreviousOutcome: true,
    }, settings);
    assert.ok('task' in resumeReplay && resumeReplay.task);
    assert.equal(resumeReplay.created, false);
    assert.equal(resumeReplay.task.id, rootId);
    assert.equal(resumeReplay.task.attempt, 2);

    const beginReplay = await dispatch(repo, owner, 'external.task.begin', beginInput, settings);
    assert.ok('task' in beginReplay && beginReplay.task);
    assert.equal(beginReplay.created, false);
    assert.equal(beginReplay.task.id, rootId);
    assert.equal(beginReplay.task.attempt, 2, 'replaying the original begin key projects the current attempt');

    const roundTwoPhysicalId = await repo.externalTaskRunId(owner, rootId, 2);
    assert.ok(roundTwoPhysicalId);
    assert.notEqual(roundTwoPhysicalId, rootId, 'the resumed attempt has a new physical task row');

    const oldKeyReplay = await dispatch(repo, owner, 'agent.tool', {
      externalTaskId: rootId, name: 'navigate', args: firstNavigation,
      requestId: 'round-one-navigation', expectedAttempt: 2,
    }, { browserConfigured: true, timeoutMs: 0 });
    assert.ok(!('pending' in oldKeyReplay), 'a prior request key reads its completed original receipt');
    assert.ok('jobId' in oldKeyReplay && 'attempt' in oldKeyReplay);
    assert.equal(oldKeyReplay.jobId, firstPending.jobId);
    assert.equal(oldKeyReplay.attempt, 1);
    const oldJobByRoot = await dispatch(repo, owner, 'external.job.get', {
      externalTaskId: rootId, jobId: firstPending.jobId,
    }, settings);
    assert.ok('jobId' in oldJobByRoot && 'attempt' in oldJobByRoot);
    assert.equal(oldJobByRoot.attempt, 1);
    assert.equal(oldJobByRoot.jobId, firstPending.jobId);
    const replayCount = await pool.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM cloud_jobs WHERE task_id=$1 AND request_id='round-one-navigation'", [roundTwoPhysicalId]);
    assert.equal(replayCount.rows[0].count, 0, 'the prior write key was not re-enqueued on the new physical task');
    await assert.rejects(dispatch(repo, owner, 'agent.tool', {
      externalTaskId: rootId, name: 'navigate', args: { ...firstNavigation, url: 'https://example.test/changed' },
      requestId: 'round-one-navigation', expectedAttempt: 2,
    }, { browserConfigured: true, timeoutMs: 0 }), { code: 'idempotency_conflict' });

    await assert.rejects(dispatch(repo, owner, 'agent.tool', {
      externalTaskId: rootId, name: 'navigate', args: { tabId: 7, url: 'https://example.test/stale' },
      requestId: 'stale-round-one-key', expectedAttempt: 1,
    }, { browserConfigured: true, timeoutMs: 0 }), { code: 'task_attempt_changed' });
    const roundTwoPending = await dispatch(repo, owner, 'agent.tool', {
      externalTaskId: rootId, name: 'navigate', args: { tabId: 7, url: 'https://example.test/round-two' },
      requestId: 'round-two-navigation', expectedAttempt: 2,
    }, { browserConfigured: true, timeoutMs: 0 });
    assert.ok('pending' in roundTwoPending && roundTwoPending.pending);
    assert.equal(roundTwoPending.attempt, 2);
    const secondJob = await repo.getExternalJob(owner, rootId, roundTwoPending.jobId);
    assert.equal(secondJob?.taskId, roundTwoPhysicalId);
    assert.equal(secondJob?.attempt, 2);

    const latestStatus = await client.callTool({ name: 'task_status', arguments: { externalTaskId: rootId } });
    assert.equal(latestStatus.isError, false);
    const currentTask = (latestStatus.structuredContent as { task: Task }).task;
    assert.equal(currentTask.id, rootId);
    assert.equal(currentTask.attempt, 2);
    const taskList = await client.callTool({ name: 'tasks_list', arguments: { status: 'queued' } });
    assert.equal(taskList.isError, false);
    const listed = (taskList.structuredContent as List).tasks;
    assert.equal(listed.filter(task => task.id === rootId).length, 1, 'rounds are listed as one stable external task');
    assert.equal(listed.find(task => task.id === rootId)?.attempt, 2);
    const events = await client.callTool({ name: 'task_events', arguments: { externalTaskId: rootId } });
    assert.equal(events.isError, false);
    const familyEvents = (events.structuredContent as Events).events;
    assert.ok(familyEvents.some(event => event.type === 'task.resumed' && event.data.attempt === 2));
    assert.ok(familyEvents.some(event => event.type === 'job.queued' && event.data.attempt === 1));

    const secondEnd = await dispatch(repo, owner, 'external.task.stop', {
      externalTaskId: rootId, expectedAttempt: 2,
    }, { ...settings, timeoutMs: 0 });
    assert.ok('pending' in secondEnd && secondEnd.pending);
    assert.equal(secondEnd.attempt, 2);
    const secondClose = await queuedJob(pool, roundTwoPhysicalId, 'finish:cancelled:attempt:2');
    await finishQueuedCloseWithoutBrowser(repo, pool, roundTwoPhysicalId, 'finish:cancelled:attempt:2', 'external-resume-round-two-close-worker');
    assert.equal(secondClose.status, 'queued');
    const finalStatus = await client.callTool({ name: 'task_status', arguments: { externalTaskId: rootId } });
    assert.equal(finalStatus.isError, false);
    const finalTask = (finalStatus.structuredContent as { task: Task }).task;
    assert.equal(finalTask.id, rootId);
    assert.equal(finalTask.attempt, 2);
    assert.equal(finalTask.status, 'cancelled');
    assert.equal((await repo.getExternalJob(owner, rootId, firstPending.jobId))?.attempt, 1);
    const attempts = await pool.query<{ count: number }>(
      'SELECT count(*)::integer AS count FROM cloud_external_task_attempts WHERE root_task_id=$1', [rootId]);
    assert.equal(attempts.rows[0].count, 1);
  } finally {
    await session.close();
  }
});
