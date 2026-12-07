import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import type { ClaimedJob, Principal } from '../../../contracts/index.ts';
import { migrate } from '../../../storage/index.ts';
import { PublishingStore } from './store.ts';
import type { RestorePublishingInput, TrustedPreparation } from './store.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const options = { skip: !connectionString && 'JARYN_TEST_DATABASE_URL 未配置' };
const admin: Principal = { orgId: 'org-fixture', actorId: 'operator-fixture', role: 'admin' };
const content = { title: '夹具文章', body: '完整正文', bodyFormat: 'markdown' as const };

async function database(t: TestContext, max?: number) {
  const control = new Pool({ connectionString });
  const schema = `pub_test_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max });
  t.after(async () => { await pool.end(); await control.query(`DROP SCHEMA ${schema} CASCADE`); await control.end(); });
  await migrate(pool);
  return { pool, store: new PublishingStore(pool) };
}

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

async function identity(pool: Pool, { platformId = 'csdn', userId = 'fixture_user', orgId = admin.orgId,
  actorId = admin.actorId, stable = true, profileId = 'prof_fixture', tool = 'account_identity', observedAt = Date.now() - 100 } = {}) {
  const taskId = randomUUID(), jobId = randomUUID();
  await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status,profile_id)
    VALUES ($1,$2,$3,$1::uuid::text,'identity','identity','external','done',$4)`, [taskId, orgId, actorId, profileId]);
  await pool.query(`INSERT INTO cloud_jobs (id,task_id,kind,request_id,payload,result,status) VALUES ($1,$2,'tool',$1::uuid::text,$3::jsonb,$4::jsonb,'done')`,
    [jobId, taskId, JSON.stringify({ name: tool, args: { platformId } }), JSON.stringify({ ok: true, data: {
      platformId, name: '夹具账号', userId, url: 'https://editor.csdn.net/md/', tabId: 1, source: 'browser_tool',
      observedAt, stable, identityGrade: stable ? 'stable_id' : 'page_observable',
    } })]);
  return jobId;
}

async function activeJob(pool: Pool, profileId = 'prof_fixture', workerId = 'worker-fixture'): Promise<ClaimedJob> {
  const taskId = randomUUID(), id = randomUUID(), fence = 1, now = new Date().toISOString();
  await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status,profile_id,worker_id,lease_until,fence)
    VALUES ($1,$2,$3,$1::uuid::text,'fixture','fixture','external','running',$4,$5,clock_timestamp()+interval '2 minute',$6)`,
  [taskId, admin.orgId, admin.actorId, profileId, workerId, fence]);
  await pool.query(`INSERT INTO cloud_jobs (id,task_id,kind,request_id,payload,status) VALUES ($1,$2,'tool',$1::uuid::text,'{}'::jsonb,'running')`, [id, taskId]);
  return { ...admin, id, taskId, fence, workerId, kind: 'tool', requestId: id, payload: {}, status: 'running', recovered: false,
    task: { id: taskId, title: 'fixture', goal: 'fixture', mode: 'external', status: 'running', createdAt: now, updatedAt: now } };
}

test('publishing drafts, accounts and plan metadata require trusted scoped identity and optimistic updates', options, async t => {
  const { pool, store } = await database(t);
  const proof = await identity(pool);
  await assert.rejects(store.bindAccount({ ...admin, actorId: 'other-actor' }, { identityJobId: proof }), { code: 'identity_evidence_required' });
  const fake = await identity(pool, { tool: 'tabs_list' });
  await assert.rejects(store.bindAccount(admin, { identityJobId: fake }), { code: 'identity_evidence_required' });
  const visibleOnly = await identity(pool, { platformId: 'x', userId: '', stable: false });
  await assert.rejects(store.bindAccount(admin, { identityJobId: visibleOnly }), { code: 'stable_identity_required' });
  const binding = await store.bindAccount(admin, { identityJobId: proof });
  assert.equal(binding.profileId, 'prof_fixture');
  assert.equal(binding.platformAccountId, 'fixture_user');
  assert.equal((await store.bindAccount(admin, { identityJobId: proof })).id, binding.id);
  const conflicting = await identity(pool, { userId: 'conflicting_identity' });
  await assert.rejects(store.bindAccount(admin, { identityJobId: conflicting }), { code: 'publishing_binding_conflict' });
  const draftInput = { accountId: binding.id, content, idempotencyKey: 'fixture-draft-key' };
  const draft = await store.createDraft(admin, draftInput);
  assert.equal((await store.createDraft(admin, draftInput)).id, draft.id);
  const edited = await store.updateDraft(admin, draft.id, 1, { content: { ...content, body: '修订内容' } });
  assert.equal(edited.revision, 2);
  await assert.rejects(store.updateDraft(admin, draft.id, 1, { archived: true }), { code: 'publishing_revision_changed' });
  await assert.rejects(store.getDraft({ ...admin, orgId: 'org-other' }, draft.id), { code: 'publishing_not_found' });
  await assert.rejects(store.listAccounts({ ...admin, role: 'external' }), { code: 'permission_denied' });
  const plan = await store.createPlan(admin, { accountId: binding.id, idempotencyKey: 'fixture-plan-key', label: '批次', draftIds: [draft.id] });
  assert.deepEqual(plan.draftIds, [draft.id]);
  assert.equal((await store.updatePlan(admin, plan.id, 1, { status: 'paused' })).status, 'paused');
});

test('publishing restore uses the same one-client transaction and creates only new drafts and paused plans', { ...options, timeout: 10_000 }, async t => {
  const { pool, store } = await database(t, 1);
  const account = await store.bindAccount(admin, { identityJobId: await identity(pool) });
  const existing = await store.createDraft(admin, { accountId: account.id, idempotencyKey: 'original-draft-key', content });
  const body = '   # Markdown fixture \r\n\r\n[原链接](https://example.invalid/?q=1#same)  ';
  const draft = { sourceId: randomUUID(), id: randomUUID(), content: {
    ...content, body, coverRef: randomUUID(), imageRefs: [randomUUID()], wordMin: 300, wordMax: 100,
  } };
  const plan = { sourceId: randomUUID(), id: randomUUID(), label: '恢复计划', draftIds: [draft.id, existing.id] };
  const input = { accountId: account.id, expectedAccountRevision: account.revision, sourceAccount: account, drafts: [draft], plans: [plan] };
  await pool.query('CREATE TABLE fixture_restore_receipt (draft_id uuid REFERENCES publishing_drafts, plan_id uuid REFERENCES publishing_plans)');
  const before = await pool.query(`SELECT (SELECT count(*) FROM cloud_tasks) AS tasks, (SELECT count(*) FROM cloud_jobs) AS jobs,
    (SELECT count(*) FROM cloud_browser_runs) AS browser, (SELECT count(*) FROM publishing_submissions) AS submissions`);
  const restored = await transaction(pool, async client => {
    assert.deepEqual(await store.assertRestoreAccount(client, admin, input), account);
    const result = await store.restoreDraftsAndPlans(client, admin, input);
    await client.query('INSERT INTO fixture_restore_receipt VALUES($1,$2)', [result.drafts[0].id, result.plans[0].id]);
    return result;
  });
  assert.deepEqual(restored.drafts.map(row => [row.id, row.state, row.revision, row.content]), [[draft.id, 'draft', 1, draft.content]]);
  assert.deepEqual(restored.plans.map(row => [row.id, row.status, row.revision, row.draftIds]), [[plan.id, 'paused', 1, plan.draftIds]]);
  assert.deepEqual(await store.getDraft(admin, existing.id), existing);
  assert.equal((await pool.query('SELECT * FROM fixture_restore_receipt')).rowCount, 1);
  assert.deepEqual((await pool.query(`SELECT (SELECT count(*) FROM cloud_tasks) AS tasks, (SELECT count(*) FROM cloud_jobs) AS jobs,
    (SELECT count(*) FROM cloud_browser_runs) AS browser, (SELECT count(*) FROM publishing_submissions) AS submissions`)).rows, before.rows);
  const restoredAudit = await pool.query("SELECT entity_id,action,detail FROM publishing_audit WHERE detail->>'restored'='true' ORDER BY id");
  assert.deepEqual(restoredAudit.rows, [
    { entity_id: draft.id, action: 'draft.created', detail: { restored: true } },
    { entity_id: plan.id, action: 'plan.created', detail: { restored: true } },
  ]);

  const rolledBack = { sourceId: randomUUID(), id: randomUUID(), content };
  await assert.rejects(transaction(pool, async client => {
    await store.restoreDraftsAndPlans(client, admin, { ...input, drafts: [rolledBack], plans: [] });
    throw new Error('fixture receipt failure');
  }), /fixture receipt failure/);
  await assert.rejects(store.getDraft(admin, rolledBack.id), { code: 'publishing_not_found' });
  assert.equal((await pool.query('SELECT id FROM publishing_audit WHERE entity_id=$1', [rolledBack.id])).rowCount, 0);
});

test('publishing restore rechecks current administrator proof, account revision and plan ownership', options, async t => {
  const { pool, store } = await database(t);
  const proof = await identity(pool), account = await store.bindAccount(admin, { identityJobId: proof });
  const secondAccount = await store.bindAccount(admin, { identityJobId: await identity(pool,
    { userId: 'other_fixture', profileId: 'other_profile' }) });
  const anotherDraft = await store.createDraft(admin, { accountId: secondAccount.id, idempotencyKey: 'other-fixture-key', content });
  const newDraft = { sourceId: randomUUID(), id: randomUUID(), content };
  const input: RestorePublishingInput = { accountId: account.id, expectedAccountRevision: account.revision,
    sourceAccount: account, drafts: [newDraft], plans: [] };
  const assertAccount = (principal: Principal, reference = input) => transaction(pool, client => store.assertRestoreAccount(client, principal, reference));
  await assert.rejects(assertAccount({ ...admin, role: 'external' }), { code: 'permission_denied' });
  await assert.rejects(assertAccount({ ...admin, orgId: 'not-my-workspace' }), { code: 'publishing_not_found' });
  await assert.rejects(assertAccount({ ...admin, actorId: 'other-admin' }), { code: 'identity_evidence_required' });
  await assert.rejects(assertAccount(admin, { ...input, expectedAccountRevision: account.revision + 1 }), { code: 'publishing_revision_changed' });
  await assert.rejects(assertAccount(admin, { ...input, sourceAccount: secondAccount }), { code: 'publishing_binding_conflict' });
  await assert.rejects(transaction(pool, client => store.restoreDraftsAndPlans(client, admin, {
    ...input, plans: [{ sourceId: randomUUID(), id: randomUUID(), label: '跨账号计划', draftIds: [anotherDraft.id] }],
  })), { code: 'publishing_not_found' });
  await assert.rejects(store.getDraft(admin, newDraft.id), { code: 'publishing_not_found' });
  const forged = { ...newDraft, state: 'published' };
  await assert.rejects(transaction(pool, client => store.restoreDraftsAndPlans(client, admin, { ...input, drafts: [forged] })),
    { name: 'ZodError' });

  const staleTime = Date.now() - 16 * 60_000;
  await pool.query("UPDATE cloud_jobs SET result=jsonb_set(result,'{data,observedAt}',to_jsonb($2::bigint)) WHERE id=$1", [proof, staleTime]);
  await pool.query('UPDATE publishing_accounts SET verified_at=$2 WHERE id=$1', [account.id, new Date(staleTime)]);
  await assert.rejects(assertAccount(admin), { code: 'stable_identity_required' });
  const refreshed = await store.bindAccount(admin, { identityJobId: await identity(pool) });
  assert.equal(refreshed.id, account.id);
  assert.ok(refreshed.revision > account.revision);
  const archived = await store.updateAccount(admin, refreshed.id, refreshed.revision, { archived: true });
  await assert.rejects(assertAccount(admin, { ...input, expectedAccountRevision: archived.revision }), { code: 'publishing_account_archived' });
});

test('one-use claim survives retries, enforces authorization fences and only settles with trusted original receipt', options, async t => {
  const { pool, store } = await database(t);
  const binding = await store.bindAccount(admin, { identityJobId: await identity(pool) });
  const draft = await store.createDraft(admin, { accountId: binding.id, content, idempotencyKey: 'fixture-draft-key' });
  const job = await activeJob(pool);
  const authorizationRequest = { expectedRevision: draft.revision, taskId: job.taskId,
    idempotencyKey: 'fixture-authorize-key', publishAuthorized: true as const };
  const authorization = await store.authorizeSubmission(admin, draft.id, authorizationRequest);
  assert.equal((await store.authorizeSubmission(admin, draft.id, authorizationRequest)).id, authorization.id);
  const scope = { articleId: draft.id, attemptId: authorization.id, contentVersion: draft.revision };
  const observation: TrustedPreparation = { ...scope, origin: 'browser_probe', observedAt: Date.now() - 10, tabId: 2,
    url: 'https://editor.csdn.net/md/', authorId: binding.platformAccountId, title: content.title, body: content.body,
    fieldChecks: [{ field: 'tags', required: true, state: 'present' }], finalControl: { label: '发布文章', verifiedInContext: true, ref: 'fixture-ref' } };
  const baseline = { authorId: binding.platformAccountId, capturedAt: Date.now() - 100, articleIds: ['123456'] };
  await assert.rejects(store.claimSubmission({ ...job, fence: 2 }, authorization.id, observation, { baseline }), { code: 'lease_lost' });
  await assert.rejects(store.claimSubmission(job, authorization.id, { ...observation, authorId: 'other' }, { baseline }), { code: 'submission_preflight_failed' });
  const competingClaims = await Promise.allSettled([
    store.claimSubmission(job, authorization.id, observation, { baseline }), store.claimSubmission(job, authorization.id, observation, { baseline }),
  ]);
  const okay = competingClaims.find(entry => entry.status === 'fulfilled');
  const denied = competingClaims.find(entry => entry.status === 'rejected');
  assert.equal(okay?.value.ref, 'fixture-ref');
  assert.equal(denied?.reason.code, 'submission_permit_spent');
  assert.equal(await store.reconcileInterrupted(), 0);
  await pool.query("UPDATE cloud_jobs SET status='failed' WHERE id=$1", [job.id]);
  await pool.query("UPDATE cloud_tasks SET status='unknown',worker_id=NULL,lease_until=NULL,fence=fence+1 WHERE id=$1", [job.taskId]);
  assert.equal(await store.reconcileInterrupted(), 1);
  assert.equal((await store.getSubmission(admin, authorization.id)).state, 'unknown');
  assert.equal((await store.getSubmission(admin, authorization.id)).recovery?.canResubmit, false);
  await assert.rejects(store.updateDraft(admin, draft.id, draft.revision, { content }), { code: 'publication_already_dispatched' });
  await assert.rejects(store.claimSubmission(job, authorization.id, observation, { baseline }), { code: 'lease_lost' });
  await assert.rejects(store.authorizeSubmission(admin, draft.id, { ...authorizationRequest, idempotencyKey: 'cannot-reissue-unknown' }),
    { code: 'publishing_target_unbound' });
  const reviewJob = await activeJob(pool);
  assert.equal((await store.bindVerificationTask(admin, authorization.id, reviewJob.taskId)).recovery?.verificationTaskId, reviewJob.taskId);
  assert.equal((await store.readForWorker(reviewJob, authorization.id)).authorId, binding.platformAccountId);
  await assert.rejects(store.claimSubmission(reviewJob, authorization.id, observation, { baseline }), { code: 'publishing_not_found' });
  const receiptObservation = { ...scope, origin: 'browser_probe' as const, observedAt: Date.now(), authorId: binding.platformAccountId,
    url: 'https://mp.csdn.net/mp_blog/manage/article', listItems: [{ title: content.title, status: '已发布', articleId: '234567' }] };
  await assert.rejects(store.recordObservation(reviewJob, authorization.id, { ...receiptObservation, articleId: randomUUID() }), { code: 'submission_evidence_unbound' });
  const result = await store.recordObservation(reviewJob, authorization.id, receiptObservation);
  assert.equal(result.state, 'published');
  assert.equal(result.receipt?.platformArticleId, '234567');
  assert.equal((await store.getDraft(admin, draft.id)).state, 'published');
  assert.equal((await store.listReceipts(admin)).length, 1);
  assert.equal((await store.listReceipts({ ...admin, orgId: 'other' })).length, 0);
  const audit = await pool.query('SELECT action FROM publishing_audit ORDER BY id');
  assert.deepEqual(audit.rows.map(row => row.action), ['account.bound', 'draft.created', 'submission.authorized', 'submission.claimed',
    'submission.interrupted', 'submission.verification_bound', 'submission.receipt_recorded']);
});
