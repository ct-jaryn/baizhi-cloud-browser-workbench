import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright-core';
import { Pool } from 'pg';
import { dispatch } from '../apps/api/external.ts';
import { handleMcp } from '../apps/api/mcp.ts';
import { createBrowsers, RetryJob } from '../apps/worker/browser.ts';
import { CapyBrowser } from '../packages/browser/index.ts';
import { PageTools } from '../packages/browser/connection.ts';
import { BROWSER_START_JOB } from '../packages/contracts/index.ts';
import { migrate, Repository } from '../packages/storage/index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const runCli = promisify(execFile);
const script = fileURLToPath(new URL('./external-browser-smoke.mjs', import.meta.url));
const bridge = fileURLToPath(new URL('./stdio-mcp.mjs', import.meta.url));
const principal = { role: 'external', orgId: 'smoke-fixture-org', actorId: 'smoke-fixture-owner' };
const token = 'jaryn_agent_' + 'b'.repeat(64);
const testPage = 'https://www.selenium.dev/selenium/web/inputs.html';
const providerKey = 'fixture-smoke-provider';
const sessions = '/openapi/v1/browser/sessions';
const sessionId = 'fixture-smoke-original-session';
const sessionPath = `${sessions}/${sessionId}`;
const controlUrl = `wss://fixture.baizhi.cloud/control/${sessionId}`;
const pageHtml = `<!doctype html><title>Selenium smoke fixture</title>
<label>Test input <input type="text" name="text_input" value="original"></label>
<label>Test checkbox <input type="checkbox" name="checkbox_input" checked></label>
<output id="receipt"></output><script>
  let clicks = 0;
  document.querySelector('[name="checkbox_input"]').addEventListener('click', event => {
    document.querySelector('#receipt').value = JSON.stringify({ trusted: event.isTrusted, count: ++clicks });
  });
</script>`;

function simulatedProvider() {
  const calls = [];
  let status;
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const reply = (httpStatus = 200) => Response.json({ code: 'ok', data: {
    session_id: sessionId, status, expires_at: expiresAt, control_state: 'agent',
    billing: status === 'released' ? { status: 'waived', actual_charge_centipoints: 0 } : { status: 'reserved' },
  } }, { status: httpStatus });
  const provider = new CapyBrowser({ apiKey: providerKey, fetchImpl: async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://capybrowser.app.baizhi.cloud');
    assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${providerKey}`);
    assert.equal(url.search, '');
    const request = `${init?.method} ${url.pathname}`;
    calls.push(request);
    if (request === `POST ${sessions}`) {
      assert.equal(status, undefined, 'only the original cloud session is created');
      assert.ok(new Headers(init?.headers).has('Idempotency-Key'));
      status = 'ready';
      return reply();
    }
    if (request === `POST ${sessionPath}/control`) {
      assert.equal(status, 'ready');
      return Response.json({ code: 'ok', data: { cdp_url: controlUrl, expires_at: expiresAt } });
    }
    if (request === `DELETE ${sessionPath}`) {
      assert.equal(status, 'ready');
      status = 'stopping';
      return reply(202);
    }
    assert.equal(request, `GET ${sessionPath}`);
    assert.ok(status);
    if (status === 'stopping') status = 'released';
    return reply();
  } });
  return { provider, calls, get status() { return status; } };
}

const options = {
  timeout: 40_000,
  skip: !connectionString || !executablePath ? 'set JARYN_TEST_DATABASE_URL and JARYN_BROWSER_TEST_EXECUTABLE for the isolated fixture' : false,
};

async function withBrowserFixture(t, verify) {
  const schema = 'external_smoke_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}`, connectionTimeoutMillis: 3500 });
  t.after(async () => {
    try {
      await pool.end();
      await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await control.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  const repo = new Repository(pool);
  const chrome = await chromium.launch({ executablePath, headless: true,
    args: ['--use-mock-keychain', '--disable-background-networking', '--no-proxy-server'],
    env: { PATH: process.env.PATH ?? '', ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) } });
  t.after(() => chrome.close());
  const context = await chrome.newContext({ serviceWorkers: 'block' });
  let pageVisits = 0;
  await context.route('**/*', async route => {
    if (route.request().url() !== testPage || route.request().method() !== 'GET') return route.abort('blockedbyclient');
    pageVisits++;
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: pageHtml });
  });
  await context.newPage();

  const upstream = simulatedProvider();
  const tools = [];
  let disconnected = 0;
  const browsers = createBrowsers(repo, upstream.provider, { providerLimit: 1, maxSeconds: 120,
    activeActor: async job => job.orgId === principal.orgId && job.actorId === principal.actorId,
    connect: async address => {
      assert.equal(address, controlUrl);
      const pageTools = new PageTools(chrome, context, () => {}, 4000);
      let closed = false;
      return {
        get closed() { return closed || pageTools.closed; },
        async close() { closed = true; disconnected++; },
        async execute(name, args, signal) {
          assert.equal(closed, false);
          tools.push(name);
          return pageTools.execute(name, args, signal);
        },
      };
    },
  });

  const errors = [];
  const apiCalls = [];
  const workerStop = new AbortController();
  const { signal } = workerStop;
  const server = createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'authentication_required' } }));
        return;
      }
      if (req.method !== 'POST') {
        assert.equal(req.url, '/mcp');
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (req.url === '/mcp') {
        if (body.method === 'tools/call') apiCalls.push({ transport: 'mcp', name: body.params.name, args: body.params.arguments });
        await handleMcp(req, res, body, repo, principal, true);
        return;
      }
      assert.equal(req.url, '/api/agent/call');
      const call = { transport: 'http', name: body.type, args: body.params, status: undefined };
      apiCalls.push(call);
      const disconnected = new AbortController();
      res.once('close', () => disconnected.abort());
      const result = await dispatch(repo, principal, body.type, body.params, {
        browserConfigured: true, timeoutMs: body.timeoutMs, requestId: body.requestId, signal: disconnected.signal,
      });
      call.status = result.pending ? 202 : 200;
      if (!res.destroyed) res.writeHead(call.status, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch (error) {
      errors.push(error);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'fixture_api_failed' } }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  async function driveWorker() {
    while (!signal.aborted) {
      const job = await repo.claimJob('external-smoke-fixture-worker', 35, 1);
      if (!job) { await delay(25, undefined, { signal }); continue; }
      try {
        if (job.kind === 'close') {
          await browsers.closeTask(job, signal);
          continue;
        }
        assert.equal(job.kind, 'tool');
        const { name, args } = job.payload;
        const result = name === BROWSER_START_JOB ? await browsers.start(job, signal) : await browsers.execute(job, name, args, signal);
        await repo.completeJob(job, result, { failed: !result.ok });
      } catch (error) {
        if (!(error instanceof RetryJob)) throw error;
        await repo.deferJob(job, error.seconds, error.browserWaitReason);
      }
    }
  }
  const worker = driveWorker().catch(error => { if (!signal.aborted) errors.push(error); });
  const env = { PATH: process.env.PATH ?? '', JARYN_MCP_URL: `http://127.0.0.1:${address.port}/mcp`, JARYN_MCP_ACCESS_TOKEN: token };
  try {
    await verify({ repo, upstream, context, tools, apiCalls, env, get pageVisits() { return pageVisits; },
      get disconnected() { return disconnected; } });
    assert.deepEqual(errors, []);
  } finally {
    workerStop.abort();
    await worker;
    await browsers.disconnectAll();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
}

async function verifyReleased(fixture, taskId, text) {
  const { repo, upstream, context, tools } = fixture;
  assert.equal((await repo.getExternalTask(principal, taskId))?.status, 'done');
  const record = await repo.getBrowser(taskId);
  assert.equal(record?.sessionId, sessionId);
  assert.equal(record.status, 'released');
  assert.equal(record.billingStatus, 'waived');
  assert.equal((await repo.capacity()).used, 0);
  assert.equal(upstream.status, 'released');
  assert.deepEqual(upstream.calls.filter(call => call.startsWith('POST ')), [`POST ${sessions}`, `POST ${sessionPath}/control`]);
  assert.deepEqual(upstream.calls.filter(call => call.startsWith('DELETE ')), [`DELETE ${sessionPath}`]);
  assert.deepEqual(upstream.calls.slice(-3), [`GET ${sessionPath}`, `DELETE ${sessionPath}`, `GET ${sessionPath}`]);
  assert.equal(fixture.disconnected, 1);
  const page = context.pages().find(candidate => candidate.url() === testPage);
  assert.ok(page);
  assert.equal(fixture.pageVisits, 1);
  assert.equal(await page.locator('[name="text_input"]').inputValue(), text);
  assert.equal(await page.locator('[name="checkbox_input"]').isChecked(), false);
  assert.deepEqual(JSON.parse(await page.locator('#receipt').textContent()), { trusted: true, count: 1 });
  assert.equal(tools.filter(name => name === 'click').length, 1);
  assert.equal(tools.filter(name => name === 'type_text').length, 1);
}

test('external browser smoke CLI drives one native page and confirms release of its original session', options, async t => {
  await withBrowserFixture(t, async fixture => {
    const { apiCalls, env, tools, upstream } = fixture;
    const runId = randomUUID();
    const run = () => runCli(process.execPath, ['--', script, '--run-id', runId], { env, timeout: 30_000 });
    const { stdout, stderr } = await run();
    const report = JSON.parse(stdout);
    assert.equal(report.status, 'passed');
    assert.equal(report.release, 'released');
    assert.equal(report.closeReceipt, 'released');
    assert.equal(report.runId, runId);
    assert.equal(report.attempt, 1);
    assert.deepEqual(report.checks, { sameTask: true, ready: true, text: true, checkbox: true });
    assert.doesNotMatch(stdout + stderr, /jaryn_agent_|fixture-smoke-provider|fixture-smoke-original-session|wss:\/\//);
    assert.deepEqual(new Set(apiCalls.map(entry => entry.transport)), new Set(['mcp', 'http']));
    assert.equal(apiCalls.filter(entry => entry.transport === 'mcp' && entry.name === 'task_start').length, 1);
    assert.equal(apiCalls.filter(entry => entry.transport === 'http' && entry.name === 'agent.tool' && entry.status === 202).length, 3);
    await verifyReleased(fixture, report.taskId, 'jaryn-smoke-' + runId);

    const callCount = apiCalls.length;
    const providerCallCount = upstream.calls.length;
    const toolCount = tools.length;
    const duplicate = await run().then(() => assert.fail('An existing task must not be treated as a new smoke pass.'), error => error);
    assert.equal(duplicate.code, 2);
    const existing = JSON.parse(duplicate.stdout);
    assert.equal(existing.taskId, report.taskId);
    assert.equal(existing.status, 'failed');
    assert.equal(existing.stage, 'existing_task');
    assert.equal(existing.release, 'released');
    assert.deepEqual(apiCalls.slice(callCount).map(entry => entry.name), ['task_begin', 'external.task.get']);
    assert.equal(upstream.calls.length, providerCallCount);
    assert.equal(tools.length, toolCount);
  });
});

async function withStdio(env, drive) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--', bridge], env, stderr: 'pipe' });
  const client = new Client({ name: 'external-browser-stdio-fixture', version: '1.0.0' });
  let stderr = '';
  transport.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
  try {
    await client.connect(transport);
    await drive(client);
  } finally {
    await client.close();
    assert.equal(stderr, '');
  }
}

async function stdioTool(client, name, args, signal) {
  const result = await client.callTool({ name, arguments: args }, undefined, { signal });
  assert.equal(Boolean(result.isError), false, JSON.stringify(result.structuredContent));
  assert.equal(result.structuredContent?.ok, true);
  return result.structuredContent;
}

async function waitStdioReceipt(client, externalTaskId, first) {
  const { jobId } = first;
  assert.match(jobId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  const deadline = AbortSignal.timeout(10_000);
  let receipt = first;
  while (receipt.pending) {
    await delay(200, undefined, { signal: deadline });
    receipt = await stdioTool(client, 'job_status', { externalTaskId, jobId }, deadline);
    assert.equal(receipt.jobId, jobId);
  }
  return receipt;
}

test('stdio MCP implicitly starts the original browser, reads back native writes and confirms its release', options, async t => {
  await withBrowserFixture(t, async fixture => {
    const { env, repo, upstream, apiCalls, tools } = fixture;
    const runId = randomUUID();
    const text = 'jaryn-stdio-fixture-' + runId;
    const registration = { title: 'External stdio browser fixture', idempotencyKey: 'stdio-smoke:' + runId };
    let externalTaskId, originalClick, originalClose, clickArgs, closeArgs;
    await withStdio(env, async client => {
      const { tools: remoteTools } = await client.listTools();
      const catalog = new Map(remoteTools.map(tool => [tool.name, tool.inputSchema]));
      for (const name of ['task_begin', 'task_status', 'tabs_create', 'query_elements', 'type_text', 'click', 'job_status', 'task_end']) {
        assert.ok(catalog.has(name), `${name} is absent from the product tool catalog`);
      }
      assert.ok(catalog.get('click').required.includes('requestId'));
      const registered = await stdioTool(client, 'task_begin', registration);
      assert.equal(registered.created, true);
      assert.equal(registered.task.attempt, 1);
      externalTaskId = registered.task.id;
      assert.equal((await repo.capacity()).used, 0);
      assert.deepEqual(upstream.calls, []);

      const tool = async (name, args) => await waitStdioReceipt(client, externalTaskId,
        await stdioTool(client, name, { externalTaskId, ...args }));
      const opened = await tool('tabs_create', { url: testPage, reuse: false, requestId: 'stdio:open' });
      const { tabId, documentId } = opened.data;
      assert.equal(opened.data.url, testPage);
      assert.ok(Number.isSafeInteger(tabId));
      assert.ok(documentId);
      assert.equal((await repo.capacity()).used, 1);
      const running = await stdioTool(client, 'task_status', { externalTaskId });
      assert.equal(running.task.browser.status, 'ready');

      const query = { tabId, selector: 'input[name="text_input"], input[name="checkbox_input"]' };
      const before = await tool('query_elements', query);
      assert.equal(before.data.documentId, documentId);
      const field = before.data.elements.find(element => element.name === 'text_input');
      const checkbox = before.data.elements.find(element => element.name === 'checkbox_input');
      assert.equal(field?.value, 'original');
      assert.equal(checkbox?.states?.checked, true);
      await tool('type_text', { tabId, ref: field.ref, text, mode: 'replace', submit: false, requestId: 'stdio:type' });
      clickArgs = { tabId, ref: checkbox.ref, requestId: 'stdio:click' };
      originalClick = await tool('click', clickArgs);
      const readback = await tool('query_elements', query);
      assert.equal(readback.data.documentId, documentId);
      assert.equal(readback.data.elements.find(element => element.name === 'text_input')?.value, text);
      assert.equal(readback.data.elements.find(element => element.name === 'checkbox_input')?.states?.checked, false);

      closeArgs = { externalTaskId, status: 'done', requestId: 'stdio:close' };
      const stopping = await stdioTool(client, 'task_end', closeArgs);
      assert.equal(stopping.pending, true);
      assert.equal(stopping.browserWait?.reason, 'release_confirmation');
      assert.equal((await repo.capacity()).used, 1);
      originalClose = await waitStdioReceipt(client, externalTaskId, stopping);
      assert.deepEqual(originalClose.cleanup, { status: 'released' });
      const ended = await stdioTool(client, 'task_status', { externalTaskId });
      assert.equal(ended.task.status, 'done');
      assert.equal(ended.task.browser.status, 'released');
    });

    await verifyReleased(fixture, externalTaskId, text);
    const providerCalls = upstream.calls.length;
    const toolCalls = tools.length;
    await withStdio(env, async client => {
      const registered = await stdioTool(client, 'task_begin', registration);
      assert.equal(registered.created, false);
      assert.equal(registered.task.id, externalTaskId);
      const replayClick = await stdioTool(client, 'click', { externalTaskId, ...clickArgs });
      assert.equal(replayClick.jobId, originalClick.jobId);
      assert.equal(replayClick.attempt, originalClick.attempt);
      assert.deepEqual(replayClick.effect, originalClick.effect);
      const replayClose = await stdioTool(client, 'task_end', closeArgs);
      assert.equal(replayClose.jobId, originalClose.jobId);
      assert.equal(replayClose.attempt, originalClose.attempt);
      assert.deepEqual(replayClose.cleanup, originalClose.cleanup);
    });
    assert.equal(upstream.calls.length, providerCalls);
    assert.equal(tools.length, toolCalls);
    assert.ok(apiCalls.every(call => call.transport === 'mcp'));
    assert.ok(apiCalls.every(call => call.name !== 'task_start'));
  });
});
