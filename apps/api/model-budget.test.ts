import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import type { ModelCostSummary } from '../../packages/contracts/model-pricing.ts';
import type { ModelRequestPage } from '../../packages/contracts/model-requests.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = !connectionString && 'JARYN_TEST_DATABASE_URL 未配置';
const settingsPath = '/api/settings/model-budget';
const password = 'local-model-budget-fixture-password';
const externalToken = 'local-model-budget-fixture-token';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function until(check: () => Promise<boolean>, message: string) {
  const deadline = performance.now() + 8000;
  while (performance.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(message);
}

test('model settings, API probes and an independent Worker share one workspace budget', { skip, timeout: 90_000 }, async t => {
  const schema = 'model_budget_http_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const database = new URL(connectionString!);
  database.searchParams.set('options', '-c search_path=' + schema);
  const workerName = schema + '_worker';
  const pool = new Pool({ connectionString: database.href, connectionTimeoutMillis: 3500 });
  const repo = new Repository(pool);
  const children: Array<() => Promise<void>> = [];
  const requests: string[] = [];
  const throttledRequests: number[] = [];
  const retryGoal = '只回复限流夹具的文字回执，无需打开网页。';
  const pricingGoal = '只回复价格快照夹具的文字回执，无需打开网页。';
  const originalPricing = { inputCnyPerMillion: '2', outputCnyPerMillion: '6' };
  const nextPricing = { inputCnyPerMillion: '10.5', outputCnyPerMillion: '0' };
  const priceChange = Promise.withResolvers<void>();
  let pricedWorkerDispatched = false;
  const expiredSession = 'isolated-expired-retry-session';
  let expiredReleaseChecks = 0;
  const provider = createServer(async (req, res) => {
    if (req.url === '/expired-browser' && req.method === 'GET') {
      expiredReleaseChecks++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'ok', data: { session_id: expiredSession, status: 'released', billing: { status: 'settled' } } }));
      return;
    }
    const bodies: Buffer[] = [];
    for await (const chunk of req) bodies.push(chunk);
    requests.push(String(req.url));
    const request = JSON.parse(Buffer.concat(bodies).toString());
    if (request.messages.at(-1)?.content === retryGoal) {
      throttledRequests.push(performance.now());
      if (throttledRequests.length === 1) {
        res.writeHead(429, { 'retry-after': '3' });
        res.end('private upstream rate-limit body');
        return;
      }
    }
    if (request.messages.at(-1)?.content === pricingGoal) {
      pricedWorkerDispatched = true;
      await priceChange.promise;
    }
    const deploymentRequest = request.model === 'deployment-fixture';
    const usage = deploymentRequest ? { prompt_tokens: 30, completion_tokens: 9, total_tokens: 39 }
      : { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: '本地模型回执' }, finish_reason: 'stop' }] })}\n\n` +
      (requests.length === 3 ? '' : `data: ${JSON.stringify({ choices: [], usage })}\n\n`) + 'data: [DONE]\n\n');
  });
  t.after(async () => {
    priceChange.resolve();
    for (const close of children.reverse()) await close();
    if (provider.listening) await new Promise<void>(resolve => provider.close(() => resolve()));
    await pool.end();
    try { await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const fixtureOrigin = 'http://127.0.0.1:' + await listen(provider);
  const portReservation = createServer();
  const apiPort = await listen(portReservation);
  await new Promise<void>(resolve => portReservation.close(() => resolve()));
  const apiOrigin = 'http://127.0.0.1:' + apiPort;

  function start(entry: './index.ts' | '../worker/index.ts') {
    // Block unrelated network requests even if a future worker starts the browser earlier.
    const browserLookup = 'https://capybrowser.app.baizhi.cloud/openapi/v1/browser/sessions/' + expiredSession;
    const networkGuard = `const original = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.href === ${JSON.stringify(browserLookup)} && init?.method === 'GET') {
          return original(${JSON.stringify(fixtureOrigin + '/expired-browser')}, { signal: init.signal });
        }
        if (url.origin !== ${JSON.stringify(fixtureOrigin)}) throw new Error('fixture_outbound_blocked');
        return original(input, init);
      };`;
    const childDatabase = new URL(database);
    if (entry === '../worker/index.ts') childDatabase.searchParams.set('application_name', workerName);
    const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(networkGuard),
      fileURLToPath(new URL(entry, import.meta.url))], {
      env: { PATH: process.env.PATH, DATABASE_URL: childDatabase.href, APP_HOST: '127.0.0.1', PORT: String(apiPort),
        APP_ADMIN_PASSWORD: password, APP_SESSION_SECRET: 'isolated-model-budget-signing-secret-only', EXTERNAL_ACCESS_TOKEN: externalToken,
        APP_EDITION: 'full',
        ALLOW_EXTERNAL_MODEL: '1', WORKER_CONNECTIONS: '1',
        MODEL_API_URL: fixtureOrigin + '/deployment', MODEL_NAME: 'deployment-fixture',
        ...(entry === './index.ts' ? { MODEL_CONFIGURED: '1' } : { MODEL_API_KEY: 'local-deployment-model' }),
        MODEL_SETTINGS_SECRET: 'local-model-fixture-credential-key-at-least-32-bytes', MODEL_ALLOWED_ORIGINS: fixtureOrigin,
        MODEL_ALLOW_HTTP_LOOPBACK: '1', CAPYBROWSER_API_KEY: 'local-fixture-browser-unused' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2400); });
    child.once('exit', code => { if (code && stderr) t.diagnostic(`${entry}\n${stderr}`); });
    const exited = once(child, 'exit');
    children.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        if (!await Promise.race([exited.then(() => true), delay(2000, false, { ref: false })])) child.kill('SIGKILL');
      }
      await exited;
    });
  }

  start('./index.ts');
  const send = (path: string, options?: RequestInit) => fetch(apiOrigin + path, { signal: AbortSignal.timeout(3500), ...options });
  await until(() => send('/health').then(response => response.ok, () => false), 'isolated API did not start');
  const mutation = (path: string, method: string, body: object, identity: Record<string, string> = {}, origin = apiOrigin) => send(path, {
    method, headers: { ...identity, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await send(settingsPath)).status, 401);
  const external = { Authorization: 'Bearer ' + externalToken };
  assert.equal((await send(settingsPath, { headers: external })).status, 403);
  const login = await mutation('/api/auth/login', 'POST', { password });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const headers = { Cookie: cookie };
  const getBudget = () => send(settingsPath, { headers }).then(response => response.json()).then(data => data.budget);
  const costPath = '/api/settings/model-cost';
  assert.equal((await send(costPath)).status, 401);
  assert.equal((await send(costPath, { headers: external })).status, 403);
  const getCost = async () => {
    const response = await send(costPath, { headers });
    assert.equal(response.status, 200);
    return await response.json() as ModelCostSummary;
  };
  const patch = (limit: number | null, expectedRevision: number) => mutation(settingsPath, 'PATCH', { limit, expectedRevision }, headers);
  const initial = await getBudget();
  assert.match(initial.month, /^\d{4}-\d{2}$/);
  assert.deepEqual(initial, { month: initial.month, limit: null, reportedTokens: 0, reservedTokens: 0, revision: 0, updatedAt: null });
  assert.deepEqual(await getCost(), { month: initial.month, configuredRequests: 0, estimatedRequests: 0, estimatedCostCny: '0' });
  assert.equal((await mutation(settingsPath, 'PATCH', { limit: 0, expectedRevision: 0 }, headers, 'http://foreign.example')).status, 403);
  assert.equal((await mutation(settingsPath, 'PATCH', { limit: 0, expectedRevision: 0, orgId: 'elsewhere' }, headers)).status, 400);
  assert.equal((await patch(0, 0)).status, 200);
  const stale = await patch(1000, 0);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, 'workspace_model_budget_revision_conflict');

  const created = await mutation('/api/models', 'POST', { name: 'Loopback model', endpoint: fixtureOrigin + '/selected',
    model: 'selected-fixture', apiKey: 'local-selected-model', pricing: originalPricing }, headers);
  assert.equal(created.status, 201);
  const { model } = await created.json();
  const probe = (revision = model.revision) => mutation('/api/models/' + model.id + '/test', 'POST', { expectedRevision: revision, confirmed: true }, headers);
  const blockedProbe = await probe();
  assert.equal(blockedProbe.status, 429);
  assert.equal((await blockedProbe.json()).error.code, 'workspace_model_budget_exhausted');
  assert.deepEqual(requests, []);

  start('../worker/index.ts');
  const externalCall = (type: string, params: object) => mutation('/api/agent/call', 'POST', { type, params }, external);
  const browserTask = await externalCall('external.task.begin', { title: '纯浏览器任务', idempotencyKey: 'budget-external-browser' });
  assert.equal(browserTask.status, 200);
  const { task: externalTask } = await browserTask.json();
  assert.equal(externalTask.mode, 'external');
  const ended = await externalCall('external.task.end', { externalTaskId: externalTask.id, status: 'done' });
  assert.equal(ended.status, 200);
  assert.equal((await ended.json()).task.status, 'done');

  async function createTask(label: string) {
    const created = await mutation('/api/tasks', 'POST', { title: label, goal: '只回复测试文字，无需打开网页。', mode: 'agent',
      idempotencyKey: label }, headers);
    assert.equal(created.status, 201);
    const { task } = await created.json();
    return task.id as string;
  }
  async function settledTask(taskId: string, expectedStatus: 'done' | 'failed' | 'cancelled') {
    const owner = { orgId: 'default', actorId: 'admin', role: 'admin' } as const;
    await until(async () => (await repo.getTask(owner, taskId))?.status === expectedStatus &&
      (await repo.getBrowser(taskId))?.status === 'failed', 'worker task or never-started browser cleanup did not finish');
    const browser = await repo.getBrowser(taskId);
    assert.equal(Boolean(browser?.createDispatched), false);
    assert.equal(browser?.sessionId, undefined);
    return repo.getTask(owner, taskId);
  }
  const denied = await settledTask(await createTask('budget-denied-worker'), 'failed');
  assert.match(denied?.summary ?? '', /模型 Token 预算不足/);
  assert.deepEqual(requests, []);

  assert.equal((await patch(100_000, 1)).status, 200);
  assert.equal((await probe()).status, 200);
  assert.match((await settledTask(await createTask('budget-granted-worker'), 'done'))?.summary ?? '', /本地模型回执/);
  assert.deepEqual(requests, ['/selected/chat/completions', '/deployment/chat/completions']);
  const reported = await getBudget();
  assert.equal(reported.reportedTokens, 59);
  assert.equal(reported.reservedTokens, 0);
  assert.equal((await probe()).status, 200);
  const missing = await getBudget();
  assert.equal(missing.reportedTokens, 59);
  assert.ok(missing.reservedTokens > 0);
  assert.equal((await patch(59, 2)).status, 200);
  assert.equal((await probe()).status, 429);
  assert.equal(requests.length, 3);

  assert.equal((await patch(100_000, 3)).status, 200);
  const barrier = await pool.connect();
  try {
    await barrier.query('BEGIN');
    await barrier.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['cloud_workspace_model_budget:default']);
    const cancelled = await createTask('budget-cancelled-during-admission');
    await until(async () => {
      const { rows: [row] } = await control.query<{ waiting: boolean }>(`SELECT EXISTS (
        SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
        WHERE l.locktype='advisory' AND NOT l.granted AND a.application_name=$1) AS waiting`, [workerName]);
      return row.waiting;
    }, 'worker model request did not wait for the budget lock');
    assert.equal((await mutation(`/api/tasks/${cancelled}/finish`, 'POST', { status: 'cancelled' }, headers)).status, 202);
    await barrier.query('COMMIT');
    await settledTask(cancelled, 'cancelled');
    assert.equal((await getBudget()).reservedTokens, missing.reservedTokens);
    assert.equal(requests.length, 3);
  } finally {
    await barrier.query('ROLLBACK').catch(() => {});
    barrier.release();
  }

  const input = { title: '模型限流重试', goal: retryGoal, idempotencyKey: 'budget-worker-rate-limit' };
  const started = await externalCall('agent.run', input);
  assert.equal(started.status, 200);
  const retryTask = (await started.json()).task.id as string;
  const original = (await pool.query<{ id: string }>("SELECT id FROM cloud_jobs WHERE task_id=$1 AND kind='agent'", [retryTask])).rows[0];
  // An observer sees the retry, the requeued job and the released slot together.
  let retryEvent: { retryAt: string; retryCount: number } | undefined;
  await until(async () => {
    const result = await externalCall('external.task.events', { externalTaskId: retryTask });
    assert.equal(result.status, 200);
    const { events } = await result.json();
    retryEvent = events.find((item: { type: string }) => item.type === 'agent.model.retry_scheduled')?.data;
    return Boolean(retryEvent);
  }, 'the production Worker did not expose its scheduled retry');
  assert.ok(retryEvent);
  assert.equal(retryEvent.retryCount, 1);
  assert.ok(Date.parse(retryEvent.retryAt) > Date.now());
  assert.equal(await repo.getBrowser(retryTask), null);
  assert.equal(throttledRequests.length, 1);
  const repeated = await externalCall('agent.run', input);
  const repeatedReceipt = await repeated.json();
  assert.equal(repeatedReceipt.created, false);
  assert.equal(repeatedReceipt.task.id, retryTask);

  await settledTask(await createTask('budget-worker-while-retry-waits'), 'done');
  assert.equal(throttledRequests.length, 1, 'other work can proceed while the only Worker waits to retry');
  assert.match((await settledTask(retryTask, 'done'))?.summary ?? '', /本地模型回执/);
  assert.equal(throttledRequests.length, 2);
  assert.ok(throttledRequests[1] - throttledRequests[0] >= 3000);
  const jobs = await pool.query<{ id: string; status: string }>("SELECT id,status FROM cloud_jobs WHERE task_id=$1 AND kind='agent'", [retryTask]);
  assert.deepEqual(jobs.rows, [{ id: original.id, status: 'done' }]);
  assert.equal((await repo.capacity()).used, 0);
  const retried = await getBudget();
  assert.equal(retried.reportedTokens, missing.reportedTokens + 78);
  assert.ok(retried.reservedTokens > missing.reservedTokens, 'the 429 without usage retains its own estimate');

  const seed = await pool.connect();
  const operator = { orgId: 'default', actorId: 'admin', role: 'admin' } as const;
  let expiredTask;
  try {
    await seed.query('BEGIN');
    const { task } = await repo.createTask(operator,
      { title: 'Original browser expired during model retry', goal: retryGoal, idempotencyKey: 'budget-worker-retry-expired', mode: 'agent' }, seed);
    expiredTask = task;
    await seed.query(`INSERT INTO cloud_browser_runs(task_id,slot,status,create_key,max_seconds,session_id,expires_at,create_dispatched)
      VALUES ($1,1,'ready',$2,90,$3,clock_timestamp()-interval '1 second',true)`, [task.id, randomUUID(), expiredSession]);
    await seed.query(`UPDATE cloud_jobs SET model_retry_count=1,model_retry_at=clock_timestamp()-interval '1 second' WHERE task_id=$1`, [task.id]);
    await seed.query('COMMIT');
  } finally {
    await seed.query('ROLLBACK').catch(() => {});
    seed.release();
  }
  await until(async () => (await repo.getBrowser(expiredTask.id))?.status === 'released', 'the expired original browser was not confirmed released');
  const failed = await repo.getTask(operator, expiredTask.id);
  assert.equal(failed?.status, 'failed');
  assert.match(failed?.summary ?? '', /原云浏览器会话已结束或超过运行时限/);
  assert.equal(expiredReleaseChecks, 1);
  assert.equal(throttledRequests.length, 2, 'an expired original browser never sends the model retry');
  assert.equal((await repo.capacity()).used, 0);
  assert.deepEqual(await getBudget(), retried, 'the before-send expiry guard returns its budget reservation');

  const requestHistory = '/api/settings/model-requests';
  assert.equal((await send(requestHistory)).status, 401);
  assert.equal((await send(requestHistory + '?before=bad', { headers: external })).status, 403);
  for (const query of ['?limit=51', '?before=9223372036854775808', '?source=agent&source=collection', '?outcome=error']) {
    assert.equal((await send(requestHistory + query, { headers })).status, 400);
  }
  const history = async (query = '') => {
    const response = await send(requestHistory + query, { headers });
    assert.equal(response.status, 200);
    return await response.json() as ModelRequestPage;
  };
  const workerRequests = await history('?source=agent&model=deployment-fixture');
  const sameTask = workerRequests.requests.filter(request => request.taskId === retryTask);
  assert.deepEqual(sameTask.map(request => request.outcome), ['completed', 'rate_limited']);
  assert.deepEqual(sameTask[0].usage, { totalTokens: 39, inputTokens: 30, outputTokens: 9 });
  assert.equal(sameTask[0].reservedTokens, 0);
  assert.equal(sameTask[1].httpStatus, 429);
  assert.equal(sameTask[1].reason, 'model_rate_limited');
  assert.equal(sameTask[1].reservedTokens, sameTask[1].estimatedTokens);
  assert.ok(sameTask.every(request => request.durationMs !== undefined && request.durationMs >= 0));
  const unsent = workerRequests.requests.find(request => request.taskId === expiredTask.id);
  assert.equal(unsent?.outcome, 'not_sent');
  assert.equal(unsent?.reservedTokens, 0);
  assert.equal(unsent?.httpStatus, undefined);

  const probeHistory = await history('?source=connection_test&outcome=completed&limit=1');
  assert.ok(probeHistory.nextBefore);
  assert.deepEqual(probeHistory.requests[0].connection, { id: model.id, revision: model.revision, name: 'Loopback model' });
  assert.ok(probeHistory.requests[0].reservedTokens > 0, 'a complete response can omit usage');
  const earlierProbe = await history(`?source=connection_test&outcome=completed&limit=1&before=${probeHistory.nextBefore}`);
  assert.deepEqual(earlierProbe.requests[0].usage, { totalTokens: 20, inputTokens: 10, outputTokens: 10 });
  assert.deepEqual(earlierProbe.requests[0].pricing, originalPricing);
  assert.equal(earlierProbe.requests[0].estimatedCostCny, '0.00008');
  assert.deepEqual(probeHistory.requests[0].pricing, originalPricing);
  assert.equal(probeHistory.requests[0].estimatedCostCny, undefined);
  assert.ok(workerRequests.requests.every(request => request.pricing === undefined && request.estimatedCostCny === undefined));
  assert.notEqual(earlierProbe.requests[0].id, probeHistory.requests[0].id);
  assert.equal(earlierProbe.nextBefore, undefined, 'budget-rejected probes did not create provider request records');
  assert.doesNotMatch(JSON.stringify([workerRequests, probeHistory, earlierProbe]),
    /local-deployment-model|local-selected-model|private upstream|本地模型回执|127\.0\.0\.1|只回复限流夹具/);

  assert.deepEqual(await getCost(), { month: initial.month, configuredRequests: 2, estimatedRequests: 1, estimatedCostCny: '0.00008' });
  const pricedTaskResult = await mutation('/api/tasks', 'POST', { title: '模型费率快照验收', goal: pricingGoal, mode: 'agent',
    idempotencyKey: 'model-price-snapshot', modelId: model.id, modelRevision: model.revision }, headers);
  assert.equal(pricedTaskResult.status, 201);
  const { task: pricedTask } = await pricedTaskResult.json();
  await until(async () => pricedWorkerDispatched, 'the Worker did not start the request using the original model version');
  const pending = (await history('?source=agent&model=selected-fixture')).requests[0];
  assert.equal(pending.taskId, pricedTask.id);
  assert.equal(pending.outcome, 'pending');
  assert.deepEqual(pending.pricing, originalPricing);

  const pricedChange = await mutation('/api/models/' + model.id, 'PATCH', { expectedRevision: model.revision, pricing: nextPricing }, headers);
  assert.equal(pricedChange.status, 200);
  const { model: repriced } = await pricedChange.json();
  assert.equal(repriced.revision, model.revision + 1);
  assert.deepEqual(repriced.pricing, nextPricing);
  priceChange.resolve();
  await settledTask(pricedTask.id, 'done');
  assert.equal((await probe(repriced.revision)).status, 200);

  const [afterReprice, inFlight, noUsage, firstProbe] = (await history('?model=selected-fixture')).requests;
  assert.equal(inFlight.id, pending.id);
  assert.equal(inFlight.connection?.revision, model.revision);
  assert.deepEqual(inFlight.pricing, originalPricing);
  assert.equal(inFlight.estimatedCostCny, '0.00008');
  assert.equal(afterReprice.connection?.revision, repriced.revision);
  assert.deepEqual(afterReprice.pricing, nextPricing);
  assert.equal(afterReprice.estimatedCostCny, '0.000105');
  assert.equal(noUsage.estimatedCostCny, undefined);
  assert.equal(firstProbe.estimatedCostCny, '0.00008');
  assert.deepEqual(await getCost(), { month: initial.month, configuredRequests: 4, estimatedRequests: 3, estimatedCostCny: '0.000265' });
});
