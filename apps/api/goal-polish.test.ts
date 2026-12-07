import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { goalPolishRoutes } from './goal-polish.ts';

type Store = Parameters<typeof goalPolishRoutes>[0];
type Polish = Awaited<ReturnType<Store['get']>>;
const admin: Principal = { orgId: 'fixture-workspace', actorId: 'fixture-admin', role: 'admin' };
const external: Principal = { ...admin, role: 'external' };
const requestId = '0821cb2d-3089-4e33-a351-939ba3f4089e';
const modelId = '7c359ad6-4b2d-4631-a2ae-fffa846d5ddb';
const input = { requestId, goal: '打开示例页，只读出标题。' };
const queued: Polish = { id: requestId, status: 'queued' };
const done: Polish = { id: requestId, status: 'done', suggestion: '打开示例页并记录可见标题。' };
const postUrl = new URL('http://localhost/api/automation/goal-polish');
const getUrl = new URL(`${postUrl.pathname}/${requestId}`, postUrl);
const database = {} as PoolClient;
const unexpected = async () => assert.fail('unexpected body read, store access, or model validation');
const configured = { deploymentModelConfigured: true, validateSelectedModel: unexpected };

test('goal polish accepts only its route shape and checks admin before reading or polling', async () => {
  const store: Store = { create: unexpected, get: unexpected };
  assert.equal(await goalPolishRoutes(store, admin, 'POST', new URL('/api/automation/schedules', postUrl), unexpected, configured), null);
  assert.equal(await goalPolishRoutes(store, admin, 'GET', postUrl, unexpected, configured), null);
  assert.equal(await goalPolishRoutes(store, admin, 'PATCH', getUrl, unexpected, configured), null);
  for (const [method, url] of [['POST', postUrl], ['GET', getUrl]] as const) {
    await assert.rejects(goalPolishRoutes(store, external, method, url, unexpected, configured), { code: 'permission_denied', status: 403 });
  }
  await assert.rejects(goalPolishRoutes(store, admin, 'GET', new URL(`${postUrl.pathname}/bad-id`, postUrl), unexpected, configured),
    { name: 'ZodError' });
});

test('goal polish validates the complete request before calling the store', async () => {
  const store: Store = { create: unexpected, get: unexpected };
  for (const malformed of [
    { ...input, requestId: 'bad-key' }, { ...input, goal: '  ' }, { ...input, goal: '字'.repeat(16_001) },
    { ...input, goal: '空\0字符' }, { ...input, goal: '\ud800' },
    { ...input, modelId, modelRevision: 0 }, { ...input, modelId, modelRevision: 2 ** 31 },
    { ...input, modelId: 'bad-id', modelRevision: 1 }, { ...input, apiKey: 'fixture-only' },
  ]) {
    await assert.rejects(goalPolishRoutes(store, admin, 'POST', postUrl, async () => malformed, configured), { name: 'ZodError' });
  }
  for (const unpaired of [{ ...input, modelId }, { ...input, modelRevision: 5 }]) {
    await assert.rejects(goalPolishRoutes(store, admin, 'POST', postUrl, async () => unpaired, configured),
      { code: 'model_connection_invalid', status: 400 });
  }
  const goal = '字'.repeat(16_000);
  const boundary: Store = {
    async create(principal, request, validate) {
      assert.equal(principal, admin);
      assert.deepEqual(request, { ...input, goal });
      await validate(database);
      return queued;
    },
    get: unexpected,
  };
  assert.deepEqual(await goalPolishRoutes(boundary, admin, 'POST', postUrl, async () => ({ ...input, goal: `  ${goal}\n` }), configured),
    { status: 202, data: { polish: queued } });
});

test('a newly selected model uses the current workspace and transaction for its version check', async () => {
  const selected = { ...input, modelId, modelRevision: 5 };
  const store: Store = {
    async create(principal, request, validate) {
      assert.equal(principal, admin);
      assert.deepEqual(request, selected);
      await validate(database);
      return queued;
    },
    get: unexpected,
  };
  let validations = 0;
  const models = {
    deploymentModelConfigured: false,
    async validateSelectedModel(principal: Principal, reference: { id: string; revision: number }, client: PoolClient) {
      assert.equal(principal, admin);
      assert.deepEqual(reference, { id: modelId, revision: 5 });
      assert.equal(client, database);
      if (++validations === 2) throw new AppError('model_connection_changed', '模型连接已更新。', 409);
    },
  };
  assert.deepEqual(await goalPolishRoutes(store, admin, 'POST', postUrl, async () => selected, models),
    { status: 202, data: { polish: queued } });
  await assert.rejects(goalPolishRoutes(store, admin, 'POST', postUrl, async () => selected, models),
    { code: 'model_connection_changed', status: 409 });
});

test('completed replays and polling remain available when the original model is unavailable', async () => {
  const store: Store = {
    async create(principal, request, validate) {
      assert.equal(principal, admin);
      if (request.requestId === requestId) {
        assert.deepEqual(request, input);
        return done;
      }
      await validate(database);
      return queued;
    },
    async get(principal, id) {
      assert.equal(id, requestId);
      if (principal.orgId === admin.orgId && principal.actorId === admin.actorId) return done;
      throw new AppError('goal_polish_not_found', '未找到任务目标润色记录。', 404);
    },
  };
  const unavailable = { ...configured, deploymentModelConfigured: false };
  assert.deepEqual(await goalPolishRoutes(store, admin, 'POST', postUrl, async () => input, unavailable),
    { status: 200, data: { polish: done } });
  assert.deepEqual(await goalPolishRoutes(store, admin, 'GET', getUrl, unexpected, unavailable),
    { status: 200, data: { polish: done } });
  await assert.rejects(goalPolishRoutes(store, admin, 'POST', postUrl, async () => ({ ...input, requestId: modelId }), unavailable),
    { code: 'model_unavailable', status: 503 });
  for (const caller of [{ ...admin, orgId: 'other-workspace' }, { ...admin, actorId: 'other-admin' }]) {
    await assert.rejects(goalPolishRoutes(store, caller, 'GET', getUrl, unexpected, unavailable),
      { code: 'goal_polish_not_found', status: 404 });
  }
});
