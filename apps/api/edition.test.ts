import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Pool } from 'pg';

import { migrate } from '../../packages/storage/index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const PASSWORD = 'edition-fixture-admin-password';

async function reservablePort(): Promise<number> {
  const socket: Server = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  assert.ok(address && typeof address !== 'string');
  const closed = once(socket, 'close');
  socket.close();
  await closed;
  return address.port;
}

test('内部自用形态关闭商业化接口，但保留用量、审计与导出', { skip, timeout: 45_000 }, async t => {
  const schema = `edition_${randomUUID().replaceAll('-', '')}`;
  const control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(connectionString!);
  scoped.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString: scoped.href, connectionTimeoutMillis: 3500 });

  let api: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown> | undefined;
  t.after(async () => {
    try {
      if (api && api.exitCode === null && api.signalCode === null) {
        api.kill('SIGTERM');
        await Promise.race([exited, delay(3000)]);
        if (api.exitCode === null) api.kill('SIGKILL');
      }
      await exited;
      await pool.end();
      await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await migrate(pool);

  let base = '', ready = false;
  for (let attempt = 0; attempt < 3 && !ready; attempt++) {
    if (api && api.exitCode === null) api.kill('SIGKILL');
    const port = await reservablePort();
    api = spawn(process.execPath, [fileURLToPath(new URL('./index.ts', import.meta.url))], {
      env: { PATH: process.env.PATH, DATABASE_URL: scoped.href, APP_HOST: '127.0.0.1', PORT: String(port),
        APP_ADMIN_PASSWORD: PASSWORD, APP_SESSION_SECRET: 'edition-fixture-signing-key-at-least-32-bytes',
        APP_EDITION: 'internal' },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    exited = once(api, 'exit');
    base = `http://127.0.0.1:${port}`;
    for (let probe = 0; probe < 50 && !ready && api.exitCode === null; probe++) {
      ready = await fetch(base + '/healthz', { signal: AbortSignal.timeout(2000) })
        .then(response => response.ok, () => false);
      if (!ready) await delay(100);
    }
  }
  assert.ok(ready, 'isolated API did not start');

  const login = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }), signal: AbortSignal.timeout(3000),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const get = (path: string, method = 'GET') => fetch(base + path, {
    method, headers: { cookie }, signal: AbortSignal.timeout(5000),
  });

  // /api/status 把形态和能力位一起交给前端。
  const status = await get('/api/status');
  assert.equal(status.status, 200);
  const statusBody = await status.json() as { edition?: string; features?: Record<string, boolean> };
  assert.equal(statusBody.edition, 'internal');
  assert.deepEqual(statusBody.features, { billing: false, onboarding: false, migration: false });

  // 关闭的能力统一按 404 处理，手拼 URL 也拿不到数据。
  for (const path of ['/api/settings/browser-budget', '/api/settings/model-budget', '/api/settings/model-cost',
    '/api/settings/external-model', '/api/mcp/keys']) {
    const response = await get(path);
    assert.equal(response.status, 404, path);
    assert.equal((await response.json()).error.code, 'feature_disabled', path);
  }
  for (const path of ['/api/asset-backup/preview', '/api/operations/library-backup/preview',
    '/api/operations/backup/preview', '/api/publishing-backup/preview']) {
    const response = await get(path, 'POST');
    assert.equal(response.status, 404, path);
    assert.equal((await response.json()).error.code, 'feature_disabled', path);
  }

  // 保留：调用记录（用量）、审计、导出、运行配置状态。
  for (const path of ['/api/settings/model-requests', '/api/operations/audit', '/api/operations/backup',
    '/api/settings/browser-runtime', '/api/settings/browser-capacity']) {
    assert.equal((await get(path)).status, 200, path);
  }
});
