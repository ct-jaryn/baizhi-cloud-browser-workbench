import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser } from '../../packages/browser/index.ts';
import type { BrowserConnection } from '../../packages/browser/index.ts';
import type { Principal, Task } from '../../packages/contracts/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { dispatch } from '../api/external.ts';
import { createBrowsers } from './browser.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'external-resume-worker', actorId: 'external-assistant', role: 'external' };

test('the external task runs and releases two distinct sessions through the same public ID', { skip }, async t => {
  const schema = 'resume_worker_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString });
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const repo = new Repository(pool);
  const sessions = new Map<string, 'ready' | 'released'>();
  const createKeys: string[] = [];
  const stopped: string[] = [];
  const pages: Array<{ run: string; url: unknown }> = [];
  const provider = new CapyBrowser({ apiKey: 'local-fixture', fetchImpl: async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://capybrowser.app.baizhi.cloud');
    const path = '/openapi/v1/browser/sessions';
    const send = (data: unknown) => Response.json({ code: 'ok', data });
    if (url.pathname === path && options?.method === 'POST') {
      const key = new Headers(options.headers).get('idempotency-key');
      assert.ok(key);
      createKeys.push(key);
      const run = 'fixture-run-' + createKeys.length;
      sessions.set(run, 'ready');
      return send({ session_id: run, status: 'ready' });
    }
    const [run, action, extra] = url.pathname.slice(path.length + 1).split('/');
    assert.ok(url.pathname.startsWith(path + '/') && sessions.has(run) && !extra);
    if (action === 'control' && options?.method === 'POST') return send({ cdp_url: 'wss://fixture.baizhi.cloud/' + run });
    assert.equal(action, undefined);
    if (options?.method === 'DELETE') {
      assert.equal(sessions.get(run), 'ready');
      stopped.push(run);
      sessions.set(run, 'released');
    } else assert.equal(options?.method, 'GET');
    return send({ session_id: run, status: sessions.get(run) });
  } });
  const browsers = createBrowsers(repo, provider, { providerLimit: 1, maxSeconds: 60, activeActor: async () => true,
    connect: async address => {
      const run = new URL(address).pathname.slice(1);
      let closed = false;
      return {
        get closed() { return closed; },
        async close() { closed = true; },
        async execute(name, args) {
          assert.equal(closed, false);
          assert.equal(name, 'tabs_create');
          pages.push({ run, url: args.url });
          return { ok: true, text: 'fixture page opened', data: { tabId: pages.length } };
        },
      } as BrowserConnection;
    },
  });
  t.after(() => browsers.disconnectAll());
  const signal = new AbortController().signal;
  const call = (method: string, params: Record<string, unknown>) =>
    dispatch(repo, owner, method, params, { browserConfigured: true, timeoutMs: 0 });
  const { task } = await call('external.task.begin', { title: 'continue browser fixture', idempotencyKey: 'stable-external-root' }) as { task: Task };
  assert.equal(task.attempt, 1);
  const externalTaskId = task.id;
  const firstOpen = { externalTaskId, name: 'tabs_create', requestId: 'first-page', args: { url: 'https://example.test/first' } };
  const executeOpen = async (request: Record<string, unknown>, workerId: string) => {
    const queued = await call('agent.tool', request);
    const job = await repo.claimJob(workerId, 40, 1);
    assert.ok(job);
    assert.ok('jobId' in queued);
    assert.equal(job.id, queued.jobId);
    await repo.completeJob(job, await browsers.execute(job, 'tabs_create', job.payload.args as Record<string, unknown>, signal));
    return job;
  };
  const close = async (status: string, expectedAttempt: number, workerId: string) => {
    const queued = await call('external.task.end', { externalTaskId, status, expectedAttempt });
    const job = await repo.claimJob(workerId, 40, 1);
    assert.ok(job);
    assert.ok('jobId' in queued);
    assert.equal(job.id, queued.jobId);
    await browsers.closeTask(job, signal);
    return job;
  };
  const first = await executeOpen(firstOpen, 'first-worker');
  const firstClose = await close('failed', 1, 'first-worker');
  assert.equal(first.taskId, externalTaskId);
  assert.deepEqual(stopped, ['fixture-run-1']);
  assert.equal((await repo.capacity()).used, 0);
  const resume = { externalTaskId, expectedAttempt: 1, requestId: 'open-second-attempt' };
  await assert.rejects(call('external.task.resume', resume), { code: 'task_verification_required' });
  const result = await call('external.task.resume', { ...resume, reviewedPreviousOutcome: true }) as { task: Task };
  assert.equal(result.task.id, externalTaskId);
  assert.equal(result.task.attempt, 2);
  assert.equal(result.task.browser, undefined);
  const oldReceipt = await call('agent.tool', firstOpen);
  assert.ok('jobId' in oldReceipt);
  assert.equal(oldReceipt.jobId, first.id);
  assert.equal(oldReceipt.attempt, 1);
  await assert.rejects(call('agent.tool', { ...firstOpen, requestId: 'late-first-page' }), { code: 'task_attempt_changed' });
  assert.equal(pages.length, 1);

  const second = await executeOpen({
    externalTaskId, expectedAttempt: 2, name: 'tabs_create', requestId: 'second-page', args: { url: 'https://example.test/second' },
  }, 'second-worker');
  assert.notEqual(second.taskId, first.taskId);
  assert.equal(await repo.externalTaskRunId(owner, externalTaskId), first.taskId);
  assert.equal(await repo.externalTaskRunId(owner, externalTaskId, 2), second.taskId);
  assert.equal(await repo.externalTaskRunId(owner, second.taskId, 2), null);
  const detail = await repo.getTask({ ...owner, role: 'admin' }, second.taskId);
  assert.equal(detail?.externalRootId, externalTaskId);
  assert.equal(detail?.attempt, 2);
  const final = await close('done', 2, 'second-worker');
  assert.deepEqual(stopped, ['fixture-run-1', 'fixture-run-2']);
  assert.equal(new Set(createKeys).size, 2);
  assert.deepEqual(pages, [
    { run: 'fixture-run-1', url: 'https://example.test/first' }, { run: 'fixture-run-2', url: 'https://example.test/second' },
  ]);
  for (const [job, attempt] of [[firstClose, 1], [final, 2]] as const) {
    const receipt = await call('external.job.get', { externalTaskId, jobId: job.id });
    assert.ok('jobId' in receipt && 'cleanup' in receipt);
    assert.equal(receipt.attempt, attempt);
    assert.deepEqual(receipt.cleanup, { status: 'released' });
  }
  assert.equal((await repo.getExternalTask(owner, externalTaskId))?.browser?.status, 'released');
  assert.equal((await repo.capacity()).used, 0);
});
