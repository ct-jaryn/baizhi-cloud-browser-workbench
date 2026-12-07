import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../packages/contracts/index.ts';
import type { MemoryTidyPlan, Principal } from '../../packages/contracts/index.ts';
import { KnowledgeRepository } from '../../packages/domain/knowledge/index.ts';
import { knowledgeRoutes } from './knowledge.ts';
import { memoryTidyRoutes } from './memory-tidy.ts';

type Store = Parameters<typeof memoryTidyRoutes>[0];
const admin: Principal = { orgId: 'fixture-workspace', actorId: 'fixture-admin', role: 'admin' };
const external: Principal = { ...admin, actorId: 'fixture-external', role: 'external' };
const groupId = '62a39271-4bf9-4b07-aff1-86818233dcf8';
const itemId = 'e4fa7720-fa48-4102-a6a1-78a37cd89608';
const planId = '4317790c-8503-48f8-a0bd-275094f20c68';
const modelId = '11717138-40f7-4f8d-a1e3-81eb00be8891';
const requestId = '297a985a-4beb-4b28-8cf6-7ce35eb33337';
const base = '/api/memory/groups/' + groupId + '/tidy';
const url = (path: string) => new URL(path, 'http://loopback.example');
const unexpected = async () => assert.fail('unexpected request body or backing service call');
const empty: Store = { create: unexpected, list: unexpected, get: unexpected, decide: unexpected };
const models = { deploymentModelConfigured: true, validateSelectedModel: unexpected };
const plan: MemoryTidyPlan = {
  id: planId, status: 'preview', createdAt: '2026-11-18T00:00:00.000Z', expiresAt: '2026-11-18T01:00:00.000Z',
  scopeSize: 1, itemIds: [itemId], changeCount: 1, changes: [{
    id: itemId, kind: 'update', before: { title: 'Fixture', content: 'Old text' }, after: { title: 'Fixture', content: 'Reviewed text' },
  }],
};
const leased = {} as PoolClient;

test('memory tidy routes preserve scope and only publish explicit supported methods', async () => {
  for (const [method, path] of [['GET', base], ['POST', base], ['GET', base + '/' + planId],
    ['POST', base + '/' + planId + '/apply'], ['POST', base + '/' + planId + '/undo']]) {
    await assert.rejects(memoryTidyRoutes(empty, external, method, url(path), unexpected, models), { code: 'permission_denied' });
  }
  assert.equal(await memoryTidyRoutes(empty, admin, 'DELETE', url(base), unexpected, models), null);
  assert.equal(await memoryTidyRoutes(empty, admin, 'GET', url(base + '/' + planId + '/apply'), unexpected, models), null);
  assert.equal(await memoryTidyRoutes(empty, admin, 'POST', url(base + '/' + planId + '/execute'), unexpected, models), null);
  await assert.rejects(memoryTidyRoutes(empty, admin, 'GET', url('/api/memory/groups/not-a-uuid/tidy'), unexpected, models), { name: 'ZodError' });
  await assert.rejects(memoryTidyRoutes(empty, admin, 'GET', url(base + '/not-a-uuid'), unexpected, models), { name: 'ZodError' });
});

test('memory tidy validates UUID, unique selection bounds and model revision pairs', async () => {
  for (const invalid of [
    { requestId: 'bad-key' },
    { requestId, itemIds: [] },
    { requestId, itemIds: [itemId, itemId.toUpperCase()] },
    { requestId, itemIds: Array.from({ length: 101 }, () => randomUUID()) },
    { requestId, itemIds: ['not-a-uuid'] },
    { requestId, modelId, modelRevision: '5' },
    { requestId, modelId, modelRevision: 0 },
    { requestId, sourceText: 'untrusted client replacement' },
  ]) {
    await assert.rejects(memoryTidyRoutes(empty, admin, 'POST', url(base), async () => invalid, models), { name: 'ZodError' });
  }
  for (const unpaired of [{ requestId, modelId }, { requestId, modelRevision: 5 }]) {
    await assert.rejects(memoryTidyRoutes(empty, admin, 'POST', url(base), async () => unpaired, models),
      { code: 'model_connection_invalid', status: 400 });
  }
});

test('memory tidy validates selected models using the transactional connection and leaves completed replays usable', async () => {
  const requests: unknown[] = [];
  const store: Store = {
    ...empty,
    async create(actor, group, input, validate) {
      assert.equal(actor, admin);
      assert.equal(group, groupId);
      requests.push(input);
      if (input.requestId !== requestId) await validate(leased);
      return plan;
    },
  };
  let modelValidations = 0;
  const settings = {
    deploymentModelConfigured: false,
    async validateSelectedModel(actor: Principal, selected: { id: string; revision: number }, db: PoolClient) {
      assert.equal(actor, admin);
      assert.equal(db, leased);
      assert.deepEqual(selected, { id: modelId, revision: 5 });
      if (++modelValidations === 2) throw new AppError('model_connection_changed', '所选模型版本已变化。', 409);
    },
  };
  assert.deepEqual(await memoryTidyRoutes(store, admin, 'POST', url(base), async () => ({ requestId }), settings),
    { status: 202, data: { plan } });
  const selected = { requestId: planId, itemIds: [itemId.toUpperCase()], modelId, modelRevision: 5 };
  assert.deepEqual(await memoryTidyRoutes(store, admin, 'POST', url(base), async () => selected, settings),
    { status: 202, data: { plan } });
  await assert.rejects(memoryTidyRoutes(store, admin, 'POST', url(base), async () => selected, settings),
    { code: 'model_connection_changed', status: 409 });
  await assert.rejects(memoryTidyRoutes(store, admin, 'POST', url(base), async () => ({ requestId: planId }), settings),
    { code: 'model_unavailable', status: 503 });
  assert.deepEqual(await memoryTidyRoutes(store, admin, 'POST', url(base), async () => ({ requestId: planId }), models),
    { status: 202, data: { plan } });
  assert.deepEqual(requests, [
    { requestId }, { ...selected, itemIds: [itemId] }, { ...selected, itemIds: [itemId] }, { requestId: planId }, { requestId: planId },
  ]);
});

test('history and detail preserve the group scope and decisions must explicitly confirm', async () => {
  const calls: unknown[] = [];
  const applied: MemoryTidyPlan = { ...plan, status: 'applied', appliedAt: '2026-11-18T00:02:00.000Z' };
  const undone: MemoryTidyPlan = { ...applied, status: 'undone', undoneAt: '2026-11-18T00:04:00.000Z' };
  const store: Store = {
    ...empty,
    async list(...args) { calls.push(args); return [plan]; },
    async get(...args) { calls.push(args); return plan; },
    async decide(...args) { calls.push(args); return args[3] === 'apply' ? applied : undone; },
  };
  assert.deepEqual(await memoryTidyRoutes(store, admin, 'GET', url(base), unexpected, models),
    { status: 200, data: { plans: [plan] } });
  assert.deepEqual(await memoryTidyRoutes(store, admin, 'GET', url(base + '/' + planId), unexpected, models),
    { status: 200, data: { plan } });
  for (const action of ['apply', 'undo'] as const) {
    const target = url(base + '/' + planId + '/' + action);
    for (const invalid of [{}, { confirmed: false }, { confirmed: 'true' }, { confirmed: true, changes: [] }]) {
      await assert.rejects(memoryTidyRoutes(store, admin, 'POST', target, async () => invalid, models), { name: 'ZodError' });
    }
    assert.deepEqual(await memoryTidyRoutes(store, admin, 'POST', target, async () => ({ confirmed: true }), models),
      { status: 200, data: { plan: action === 'apply' ? applied : undone } });
  }
  assert.deepEqual(calls, [[admin, groupId], [admin, groupId, planId], [admin, groupId, planId, 'apply'], [admin, groupId, planId, 'undo']]);
});

test('memory PATCH forwards an optional expected revision without embedding it in the edit', async () => {
  const memory = Object.freeze({ id: itemId, groupId, title: 'Fixture title', content: 'New content', revision: 6,
    createdAt: '2026-11-18T00:00:00.000Z', updatedAt: '2026-11-18T01:00:00.000Z' });
  const store = new KnowledgeRepository({} as Pool);
  const calls: unknown[] = [];
  store.updateMemory = async (...args) => {
    calls.push(args);
    if (args[4] === 4) throw new AppError('knowledge_memory_changed', '记忆已有更新。', 409);
    return memory;
  };
  const target = url('/api/memory/groups/' + groupId + '/items/' + itemId);
  const edit = { content: memory.content };
  assert.deepEqual(await knowledgeRoutes(store, admin, 'PATCH', target, async () => ({ ...edit, expectedRevision: 5 })),
    { status: 200, data: { item: memory } });
  assert.deepEqual(await knowledgeRoutes(store, admin, 'PATCH', target, async () => edit),
    { status: 200, data: { item: memory } });
  await assert.rejects(knowledgeRoutes(store, admin, 'PATCH', target, async () => ({ ...edit, expectedRevision: 4 })),
    { code: 'knowledge_memory_changed', status: 409 });
  for (const version of [0, 2 ** 31, '5']) {
    await assert.rejects(knowledgeRoutes(store, admin, 'PATCH', target, async () => ({ ...edit, expectedRevision: version })), { name: 'ZodError' });
  }
  assert.deepEqual(calls, [[admin, groupId, itemId, edit, 5], [admin, groupId, itemId, edit, undefined], [admin, groupId, itemId, edit, 4]]);
});
