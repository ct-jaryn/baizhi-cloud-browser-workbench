import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { ClaimedJob, Principal } from '../../../contracts/index.ts';
import { migrate } from '../../../storage/index.ts';
import { PublishingStore } from '../store/store.ts';
import type { CsdnPublishingPort } from './csdn.ts';
import type { CsdnEditorProbe } from './csdn-probe.ts';
import { CSDN_MANAGEMENT_LIST } from './csdn-probe.ts';
import { bindCsdnVerificationTask, executeCsdnSubmission, verifyCsdnSubmission } from './workflow.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const options = { skip: !connectionString && 'JARYN_TEST_DATABASE_URL 未配置' };
const admin: Principal = { orgId: 'fixture-org', actorId: 'fixture-admin', role: 'admin' };
const author = 'workflow_fixture_user', profile = 'profile_fixture';
const content = { title: '工作流测试原稿', body: '第一段\n\n```txt\n  保留缩进\n```', bodyFormat: 'markdown' as const };
const ref = 'exact-fixture-button';

async function fixture(t: TestContext) {
  const control = new Pool({ connectionString });
  const schema = `pub_workflow_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await control.query(`DROP SCHEMA ${schema} CASCADE`); await control.end(); });
  await migrate(pool);
  const store = new PublishingStore(pool);
  async function job(identify = false): Promise<ClaimedJob> {
    const taskId = randomUUID(), id = randomUUID(), now = new Date().toISOString();
    const status = identify ? 'done' : 'running';
    await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status,profile_id,worker_id,lease_until,fence)
      VALUES ($1,$2,$3,$1::uuid::text,'fixture','fixture','external',$4,$5,'fixture-worker',clock_timestamp()+interval '2 minutes',1)`,
    [taskId, admin.orgId, admin.actorId, status, profile]);
    const payload = identify ? { name: 'account_identity', args: { platformId: 'csdn' } } : {};
    const result = identify ? { ok: true, data: { platformId: 'csdn', name: '账号夹具', userId: author, url: 'https://editor.csdn.net/md/',
      tabId: 1, source: 'browser_tool', observedAt: Date.now(), stable: true, identityGrade: 'stable_id' } } : null;
    await pool.query(`INSERT INTO cloud_jobs (id,task_id,kind,request_id,payload,status,result) VALUES ($1,$2,'tool',$1::uuid::text,$3::jsonb,$4,$5::jsonb)`,
      [id, taskId, JSON.stringify(payload), status, JSON.stringify(result)]);
    return { ...admin, id, taskId, fence: 1, workerId: 'fixture-worker', kind: 'tool', requestId: id, payload, status, recovered: false,
      task: { id: taskId, title: 'fixture', goal: 'fixture', mode: 'external', status, createdAt: now, updatedAt: now } };
  }
  const binding = await store.bindAccount(admin, { identityJobId: (await job(true)).id });
  const draft = await store.createDraft(admin, { accountId: binding.id, content, idempotencyKey: 'workflow-create' });
  const originalJob = await job();
  const submission = await store.authorizeSubmission(admin, draft.id, { expectedRevision: draft.revision, taskId: originalJob.taskId,
    idempotencyKey: 'workflow-authorize', publishAuthorized: true });
  const editor = (): CsdnEditorProbe => ({ kind: 'editor', url: 'https://editor.csdn.net/md/', authorId: author, observedAt: Date.now(),
    title: content.title, body: content.body, editorModel: 'codemirror6', selectedTags: ['标签'],
    fieldChecks: [{ field: 'tags', required: true, state: 'present' }], markdownHasMedia: false, blocking: false });
  const list = (published = false) => ({ kind: 'list' as const, url: CSDN_MANAGEMENT_LIST, authorId: author, observedAt: Date.now(), ready: true,
    items: [{ title: '历史原稿', articleId: '123456', authorId: author, url: `https://blog.csdn.net/${author}/article/details/123456`, status: '已发布' },
      ...(published ? [{ title: content.title, articleId: '234567', authorId: author, url: `https://blog.csdn.net/${author}/article/details/234567`, status: '已发布' }] : [])] });
  return { store, pool, job, originalJob, submission, editor, list };
}

test('authoritative permit is committed before the only interaction and receipt comes from original acceptance tab', options, async t => {
  const { store, pool, job, originalJob, submission, editor, list } = await fixture(t);
  let inspections = 0, interactions = 0, checked = 0;
  const browser: CsdnPublishingPort = {
    inspect: async tab => {
      inspections++;
      if (tab === 2) return { probe: list() };
      if (!interactions) return { probe: editor(), finalRef: ref };
      return { probe: { kind: 'acceptance', url: 'https://mp.csdn.net/mp_blog/creation/success/234567', authorId: author, observedAt: Date.now(),
        title: content.title, text: '发布成功！正在审核中' } };
    },
    dispatch: async (tab, target, verify) => {
      assert.equal(tab, 1);
      assert.equal(target, ref);
      assert.equal((await store.getSubmission(admin, submission.id)).state, 'dispatching');
      assert.equal(verify(editor()), true);
      interactions++;
      return 'verified_dispatch';
    },
  };
  const input = { submissionId: submission.id, editorTabId: 1, listTabId: 2, beforeDispatch: async () => { checked++; } };
  const result = await executeCsdnSubmission(store, browser, originalJob, input);
  assert.equal(result.state, 'submitted');
  assert.equal(result.receipt?.platformArticleId, '234567');
  assert.equal(result.dispatch, 'verified_dispatch');
  assert.equal(checked, 3);
  assert.equal(interactions, 1);
  assert.equal(inspections, 4);
  await assert.rejects(executeCsdnSubmission(store, browser, originalJob, input), { code: 'submission_permit_unavailable' });

  await pool.query("UPDATE cloud_jobs SET status='done' WHERE id=$1", [originalJob.id]);
  await pool.query("UPDATE cloud_tasks SET status='done',lease_until=NULL WHERE id=$1", [originalJob.taskId]);
  const review = await job();
  await bindCsdnVerificationTask(store, admin, submission.id, review.taskId);
  const officialList = list(true);
  officialList.items.push({ ...officialList.items[1], articleId: '345678',
    url: `https://blog.csdn.net/${author}/article/details/345678` });
  const verified = await verifyCsdnSubmission(store, { ...browser, inspect: async tab => {
    assert.equal(tab, 3);
    return { probe: officialList };
  } }, review, { submissionId: submission.id, tabId: 3 });
  assert.equal(verified.dispatch, 'read_only');
  assert.equal(verified.state, 'published');
  assert.equal(verified.receipt?.platformArticleId, '234567');
  assert.equal(interactions, 1);
});

test('claim acknowledgement loss prevents clicking and a later same-title row cannot settle the attempt', options, async t => {
  const { store, pool, job, originalJob, submission, editor, list } = await fixture(t);
  const browser: CsdnPublishingPort = {
    inspect: async tab => tab === 1 ? { probe: editor(), finalRef: ref } : { probe: list() },
    dispatch: async () => assert.fail('must not dispatch on lost acknowledgement'),
  };
  const missed = { readForWorker: store.readForWorker.bind(store), markUnknown: store.markUnknown.bind(store),
    recordObservation: store.recordObservation.bind(store), claimSubmission: async (...args: Parameters<PublishingStore['claimSubmission']>) => {
      await store.claimSubmission(...args);
      throw new Error('fixture lost acknowledgement');
    } };
  const result = await executeCsdnSubmission(missed, browser, originalJob, { submissionId: submission.id, editorTabId: 1, listTabId: 2, beforeDispatch: async () => {} });
  assert.equal(result.state, 'unknown');
  assert.equal(result.dispatch, 'not_dispatched');
  assert.equal(result.recovery?.canResubmit, false);
  await pool.query("UPDATE cloud_jobs SET status='failed' WHERE id=$1", [originalJob.id]);
  await pool.query("UPDATE cloud_tasks SET status='unknown',lease_until=NULL WHERE id=$1", [originalJob.taskId]);
  const review = await job();
  await bindCsdnVerificationTask(store, admin, submission.id, review.taskId);
  const verified = await verifyCsdnSubmission(store, { ...browser, inspect: async () => ({ probe: list(true) }) }, review,
    { submissionId: submission.id, tabId: 2 });
  assert.equal(verified.dispatch, 'read_only');
  assert.equal(verified.state, 'unknown');
  assert.equal(verified.receipt, null);
  assert.equal(verified.recovery?.canResubmit, false);
});

test('an ambiguous click cannot use the acceptance page of a preexisting article', options, async t => {
  const { store, originalJob, submission, editor, list } = await fixture(t);
  let interactions = 0;
  const browser: CsdnPublishingPort = {
    inspect: async tab => {
      if (tab === 2) return { probe: list(interactions > 0) };
      if (!interactions) return { probe: editor(), finalRef: ref };
      return { probe: { kind: 'acceptance', url: 'https://mp.csdn.net/mp_blog/creation/success/123456', authorId: author, observedAt: Date.now(),
        title: content.title, text: '发布成功！正在审核中' } };
    },
    dispatch: async () => {
      interactions++;
      throw new Error('fixture lost browser acknowledgement');
    },
  };
  const result = await executeCsdnSubmission(store, browser, originalJob,
    { submissionId: submission.id, editorTabId: 1, listTabId: 2, beforeDispatch: async () => {} });
  assert.equal(result.dispatch, 'unknown');
  assert.equal(result.state, 'unknown');
  assert.equal(result.receipt, null);
  assert.equal(interactions, 1);
});
