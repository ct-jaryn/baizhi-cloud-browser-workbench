import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Pool } from 'pg';
import { ExternalAccess } from '../../packages/storage/access.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { WorkerRuntimeStore } from '../../packages/storage/worker-runtime.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = !connectionString && 'set JARYN_TEST_DATABASE_URL for isolated PostgreSQL';
const password = 'isolated-browser-observer-password';
const misconfiguredBootstrap = 'jaryn_observer_' + 'f'.repeat(64);
const endpoint = '/mcp/admin';
const bearer = (value: string) => ({ Authorization: 'Bearer ' + value });

test('production HTTP and stdio MCP require explicitly approved, workspace-scoped browser observation', { skip, timeout: 60_000 }, async t => {
  const schema = 'browser_observer_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const scopedUrl = new URL(connectionString!);
  scopedUrl.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString: scopedUrl.href, connectionTimeoutMillis: 3500 });
  let api: ReturnType<typeof spawn> | undefined;
  let apiExited: Promise<unknown> | undefined;
  const clients: Client[] = [];
  t.after(async () => {
    try {
      await Promise.allSettled(clients.map(client => client.close()));
      if (api && api.exitCode === null && api.signalCode === null) {
        api.kill('SIGTERM');
        if (!await Promise.race([apiExited?.then(() => true), delay(3000, false, { ref: false })])) api.kill('SIGKILL');
      }
      await apiExited;
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const repo = new Repository(pool);
  const access = new ExternalAccess(pool);
  const ops = new WorkerRuntimeStore(pool);

  async function seed(orgId: string, title: string, slot: number | null, status: string, sessionId: string | null) {
    const { task } = await repo.createTask({ role: 'admin', orgId, actorId: 'admin' },
      { title, goal: 'private-observer-fixture-goal', mode: 'external', idempotencyKey: title });
    await pool.query(`INSERT INTO cloud_browser_runs
      (task_id,slot,status,create_key,max_seconds,session_id,create_dispatched,profile_id,egress_line_id,billing_status)
      VALUES ($1,$2,$3,$4,120,$5,true,$6,'private-observer-egress',$7)`,
    [task.id, slot, status, randomUUID(), sessionId, 'private-profile-' + task.id, status === 'released' ? 'settled' : 'reserved']);
    return task.id;
  }
  const ready = await seed('default', 'Current fixture', 1, 'ready', 'private-observer-provider-session');
  const unknown = await seed('default', 'Missing create fixture', 2, 'release_pending', null);
  const other = await seed('other-workspace', 'Foreign fixture', 3, 'ready', 'private-foreign-provider-session');
  const history = await seed('default', 'Released fixture', null, 'released', 'private-observer-history-session');
  await pool.query(`INSERT INTO cloud_task_events(task_id,type,data)
    VALUES ($1,'browser.create_unconfirmed','{"providerRequestId":"private-observer-provider-request","providerHttpStatus":503}')`, [unknown]);
  await ops.report('private-fixture-worker', { connectionLimit: 12, activeJobs: 0, browserConfigured: true });

  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const closed = once(listener, 'close');
  listener.close();
  await closed;
  const port = address.port;
  const base = `http://127.0.0.1:${port}`;
  api = spawn(process.execPath, [fileURLToPath(new URL('./index.ts', import.meta.url))], {
    env: { PATH: process.env.PATH, DATABASE_URL: scopedUrl.href, APP_HOST: '127.0.0.1', PORT: String(port),
      APP_ADMIN_PASSWORD: password, APP_SESSION_SECRET: 'isolated-browser-observer-signing-secret', EXTERNAL_ACCESS_TOKEN: misconfiguredBootstrap,
      APP_EDITION: 'full' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  apiExited = once(api, 'exit');
  const send = (path: string, init?: RequestInit) => fetch(base + path, { signal: AbortSignal.timeout(3000), ...init });
  let listening = false;
  for (let attempt = 0; attempt < 50 && !listening && api.exitCode === null; attempt++) {
    listening = await send('/health').then(res => res.ok, () => false);
    if (!listening) await delay(100);
  }
  assert.ok(listening, 'isolated API did not start');
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => send(path,
    { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const login = await post('/api/auth/login', { password });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const adminHeaders = { Cookie: cookie };
  assert.equal((await post('/api/mcp/keys', { label: 'Invalid role', scope: 'admin' }, adminHeaders)).status, 400);
  assert.equal((await post('/mcp', {}, bearer(misconfiguredBootstrap))).status, 401);

  async function key(label: string, scope?: 'browser_observer') {
    const result = await post('/api/mcp/keys', { label, scope }, adminHeaders);
    assert.equal(result.status, 201);
    return await result.json() as { keyId: string; apiKey: string; scope?: string };
  }
  async function request(apiKey: string, name: string) {
    const result = await post('/api/agent/connect', { name }, bearer(apiKey));
    assert.equal(result.status, 202);
    return await result.json() as { requestId: string; accessToken: string; pollUrl: string; scope?: string };
  }
  const approve = async (id: string) => {
    const result = await post('/api/agent/requests/' + id, { approve: true }, adminHeaders);
    assert.equal(result.status, 200);
    return await result.json();
  };
  const withDirect = async (path: string, token: string) => {
    const client = new Client({ name: 'browser-observer-fixture', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(base + path), { requestInit: { headers: bearer(token) } }));
    return client;
  };

  const observerKey = await key('Read-only MCP', 'browser_observer');
  assert.equal(observerKey.scope, 'browser_observer');
  assert.match(observerKey.apiKey, /^jaryn_observer_key_[a-f0-9]{64}$/);
  const first = await request(observerKey.apiKey, 'First observer');
  const sibling = await request(observerKey.apiKey, 'Sibling observer');
  assert.match(first.accessToken, /^jaryn_observer_[a-f0-9]{64}$/);
  assert.equal(first.scope, 'browser_observer');
  assert.equal((await post(endpoint, {}, bearer(first.accessToken))).status, 401);
  assert.equal((await post(endpoint, {}, adminHeaders)).status, 401);
  assert.equal((await approve(first.requestId)).request.scope, 'browser_observer');
  await approve(sibling.requestId);
  assert.equal((await send(first.pollUrl, { headers: bearer(first.accessToken) }).then(res => res.json())).scope, 'browser_observer');

  const browserKey = await key('Browser actions');
  const browserToken = await request(browserKey.apiKey, 'Normal browser client');
  await approve(browserToken.requestId);
  assert.equal((await post(endpoint, {}, bearer(browserToken.accessToken))).status, 401);
  const browser = await withDirect('/mcp', browserToken.accessToken);
  const browserTools = (await browser.listTools()).tools.map(tool => tool.name);
  assert.ok(browserTools.includes('task_begin'));
  assert.ok(!browserTools.includes('browser_runtime'));
  assert.equal((await post('/mcp', {}, bearer(first.accessToken))).status, 401);
  assert.equal((await post('/api/agent/call', { type: 'external.task.begin', params: { title: 'denied' } }, bearer(first.accessToken))).status, 401);
  assert.equal((await send('/api/settings/browser-capacity', { method: 'PATCH', headers: bearer(first.accessToken) })).status, 401);

  const client = await withDirect(endpoint, first.accessToken);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ['browser_capacity', 'browser_runs', 'browser_runtime']);
  const denied = await client.callTool({ name: 'task_start', arguments: { externalTaskId: ready } });
  assert.equal(denied.isError, true);
  const wrongWorkspace = await client.callTool({ name: 'browser_capacity', arguments: { orgId: 'other-workspace' } });
  assert.equal(wrongWorkspace.isError, true);
  const invalid = await client.callTool({ name: 'browser_runs', arguments: { scope: 'current', status: 'released' } });
  assert.equal(invalid.isError, true);
  const call = async (name: string, args = {}, via = client) => {
    const res = await via.callTool({ name, arguments: args });
    assert.notEqual(res.isError, true, JSON.stringify(res.structuredContent));
    return res.structuredContent as Record<string, unknown>;
  };
  const capacity = await call('browser_capacity');
  assert.deepEqual(capacity.capacity, { limit: 100, used: 2, revision: 0, updatedAt: null, deploymentLimit: 100,
    deploymentUsed: 3, providerLimit: null, canEdit: false });
  const runtime = await call('browser_runtime');
  assert.equal((runtime.runtime as { onlineWorkers: number }).onlineWorkers, 1);
  const current = await call('browser_runs');
  const review = await call('browser_runs', { scope: 'review', q: 'Missing' });
  const released = await call('browser_runs', { scope: 'history', status: 'released' });
  const ids = (result: Record<string, unknown>) => (result.runs as Array<{ taskId: string }>).map(run => run.taskId).sort();
  assert.deepEqual(ids(current), [ready, unknown].sort());
  assert.deepEqual(ids(review), [unknown]);
  assert.deepEqual(ids(released), [history]);
  assert.doesNotMatch(JSON.stringify([current, review, released, capacity, runtime]), /private-observer|private-profile|private-fixture-worker|createKey|sessionId|providerRequest/);

  const foreignKey = await access.createKey('other-workspace', 'Foreign observer', 'admin', 'browser_observer');
  const foreign = await request(foreignKey.apiKey, 'Foreign observer');
  assert.ok(await access.decide('other-workspace', foreign.requestId, true));
  const otherClient = await withDirect(endpoint, foreign.accessToken);
  assert.deepEqual(ids(await call('browser_runs', {}, otherClient)), [other]);
  const stdio = new Client({ name: 'stdio-browser-observer-fixture', version: '1.0.0' });
  clients.push(stdio);
  await stdio.connect(new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../../scripts/stdio-mcp.mjs', import.meta.url))],
    env: { PATH: process.env.PATH ?? '', JARYN_MCP_URL: base + endpoint, JARYN_MCP_ACCESS_TOKEN: sibling.accessToken }, stderr: 'pipe' }));
  assert.deepEqual(ids(await call('browser_runs', { scope: 'review' }, stdio)), [unknown]);

  assert.equal((await send('/api/agent/approved/' + first.requestId, { method: 'DELETE', headers: adminHeaders })).status, 200);
  assert.equal((await post(endpoint, {}, bearer(first.accessToken))).status, 401);
  assert.deepEqual(ids(await call('browser_runs', { scope: 'review' }, stdio)), [unknown]);
  assert.equal((await send('/api/mcp/keys/' + observerKey.keyId, { method: 'DELETE', headers: adminHeaders })).status, 200);
  assert.equal((await post(endpoint, {}, bearer(sibling.accessToken))).status, 401);
  assert.deepEqual(ids(await call('browser_runs', {}, otherClient)), [other]);
  const { rows: [jobs] } = await pool.query('SELECT count(*)::integer AS count FROM cloud_jobs');
  assert.equal(jobs.count, 0, 'observer calls must not enqueue execution or alter a browser');
  assert.equal((await repo.capacity()).used, 3);
});
