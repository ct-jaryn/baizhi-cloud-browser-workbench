import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { migrate, Repository } from '../../packages/storage/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = !connectionString && 'JARYN_TEST_DATABASE_URL 未配置';
const path = '/api/settings/browser-capacity';
const password = 'isolated-workspace-capacity-password';
const externalToken = 'isolated-workspace-external-token';

async function localPort() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  assert.ok(address && typeof address !== 'string');
  const closed = once(socket, 'close');
  socket.close();
  await closed;
  return address.port;
}

test('workspace browser capacity is admin-scoped, revisioned and compatible with the existing status response', { skip, timeout: 45_000 }, async t => {
  const schema = 'capacity_http_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const scopedUrl = new URL(connectionString!);
  scopedUrl.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString: scopedUrl.href, connectionTimeoutMillis: 3500 });
  let api: ReturnType<typeof spawn> | undefined;
  let apiExited: Promise<unknown> | undefined;
  t.after(async () => {
    try {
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
  const admin: Principal = { role: 'admin', orgId: 'default', actorId: 'admin' };
  const other: Principal = { ...admin, orgId: 'other-workspace' };
  for (const principal of [admin, other]) {
    const { task } = await repo.createTask(principal, { title: '并发夹具', goal: '读取测试页', mode: 'agent', idempotencyKey: 'capacity-http-fixture' });
    const job = await repo.claimJob('fixture-worker-' + principal.orgId, 30, 10);
    assert.equal(job?.taskId, task.id);
    assert.ok(job && await repo.reserveBrowser(job, 100, 120));
  }

  const port = await localPort();
  api = spawn(process.execPath, [fileURLToPath(new URL('./index.ts', import.meta.url))], {
    env: { PATH: process.env.PATH, DATABASE_URL: scopedUrl.href, APP_HOST: '127.0.0.1', PORT: String(port),
      APP_ADMIN_PASSWORD: password, APP_SESSION_SECRET: 'isolated-workspace-signing-secret-only',
      APP_EDITION: 'full',
      EXTERNAL_ACCESS_TOKEN: externalToken, CAPYBROWSER_API_KEY: 'isolated-fixture-unused', CAPYBROWSER_PROVIDER_LIMIT: '8' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  apiExited = once(api, 'exit');
  const base = 'http://127.0.0.1:' + port;
  const send = (endpoint: string, options?: RequestInit) => fetch(base + endpoint, { signal: AbortSignal.timeout(3000), ...options });
  let ready = false;
  for (let attempt = 0; attempt < 50 && !ready && api.exitCode === null; attempt++) {
    ready = await send('/health').then(response => response.ok, () => false);
    if (!ready) await delay(100);
  }
  assert.ok(ready, 'isolated API did not start');
  const providerToken = { Authorization: 'Bearer ' + externalToken };
  const denied = await send(path);
  assert.equal(denied.status, 401);
  assert.equal((await send(path, { headers: providerToken })).status, 403);
  const ext = await send('/api/status', { headers: providerToken }).then(response => response.json());
  assert.deepEqual(ext.capacity, { limit: 100, used: 2 });
  assert.equal(ext.workspaceCapacity, undefined);
  const login = await send('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const headers = { Cookie: cookie };
  const settings = await send(path, { headers }).then(response => response.json());
  assert.deepEqual(settings, { capacity: { limit: 100, used: 1, revision: 0, updatedAt: null, deploymentLimit: 100, deploymentUsed: 2,
    providerLimit: 8, canEdit: true } });
  const getStatus = () => send('/api/status', { headers }).then(response => response.json());
  assert.deepEqual((await getStatus()).workspaceCapacity, settings.capacity);
  const patch = (body: Record<string, unknown>, authHeaders: Record<string, string> = headers, origin = base) => send(path, {
    method: 'PATCH', headers: { ...authHeaders, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const input = { limit: 1, expectedRevision: 0 };
  assert.equal((await patch(input, providerToken)).status, 403);
  assert.equal((await patch(input, headers, 'http://foreign.example')).status, 403);
  for (const invalid of [{ ...input, limit: 0 }, { ...input, limit: 101 }, { ...input, limit: 1.5 }, { ...input, orgId: other.orgId },
    { ...input, expectedRevision: '0' }]) {
    assert.equal((await patch(invalid)).status, 400);
  }
  const applied = await patch(input);
  assert.equal(applied.status, 200);
  const { capacity } = await applied.json();
  assert.deepEqual({ ...capacity, updatedAt: null }, { ...settings.capacity, limit: 1, revision: 1 });
  assert.ok(Number.isFinite(Date.parse(capacity.updatedAt)));
  const stale = await patch({ ...input, limit: 2 });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, 'workspace_capacity_revision_conflict');
  const unchanged = await patch({ limit: 1, expectedRevision: capacity.revision });
  assert.equal(unchanged.status, 200);
  assert.deepEqual((await unchanged.json()).capacity, capacity);
  assert.equal((await repo.workspaceBrowserCapacity(other.orgId)).limit, 100);
  await repo.setWorkspaceBrowserLimit(other, 0, 5);
  await migrate(pool);
  assert.deepEqual((await getStatus()).workspaceCapacity, capacity);
  const audit = await send('/api/operations/audit?source=operations', { headers });
  assert.equal(audit.status, 200);
  const { items } = await audit.json();
  assert.equal(items.length, 1);
  assert.equal(items[0].action, 'browser.capacity.updated');
  assert.deepEqual(items[0].detail, { previousLimit: 100, limit: 1, previousRevision: 0, revision: 1 });

  const budgetPath = '/api/settings/browser-budget';
  assert.equal((await send(budgetPath)).status, 401);
  assert.equal((await send(budgetPath, { headers: providerToken })).status, 403);
  const budget = (await send(budgetPath, { headers }).then(response => response.json())).budget;
  assert.match(budget.month, /^\d{4}-\d{2}$/);
  assert.deepEqual(budget, { month: budget.month, limitCentipoints: null, settledCentipoints: 0, reservedCentipoints: 0,
    unpricedRuns: 0, revision: 0, updatedAt: null });
  const budgetPatch = (limitCentipoints: number | null, expectedRevision: number, origin = base) => send(budgetPath, {
    method: 'PATCH', headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ limitCentipoints, expectedRevision }),
  });
  assert.equal((await budgetPatch(0, 0, 'http://foreign.example')).status, 403);
  assert.equal((await budgetPatch(0.25, 0)).status, 400);
  const budgetChange = await budgetPatch(0, 0);
  assert.equal(budgetChange.status, 200);
  assert.equal((await budgetChange.json()).budget.limitCentipoints, 0);
  const budgetStale = await budgetPatch(null, 0);
  assert.equal(budgetStale.status, 409);
  assert.equal((await budgetStale.json()).error.code, 'workspace_browser_budget_revision_conflict');
});
