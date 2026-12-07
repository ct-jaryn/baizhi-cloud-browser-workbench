import assert from 'node:assert/strict';
import test from 'node:test';
import { CapyBrowser } from '../../packages/browser/index.ts';
import type { KnowledgeWebPreview, Principal, Task } from '../../packages/contracts/index.ts';
import type { KnowledgePreviewStore } from '../../packages/domain/knowledge/web-preview.ts';
import { browserManagement } from './browser-management.ts';
import { browserObservation } from './browser-observation.ts';
import { knowledgeWebPreviewRoutes } from './knowledge-web-preview.ts';

const admin: Principal = { role: 'admin', orgId: 'api-fixture', actorId: 'operator' };
const projectId = 'f4ec7dc3-3be9-4d08-83fc-3ab338b71554';
const previewId = 'd03092ed-2eac-4e98-bf83-67fe89052218';
const proxyId = 'prx_workbench_web_fixture';
const path = '/api/knowledge/projects/' + projectId + '/web-previews';
const href = (route: string) => new URL(route, 'http://loopback.example');
const input = { url: 'https://public.example.org/read', requestId: 'fixture-stable-key' };
const preview: KnowledgeWebPreview = {
  id: previewId, taskId: previewId, status: 'queued', sourceOrigin: 'https://public.example.org',
  createdAt: '2026-11-18T00:00:00.000Z', expiresAt: '2026-11-18T01:00:00.000Z',
};
const forbiddenBody = async () => assert.fail('unexpected request body read');
const provider = new CapyBrowser({ apiKey: 'injected-fixture-key', fetchImpl: async () => assert.fail('unexpected provider request') });

test('web preview routes preserve request keys and restrict actor scope and accepted inputs', async () => {
  let runs = 0;
  const methods = {
    async create(principal, resource, request, proxy) {
      assert.equal(principal, admin);
      assert.equal(resource, projectId);
      assert.deepEqual(request, input);
      assert.equal(proxy, proxyId);
      return { preview, created: ++runs === 1 };
    },
    async get(principal, resource, id) {
      assert.equal(principal, admin);
      assert.equal(resource, projectId);
      assert.equal(id, previewId);
      return preview;
    },
  } satisfies Pick<KnowledgePreviewStore, 'create' | 'get'>;
  const store = methods as KnowledgePreviewStore;
  await assert.rejects(knowledgeWebPreviewRoutes(store, { ...admin, role: 'external' }, 'POST', href(path), forbiddenBody),
    { code: 'permission_denied' });
  await assert.rejects(knowledgeWebPreviewRoutes(store, admin, 'POST', href(path), async () => ({ ...input, profileId: 'untrusted' })),
    { name: 'ZodError' });
  assert.equal((await knowledgeWebPreviewRoutes(store, admin, 'POST', href(path), async () => input, proxyId))?.status, 202);
  assert.equal((await knowledgeWebPreviewRoutes(store, admin, 'POST', href(path), async () => input, proxyId))?.status, 200);
  assert.deepEqual(await knowledgeWebPreviewRoutes(store, admin, 'GET', href(path + '/' + previewId), forbiddenBody),
    { status: 200, data: { preview } });
  assert.equal(runs, 2);
});

test('the preview browser and deployment proxy cannot be mutated through browser management', async () => {
  const task: Task = { id: previewId, title: '网页导入预览', goal: 'Isolated page capture', mode: 'external', status: 'running',
    purpose: 'knowledge_preview', createdAt: preview.createdAt, updatedAt: preview.createdAt };
  const repo = {
    getTask: async () => task, getBrowser: async () => assert.fail('should stop before looking up the provider session'),
  } satisfies Parameters<typeof browserObservation>[0]['repo'];
  for (const action of ['state', 'downloads', 'view', 'handoff', 'egress']) {
    await assert.rejects(browserObservation({ repo, provider, principal: admin, taskId: task.id, action, method: 'POST', body: forbiddenBody }),
      { code: 'knowledge_preview_control_reserved' });
  }
  for (const method of ['PATCH', 'DELETE']) {
    await assert.rejects(browserManagement(provider, method, href('/api/browser/proxies/' + proxyId), forbiddenBody, { reservedProxyId: proxyId }),
      { code: 'knowledge_preview_proxy_reserved' });
  }
  await assert.rejects(browserManagement(provider, 'POST', href('/api/browser/proxies/' + proxyId + '/test-draft'), forbiddenBody,
    { reservedProxyId: proxyId }), { code: 'knowledge_preview_proxy_reserved' });
});
