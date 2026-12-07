import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser } from '../../../browser/capybrowser.ts';
import { createHumanControl } from '../../../browser/human-control.ts';
import type { ClaimedJob, Principal } from '../../../contracts/index.ts';
import { migrate, Repository } from '../../../storage/index.ts';
import { TaskHandoffStore } from '../../task-execution/handoff.ts';
import { PublishingStore } from '../store/store.ts';
import { TOUTIAO_MANAGEMENT_LIST, TOUTIAO_PUBLISH_EDITOR } from './toutiao-probe.ts';
import type { ToutiaoEditorProbe, ToutiaoListProbe } from './toutiao-probe.ts';
import type { ToutiaoDispatchPort } from './toutiao.ts';
import { executeToutiaoSubmission, verifyToutiaoSubmission } from './toutiao-workflow.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const options = { skip: !connectionString && 'JARYN_TEST_DATABASE_URL 未配置' };
const admin: Principal = { orgId: 'fixture-org', actorId: 'fixture-admin', role: 'admin' };
const author = '9999999999', profile = 'fixture-toutiao-profile';
const oldId = '7688637939592610338', newId = '7688637939592610342';
const articleUrl = `https://www.toutiao.com/article/${newId}/`;
const draft = { title: '原头条号稿件', body: '第一段正文\n\n第二段正文。', bodyFormat: 'plain' as const };
const ref = 'private-toutiao-final-confirmation';

function editor(): ToutiaoEditorProbe {
  return { kind: 'editor', url: TOUTIAO_PUBLISH_EDITOR, observedAt: Date.now(), authorId: author, title: draft.title, body: draft.body,
    hasInlineMedia: false, noCoverSelected: true, exclusivity: 'unchecked', microPost: 'unchecked', blocking: false,
    previewMaySubmit: true, finalConfirmationPresent: true };
}

function list(includeNew = false, status = '已发布', complete = true): ToutiaoListProbe {
  return { kind: 'list', url: TOUTIAO_MANAGEMENT_LIST, observedAt: Date.now(), authorId: author, ready: true, complete,
    items: [{ title: '早期稿件', titleComplete: true, articleId: oldId, authorId: author, status: '已发布' },
      ...(includeNew ? [{ title: draft.title, titleComplete: true, articleId: newId, authorId: author, status }] : [])] };
}

async function fixture(t: TestContext) {
  const control = new Pool({ connectionString });
  const schema = `toutiao_workflow_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const store = new PublishingStore(pool);
  const repo = new Repository(pool);
  const sessionId = 'sess_toutiao_original';
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  const enterBefore = new Date(Date.now() + 300_000).toISOString();
  async function workerJob(taskId: string, kind: ClaimedJob['kind']) {
    const job = await repo.claimJob('fixture-worker', 60, 2);
    assert.ok(job);
    assert.equal(job.taskId, taskId);
    assert.equal(job.kind, kind);
    return job;
  }
  const { task: identityTask } = await repo.createTask(admin, { idempotencyKey: 'identity-fixture', title: '帐号读回', goal: '绑定原帐号',
    profileId: profile, mode: 'external' });
  await repo.enqueue(admin, identityTask.id, { kind: 'tool', requestId: 'fixture-identity-job',
    payload: { name: 'account_identity', args: { platformId: 'toutiao' } } });
  const identity = await workerJob(identityTask.id, 'tool');
  await repo.completeJob(identity, { ok: true, data: {
      platformId: 'toutiao', name: '头条号账号', url: TOUTIAO_PUBLISH_EDITOR, userId: author, tabId: 1, source: 'browser_tool',
      observedAt: Date.now(), stable: true, identityGrade: 'stable_id',
    } }, { taskStatus: 'done' });
  const account = await store.bindAccount(admin, { identityJobId: identity.id });
  const storedDraft = await store.createDraft(admin, { accountId: account.id, content: draft, idempotencyKey: 'fixture-draft' });
  const plan = await store.startPreparation(admin, storedDraft.id, { expectedRevision: storedDraft.revision, idempotencyKey: 'fixture-prepare' });
  const taskId = plan.preparation.taskId;
  const preparer = await workerJob(taskId, 'publication_prepare');
  await repo.reserveBrowser(preparer, 100, 120);
  await repo.updateBrowser(preparer, { status: 'ready', sessionId, expiresAt });
  await store.parkPreparation(preparer, storedDraft.id, 'fixture-toutiao-editor');
  const cloud = new CapyBrowser({ apiKey: 'fixture_only', fetchImpl: async (_url, request) => {
    const data = request?.method === 'GET' ? { session_id: sessionId, status: 'ready', expires_at: expiresAt, control_state: 'agent', human_action_status: 'none' } :
      { session_id: sessionId, control_state: 'human_action_pending', human_action: { expires_at: enterBefore, url: 'https://capybrowser.app.baizhi.cloud/handoff#fixture' } };
    return Response.json({ code: 'ok', data });
  } });
  const handoffs = new TaskHandoffStore(pool, createHumanControl(cloud));
  assert.equal((await handoffs.mutate(admin, taskId, { action: 'begin', requestId: 'fixture-handoff', expectedRevision: 1, expectedStatus: 'none' })).operation.status, 'applied');
  const proof = await store.preparationControl(admin, taskId);
  assert.ok(proof);
  const { submission } = await store.startManagedSubmission(admin, storedDraft.id, { expectedRevision: storedDraft.revision,
    idempotencyKey: 'fixture-authorize', publishAuthorized: true, preparationTaskId: taskId }, proof);
  const original = await workerJob(taskId, 'publication');
  async function recoveryJob() {
    await repo.completeJob(original, { ok: false, code: 'fixture_original_unknown' }, { failed: true, taskStatus: 'unknown' });
    const close = await workerJob(taskId, 'close');
    await repo.updateBrowser(close, { status: 'released', sessionId });
    await repo.completeJob(close, { ok: true });
    const review = await store.startManagedVerification(admin, submission.id, 'fixture-read-only-verification');
    assert.ok(review.submission.verificationTaskId);
    return workerJob(review.submission.verificationTaskId, 'publication_verify');
  }
  return { store, original, submission, recoveryJob };
}

test('Toutiao consumes one exact permit after the full baseline and persists only verified original article content', options, async t => {
  const { store, original, submission } = await fixture(t);
  let clicks = 0, guards = 0, reads = 0;
  const port: ToutiaoDispatchPort = {
    inspect: async tabId => tabId === 1 ? { probe: editor(), finalRef: ref } : { probe: list(clicks > 0) },
    dispatch: async (tabId, exactRef, verify) => {
      assert.equal(tabId, 1);
      assert.equal(exactRef, ref);
      assert.equal((await store.getSubmission(admin, submission.id)).state, 'dispatching');
      assert.equal(guards, 3);
      assert.equal(verify({ ...editor(), microPost: 'checked' }), false);
      assert.equal(verify(editor()), true);
      clicks++;
      return 'verified_dispatch';
    },
  };
  const input = { submissionId: submission.id, editorTabId: 1, listTabId: 2,
    beforeDispatch: async () => { guards++; },
    async inspectArticle(address: string) {
      assert.equal(address, articleUrl);
      reads++;
      return { url: address, authorId: author, articleId: newId, title: draft.title, body: draft.body, observedAt: Date.now() };
    } };
  const submitted = await executeToutiaoSubmission(store, port, original, input);
  assert.equal(submitted.state, 'published');
  assert.equal(submitted.dispatch, 'verified_dispatch');
  assert.equal(submitted.receipt?.platformArticleId, newId);
  assert.equal(submitted.receipt?.url, articleUrl);
  assert.equal((await store.listReceipts(admin, submission.draftId)).length, 1);
  assert.equal(reads, 1);
  await assert.rejects(executeToutiaoSubmission(store, port, original, input), { code: 'submission_permit_unavailable' });
  assert.equal(clicks, 1);
});

test('uncertain browser acknowledgement stays read-only and independent original proof is required to recover', options, async t => {
  const { store, original, submission, recoveryJob } = await fixture(t);
  let clicks = 0;
  const browser: ToutiaoDispatchPort = {
    inspect: async tabId => tabId === 1 ? { probe: editor(), finalRef: ref } : { probe: list() },
    dispatch: async () => { clicks++; throw new Error('fixture browser acknowledgement lost'); },
  };
  const submitted = await executeToutiaoSubmission(store, browser, original, {
    submissionId: submission.id, editorTabId: 1, listTabId: 2, beforeDispatch: async () => {},
    inspectArticle: async () => assert.fail('no candidate from original baseline'),
  });
  assert.equal(submitted.state, 'unknown');
  assert.equal(submitted.dispatch, 'unknown');
  assert.equal(submitted.recovery?.canResubmit, false);
  const review = await recoveryJob();
  const readOnly = { inspect: async () => ({ probe: list(true) }) };
  let body = draft.body.replace('\n\n', '\n');
  const request = { submissionId: submission.id, tabId: 3, async inspectArticle(address: string) {
    return { url: address, authorId: author, articleId: newId, title: draft.title, body, observedAt: Date.now() };
  } };
  const unmatched = await verifyToutiaoSubmission(store, readOnly, review, request);
  assert.equal(unmatched.state, 'unknown');
  assert.equal(unmatched.receipt, null);
  body = draft.body;
  const verified = await verifyToutiaoSubmission(store, readOnly, review, request);
  assert.equal(verified.state, 'published');
  assert.equal(verified.dispatch, 'read_only');
  assert.equal(verified.receipt?.platformArticleId, newId);
  assert.equal(clicks, 1);
});

test('incomplete baseline consumes nothing and a lost commit reply cannot dispatch', options, async t => {
  const { store, original, submission } = await fixture(t);
  let complete = false;
  const browser: ToutiaoDispatchPort = {
    inspect: async tabId => tabId === 1 ? { probe: editor(), finalRef: ref } : { probe: list(false, '已发布', complete) },
    dispatch: async () => assert.fail('dispatcher must not receive a permit'),
  };
  const input = { submissionId: submission.id, editorTabId: 1, listTabId: 2, beforeDispatch: async () => {},
    inspectArticle: async () => assert.fail('receipt lookup cannot follow a known unsent click') };
  await assert.rejects(executeToutiaoSubmission(store, browser, original, input), { code: 'publishing_baseline_incomplete' });
  assert.equal((await store.getSubmission(admin, submission.id)).state, 'authorized');
  complete = true;
  const acknowledgementLost = {
    readForWorker: store.readForWorker.bind(store), markUnknown: store.markUnknown.bind(store), recordObservation: store.recordObservation.bind(store),
    claimSubmission: async (...args: Parameters<PublishingStore['claimSubmission']>) => {
      await store.claimSubmission(...args);
      throw new Error('fixture lost commit response');
    },
  };
  const lost = await executeToutiaoSubmission(acknowledgementLost, browser, original, input);
  assert.equal(lost.dispatch, 'not_dispatched');
  assert.equal(lost.state, 'unknown');
  assert.equal(lost.recovery?.canResubmit, false);
});
