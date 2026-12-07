import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { ClaimedJob, Principal } from '../../../contracts/index.ts';
import { migrate, Repository } from '../../../storage/index.ts';
import { PublishingStore } from './store.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { orgId: 'x-publishing', actorId: 'admin', role: 'admin' };
const authorId = '1234567890', handle = 'fixture_writer';

async function claim(repo: Repository, taskId: string) {
  const job = await repo.claimJob('x-fixture-worker', 60, 2);
  assert.ok(job);
  assert.equal(job.taskId, taskId);
  return job;
}

async function fixture(t: TestContext) {
  const control = new Pool({ connectionString });
  const schema = `pub_x_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const store = new PublishingStore(pool);
  const { task } = await repo.createTask(admin, { title: '确认 X 账号', goal: '读取 X 账号身份', mode: 'external',
    idempotencyKey: 'x-identity', profileId: 'x-profile' });
  await repo.enqueue(admin, task.id, { kind: 'tool', requestId: 'x-identity-proof',
    payload: { name: 'account_identity', args: { platformId: 'x' } } });
  const identity = await claim(repo, task.id);
  await repo.completeJob(identity, { ok: true, data: { platformId: 'x', name: '夹具账号', userId: authorId,
    handle: '@' + handle, url: 'https://x.com/' + handle, tabId: 91, source: 'browser_tool', stable: true,
    identityGrade: 'stable_id', observedAt: Date.now() } }, { taskStatus: 'done' });
  const account = await store.bindAccount(admin, { identityJobId: identity.id });
  return { pool, repo, store, account };
}

test('X accounts store the visible handle and freeze a text-only submission', { skip }, async t => {
  const { repo, store, account } = await fixture(t);
  assert.equal(account.platformHandle, handle);
  const draft = await store.createDraft(admin, { accountId: account.id,
    content: { title: '', body: '这是一条 X 受控短帖。', bodyFormat: 'plain' }, idempotencyKey: 'x-draft-fixture' });
  const { submission } = await store.startManagedSubmission(admin, draft.id, {
    expectedRevision: 1, idempotencyKey: 'x-submit-fixture', publishAuthorized: true });
  const job = await claim(repo, submission.taskId) as ClaimedJob;
  assert.equal(job.kind, 'publication');
  assert.equal(job.payload.submissionId, submission.id);
  const attempt = await store.readForWorker(job, submission.id);
  assert.equal(attempt.platformId, 'x');
  assert.equal(attempt.authorId, authorId);
  assert.equal(attempt.accountHandle, handle);
});

test('X rejects images, tags and over-weight bodies before creating a task', { skip }, async t => {
  const { store, account } = await fixture(t);
  const imageDraft = await store.createDraft(admin, { accountId: account.id,
    content: { title: '', body: '带图的 X 短帖。', bodyFormat: 'plain', imageRefs: [randomUUID()] }, idempotencyKey: 'x-image-draft-fixture' });
  await assert.rejects(store.startManagedSubmission(admin, imageDraft.id, {
    expectedRevision: 1, idempotencyKey: 'x-image-submit-fixture', publishAuthorized: true }),
  { code: 'publishing_driver_unsupported' });

  const taggedDraft = await store.createDraft(admin, { accountId: account.id,
    content: { title: '', body: '带标签的 X 短帖。', bodyFormat: 'plain' }, idempotencyKey: 'x-tag-draft-fixture' });
  await assert.rejects(store.startManagedSubmission(admin, taggedDraft.id, {
    expectedRevision: 1, idempotencyKey: 'x-tag-submit-fixture', publishAuthorized: true, tags: ['标签'] }),
  { code: 'publishing_settings_invalid' });

  const longDraft = await store.createDraft(admin, { accountId: account.id,
    content: { title: '', body: '汉'.repeat(141), bodyFormat: 'plain' }, idempotencyKey: 'x-long-draft-fixture' });
  await assert.rejects(store.startManagedSubmission(admin, longDraft.id, {
    expectedRevision: 1, idempotencyKey: 'x-long-submit-fixture', publishAuthorized: true }),
  { code: 'publishing_driver_unsupported' });
});
