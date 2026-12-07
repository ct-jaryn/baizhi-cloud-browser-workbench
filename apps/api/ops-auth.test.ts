import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';

import { createAuth } from './auth.ts';

const OPS_SECRET = 'ops-session-secret-at-least-32-bytes-long';
const SIGNING_KEY = 'app-session-signing-key-at-least-32-bytes';
const auth = createAuth({
  password: 'admin-password-for-test',
  signingKey: SIGNING_KEY,
  secure: false,
  opsSecret: OPS_SECRET,
  opsProduct: 'cloud-browser',
  opsScope: 'cloud.use',
});

function opsToken(payload: Record<string, unknown> = {}, ttl = 300, header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' }) {
  const now = Math.floor(Date.now() / 1000);
  const head = Buffer.from(JSON.stringify(header)).toString('base64url');
  const body = Buffer.from(JSON.stringify({
    sub: 'u-001',
    typ: 'access',
    scopes: ['cloud.use'],
    products: ['cloud-browser'],
    ...payload,
    iat: now,
    exp: now + ttl,
  })).toString('base64url');
  const data = `${head}.${body}`;
  return `${data}.${createHmac('sha256', OPS_SECRET).update(data).digest('base64url')}`;
}

function requestWithBearer(token: string) {
  return { headers: { authorization: `Bearer ${token}` } } as never;
}

test('exchange 接受正确的 ops 交接令牌，换出的 Bearer 可访问工作台', () => {
  const result = auth.exchange(opsToken());
  assert.equal(result.expiresIn, 8 * 3600);
  assert.equal(result.user.scopes.includes('cloud.use'), true);
  assert.deepEqual(auth.principal(requestWithBearer(result.token)), {
    orgId: 'default',
    actorId: 'admin',
    role: 'admin',
  });

  // 原生 <img>/<a download> 带不了 Authorization，补发的 Cookie 也要能通过。
  const cookie = result.cookie.split(';')[0];
  assert.deepEqual(auth.principal({ headers: { cookie } } as never), {
    orgId: 'default',
    actorId: 'admin',
    role: 'admin',
  });
});

test('exchange 拒绝产品不匹配、scope 缺失和过期令牌', () => {
  assert.throws(
    () => auth.exchange(opsToken({ products: ['data-screen'] })),
    (error: { code?: string }) => error.code === 'ops_token_forbidden',
  );
  assert.throws(
    () => auth.exchange(opsToken({ scopes: ['screen.view'] })),
    (error: { code?: string }) => error.code === 'ops_token_forbidden',
  );
  assert.throws(
    () => auth.exchange(opsToken({}, -10)),
    (error: { code?: string }) => error.code === 'ops_token_invalid',
  );
  assert.throws(
    () => auth.exchange('not-a-token'),
    (error: { code?: string }) => error.code === 'ops_token_invalid',
  );
  // 会话令牌不能当作交接令牌使用，且不透明的非 HS256 头一律拒绝。
  assert.throws(
    () => auth.exchange(opsToken({ typ: 'session' })),
    (error: { code?: string }) => error.code === 'ops_token_invalid',
  );
  assert.throws(
    () => auth.exchange(opsToken({}, 300, { alg: 'none', typ: 'JWT' })),
    (error: { code?: string }) => error.code === 'ops_token_invalid',
  );
});

test('密码登录在重启后保持 30 天，签名期限与浏览器 Cookie 一致', t => {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const options = { password: 'admin-password-for-test', signingKey: SIGNING_KEY, secure: true };
  const cookie = createAuth(options).startSession(options.password);
  const lifetime = 30 * 24 * 3600;
  const [ticket, ...attributes] = cookie.split('; ');
  assert.deepEqual(attributes, ['Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${lifetime}`, 'Secure']);

  const request = { headers: { cookie: ticket } } as never;
  const restarted = createAuth(options);
  now = start + lifetime * 1000 - 1;
  assert.equal(restarted.principal(request)?.role, 'admin');
  now++;
  assert.equal(restarted.principal(request), undefined);
});

test('升级后接受原有的 8 小时会话并按原签名时间过期', t => {
  const start = Date.now();
  const expires = String(start + 8 * 3600 * 1000);
  const signature = createHmac('sha256', SIGNING_KEY).update(expires).digest('base64url');
  const request = { headers: { cookie: `jaryn_web_session=${expires}.${signature}` } } as never;
  assert.equal(auth.principal(request)?.role, 'admin');
  t.mock.method(Date, 'now', () => Number(expires));
  assert.equal(auth.principal(request), undefined);
});

test('缺少 OPS_SESSION_SECRET 时关闭 exchange', () => {
  const disabled = createAuth({
    password: 'admin-password-for-test',
    signingKey: SIGNING_KEY,
    secure: false,
  });
  assert.throws(
    () => disabled.exchange(opsToken()),
    (error: { code?: string }) => error.code === 'ops_exchange_disabled',
  );
});

/* ---------- 真实 API 进程上的交换与探针 ---------- */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { migrate } from '../../packages/storage/index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const dbSkip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';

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

test('embedded exchange runs end to end against the isolated API', { skip: dbSkip, timeout: 30_000 }, async t => {
  const schema = `ops_exchange_${randomUUID().replaceAll('-', '')}`;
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

  // 端口是先探测再交出的，和其它并行用例抢到同一端口时 API 会直接退出。
  // 这种情况下换一个端口重试，避免把端口竞争当成启动失败。
  let port = 0, base = '', health: () => Promise<Response> = async () => new Response();
  let ready = false;
  for (let spawnAttempt = 0; spawnAttempt < 3 && !ready; spawnAttempt++) {
    if (api && api.exitCode === null) api.kill('SIGKILL');
    port = await reservablePort();
    api = spawn(process.execPath, [fileURLToPath(new URL('./index.ts', import.meta.url))], {
      env: { PATH: process.env.PATH, DATABASE_URL: scoped.href, APP_HOST: '127.0.0.1', PORT: String(port),
        APP_ADMIN_PASSWORD: 'embedded-admin-password', APP_SESSION_SECRET: SIGNING_KEY, APP_LOGIN_SESSION_HOURS: '48',
        OPS_SESSION_SECRET: OPS_SECRET, OPS_PRODUCT_SLUG: 'cloud-browser', OPS_REQUIRED_SCOPE: 'cloud.use' },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    exited = once(api, 'exit');
    base = `http://127.0.0.1:${port}`;
    health = () => fetch(base + '/healthz', { signal: AbortSignal.timeout(2000) });
    for (let attempt = 0; attempt < 50 && !ready && api.exitCode === null; attempt++) {
      ready = await health().then(response => response.ok, () => false);
      if (!ready) await delay(100);
    }
  }
  assert.ok(ready, 'isolated API did not start');

  // 探针不依赖数据库：即使业务库不可用也应返回 ok。
  const live = await health();
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { ok: true });

  const exchange = (bearer?: string) => fetch(base + '/api/auth/exchange', {
    method: 'POST', signal: AbortSignal.timeout(3000),
    ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}),
  });

  assert.equal((await exchange()).status, 401);
  const invalid = await exchange('not-a-token');
  assert.equal(invalid.status, 401);
  assert.equal((await invalid.json()).error.code, 'ops_token_invalid');
  const wrongProduct = await exchange(opsToken({ products: ['data-desk'] }));
  assert.equal(wrongProduct.status, 403);
  assert.equal((await wrongProduct.json()).error.code, 'ops_token_forbidden');

  const accepted = await exchange(opsToken());
  assert.equal(accepted.status, 200);
  const body = await accepted.json() as { token: string; expiresIn: number; user: { products: string[]; scopes: string[] } };
  assert.equal(body.expiresIn, 8 * 3600);
  assert.deepEqual(body.user.products, ['cloud-browser']);
  assert.ok(body.user.scopes.includes('cloud.use'));
  assert.match(accepted.headers.get('set-cookie') ?? '', /Max-Age=28800(?:;|$)/);

  const login = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'embedded-admin-password' }),
  });
  assert.equal(login.status, 200);
  const loginCookie = login.headers.get('set-cookie') ?? '';
  assert.match(loginCookie, /Max-Age=172800(?:;|$)/);
  const session = (cookie: string) => fetch(base + '/api/session', { headers: { cookie: cookie.split(';')[0] } }).then(res => res.json());
  assert.deepEqual(await session(loginCookie), { authenticated: true });
  const logout = await fetch(base + '/api/auth/logout', { method: 'POST', headers: { cookie: loginCookie.split(';')[0] } });
  assert.equal(logout.status, 204);
  const clearedCookie = logout.headers.get('set-cookie') ?? '';
  assert.match(clearedCookie, /^jaryn_web_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0$/);
  assert.deepEqual(await session(clearedCookie), { authenticated: false });

  const status = await fetch(base + '/api/status', { headers: { authorization: `Bearer ${body.token}` },
    signal: AbortSignal.timeout(3000) });
  assert.equal(status.status, 200);
  const statusBody = await status.json() as { capacity?: { limit?: number } };
  assert.equal(statusBody.capacity?.limit, 100);
  const anonymous = await fetch(base + '/api/status', { signal: AbortSignal.timeout(3000) });
  assert.equal(anonymous.status, 401);
});
