import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Pool } from 'pg';
import type { Task } from '../../packages/contracts/index.ts';
import { BrowserBudgetStore } from '../../packages/domain/browser-budget/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { startRecoveryBrowser } from './test-support/recovery-browser.ts';
import { startRecoveryProvider } from './test-support/recovery-provider.ts';

const databaseUrl = process.env.JARYN_TEST_DATABASE_URL;
const chromePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const options = { timeout: 70_000, skip: !databaseUrl || !chromePath
  ? 'set JARYN_TEST_DATABASE_URL and JARYN_BROWSER_TEST_EXECUTABLE for the isolated fixtures' : false };
const owner = { orgId: 'default', actorId: 'admin', role: 'admin' } as const;
const externalToken = 'isolated-worker-recovery-fixture-token';
const preload = fileURLToPath(new URL('./test-support/recovery-worker-preload.ts', import.meta.url));
const entry = {
  api: fileURLToPath(new URL('../api/index.ts', import.meta.url)),
  worker: fileURLToPath(new URL('./index.ts', import.meta.url)),
};

type Reply = {
  ok: boolean; pending?: boolean; jobId?: string; code?: string; data?: unknown; text?: string; blockingJobId?: string;
  task?: Task; browserWait?: { reason: string }; cleanup?: { status: string };
};

async function waitFor<T>(label: string, read: () => Promise<T | undefined>, timeout = 6000): Promise<T> {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await delay(120);
  }
  assert.fail(label);
}

async function apiPort() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return address.port;
}

async function fixture(t: TestContext, { holdFirstCreate = false, waitBeforeCreateThrottle, interrupt }:
  { holdFirstCreate?: boolean; waitBeforeCreateThrottle?: () => Promise<void>; interrupt?: 'control' | 'page-open' | 'click' } = {}) {
  const schema = 'worker_process_recovery_' + randomUUID().replaceAll('-', '');
  const database = new URL(databaseUrl!);
  database.searchParams.set('options', '-c search_path=' + schema);
  const control = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 3500 });
  const pool = new Pool({ connectionString: database.href, connectionTimeoutMillis: 3500 });
  const repo = new Repository(pool);
  const budget = new BrowserBudgetStore(pool);
  const temp = await mkdtemp(join(tmpdir(), 'jaryn-worker-process-test-'));
  const cleanup: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    const failures: unknown[] = [];
    for (const stop of cleanup.reverse()) await stop().catch(error => failures.push(error));
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await control.end();
      await rm(temp, { recursive: true, force: true });
    }
    assert.deepEqual(failures, []);
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  await budget.set(owner, 0, 10_000);

  const chrome = await startRecoveryBrowser(chromePath!);
  cleanup.push(() => chrome.close());
  const provider = await startRecoveryProvider(chrome.cdpUrl, { holdFirstCreate, waitBeforeCreateThrottle });
  cleanup.push(() => provider.close());
  const port = await apiPort();
  const origin = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${externalToken}` };

  function start(kind: keyof typeof entry, interrupted?: typeof interrupt) {
    const child = spawn(process.execPath, ['--import', preload, entry[kind]], {
      env: { PATH: process.env.PATH, TMPDIR: temp, DATABASE_URL: database.href,
        APP_HOST: '127.0.0.1', PORT: String(port), APP_ADMIN_PASSWORD: 'isolated-worker-fixture-admin-password',
        APP_SESSION_SECRET: 'isolated-worker-fixture-signing-secret', EXTERNAL_ACCESS_TOKEN: externalToken,
        CAPYBROWSER_API_KEY: 'isolated-browser-provider-fixture-token', CAPYBROWSER_MAX_SECONDS: '120',
        CAPYBROWSER_PROVIDER_LIMIT: '100', WORKER_CONNECTIONS: '12', JARYN_RECOVERY_PROVIDER_ORIGIN: provider.origin,
        ...(interrupted === 'control' ? { JARYN_RECOVERY_INTERRUPT_CONTROL: '1' } : {}),
        ...(interrupted === 'page-open' ? { JARYN_RECOVERY_INTERRUPT_PAGE_OPEN: '1' } : {}),
        ...(interrupted === 'click' ? { JARYN_RECOVERY_INTERRUPT_CLICK: '1' } : {}),
        ...(kind === 'worker' && waitBeforeCreateThrottle ? { JARYN_RECOVERY_OBSERVE_CANCELLATION: '1' } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-4000); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    const exited = once(child, 'exit');
    cleanup.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        if (!await Promise.race([exited.then(() => true), delay(3000, false, { ref: false })])) child.kill('SIGKILL');
      }
      await exited;
      if (stderr) t.diagnostic(`${kind} fixture diagnostics\n${stderr}`);
    });
    return {
      async saw(line: string) {
        await waitFor(`${kind} did not report ${line}`, async () => {
          assert.equal(child.exitCode, null, stderr);
          assert.equal(child.signalCode, null, stderr);
          return stdout.includes(line) ? true : undefined;
        });
      },
      async crash() {
        assert.equal(child.kill('SIGKILL'), true);
        const [code, signal] = await exited;
        if (process.platform === 'win32') assert.notEqual(code, 0);
        else assert.equal(signal, 'SIGKILL');
      },
    };
  }

  const api = start('api');
  await api.saw('Baizhi API listening');
  const originalWorker = start('worker', interrupt);
  await originalWorker.saw('Baizhi worker ready');
  const mcp = new Client({ name: 'jaryn-worker-process-fixture', version: '1.0.0' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit: { headers } }));
  cleanup.push(() => mcp.close());
  async function mcpCall(name: string, args: Record<string, unknown>) {
    const result = await mcp.callTool({ name, arguments: args });
    assert.ok(result.structuredContent);
    return result.structuredContent as Reply;
  }
  async function httpCall(type: string, params: object, timeoutMs = 0) {
    const response = await fetch(new URL('/api/agent/call', origin), {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ type, params, timeoutMs }), signal: AbortSignal.timeout(5000),
    });
    const result = await response.json() as Reply;
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  }
  async function completeMcpTool(taskId: string, name: string, args: Record<string, unknown>) {
    const current = await mcpCall(name, { ...args, externalTaskId: taskId });
    if (!current.pending) return current;
    assert.ok(current.jobId);
    try {
      return await waitFor(`${name} was still pending after its MCP response`, async () => {
        const next = await httpCall('external.job.get', { externalTaskId: taskId, jobId: current.jobId });
        return next.pending ? undefined : next;
      }, 12_000);
    } catch (error) {
      const { rows } = await pool.query(`SELECT type, data->>'name' AS name, data->>'code' AS code, data->>'reason' AS reason
        FROM cloud_task_events WHERE task_id=$1 ORDER BY id DESC LIMIT 12`, [taskId]);
      t.diagnostic(JSON.stringify(rows));
      throw error;
    }
  }
  const begin = async () => {
    const started = await mcpCall('task_begin', { title: 'Original cloud browser recovery', idempotencyKey: 'worker-process-recovery' });
    assert.equal(started.ok, true);
    assert.ok(started.task);
    return started.task.id;
  };
  async function lease(taskId: string) {
    const { rows: [row] } = await pool.query<{ worker_id: string; fence: number; lease_until: Date; updated_at: Date }>(
      'SELECT worker_id,fence,lease_until,updated_at FROM cloud_tasks WHERE id=$1', [taskId]);
    assert.ok(row?.worker_id && row.lease_until);
    return row;
  }
  async function crashAndObserveRecovery(taskId: string, jobId: string) {
    const replacement = start('worker');
    await replacement.saw('Baizhi worker ready');
    await originalWorker.crash();
    const old = await lease(taskId);
    const pending = await httpCall('external.job.get', { externalTaskId: taskId, jobId });
    assert.equal(pending.pending, true);
    assert.equal((await lease(taskId)).fence, old.fence);
    const result = await waitFor('replacement Worker did not settle the original job after the real lease expired', async () => {
      const next = await httpCall('external.job.get', { externalTaskId: taskId, jobId });
      return next.pending ? undefined : next;
    }, 44_000);
    const current = await lease(taskId);
    assert.notEqual(current.worker_id, old.worker_id);
    assert.ok(current.fence > old.fence);
    assert.ok(current.updated_at >= old.lease_until, 'the replacement must observe the original lease deadline');
    assert.equal(result.jobId, jobId);
    return result;
  }
  async function end(taskId: string, expectedStatus: 'done' | 'unknown' = 'done') {
    const stopping = await mcpCall('task_end', { externalTaskId: taskId, status: 'done', requestId: 'recovery-finish' });
    assert.ok(stopping.jobId);
    assert.equal(stopping.pending, true);
    assert.equal(stopping.browserWait?.reason, 'release_confirmation');
    assert.equal((await repo.getBrowser(taskId))?.status, 'release_pending');
    assert.equal((await repo.capacity()).used, 1);
    assert.ok((await budget.get(owner.orgId)).reservedCentipoints > 0);
    const ended = await waitFor('original cloud session release was not confirmed', async () => {
      const receipt = await mcpCall('job_status', { externalTaskId: taskId, jobId: stopping.jobId });
      return receipt.pending ? undefined : receipt;
    }, 10_000);
    assert.equal(ended.ok, true);
    assert.deepEqual(ended.cleanup, { status: 'released' });
    const status = await mcpCall('task_status', { externalTaskId: taskId });
    assert.equal(status.task?.status, expectedStatus);
    assert.equal(status.task.browser?.status, 'released');
    assert.equal(status.task.browser?.billingStatus, 'settled');
    assert.equal((await repo.getBrowser(taskId))?.sessionId, provider.sessionId);
    assert.equal(provider.stopCount(), 1);
    assert.equal(provider.released(), true);
    assert.ok(provider.releaseChecks() > 0);
    assert.equal((await repo.capacity()).used, 0);
    const account = await budget.get(owner.orgId);
    assert.equal(account.reservedCentipoints, 0);
    assert.equal(account.settledCentipoints, 137);
  }
  return { chrome, provider, originalWorker, repo, budget, mcpCall, httpCall, completeMcpTool, begin, crashAndObserveRecovery, end };
}

test('production Workers recover a lost implicit create receipt before opening the original task page', options, async t => {
  const run = await fixture(t, { holdFirstCreate: true });
  const id = await run.begin();
  const action = { externalTaskId: id, requestId: 'implicit-open', name: 'tabs_create', args: { url: run.chrome.pageUrl, reuse: false } };
  const pending = await run.httpCall('agent.tool', action);
  assert.equal(pending.pending, true);
  assert.ok(pending.jobId);
  await waitFor('the simulated provider did not receive the implicit create', async () => run.provider.createKeys[0]);
  const before = await run.repo.getBrowser(id);
  assert.equal(before?.createDispatched, true);
  assert.equal(before.sessionId, undefined);
  assert.equal(before.createKey, run.provider.createKeys[0]);
  assert.ok((await run.budget.get(owner.orgId)).reservedCentipoints > 0);
  const recovered = await run.crashAndObserveRecovery(id, pending.jobId);
  assert.equal(recovered.ok, true, recovered.text);
  assert.deepEqual(run.provider.createKeys, [before.createKey, before.createKey]);
  assert.equal(run.provider.createCount(), 1);
  assert.equal((await run.repo.getBrowser(id))?.sessionId, run.provider.sessionId);
  const replay = await run.httpCall('agent.tool', action);
  assert.equal(replay.jobId, recovered.jobId);
  assert.deepEqual(replay.data, recovered.data);
  const list = await run.mcpCall('tabs_list', { externalTaskId: id });
  assert.equal(list.ok, true, list.text);
  assert.ok(Array.isArray(list.data));
  assert.equal(list.data.filter(page => page.url === run.chrome.pageUrl).length, 1);
  await run.end(id);
});

test('production Workers resume the original page open after a recorded cloud create and before control is requested', options, async t => {
  const run = await fixture(t, { interrupt: 'control' });
  const id = await run.begin();
  const open = { externalTaskId: id, requestId: 'open-after-persist', name: 'tabs_create', args: { url: run.chrome.pageUrl, reuse: false } };
  const pending = await run.httpCall('agent.tool', open);
  assert.equal(pending.pending, true);
  assert.ok(pending.jobId);
  await run.originalWorker.saw('fixture_native_control_not_requested');
  assert.equal((await run.repo.getBrowser(id))?.sessionId, run.provider.sessionId);
  assert.equal(run.provider.createCount(), 1);
  assert.deepEqual(run.provider.issuedGrants, []);
  assert.equal(await run.chrome.pageCount(), 0);

  const opened = await run.crashAndObserveRecovery(id, pending.jobId);
  assert.equal(opened.ok, true, opened.text);
  const replay = await run.httpCall('agent.tool', open);
  assert.deepEqual({ jobId: replay.jobId, data: replay.data }, { jobId: pending.jobId, data: opened.data });
  assert.equal(await run.chrome.pageCount(), 1);
  assert.equal(run.provider.createCount(), 1);
  assert.equal(run.provider.issuedGrants.length, 1);
  await run.end(id);
});

test('production Worker records a definite create refusal even if it observed cancellation before the response', options, async t => {
  const reply = Promise.withResolvers<void>();
  const run = await fixture(t, { waitBeforeCreateThrottle: () => reply.promise });
  const id = await run.begin();
  try {
    const opening = await run.httpCall('external.task.start', { externalTaskId: id, requestId: 'throttled-create' });
    assert.equal(opening.pending, true);
    await waitFor('the provider did not receive the original create', async () => run.provider.createKeys[0]);
    assert.equal((await run.repo.getBrowser(id))?.createDispatched, true);
    assert.equal((await run.repo.capacity()).used, 1);
    assert.ok((await run.budget.get(owner.orgId)).reservedCentipoints > 0);

    const stopping = await run.httpCall('external.task.stop', { externalTaskId: id, requestId: 'cancel-throttled-create' });
    assert.ok(stopping.jobId);
    assert.equal(stopping.pending, true);
    await run.originalWorker.saw('fixture_cancel_observed');
    reply.resolve();

    const stopped = await waitFor('the definitively refused browser did not stop', async () => {
      const value = await run.httpCall('external.job.get', { externalTaskId: id, jobId: stopping.jobId });
      return value.pending ? undefined : value;
    });
    assert.equal(stopped.ok, true);
    assert.deepEqual(stopped.cleanup, { status: 'not_started' });
    assert.equal((await run.repo.getBrowser(id))?.status, 'failed');
    assert.equal((await run.repo.capacity()).used, 0);
    assert.equal((await run.budget.get(owner.orgId)).reservedCentipoints, 0);
    assert.equal(run.provider.createKeys.length, 1);
    assert.equal(run.provider.createCount(), 0);
    assert.equal(run.provider.stopCount(), 0);
  } finally {
    reply.resolve();
  }
});

test('production Worker loss after opening a native page does not open another page on recovery', options, async t => {
  const run = await fixture(t, { interrupt: 'page-open' });
  const id = await run.begin();
  const open = { externalTaskId: id, requestId: 'open-with-lost-receipt', name: 'tabs_create', args: { url: run.chrome.pageUrl, reuse: false } };
  const pending = await run.httpCall('agent.tool', open);
  assert.equal(pending.pending, true);
  assert.ok(pending.jobId);
  await run.originalWorker.saw('fixture_native_page_opened');
  assert.equal(await run.chrome.pageCount(), 1);

  const recovered = await run.crashAndObserveRecovery(id, pending.jobId);
  assert.equal(recovered.ok, false);
  assert.equal(recovered.code, 'device_command_unconfirmed');
  const replay = await run.httpCall('agent.tool', open);
  assert.deepEqual({ jobId: replay.jobId, code: replay.code }, { jobId: pending.jobId, code: recovered.code });
  assert.equal(await run.chrome.pageCount(), 1);
  assert.equal(run.provider.createCount(), 1);
  await run.end(id, 'unknown');
});

test('production Worker loss after a trusted click preserves its original uncertain receipt and releases that session', options, async t => {
  const run = await fixture(t, { interrupt: 'click' });
  const id = await run.begin();
  const started = await run.mcpCall('task_start', { externalTaskId: id, requestId: 'explicit-start' });
  assert.equal(started.ok, true, started.text);
  assert.equal(started.pending, undefined);
  const initial = await run.mcpCall('tabs_create', { externalTaskId: id, requestId: 'open-page', url: run.chrome.pageUrl, reuse: false });
  assert.equal(initial.ok, true, initial.text);
  const { tabId } = initial.data as { tabId: number };
  assert.ok(Number.isSafeInteger(tabId));
  const note = 'Original verified note';
  const saved = `Saved ${note} | trusted:true | count:1`;
  const typed = await run.mcpCall('type_text', { externalTaskId: id, requestId: 'enter-note', tabId, selector: '#note', text: note });
  assert.equal(typed.ok, true, typed.text);

  const click = { externalTaskId: id, requestId: 'same-click', name: 'click', args: { tabId, selector: '#apply' } };
  const pending = await run.httpCall('agent.tool', click);
  assert.ok(pending.jobId);
  assert.equal(pending.pending, true);
  await run.originalWorker.saw('fixture_native_click_completed');
  const queuedClick = { ...click, requestId: 'queued-click-behind-original' };
  const queued = await run.httpCall('agent.tool', queuedClick);
  assert.ok(queued.jobId);
  assert.equal(queued.pending, true);
  assert.equal(await run.chrome.count(), 1);
  assert.equal(await run.chrome.text(), saved);
  const lost = await run.crashAndObserveRecovery(id, pending.jobId);
  assert.equal(lost.ok, false);
  assert.equal(lost.code, 'device_command_unconfirmed');
  const replay = await run.httpCall('agent.tool', click);
  assert.deepEqual({ jobId: replay.jobId, code: replay.code }, { jobId: pending.jobId, code: 'device_command_unconfirmed' });
  const guarded = await run.httpCall('external.job.get', { externalTaskId: id, jobId: queued.jobId });
  assert.equal(guarded.ok, false);
  assert.equal(guarded.code, 'task_verification_required');
  assert.equal(guarded.blockingJobId, pending.jobId);
  const waiting = await run.mcpCall('task_status', { externalTaskId: id });
  assert.deepEqual(waiting.task?.externalWriteReview, { jobId: pending.jobId, name: 'click' });
  const rejected = await run.mcpCall('click', { externalTaskId: id, requestId: 'write-before-review', tabId, selector: '#apply' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'task_verification_required');

  const list = await run.mcpCall('tabs_list', { externalTaskId: id });
  assert.equal(list.ok, true, list.text);
  assert.ok(Array.isArray(list.data));
  const original = list.data.find(page => page.url === run.chrome.pageUrl);
  assert.ok(original);
  const readback = await run.completeMcpTool(id, 'query_elements', { tabId: original.tabId, selector: '#result' });
  assert.equal(readback.ok, true, readback.text);
  assert.ok(readback.data && JSON.stringify(readback.data).includes(saved), readback.text);
  assert.ok(readback.jobId);
  const verified = await run.mcpCall('task_verify_action', {
    externalTaskId: id, jobId: pending.jobId, readJobId: readback.jobId, outcome: 'applied',
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.jobId, pending.jobId);
  const resumed = await run.mcpCall('task_status', { externalTaskId: id });
  assert.equal(resumed.task?.externalWriteReview, undefined);
  const obsolete = await run.httpCall('agent.tool', queuedClick);
  assert.equal(obsolete.jobId, queued.jobId);
  assert.equal(obsolete.code, 'task_verification_required');
  const fresh = await run.completeMcpTool(id, 'type_text', {
    requestId: 'new-write-after-review', tabId: original.tabId, selector: '#note', text: 'Updated after review',
  });
  assert.equal(fresh.ok, true, fresh.text);
  assert.equal(await run.chrome.count(), 1);
  assert.equal(run.provider.createCount(), 1);
  assert.equal(run.provider.createKeys.length, 1);
  assert.equal(run.provider.issuedGrants.length, 2);
  assert.notEqual(run.provider.issuedGrants[0], run.provider.issuedGrants[1]);
  assert.deepEqual(run.provider.claimedGrants, run.provider.issuedGrants);
  await run.end(id);
});
