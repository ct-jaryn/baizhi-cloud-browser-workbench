import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { knowledgeAnalysisRoutes } from './knowledge-analysis.ts';

type Store = Parameters<typeof knowledgeAnalysisRoutes>[0];
type Analysis = Awaited<ReturnType<Store['get']>>;
const admin: Principal = { orgId: 'fixture-workspace', actorId: 'fixture-operator', role: 'admin' };
const external: Principal = { ...admin, role: 'external' };
const projectId = 'ad883e6b-fa50-4665-be1f-663e90c69ce8';
const analysisId = '0821cb2d-3089-4e33-a351-939ba3f4089e';
const requestId = 'b03030d0-dc50-436c-a763-f30ef449e8f5';
const modelId = '7c359ad6-4b2d-4631-a2ae-fffa846d5ddb';
const input = { requestId, text: '待整理的原文' };
const base = '/api/knowledge/projects/' + projectId + '/analyses';
const path = (value: string) => new URL(value, 'http://loopback.example');
const queued: Analysis = { id: analysisId, status: 'queued', expiresAt: '2026-11-18T01:00:00.000Z', createdAt: '2026-11-18T00:00:00.000Z' };
const readOnlyBody = async () => assert.fail('unexpected body read');
const database = {} as PoolClient;
const defaultModel = { deploymentModelConfigured: true, validateSelectedModel: async () => assert.fail('unexpected model lookup') };

test('knowledge analysis matches only project analysis routes and rejects external access before reading input', async () => {
  const store: Store = { create: readOnlyBody, get: readOnlyBody };
  assert.equal(await knowledgeAnalysisRoutes(store, admin, 'POST', path(base + '/other/extra'), readOnlyBody, defaultModel), null);
  assert.equal(await knowledgeAnalysisRoutes(store, admin, 'GET', path(base), readOnlyBody, defaultModel), null);
  assert.equal(await knowledgeAnalysisRoutes(store, admin, 'PATCH', path(base + '/' + analysisId), readOnlyBody, defaultModel), null);
  for (const [method, url] of [['POST', base], ['GET', base + '/' + analysisId]]) {
    await assert.rejects(knowledgeAnalysisRoutes(store, external, method, path(url), readOnlyBody, defaultModel),
      { code: 'permission_denied' });
  }
  await assert.rejects(knowledgeAnalysisRoutes(store, admin, 'GET', path(base + '/not-a-uuid'), readOnlyBody, defaultModel), { name: 'ZodError' });
});

test('new analyses accept the exact trimmed text shape and paired model fields', async () => {
  const store: Store = { create: readOnlyBody, get: readOnlyBody };
  for (const malformed of [
    { ...input, requestId: 'bad-key' },
    { ...input, text: '  ' },
    { ...input, text: 'a'.repeat(50_001) },
    { ...input, text: 'literal\0nul' },
    { ...input, text: 'incomplete unicode \ud800' },
    { ...input, modelId, modelRevision: 0 },
    { ...input, modelId, modelRevision: 2 ** 31 },
    { ...input, modelEndpoint: 'https://external.example' },
  ]) {
    await assert.rejects(knowledgeAnalysisRoutes(store, admin, 'POST', path(base), async () => malformed, defaultModel), { name: 'ZodError' });
  }
  for (const unpaired of [{ ...input, modelId }, { ...input, modelRevision: 5 }]) {
    await assert.rejects(knowledgeAnalysisRoutes(store, admin, 'POST', path(base), async () => unpaired, defaultModel),
      { code: 'model_connection_invalid' });
  }
  const text = '字'.repeat(50_000);
  const boundary: Store = {
    async create(principal, id, request, validate) {
      assert.equal(principal, admin);
      assert.equal(id, projectId);
      assert.deepEqual(request, { ...input, text });
      await validate(database);
      return queued;
    },
    get: readOnlyBody,
  };
  assert.deepEqual(await knowledgeAnalysisRoutes(boundary, admin, 'POST', path(base),
    async () => ({ ...input, text: '  ' + text + '\n' }), defaultModel), { status: 202, data: { analysis: queued } });
});

test('selected models are validated with the original workspace principal and leased database client', async () => {
  const selected = { ...input, modelId, modelRevision: 5 };
  let validations = 0;
  const store: Store = {
    async create(principal, id, request, validate) {
      assert.equal(principal, admin);
      assert.equal(id, projectId);
      assert.deepEqual(request, selected);
      await validate(database);
      return queued;
    },
    get: readOnlyBody,
  };
  const models = {
    deploymentModelConfigured: false,
    async validateSelectedModel(principal: Principal, reference: { id: string; revision: number }, client: PoolClient) {
      assert.equal(principal, admin);
      assert.deepEqual(reference, { id: modelId, revision: 5 });
      assert.equal(client, database);
      if (++validations === 2) throw new AppError('model_connection_changed', '所选模型连接已更新。', 409);
    },
  };
  assert.deepEqual(await knowledgeAnalysisRoutes(store, admin, 'POST', path(base), async () => selected, models),
    { status: 202, data: { analysis: queued } });
  await assert.rejects(knowledgeAnalysisRoutes(store, admin, 'POST', path(base), async () => selected, models),
    { code: 'model_connection_changed', status: 409 });
});

test('the store can replay before model validation and read a receipt even if fallback is unavailable', async () => {
  const ready: Analysis = { ...queued, status: 'ready', text: '## 摘要\n已整理' };
  const store: Store = {
    async create(principal, id, request, validate) {
      assert.equal(principal, admin);
      assert.equal(id, projectId);
      if (request.requestId === requestId) return ready;
      await validate(database);
      return queued;
    },
    async get(principal, id, analysisIdRead) {
      assert.equal(principal, admin);
      assert.equal(id, projectId);
      assert.equal(analysisIdRead, analysisId);
      return ready;
    },
  };
  const models = { ...defaultModel, deploymentModelConfigured: false };
  assert.deepEqual(await knowledgeAnalysisRoutes(store, admin, 'POST', path(base), async () => input, models),
    { status: 202, data: { analysis: ready } });
  assert.deepEqual(await knowledgeAnalysisRoutes(store, admin, 'GET', path(base + '/' + analysisId), readOnlyBody, models),
    { status: 200, data: { analysis: ready } });
  await assert.rejects(knowledgeAnalysisRoutes(store, admin, 'POST', path(base),
    async () => ({ ...input, requestId: analysisId }), models), { code: 'model_unavailable', status: 503 });
});
