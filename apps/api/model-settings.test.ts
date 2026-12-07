import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Principal } from '../../packages/contracts/index.ts';
import type { ModelConnection, ResolvedModelConnection } from '../../packages/domain/model-settings/index.ts';
import { modelSettingsRoutes } from './model-settings.ts';

const admin: Principal = { orgId: 'fixture-org', actorId: 'admin', role: 'admin' };
const external: Principal = { ...admin, actorId: 'external', role: 'external' };
const connectionId = randomUUID();
const endpoint = 'https://model.example.test/v1/chat/completions';
const connection: ModelConnection = {
  id: connectionId, endpointId: 'model_ep_fixture', name: 'Fixture connection', endpoint, model: 'fixture', vision: false,
  maxContextTokens: 128000, tokenBudget: 30000, requestMaxTokens: 11, credentialConfigured: true, selectable: true, archived: false, revision: 3,
  createdAt: '2026-11-17T00:00:00Z', updatedAt: '2026-11-17T00:00:00Z',
};
const url = (path = '') => new URL('/api/models' + path, 'http://localhost');
const noBody = async () => assert.fail('unexpected body read');
type Store = Parameters<typeof modelSettingsRoutes>[0];
const stub = (methods: Partial<Store>) => methods as Store;

test('only admin may get models or dispatch mutations, even before request-body reads', async () => {
  const store = stub({});
  for (const [verb, path] of [
    ['GET',''], ['GET','/selectable'], ['GET','/' + connectionId], ['POST',''], ['PATCH','/' + connectionId],
    ['DELETE','/' + connectionId + '?revision=3'], ['POST','/' + connectionId + '/archive'], ['POST','/' + connectionId + '/test'],
  ]) {
    await assert.rejects(modelSettingsRoutes(store, external, verb, url(path), noBody), { code: 'permission_denied' });
  }
});

test('the selectable route precedes ID parsing, while model mutations require and retain revisions', async () => {
  let archiveStatus: boolean | undefined, deleted = false;
  const store = stub({
    async listSelectable(principal) { assert.equal(principal, admin); return [connection]; },
    async patch(principal, resourceId, revision, patch) {
      assert.equal(principal, admin);
      assert.equal(resourceId, connectionId);
      assert.equal(revision, 3);
      assert.deepEqual(patch, { name: 'renamed', apiKey: null });
      return { ...connection, name: 'renamed', revision: 4, credentialConfigured: false, selectable: false };
    },
    async archive(principal, resourceId, revision, archived) {
      assert.equal(principal, admin);
      assert.equal(resourceId, connectionId);
      assert.equal(revision, 3);
      archiveStatus = archived;
      return { ...connection, archived: Boolean(archived) };
    },
    async delete(principal, resourceId, revision) {
      assert.equal(principal, admin);
      assert.equal(resourceId, connectionId);
      assert.equal(revision, 3);
      deleted = true;
    },
  });
  assert.deepEqual(await modelSettingsRoutes(store, admin, 'GET', url('/selectable'), noBody), { status: 200, data: { models: [connection] } });
  const updated = await modelSettingsRoutes(store, admin, 'PATCH', url('/' + connectionId), async () => ({ name: 'renamed', apiKey: null, expectedRevision: 3 }));
  assert.equal(updated?.status, 200);
  await assert.rejects(modelSettingsRoutes(store, admin, 'PATCH', url('/' + connectionId), async () => ({ name: 'unsafe' })), { name: 'ZodError' });
  await modelSettingsRoutes(store, admin, 'POST', url('/' + connectionId + '/archive'), async () => ({ expectedRevision: 3 }));
  assert.equal(archiveStatus, true);
  await assert.rejects(modelSettingsRoutes(store, admin, 'DELETE', url('/' + connectionId + '?revision=3&revision=3'), noBody),
    { code: 'model_revision_required' });
  assert.equal(deleted, false);
  assert.deepEqual(await modelSettingsRoutes(store, admin, 'DELETE', url('/' + connectionId + '?revision=3'), noBody), { status: 204 });
  assert.equal(deleted, true);
});

test('model unit pricing is strict, nullable on clear, preserved when omitted, and versioned', async () => {
  const original = { inputCnyPerMillion: '0.123456', outputCnyPerMillion: '4.5' };
  let current: ModelConnection = { ...connection, pricing: original };
  const created: Array<Record<string, unknown>> = [];
  const patches: Array<Record<string, unknown>> = [];
  const store = stub({
    async create(principal, input) {
      assert.equal(principal, admin);
      created.push(input as unknown as Record<string, unknown>);
      return { ...connection, ...(input.pricing && typeof input.pricing === 'object' ? { pricing: input.pricing } : {}) };
    },
    async patch(principal, resourceId, expectedRevision, patch) {
      assert.equal(principal, admin);
      assert.equal(resourceId, connectionId);
      assert.equal(expectedRevision, current.revision);
      patches.push(patch as unknown as Record<string, unknown>);
      const next = { ...current, ...patch, revision: current.revision + 1 } as ModelConnection;
      if (patch.pricing === null) delete (next as Partial<ModelConnection>).pricing;
      current = next;
      return next;
    },
  });

  const createInput = { name: 'Priced', endpoint, model: 'fixture', pricing: original };
  const made = await modelSettingsRoutes(store, admin, 'POST', url(), async () => createInput);
  assert.equal(made?.status, 201);
  assert.deepEqual(created[0].pricing, original);
  assert.deepEqual((made?.data as { model: ModelConnection }).model.pricing, original);

  await modelSettingsRoutes(store, admin, 'POST', url(), async () => ({ name: 'Unpriced', endpoint, model: 'fixture' }));
  await modelSettingsRoutes(store, admin, 'POST', url(), async () => ({ ...createInput, pricing: null }));
  assert.equal('pricing' in created[1], false);
  assert.equal(created[2].pricing, null);

  const path = url('/' + connectionId);
  const retained = await modelSettingsRoutes(store, admin, 'PATCH', path, async () => ({ name: 'Still priced', expectedRevision: 3 }));
  assert.equal('pricing' in patches[0], false);
  assert.deepEqual((retained?.data as { model: ModelConnection }).model.pricing, original);
  const cleared = await modelSettingsRoutes(store, admin, 'PATCH', path, async () => ({ pricing: null, expectedRevision: 4 }));
  assert.equal(patches[1].pricing, null);
  assert.equal('pricing' in (cleared?.data as { model: ModelConnection }).model, false);

  for (const bad of [
    { pricing: { inputCnyPerMillion: '', outputCnyPerMillion: '1' } },
    { pricing: { inputCnyPerMillion: '-0.1', outputCnyPerMillion: '1' } },
    { pricing: { inputCnyPerMillion: '1000000.000001', outputCnyPerMillion: '1' } },
    { pricing: { inputCnyPerMillion: '1.1234567', outputCnyPerMillion: '1' } },
    { pricing: { inputCnyPerMillion: '1', outputCnyPerMillion: '2', extra: 'no' } },
  ]) {
    await assert.rejects(modelSettingsRoutes(store, admin, 'POST', url(), async () => ({ ...createInput, ...bad })), { name: 'ZodError' });
    await assert.rejects(modelSettingsRoutes(store, admin, 'PATCH', path, async () => ({ ...bad, expectedRevision: current.revision })),
      { name: 'ZodError' });
  }
  assert.equal(created.length, 3, 'invalid prices are rejected before storage');
  assert.equal(patches.length, 2, 'invalid updates are rejected before storage');
});

test('confirmed probe calls only the guarded connection and conceals provider content and credentials', async () => {
  let resolves = 0, outbound = 0, fail = false;
  let response: Record<string, unknown> = { choices: [{ message: { content: 'mock private upstream response' } }] };
  const runtime: ResolvedModelConnection = {
    ...connection, url: endpoint, key: 'fixture-only-model-credential',
    async fetchImpl(input, init) {
      outbound++;
      assert.equal(String(input), endpoint);
      const request = JSON.parse(String(init?.body));
      assert.deepEqual(request.messages, [{ role: 'user', content: '这是模型连通性测试，请仅回复 OK。' }]);
      assert.equal(request.max_tokens, 11);
      assert.equal(request.model, connection.model);
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-only-model-credential');
      assert.ok(init?.signal);
      return fail ? Response.json({ error: 'mock private upstream error' }, { status: 401 }) : Response.json(response);
    },
  };
  const store = stub({
    async resolveForRun(orgId, resourceId, expectedRevision) {
      resolves++;
      assert.equal(orgId, admin.orgId);
      assert.equal(resourceId, connectionId);
      assert.equal(expectedRevision, 3);
      return runtime;
    },
  });
  const path = url('/' + connectionId + '/test');
  await assert.rejects(modelSettingsRoutes(store, admin, 'POST', path, async () => ({ expectedRevision: 3, confirmed: false })), { name: 'ZodError' });
  await assert.rejects(modelSettingsRoutes(store, admin, 'POST', path, async () => ({ expectedRevision: 3, confirmed: true, endpoint: 'http://127.0.0.1' })),
    { name: 'ZodError' });
  assert.equal(resolves, 0);
  const body = async () => ({ expectedRevision: 3, confirmed: true });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(modelSettingsRoutes(store, admin, 'POST', path, body, controller.signal), { code: 'model_test_cancelled' });
  assert.equal(resolves, 0);

  const result = await modelSettingsRoutes(store, admin, 'POST', path, body);
  assert.equal(result?.status, 200);
  assert.match(JSON.stringify(result), /模型服务已返回聊天响应/);
  assert.doesNotMatch(JSON.stringify(result), /fixture-only|upstream|endpoint/);
  assert.equal(outbound, 1);
  fail = true;
  await assert.rejects(modelSettingsRoutes(store, admin, 'POST', path, body),
    { code: 'model_request_failed', message: '模型 API 凭据验证失败。' });
  assert.equal(outbound, 2);

  fail = false;
  response = { choices: [{ message: { content: '',
    tool_calls: [{ id: 'fixture_tool', function: { name: 'navigate', arguments: '{"url":"https://example.com"}' } }],
  } }] };
  await assert.rejects(modelSettingsRoutes(store, admin, 'POST', path, body), { code: 'model_test_response_invalid' });
  assert.equal(outbound, 3);

  response = { choices: [{ message: { content: 'partial upstream text' }, finish_reason: 'length' }] };
  await assert.rejects(modelSettingsRoutes(store, admin, 'POST', path, body), { code: 'model_test_response_invalid' });
  assert.equal(outbound, 4);
});
