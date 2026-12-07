import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { migrate, Repository } from '../../storage/index.ts';
import { KnowledgeRepository } from './index.ts';
import { KnowledgePreviewStore } from './web-preview.ts';
import { knowledgePreviewUrl } from './web-preview-policy.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { role: 'admin', orgId: 'web-preview-fixture', actorId: 'original-admin' };
const proxyId = 'prx_fixture_preview';
const input = { url: 'https://source.example.org/chapter?q=private-fixture#section', requestId: 'fixture-web-preview' };

async function fixture(t: TestContext) {
  const schema = 'knowledge_web_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 4000 });
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, connectionTimeoutMillis: 4000 });
  await control.query('CREATE SCHEMA ' + schema);
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const knowledge = new KnowledgeRepository(pool);
  const store = new KnowledgePreviewStore(pool);
  const project = await knowledge.createProject(admin, { name: 'Web preview' });
  return { pool, repo, knowledge, store, project };
}

test('web preview input accepts named HTTPS origins and denies private and aliased addresses', () => {
  assert.equal(knowledgePreviewUrl(input.url).href, input.url);
  for (const url of ['http://example.com/', 'https://example.com:8443/', 'https://user@example.com/',
    'https://127.1/', 'https://2130706433/', 'https://[::1]/', 'https://127.0.0.1.nip.io./',
    'https://metadata.internal/', 'https://example.com\\@example.org/', 'https://example.com/\u0000']) {
    assert.throws(() => knowledgePreviewUrl(url), { code: 'knowledge_preview_url_denied' });
  }
});

test('preview registration and receipt stay actor-scoped and never save a document without the existing editor action', { skip }, async t => {
  const { pool, repo, knowledge, store, project } = await fixture(t);
  const sibling = { ...admin, actorId: 'other-admin' };
  await assert.rejects(store.create({ ...admin, role: 'external' }, project.id, input, proxyId), { code: 'permission_denied' });
  await assert.rejects(store.create(admin, project.id, input), { code: 'knowledge_web_unavailable' });
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM cloud_tasks')).rows[0].count, 0);
  const attempts = await Promise.all([store.create(admin, project.id, input, proxyId), store.create(admin, project.id, input, proxyId)]);
  assert.equal(attempts.filter(item => item.created).length, 1);
  const { preview } = attempts[0];
  assert.equal(preview.status, 'queued');
  assert.equal(preview.id, preview.taskId);
  assert.equal(preview.sourceOrigin, 'https://source.example.org');
  assert.equal((await store.create(admin, project.id, input)).preview.id, preview.id);
  await assert.rejects(store.create(admin, project.id, { ...input, url: 'https://other.example.org/' }, proxyId), { code: 'idempotency_conflict' });
  await assert.rejects(store.get(sibling, project.id, preview.id), { code: 'knowledge_preview_not_found' });
  await assert.rejects(store.get({ ...admin, orgId: 'another' }, project.id, preview.id), { code: 'knowledge_preview_not_found' });
  await assert.rejects(repo.enqueue(admin, preview.taskId, { kind: 'tool', requestId: 'untrusted-tool', payload: {} }), { code: 'permission_denied' });
  await assert.rejects(repo.enqueue(admin, preview.taskId, { kind: 'close', requestId: 'untrusted-close', payload: { status: 'done' } }),
    { code: 'knowledge_preview_control_reserved' });
  assert.deepEqual((await repo.listExternalTasks(admin, { limit: 5 })).tasks, []);

  const job = await repo.claimJob('fixture-worker', 35, 1);
  assert.ok(job);
  assert.equal(job.kind, 'knowledge_preview');
  assert.deepEqual(job.payload, { previewId: preview.id });
  assert.deepEqual(await store.readForWorker(job, preview.id), { started: false, captured: false, url: input.url, egressLineId: proxyId });
  await assert.rejects(store.beginCapture(job, preview.id), { code: 'cloud_browser_not_ready' });
  const reserved = await repo.reserveBrowser(job, 1, 120);
  assert.equal(reserved?.profileId, undefined);
  assert.equal(reserved?.egressLineId, proxyId);
  await repo.updateBrowser(job, { sessionId: 'web-preview-fixture-session', status: 'ready', expiresAt: new Date(Date.now()+120_000).toISOString() });
  await store.beginCapture(job, preview.id);
  await assert.rejects(store.beginCapture(job, preview.id), { code: 'knowledge_preview_unconfirmed' });
  const content = { title: ' Isolated page ', text: ' Native page content ', sourceUrl: 'https://target.example.org/safe?secret=private-fixture#part',
    truncated: true };
  await store.recordCapture(job, preview.id, content);
  const ready = await store.get(admin, project.id, preview.id);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.title, 'Isolated page');
  assert.equal(ready.text, 'Native page content');
  assert.equal(ready.sourceOrigin, 'https://target.example.org');
  assert.equal(ready.sourceUrl, 'https://target.example.org/safe');
  assert.equal(ready.truncated, true);
  assert.equal(ready.browser?.status, 'ready');
  assert.equal((await knowledge.listDocuments(admin, project.id)).length, 0);
  assert.doesNotMatch(JSON.stringify(await repo.listEvents(admin, preview.taskId)), /private-fixture|Native page content|target\.example/);
  await repo.completeJob(job, { ok: true }, { taskStatus: 'done' });
  const close = await repo.claimJob('fixture-worker', 35, 1);
  assert.ok(close);
  assert.equal(close.kind, 'close');
  assert.equal(close.taskId, preview.id);
  await repo.updateBrowser(close, { status: 'released', sessionId: 'web-preview-fixture-session' });
  await repo.completeJob(close, { ok: true, cleanup: { status: 'released' } }, { taskStatus: 'done' });
  assert.equal((await store.get(admin, project.id, preview.id)).browser?.status, 'released');
  const doc = await knowledge.createDocument(admin, project.id, { title: ready.title!, content: ready.text! });
  assert.equal(doc.content, ready.text);
  await pool.query('UPDATE cloud_knowledge_web_previews SET expires_at=clock_timestamp() WHERE task_id=$1', [preview.id]);
  const lapsed = await store.get(admin, project.id, preview.id);
  assert.equal(lapsed.status, 'expired');
  assert.equal(lapsed.text, undefined);
  await store.pruneExpired();
  await assert.rejects(store.create(admin, project.id, input, proxyId), { code: 'knowledge_preview_expired' });
  assert.equal((await repo.getTask(admin, preview.id))?.browser?.status, 'released');
});

test('project deletion becomes a terminal preview failure instead of an endless lease retry', { skip }, async t => {
  const { repo, knowledge, store, project } = await fixture(t);
  const { preview } = await store.create(admin, project.id, input, proxyId);
  const job = await repo.claimJob('fixture-worker', 35, 1);
  assert.ok(job);
  await repo.reserveBrowser(job, 1, 120);
  await repo.updateBrowser(job, { status: 'ready', sessionId: 'orphan-fixture-session', expiresAt: new Date(Date.now()+120_000).toISOString() });
  await store.beginCapture(job, preview.id);
  await knowledge.deleteProject(admin, project.id);
  await assert.rejects(store.readForWorker(job, preview.id), { code: 'knowledge_preview_not_found' });
  await assert.rejects(store.recordCapture(job, preview.id, { title: 'Title', text: 'Body', truncated: false, sourceUrl: input.url }),
    { code: 'knowledge_preview_not_found' });
  await repo.completeJob(job, { ok: false, code: 'knowledge_preview_not_found' }, { failed: true, taskStatus: 'failed' });
  const close = await repo.claimJob('fixture-worker', 35, 1);
  assert.ok(close);
  assert.equal(close.kind, 'close');
  assert.equal(close.taskId, preview.id);
});
