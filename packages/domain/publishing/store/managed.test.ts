import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { browserObservation } from '../../../../apps/api/browser-observation.ts';
import { CapyBrowser } from '../../../browser/index.ts';
import type { ClaimedJob, Principal } from '../../../contracts/index.ts';
import { cnblogsPublicationBody } from '../../../contracts/publishing-settings.ts';
import { migrate, Repository } from '../../../storage/index.ts';
import { AssetRepository, DiskAssetObjects } from '../../assets/index.ts';
import type { CsdnPublishingPort } from '../drivers/csdn.ts';
import { CSDN_MANAGEMENT_LIST } from '../drivers/csdn-probe.ts';
import type { CsdnEditorProbe } from '../drivers/csdn-probe.ts';
import { executeCsdnSubmission, verifyCsdnSubmission } from '../drivers/workflow.ts';
import { assertManagedPlanDraft, authorizeManagerWrite, PublishingStore } from './store.ts';
import type { TrustedPreparation } from './store.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const operator: Principal = { orgId: 'managed-fixture', actorId: 'fixture-operator', role: 'admin' };
const foreign: Principal = { ...operator, orgId: 'different-workspace' };
const external: Principal = { ...operator, role: 'external' };
const author = 'managed_fixture_author', profileId = 'profile_fixture', ref = 'fixture-final-control';
const editorUrl = 'https://editor.csdn.net/md/';
const content = { title: '托管发布集成测试', body: '## 正文\n这一行来自隔离测试。', bodyFormat: 'markdown' as const };
const permit = { expectedRevision: 1, idempotencyKey: 'fixture-authorize', publishAuthorized: true as const, tags: ['测试'] };
const cnblogsAuthor = 'fixtureoperator';
const cnblogsUrl = 'https://i.cnblogs.com/posts/edit';

async function claim(repo: Repository, taskId: string, kind: ClaimedJob['kind'], worker = 'fixture-worker') {
  const job = await repo.claimJob(worker, 60, 2);
  assert.ok(job);
  assert.equal(job.taskId, taskId);
  assert.equal(job.kind, kind);
  return job;
}

async function fixture(t: TestContext) {
  const control = new Pool({ connectionString });
  const schema = `pub_managed_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const store = new PublishingStore(pool);
  const { task } = await repo.createTask(operator, { title: '确认账号', goal: '读取账号身份', mode: 'external',
    idempotencyKey: 'fixture-identity', profileId });
  await repo.enqueue(operator, task.id, { kind: 'tool', requestId: 'identity-proof', payload: { name: 'account_identity', args: { platformId: 'csdn' } } });
  const identityJob = await claim(repo, task.id, 'tool');
  await repo.completeJob(identityJob, { ok: true, data: { platformId: 'csdn', name: '夹具账号', userId: author,
    url: editorUrl, tabId: 91, source: 'browser_tool', stable: true, identityGrade: 'stable_id', observedAt: Date.now() } },
  { taskStatus: 'done' });
  const account = await store.bindAccount(operator, { identityJobId: identityJob.id });
  const draft = await store.createDraft(operator, { accountId: account.id, content, idempotencyKey: 'fixture-draft' });
  return { pool, repo, store, draft };
}

async function cnblogsAssetFixture(t: TestContext) {
  const control = new Pool({ connectionString });
  const schema = `pub_cnblogs_assets_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
  const directory = await mkdtemp(join(tmpdir(), 'publishing-cnblogs-assets-'));
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
    await rm(directory, { recursive: true, force: true });
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const assets = new AssetRepository(pool, new DiskAssetObjects(directory));
  const store = new PublishingStore(pool, assets);
  const library = await assets.createLibrary(operator, { name: '博客园正文图片' });
  const foreignLibrary = await assets.createLibrary(foreign, { name: '其他工作区图片' });
  const { task } = await repo.createTask(operator, { title: '确认博客园账号', goal: '读取博客园账号身份', mode: 'external',
    idempotencyKey: `cnblogs-identity-${randomUUID()}`, profileId: 'profile_cnblogs_fixture' });
  await repo.enqueue(operator, task.id, { kind: 'tool', requestId: 'cnblogs-identity-proof',
    payload: { name: 'account_identity', args: { platformId: 'cnblogs' } } });
  const identityJob = await claim(repo, task.id, 'tool');
  await repo.completeJob(identityJob, { ok: true, data: { platformId: 'cnblogs', name: '博客园测试账号', userId: cnblogsAuthor,
    url: cnblogsUrl, tabId: 91, source: 'browser_tool', stable: true, identityGrade: 'stable_id', observedAt: Date.now() } },
  { taskStatus: 'done' });
  const account = await store.bindAccount(operator, { identityJobId: identityJob.id });
  return { pool, repo, store, assets, library, foreignLibrary, account };
}

const cnblogsPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG9sAAAAASUVORK5CYII=', 'base64');
const cnblogsGif = Buffer.from('R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', 'base64');
const cnblogsDraft = { title: '博客园配图回归稿', body: '这是一段保留在博客园 Markdown 正文中的文字。', bodyFormat: 'markdown' as const };

const editor = (): CsdnEditorProbe => ({ kind: 'editor', url: editorUrl, authorId: author, observedAt: Date.now(),
  title: content.title, body: content.body, editorModel: 'codemirror6', selectedTags: permit.tags,
  fieldChecks: [{ field: 'tags', required: true, state: 'present' }], markdownHasMedia: false, blocking: false });

function articles(...articleIds: string[]) {
  return { kind: 'list' as const, url: CSDN_MANAGEMENT_LIST, authorId: author, observedAt: Date.now(), ready: true,
    items: articleIds.map(articleId => ({ title: content.title, articleId, authorId: author, url: `https://blog.csdn.net/${author}/article/details/${articleId}`,
      status: '已发布' })) };
}

function preparation(submission: { id: string; draftId: string; contentRevision: number }) {
  const observation: TrustedPreparation = { articleId: submission.draftId, attemptId: submission.id, contentVersion: submission.contentRevision,
    origin: 'browser_probe', observedAt: Date.now(), tabId: 1, url: editorUrl, authorId: author, title: content.title, body: content.body,
    fieldChecks: [{ field: 'tags', required: true, state: 'present' }], finalControl: { label: '发布文章', verifiedInContext: true, ref } };
  return { observation, baseline: { authorId: author, capturedAt: observation.observedAt - 50, articleIds: ['123456'] } };
}

async function attachAutomaticPlan(pool: Pool, submission: {
  accountId: string; draftId: string; contentRevision: number; taskId: string; id: string;
}) {
  const writingTaskId = randomUUID(), planId = randomUUID();
  await pool.query(`INSERT INTO cloud_tasks(id,org_id,actor_id,idempotency_key,title,goal,mode,status,purpose)
    VALUES($1,$2,$3,$1::uuid::text,'写作夹具','写作夹具','external','done','publication_writing')`, [writingTaskId, operator.orgId, operator.actorId]);
  await pool.query(`INSERT INTO publishing_writing_plans(id,org_id,actor_id,account_id,create_key,create_hash,settings,status)
    VALUES($1,$2,$3,$4,$1::uuid::text,'fixture',$5::jsonb,'paused')`, [planId, operator.orgId, operator.actorId, submission.accountId,
    JSON.stringify({ autoPublish: { expectedAccountRevision: 1, tags: permit.tags, confirmed: true } })]);
  await pool.query(`INSERT INTO publishing_writing_runs(id,plan_id,sequence,launch_day,task_id,draft_id,draft_revision,
    publication_task_id,publication_submission_id,publication_day) VALUES($1,$2,1,current_date,$3,$4,$5,$6,$7,current_date)`,
  [randomUUID(), planId, writingTaskId, submission.draftId, submission.contentRevision, submission.taskId, submission.id]);
  return planId;
}

test('automatic CSDN task rechecks the original approved account, tags and draft before spending authorization', { skip }, async t => {
  const { pool, repo, store, draft } = await fixture(t);
  const { submission } = await store.startManagedSubmission(operator, draft.id, permit);
  const planId = await attachAutomaticPlan(pool, submission);
  const job = await claim(repo, submission.taskId, 'publication');
  assert.equal((await store.readForWorker(job, submission.id)).state, 'authorized');
  const another = await store.createDraft(operator, { accountId: draft.accountId, idempotencyKey: 'outside-auto-lane',
    content: { ...draft.content, body: '独立 CSDN 稿件尚未授权。' } });
  await assert.rejects(store.startManagedSubmission(operator, another.id, { ...permit, idempotencyKey: 'candidate-native' }),
    { code: 'publishing_plan_account_busy' });
  await pool.query(`UPDATE publishing_writing_plans SET settings=jsonb_set(settings,'{autoPublish,tags}','["其他标签"]'::jsonb) WHERE id=$1`, [planId]);
  await assert.rejects(store.readForWorker(job, submission.id, { beforeWrite: true }), { code: 'publishing_writing_publish_unbound' });
  await pool.query(`UPDATE publishing_writing_plans SET settings=jsonb_set(settings,'{autoPublish,tags}',$2::jsonb) WHERE id=$1`,
    [planId, JSON.stringify(permit.tags)]);
  await store.updateAccount(operator, draft.accountId, 1, { displayName: '账号版本变更' });
  const { observation, baseline } = preparation(submission);
  await assert.rejects(store.readForWorker(job, submission.id), { code: 'publishing_writing_account_changed' });
  await assert.rejects(store.claimSubmission(job, submission.id, observation, { baseline }), { code: 'publishing_writing_account_changed' });
  assert.equal((await store.getSubmission(operator, submission.id)).dispatchedAt, null);
});

test('stopping an automatic CSDN plan at the final guard preserves the spent attempt for released-session review', { skip }, async t => {
  const { pool, repo, store, draft } = await fixture(t);
  const { submission } = await store.startManagedSubmission(operator, draft.id, permit);
  assert.equal((await store.listSubmissions(operator, draft.id))[0].manualReviewSupported, undefined);
  const planId = await attachAutomaticPlan(pool, submission);
  const job = await claim(repo, submission.taskId, 'publication');
  const sessionId = 'sess_automatic_csdn_review';
  await repo.reserveBrowser(job, 10, 120);
  await repo.updateBrowser(job, { status: 'ready', sessionId, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const browser: CsdnPublishingPort = {
    inspect: async tab => tab === 1 ? { probe: editor(), finalRef: ref } : { probe: articles('123456') },
    dispatch: async (_tab, _target, verify, _signal, _window, beforeClick) => {
      assert.equal(verify(editor()), true);
      assert.ok(beforeClick);
      await beforeClick();
      await pool.query("UPDATE publishing_writing_plans SET status='stopped' WHERE id=$1", [planId]);
      await assert.rejects(beforeClick(), { code: 'task_cancelled' });
      assert.equal((await store.readForWorker(job, submission.id)).state, 'dispatching');
      return 'not_dispatched';
    },
  };
  const result = await executeCsdnSubmission(store, browser, job, { submissionId: submission.id, editorTabId: 1, listTabId: 2,
    beforeDispatch: async () => {} });
  assert.equal(result.state, 'unknown');
  assert.equal(result.recovery?.canResubmit, false);
  const note = { confirmed: true as const, note: '核对原会话，无可信正式回执。' };
  const review = () => store.acknowledgeJuejinUnknown(operator, submission.id, note);
  await assert.rejects(review(), { code: 'publishing_review_unavailable' });
  await repo.completeJob(job, { ok: false }, { failed: true, taskStatus: 'unknown' });
  const close = await claim(repo, job.taskId, 'close');
  await repo.updateBrowser(close, { status: 'released', sessionId });
  await assert.rejects(review(), { code: 'publishing_review_unavailable' });
  await repo.completeJob(close, { ok: true });
  const recorded = await review();
  assert.equal(recorded.state, 'unknown');
  assert.equal(recorded.manualReviewSupported, true);
  assert.equal(recorded.manualReview?.note, note.note);
  assert.equal(recorded.recovery?.canResubmit, false);
  assert.equal((await store.listSubmissions(operator, draft.id))[0].manualReviewSupported, true);
  assert.equal((await pool.query('SELECT body_fingerprint FROM publishing_submissions WHERE id=$1', [submission.id])).rows[0].body_fingerprint?.length, 64);
  await assert.rejects(store.startManagedSubmission(operator, draft.id, { ...permit, idempotencyKey: 'repeat-spent-fixture' }),
    { code: 'publication_already_dispatched' });
});

test('managed task migration repairs the former condition and admits ordinary agent tasks', { skip }, async t => {
  const { pool, repo } = await fixture(t);
  await pool.query(`ALTER TABLE cloud_tasks DROP CONSTRAINT cloud_tasks_purpose_check;
    ALTER TABLE cloud_tasks ADD CONSTRAINT cloud_tasks_check CHECK (purpose IN ('publication','publication_receipt') AND mode='external')`);
  await migrate(pool);
  const input = { idempotencyKey: 'ordinary-agent', mode: 'agent' as const, title: '普通模型任务', goal: '读回结果' };
  const created = await repo.createTask(operator, input);
  assert.equal(created.task.mode, 'agent');
  assert.equal(created.task.purpose, undefined);
  assert.equal((await repo.createTask(operator, input)).task.id, created.task.id);
  await assert.rejects(pool.query("UPDATE cloud_tasks SET purpose='publication' WHERE id=$1", [created.task.id]),
    { code: '23514', constraint: 'cloud_tasks_purpose_check' });
});

test('managed admission and caller reservation share the same transaction and roll back together', { skip, timeout: 24_000 }, async t => {
  const { pool, store, draft } = await fixture(t);
  const client = await pool.connect();
  try {
    await client.query('CREATE TABLE batch_fixture (task_id uuid REFERENCES cloud_tasks(id), submission_id uuid REFERENCES publishing_submissions(id))');
    await client.query('BEGIN');
    await assert.rejects(authorizeManagerWrite(client, external), { code: 'permission_denied' });
    await authorizeManagerWrite(client, operator);
    const temporary = await store.startManagedSubmission(operator, draft.id, permit, undefined, client);
    await client.query('INSERT INTO batch_fixture VALUES($1,$2)', [temporary.submission.taskId, temporary.submission.id]);
    const replay = await store.startManagedSubmission(operator, draft.id, permit, undefined, client);
    assert.deepEqual(replay, { ...temporary, created: false });
    await client.query('ROLLBACK');

    assert.equal((await client.query('SELECT * FROM batch_fixture')).rowCount, 0);
    assert.equal((await client.query('SELECT id FROM cloud_tasks WHERE id=$1', [temporary.submission.taskId])).rowCount, 0);
    assert.equal((await client.query('SELECT id FROM publishing_submissions WHERE id=$1', [temporary.submission.id])).rowCount, 0);

    await client.query('BEGIN');
    await client.query('SAVEPOINT admit_native_task');
    await assert.rejects(store.startManagedSubmission(operator, draft.id, { ...permit, expectedRevision: 2 }, undefined, client), {
      code: 'publishing_revision_changed',
    });
    await client.query('ROLLBACK TO SAVEPOINT admit_native_task');
    const committed = await store.startManagedSubmission(operator, draft.id, permit, undefined, client);
    assert.equal(committed.created, true);
    assert.notEqual(committed.submission.id, temporary.submission.id);
    await client.query('INSERT INTO batch_fixture VALUES($1,$2)', [committed.submission.taskId, committed.submission.id]);
    await client.query('COMMIT');
    const { rows } = await client.query(`SELECT t.purpose,j.kind,s.state,d.state AS draft_state
      FROM batch_fixture r JOIN cloud_tasks t ON t.id=r.task_id JOIN cloud_jobs j ON j.task_id=t.id
      JOIN publishing_submissions s ON s.id=r.submission_id JOIN publishing_drafts d ON d.id=s.draft_id`);
    assert.deepEqual(rows, [{ purpose: 'publication', kind: 'publication', state: 'authorized', draft_state: 'authorized' }]);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
});

test('managed preparation is tenant scoped and cancellation before claim revokes the unspent permit', { skip }, async t => {
  const { pool, repo, store, draft } = await fixture(t);
  await assert.rejects(store.startManagedSubmission(external, draft.id, permit), { code: 'permission_denied' });
  await assert.rejects(store.startManagedSubmission(foreign, draft.id, permit), { code: 'publishing_not_found' });
  await assert.rejects(store.startManagedSubmission(operator, draft.id, { ...permit, expectedRevision: 2 }), { code: 'publishing_revision_changed' });
  const pair = await Promise.all([store.startManagedSubmission(operator, draft.id, permit), store.startManagedSubmission(operator, draft.id, permit)]);
  assert.equal(pair.filter(item => item.created).length, 1);
  const { submission } = pair[0];
  assert.deepEqual(pair[1].submission, submission);
  await assert.rejects(store.startManagedSubmission(operator, draft.id, { ...permit, tags: ['其他'] }), { code: 'idempotency_conflict' });
  await assert.rejects(store.startManagedVerification(operator, submission.id, 'verify-too-early'), { code: 'submission_verification_unavailable' });
  const task = await repo.getTask(operator, submission.taskId);
  assert.equal(task?.purpose, 'publication');
  assert.equal(task?.mode, 'external');
  assert.equal(await repo.getTask(foreign, submission.taskId), null);
  for (const kind of ['agent', 'tool', 'publication', 'publication_verify'] as const) {
    await assert.rejects(repo.enqueue(operator, submission.taskId, { kind, requestId: `user-${kind}`, payload: {} }),
      { code: 'permission_denied' });
  }
  await assert.rejects(repo.enqueue(operator, submission.taskId, { kind: 'close', requestId: 'fake-done', payload: { status: 'done' } }),
    { code: 'publishing_status_reserved' });
  const queued = await repo.enqueue(operator, submission.taskId, { kind: 'close', requestId: 'cancel-fixture', payload: { status: 'cancelled' } });
  const stop = await claim(repo, submission.taskId, 'close');
  assert.equal(stop.id, queued.id);
  assert.equal(await repo.getBrowser(submission.taskId), null);
  await repo.completeJob(stop, { ok: true }, { taskStatus: 'cancelled' });
  const original = await store.getSubmission(operator, submission.id);
  assert.equal(original.dispatchedAt, null);
  await store.revokeInactiveManagedGrants();
  await store.revokeInactiveManagedGrants();
  assert.equal((await store.getSubmission(operator, submission.id)).state, 'revoked');
  assert.equal((await store.getDraft(operator, draft.id)).state, 'draft');
  assert.equal(await repo.claimJob('after-cancel', 60, 2), null);
  const { rows } = await pool.query('SELECT action FROM publishing_audit WHERE entity_id=$1 ORDER BY id', [submission.id]);
  assert.deepEqual(rows.map(row => row.action), ['submission.authorized', 'submission.revoked']);
  assert.equal((await store.startManagedSubmission(operator, draft.id, permit)).submission.id, submission.id);
  const retry = await store.startManagedSubmission(operator, draft.id, { ...permit, idempotencyKey: 'authorized-after-stop' });
  assert.notEqual(retry.submission.id, submission.id);
  const active = await claim(repo, retry.submission.taskId, 'publication');
  await repo.enqueue(operator, active.taskId, { kind: 'close', requestId: 'cancel-before-permit', payload: { status: 'cancelled' } });
  const { observation, baseline } = preparation(retry.submission);
  await assert.rejects(store.claimSubmission(active, retry.submission.id, observation, { baseline }), { code: 'task_cancelled' });
  assert.equal((await store.getSubmission(operator, retry.submission.id)).dispatchedAt, null);
  await repo.completeJob(active, { ok: false, code: 'task_cancelled' }, { failed: true, taskStatus: 'cancelled' });
  await store.revokeInactiveManagedGrants();
  assert.equal((await store.getSubmission(operator, retry.submission.id)).state, 'revoked');
});

test('managed submission dispatches once and a separate read-only task verifies the original article ID', { skip }, async t => {
  const { repo, store, draft } = await fixture(t);
  const { submission } = await store.startManagedSubmission(operator, draft.id, permit);
  const job = await claim(repo, submission.taskId, 'publication');
  assert.equal(job.task.purpose, 'publication');
  assert.deepEqual(job.payload, { submissionId: submission.id, tags: permit.tags });
  assert.equal((await repo.reserveBrowser(job, 2, 60))?.profileId, profileId);
  await repo.updateBrowser(job, { status: 'ready', sessionId: 'fixture_managed_session' });
  let reads = 0;
  const provider = new CapyBrowser({ apiKey: 'fixture-only', fetchImpl: async (_url, options) => {
    reads++;
    assert.deepEqual(JSON.parse(String(options?.body)), { scope: 'view' });
    return Response.json({ code: 'ok', data: { grant_id: 'fixture-view', page_url: 'https://fixture.baizhi.cloud/view/fixture' } });
  } });
  const view = (scope: string) => browserObservation({ repo, provider, principal: operator, taskId: job.taskId, action: 'view', method: 'POST',
    body: async () => ({ requestId: 'fixture-link-key', scope }) });
  await assert.rejects(view('view_takeover'), { code: 'publishing_control_reserved' });
  assert.equal(reads, 0);
  assert.equal((await view('view'))?.status, 201);
  assert.equal(reads, 1);

  let clicks = 0;
  const originalPort: CsdnPublishingPort = {
    inspect: async tabId => {
      if (tabId === 2) return { probe: articles('123456') };
      assert.equal(tabId, 1);
      if (!clicks) return { probe: editor(), finalRef: ref };
      return { probe: { kind: 'acceptance', url: 'https://mp.csdn.net/mp_blog/creation/success/234567',
        authorId: author, observedAt: Date.now(), title: content.title, text: '发布成功！正在审核中' } };
    },
    dispatch: async (tabId, target, validate) => {
      assert.equal(tabId, 1);
      assert.equal(target, ref);
      assert.equal(validate(editor()), true);
      assert.equal((await store.getSubmission(operator, submission.id)).state, 'dispatching');
      clicks++;
      return 'verified_dispatch';
    },
  };
  const submitted = await executeCsdnSubmission(store, originalPort, job, { submissionId: submission.id, editorTabId: 1, listTabId: 2,
    beforeDispatch: async () => {} });
  assert.equal(submitted.dispatch, 'verified_dispatch');
  assert.equal(submitted.state, 'submitted');
  assert.equal(submitted.receipt?.platformArticleId, '234567');
  assert.equal(clicks, 1);
  await repo.updateBrowser(job, { status: 'released', saveStatus: 'saved', billingStatus: 'settled' });
  await repo.completeJob(job, submitted, { taskStatus: 'done' });
  await store.revokeInactiveManagedGrants();
  assert.equal((await store.getSubmission(operator, submission.id)).state, 'submitted');
  await assert.rejects(store.startManagedVerification(external, submission.id, 'fixture-verify'), { code: 'permission_denied' });
  await assert.rejects(store.startManagedVerification(foreign, submission.id, 'fixture-verify'), { code: 'publishing_not_found' });
  const review = await store.startManagedVerification(operator, submission.id, 'fixture-verify');
  const verificationTask = review.submission.verificationTaskId;
  assert.ok(verificationTask);
  assert.equal(review.submission.taskId, job.taskId);
  assert.equal(review.created, true);
  assert.deepEqual(await store.startManagedVerification(operator, submission.id, 'fixture-verify'), { ...review, created: false });
  await assert.rejects(store.startManagedVerification(operator, submission.id, 'a-second-verifier'), { code: 'submission_verification_busy' });
  const reviewer = await claim(repo, verificationTask, 'publication_verify');
  assert.equal(reviewer.task.purpose, 'publication_receipt');
  assert.equal((await repo.reserveBrowser(reviewer, 2, 60))?.profileId, profileId);
  assert.deepEqual(reviewer.payload, { submissionId: submission.id });
  await assert.rejects(repo.enqueue(operator, verificationTask, { kind: 'tool', requestId: 'outside-tool', payload: {} }), { code: 'permission_denied' });
  const { observation, baseline } = preparation(submission);
  await assert.rejects(store.claimSubmission(reviewer, submission.id, observation, { baseline }), { code: 'publishing_not_found' });
  const reviewPort: CsdnPublishingPort = {
    inspect: async () => ({ probe: articles('345678') }),
    dispatch: async () => assert.fail('receipt checks may not dispatch a write'),
  };
  const verify = { submissionId: submission.id, tabId: 3 };
  const wrong = await verifyCsdnSubmission(store, reviewPort, reviewer, verify);
  assert.equal(wrong.state, 'submitted');
  assert.equal(wrong.receipt?.platformArticleId, '234567');
  const published = await verifyCsdnSubmission(store, { ...reviewPort, inspect: async () => ({ probe: articles('345678', '234567') }) },
    reviewer, verify);
  assert.equal(published.dispatch, 'read_only');
  assert.equal(published.state, 'published');
  assert.equal(published.receipt?.platformArticleId, '234567');
  assert.equal(clicks, 1);
  assert.deepEqual((await store.listReceipts(operator, draft.id)).map(row => row.receipt.platformArticleId), ['234567', '234567']);
  assert.equal((await store.getDraft(operator, draft.id)).state, 'published');
});

test('a worker restart reconciles a spent permit without granting a new submission', { skip }, async t => {
  const { pool, repo, store, draft } = await fixture(t);
  const { submission } = await store.startManagedSubmission(operator, draft.id, permit);
  const job = await claim(repo, submission.taskId, 'publication');
  const { observation, baseline } = preparation(submission);
  await store.claimSubmission(job, submission.id, observation, { baseline });
  await store.revokeInactiveManagedGrants();
  assert.equal((await store.getSubmission(operator, submission.id)).state, 'dispatching');
  await pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [job.taskId]);
  assert.equal(await store.reconcileInterrupted(), 1);
  assert.equal(await store.reconcileInterrupted(), 0);
  const recovered = await claim(repo, submission.taskId, 'publication', 'replacement-worker');
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.id, job.id);
  assert.ok(recovered.fence > job.fence);
  await assert.rejects(store.claimSubmission(job, submission.id, observation, { baseline }), { code: 'lease_lost' });
  await assert.rejects(store.claimSubmission(recovered, submission.id, observation, { baseline }), { code: 'submission_permit_spent' });
  await repo.completeJob(recovered, { ok: false, code: 'device_command_unconfirmed' }, { failed: true, taskStatus: 'unknown' });
  await store.revokeInactiveManagedGrants();
  assert.equal(await repo.claimJob('empty-worker', 60, 2), null);
  await assert.rejects(store.startManagedSubmission(operator, draft.id, { ...permit, idempotencyKey: 'try-to-resubmit' }),
    { code: 'publication_already_dispatched' });
  await assert.rejects(store.startManagedVerification(operator, submission.id, 'verify-no-id'), { code: 'submission_verification_unavailable' });
  const replay = await store.startManagedSubmission(operator, draft.id, permit);
  assert.equal(replay.created, false);
  assert.equal(replay.submission.id, submission.id);
  assert.equal(replay.submission.recovery?.canResubmit, false);
  assert.equal((await store.listSubmissions(operator, draft.id)).length, 1);
});

test('Cnblogs body images are workspace assets checked at save, authorization and claim', { skip }, async t => {
  const { pool, repo, store, assets, library, foreignLibrary, account } = await cnblogsAssetFixture(t);
  const png = await assets.addItem(operator, library.id, { filename: 'inline.png', bytes: cnblogsPng });
  const jpeg = await assets.addItem(operator, library.id, { filename: 'inline.jpg', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
  const gif = await assets.addItem(operator, library.id, { filename: 'animated.gif', bytes: cnblogsGif });
  const other = await assets.addItem(foreign, foreignLibrary.id, { filename: 'foreign.png', bytes: cnblogsPng });
  const selected = { ...cnblogsDraft, imageRefs: [png.id], imageRequirement: 'required' as const };

  const legacy = await new PublishingStore(pool).createDraft(operator, { accountId: account.id,
    idempotencyKey: 'cnblogs-legacy-without-media', content: cnblogsDraft });
  assert.deepEqual(legacy.content.imageRefs, undefined);
  await assert.rejects(new PublishingStore(pool).createDraft(operator, { accountId: account.id,
    idempotencyKey: 'cnblogs-no-storage-selected', content: selected }), { code: 'asset_storage_unavailable' });
  const incomplete = await store.createDraft(operator, { accountId: account.id, idempotencyKey: 'cnblogs-incomplete-editable',
    content: { title: '', body: '', bodyFormat: 'plain', imageRefs: [png.id] } });
  assert.equal(incomplete.content.title, '');
  const requiredWithoutImage = await store.createDraft(operator, { accountId: account.id,
    idempotencyKey: 'cnblogs-required-without-ref', content: { ...cnblogsDraft, imageRequirement: 'required' } });
  const absentWithImage = await store.createDraft(operator, { accountId: account.id,
    idempotencyKey: 'cnblogs-absent-with-ref', content: { ...cnblogsDraft, imageRefs: [png.id], imageRequirement: 'absent' } });
  const absentInlineImage = await store.createDraft(operator, { accountId: account.id,
    idempotencyKey: 'cnblogs-absent-inline-image', content: { ...cnblogsDraft, imageRequirement: 'absent',
      body: `${cnblogsDraft.body}\n\n![external](https://static.example.test/inline.png)` } });
  const invalidPermit = (idempotencyKey: string, draftRevision: number) => ({ expectedRevision: draftRevision,
    idempotencyKey, publishAuthorized: true as const });
  await assert.rejects(store.startManagedSubmission(operator, requiredWithoutImage.id,
    invalidPermit('cnblogs-required-auth', requiredWithoutImage.revision)), { code: 'publishing_driver_unsupported' });
  await assert.rejects(store.startManagedSubmission(operator, absentWithImage.id,
    invalidPermit('cnblogs-absent-auth-image', absentWithImage.revision)), { code: 'publishing_driver_unsupported' });
  await assert.rejects(store.startManagedSubmission(operator, absentInlineImage.id,
    invalidPermit('cnblogs-absent-auth-inline', absentInlineImage.revision)), { code: 'publishing_driver_unsupported' });
  await assert.rejects(store.createDraft(operator, { accountId: account.id,
    idempotencyKey: 'cnblogs-cover-is-not-supported', content: { ...selected, coverRef: png.id } }),
  { code: 'invalid_asset_selection' });
  await assert.rejects(store.createDraft(operator, { accountId: account.id,
    idempotencyKey: 'cnblogs-duplicate-ref', content: { ...selected, imageRefs: [png.id, png.id.toUpperCase()] } }),
  { code: 'invalid_asset_selection' });

  const imageDraft = await store.createDraft(operator, { accountId: account.id,
    idempotencyKey: 'cnblogs-selected-images', content: selected });
  assert.deepEqual(imageDraft.content.imageRefs, [png.id]);
  assert.doesNotThrow(() => assertManagedPlanDraft('cnblogs', cnblogsAuthor, { ...cnblogsDraft, imageRefs: [jpeg.id, png.id] }));
  await assert.rejects(store.createDraft(operator, { accountId: account.id,
    idempotencyKey: 'cnblogs-foreign-create', content: { ...cnblogsDraft, imageRefs: [other.id] } }), { code: 'asset_not_found' });
  await assert.rejects(store.createDraft(operator, { accountId: account.id,
    idempotencyKey: 'cnblogs-gif-create', content: { ...cnblogsDraft, imageRefs: [gif.id] } }), { code: 'invalid_asset_selection' });
  await assert.rejects(store.updateDraft(operator, imageDraft.id, imageDraft.revision,
    { content: { ...cnblogsDraft, imageRefs: [other.id] } }), { code: 'asset_not_found' });
  assert.equal((await store.getDraft(operator, imageDraft.id)).revision, imageDraft.revision);
  const reordered = await store.updateDraft(operator, imageDraft.id, imageDraft.revision,
    { content: { ...cnblogsDraft, imageRefs: [jpeg.id, png.id] } });
  assert.deepEqual(reordered.content.imageRefs, [jpeg.id, png.id]);
  await assert.rejects(store.updateDraft(operator, imageDraft.id, reordered.revision,
    { content: { ...cnblogsDraft, imageRefs: [gif.id] } }), { code: 'invalid_asset_selection' });

  const client = await pool.connect();
  try {
    const eightMiB = new PublishingStore(pool, { assertBrowserSelection: async (_client, _principal, refs) =>
      refs.map(() => ({ mime: 'image/png' as const, size: 8 * 1024 * 1024 })) });
    await eightMiB.assertManagedDraftAssets(client, operator, 'cnblogs', { ...cnblogsDraft, imageRefs: [randomUUID()] });
    const oversized = new PublishingStore(pool, { assertBrowserSelection: async (_client, _principal, refs) =>
      refs.map(() => ({ mime: 'image/png' as const, size: 8 * 1024 * 1024 + 1 })) });
    await assert.rejects(oversized.assertManagedDraftAssets(client, operator, 'cnblogs', { ...cnblogsDraft, imageRefs: [randomUUID()] }),
      { code: 'invalid_asset_selection' });
    const overBatch = new PublishingStore(pool, { assertBrowserSelection: async (_client, _principal, refs) =>
      refs.map(() => ({ mime: 'image/jpeg' as const, size: 8 * 1024 * 1024 })) });
    await assert.rejects(overBatch.assertManagedDraftAssets(client, operator, 'cnblogs', {
      ...cnblogsDraft, imageRefs: Array.from({ length: 5 }, () => randomUUID()),
    }), { code: 'asset_batch_too_large' });
  } finally { client.release(); }

  const publishDraft = await store.createDraft(operator, { accountId: account.id,
    idempotencyKey: 'cnblogs-claim-rechecks-source', content: selected });
  const submitPermit = { expectedRevision: publishDraft.revision, idempotencyKey: 'cnblogs-image-submit', publishAuthorized: true as const };
  await assert.rejects(new PublishingStore(pool).startManagedSubmission(operator, publishDraft.id, submitPermit),
    { code: 'asset_storage_unavailable' });
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM publishing_submissions')).rows[0].count, 0);
  const { submission } = await store.startManagedSubmission(operator, publishDraft.id, submitPermit);
  const job = await claim(repo, submission.taskId, 'publication');
  const markdown = '![inline](https://img.cnblogs.com/blog/1234/202611/fixture.png)';
  const uploaded = [{ ref: png.id, markdown }];
  const observedAt = Date.now();
  const observation: TrustedPreparation = { articleId: publishDraft.id, attemptId: submission.id,
    contentVersion: publishDraft.revision, origin: 'browser_probe', observedAt, tabId: 91, url: cnblogsUrl,
    authorId: cnblogsAuthor, title: selected.title, body: cnblogsPublicationBody(selected.body, selected.imageRefs, uploaded)!,
    observedImageRefs: [png.id], cnblogsImages: uploaded, fieldChecks: [],
    finalControl: { label: '发布', verifiedInContext: true, ref: 'fixture-cnblogs-publish' } };
  await assets.deleteItem(operator, png.id);
  await assert.rejects(store.claimSubmission(job, submission.id, observation,
    { baseline: { authorId: cnblogsAuthor, capturedAt: observedAt - 5, articleIds: ['16240000'] } }), { code: 'asset_not_found' });
  assert.equal((await store.createDraft(operator, { accountId: account.id, idempotencyKey: 'cnblogs-claim-rechecks-source',
    content: selected })).id, publishDraft.id);
  const stillAuthorized = await store.getSubmission(operator, submission.id);
  assert.equal(stillAuthorized.state, 'authorized');
  assert.equal(stillAuthorized.dispatchedAt, null);
});
