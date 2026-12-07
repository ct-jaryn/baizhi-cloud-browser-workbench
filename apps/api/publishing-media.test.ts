import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Principal } from '../../packages/contracts/index.ts';
import type { PublishingStore } from '../../packages/domain/publishing/store/store.ts';
import { publishingRoutes } from './publishing.ts';

test('publishing API retains exact Baijiahao cover slots and body image order through create and patch', async () => {
  const admin: Principal = { orgId: 'media-fixture', actorId: 'manager', role: 'admin' };
  const accountId = randomUUID(), draftId = randomUUID();
  const content = { title: '百家号三图', body: '原文', bodyFormat: 'plain' as const, coverRef: randomUUID(),
    baijiahaoAdditionalCoverRefs: [randomUUID(), randomUUID()] as const, imageRefs: [randomUUID(), randomUUID()] };
  const writes: unknown[] = [];
  const now = new Date().toISOString();
  const store = {
    async createDraft(principal, input) {
      assert.deepEqual(principal, admin);
      writes.push(input);
      return { id: draftId, accountId, content: input.content, revision: 1, state: 'draft' as const, createdAt: now, updatedAt: now };
    },
    async updateDraft(principal, id, expectedRevision, patch) {
      assert.deepEqual(principal, admin);
      assert.equal(id, draftId);
      assert.equal(expectedRevision, 1);
      writes.push(patch);
      assert.ok(patch.content);
      return { id, accountId, content: patch.content, revision: 2, state: 'draft' as const, createdAt: now, updatedAt: now };
    },
  } satisfies Pick<PublishingStore, 'createDraft' | 'updateDraft'>;
  const fixture = store as unknown as PublishingStore;
  const input = { accountId, idempotencyKey: 'media_fixture_create', content };
  const created = await publishingRoutes(fixture, admin, 'POST', new URL('http://local/api/publishing/drafts'), async () => input);
  assert.equal(created?.status, 201);
  assert.deepEqual(writes[0], input);
  const reversed = { ...content, baijiahaoAdditionalCoverRefs: [...content.baijiahaoAdditionalCoverRefs].reverse() };
  const patch = { expectedRevision: 1, content: reversed };
  const updated = await publishingRoutes(fixture, admin, 'PATCH', new URL('http://local/api/publishing/drafts/' + draftId), async () => patch);
  assert.equal(updated?.status, 200);
  assert.deepEqual(writes[1], { content: reversed });
  await assert.rejects(publishingRoutes(fixture, admin, 'POST', new URL('http://local/api/publishing/drafts'),
    async () => ({ ...input, content: { ...content, baijiahaoAdditionalCoverRefs: [randomUUID()] } })), { name: 'ZodError' });
  await assert.rejects(publishingRoutes(fixture, { ...admin, role: 'external' }, 'POST', new URL('http://local/api/publishing/drafts'), async () => input),
    { code: 'permission_denied' });
  assert.equal(writes.length, 2);
});
