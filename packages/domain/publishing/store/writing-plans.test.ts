import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import type { ClaimedJob, Principal } from '../../../contracts/index.ts';
import { migrate, Repository } from '../../../storage/index.ts';
import { PublishingStore } from './store.ts';
import { PublishingWritingPlans } from './writing-plans.ts';
import { PublishingWritingPresets } from './writing-presets.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = !connectionString && 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { orgId: 'writing-fixture', actorId: 'fixture-operator', role: 'admin' };
const foreign: Principal = { ...admin, orgId: 'foreign-workspace' };
const fixtureDraft = {
  title: '写作计划的离线测试稿件',
  body: '这篇文章用于验证写作计划如何保存完整的本地草稿。每项断言都在独立的测试工作区运行。',
  bodyFormat: 'markdown',
} as const;

async function fixture(t: TestContext, { platform = 'csdn', browserConfigured = false }:
  { platform?: 'csdn' | 'toutiao'; browserConfigured?: boolean } = {}) {
  const control = new Pool({ connectionString });
  const schema = 'writing_plans_' + randomUUID().replaceAll('-', '');
  const options = { connectionString, options: '-c search_path=' + schema, max: 3 };
  const pool = new Pool(options), secondPool = new Pool(options);
  await control.query('CREATE SCHEMA ' + schema);
  t.after(async () => {
    await Promise.all([pool.end(), secondPool.end()]);
    try { await control.query('DROP SCHEMA ' + schema + ' CASCADE'); } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool), publisher = new PublishingStore(pool);
  const plans = new PublishingWritingPlans(pool, publisher, { browserConfigured });
  const secondPlans = new PublishingWritingPlans(secondPool, new PublishingStore(secondPool), { browserConfigured });
  const { task } = await repo.createTask(admin, { title: '身份测试', goal: '核对身份', mode: 'external',
    idempotencyKey: randomUUID(), profileId: 'prof_writing_fixture' });
  await repo.enqueue(admin, task.id, { kind: 'tool', requestId: 'identity-tool',
    payload: { name: 'account_identity', args: { platformId: platform } } });
  const identity = await repo.claimJob('fixture-writing-worker', 30, 2);
  assert.ok(identity);
  await repo.completeJob(identity, { ok: true, data: { platformId: platform, name: '测试账号', userId: '77889900',
    url: platform === 'csdn' ? 'https://editor.csdn.net/md/' : 'https://mp.toutiao.com/profile_v4/graphic/publish',
    tabId: 1, source: 'browser_tool', stable: true, identityGrade: 'stable_id',
    observedAt: Date.now() } }, { taskStatus: 'done' });
  const account = await publisher.bindAccount(admin, { identityJobId: identity.id });
  const input = { accountId: account.id, idempotencyKey: randomUUID(), confirmed: true as const, label: '写作计划',
    brief: '撰写技术说明', topics: ['第一个选题', '第二个选题'], limit: 2, intervalMinutes: 1,
    dailySchedule: { timezone: 'UTC', start: null, end: null, dailyCap: 5 },
    wordMin: 20, wordMax: 200, tokenBudget: 2000 };
  const autoInput = { ...input, autoPublish: { tags: ['自动计划', '技术说明'], confirmed: true as const,
    expectedAccountRevision: account.revision } };
  const due = (planId: string, next?: Date) => pool.query(`UPDATE publishing_writing_plans
    SET next_check_at=clock_timestamp()-interval '1 second',next_run_at=coalesce($2::timestamptz,next_run_at) WHERE id=$1`, [planId,next ?? null]);
  const claim = async (expectedKind: ClaimedJob['kind'], worker = 'fixture-writing-worker') => {
    const job = await repo.claimJob(worker, 30, 2);
    assert.ok(job);
    assert.equal(job.kind, expectedKind);
    return job;
  };
  const completeFirstDraft = async () => {
    await plans.maintain();
    const job = await claim('publication_writing');
    assert.equal((await plans.begin(job)).topic, input.topics[0]);
    const { draftId } = await plans.recordDraft(job, fixtureDraft);
    await repo.completeJob(job, { ok: true, draftId }, { taskStatus: 'done' });
    return { writingTaskId: job.taskId, draftId };
  };
  const dispatchFirstPublication = async (draftId: string, publication: { taskId: string | null; submissionId: string | null }) => {
    assert.ok(publication.taskId && publication.submissionId);
    const submit = await claim('publication');
    const submissionId = publication.submissionId;
    assert.equal(submit.taskId, publication.taskId);
    assert.deepEqual(submit.payload, { submissionId, tags: autoInput.autoPublish.tags });
    await repo.reserveBrowser(submit, 100, 120);
    const sessionId = 'sess_writing_fixture', expiresAt = new Date(Date.now() + 60_000).toISOString();
    await repo.updateBrowser(submit, { status: 'ready', sessionId, expiresAt });
    const observedAt = Date.now(), authorId = '77889900';
    await publisher.claimSubmission(submit, submissionId, {
      attemptId: submissionId, articleId: draftId, contentVersion: 1, authorId, tabId: 1,
      origin: 'browser_probe', observedAt, url: 'https://editor.csdn.net/md/', title: fixtureDraft.title, body: fixtureDraft.body,
      fieldChecks: [{ field: 'tags', required: true, state: 'present' }],
      finalControl: { label: '发布文章', verifiedInContext: true, ref: 'verified-button' },
    }, { baseline: { authorId, capturedAt: observedAt - 1, articleIds: [] } });
    return { submit, submissionId, sessionId, authorId };
  };
  return { pool, secondPool, repo, publisher, plans, secondPlans, input, autoInput, due, claim, completeFirstDraft, dispatchFirstPublication };
}

test('writing plan creation and queueing serialize across independent connections; stop wins before the queued model job', { skip }, async t => {
  const { pool, repo, plans, secondPlans, input, claim } = await fixture(t);
  const pair = await Promise.all([plans.create(admin, input), secondPlans.create(admin, input)]);
  const { id } = pair[0].plan;
  assert.equal(pair.filter(row => row.created).length, 1);
  assert.equal(pair[1].plan.id, id);
  await assert.rejects(plans.create(admin, { ...input, brief: '不同要求' }), { code: 'idempotency_conflict' });
  await assert.rejects(plans.detail(foreign, id), { code: 'publishing_writing_not_found' });
  await assert.rejects(plans.detail({ ...admin, role: 'external' }, id), { code: 'permission_denied' });
  await Promise.all([plans.maintain(), secondPlans.maintain()]);
  const current = await plans.detail(admin, id);
  assert.equal(current.runs.length, 1);
  assert.equal(current.runs[0].topic, input.topics[0]);
  const stop = { action: 'stop' as const, idempotencyKey: randomUUID(), expectedRevision: current.plan.revision };
  await assert.rejects(plans.control(foreign, id, stop), { code: 'publishing_writing_not_found' });
  assert.equal((await plans.control(admin, id, stop)).status, 'stopped');
  assert.equal((await secondPlans.control(admin, id, stop)).status, 'stopped');
  await assert.rejects(plans.control(admin, id, { ...stop, action: 'resume' }), { code: 'idempotency_conflict' });
  const close = await claim('close');
  assert.equal(close.taskId, current.runs[0].taskId);
  await repo.completeJob(close, { ok: true }, { taskStatus: 'cancelled' });
  await plans.maintain();
  assert.equal(await repo.claimJob('fixture-second-worker', 30, 2), null);
  assert.equal((await plans.detail(admin, id)).runs[0].status, 'cancelled');
  assert.equal((await pool.query('SELECT 1 FROM publishing_drafts')).rowCount, 0);
  assert.deepEqual(await repo.capacity(), { limit: 100, used: 0 });
});

test('a writing plan freezes its resolved account preset through changing defaults and subsequent worker claims', { skip }, async t => {
  const { pool, secondPlans, plans, input, autoInput, claim } = await fixture(t, { browserConfigured: true });
  const presets = new PublishingWritingPresets(pool);
  const before = await presets.get(admin);
  const platform = await presets.update(admin, { action: 'default', configRevision: before.revision, requestId: randomUUID(),
    scope: 'platform', scopeId: 'csdn', ruleId: 'csdn:0' });
  const account = await presets.update(admin, { action: 'default', configRevision: platform.revision, requestId: randomUUID(),
    scope: 'account', scopeId: input.accountId, ruleId: 'csdn:1' });
  const { plan } = await plans.create(admin, autoInput);
  const snapshot = plan.writingPreset;
  assert.ok(snapshot);
  assert.equal(snapshot.id, 'csdn:1');
  assert.match(snapshot.guidance, /复现/);
  assert.equal(plan.wordMax, input.wordMax);

  const cleared = await presets.update(admin, { action: 'default', configRevision: account.revision, requestId: randomUUID(),
    scope: 'account', scopeId: input.accountId, ruleId: null });
  const original = cleared.rules.find(rule => rule.id === snapshot.id)!;
  const { builtin: _builtin, revision: _revision, ...rule } = original;
  await presets.update(admin, { action: 'save', configRevision: cleared.revision, requestId: randomUUID(),
    rule: { ...rule, supplement: '配置变化仅供后续新建计划使用。' } });

  const replay = await secondPlans.create(admin, autoInput);
  assert.equal(replay.created, false);
  assert.deepEqual(replay.plan.writingPreset, snapshot);
  assert.deepEqual(replay.plan.autoPublish, autoInput.autoPublish);
  await plans.maintain();
  const job = await claim('publication_writing');
  assert.equal((await secondPlans.begin(job)).presetGuidance, snapshot.guidance);
  const chosen = await plans.create(admin, { ...input, idempotencyKey: randomUUID() });
  assert.equal(chosen.plan.writingPreset?.id, 'csdn:0');
  const explicit = await plans.create(admin, { ...input, idempotencyKey: randomUUID(), preset: null });
  assert.equal(explicit.plan.writingPreset, undefined);
});

test('writing retry keeps the original lease marker; pause observes the original draft and finite plans end at their limit', { skip }, async t => {
  const { pool, repo, publisher, plans, secondPlans, input, due, claim } = await fixture(t);
  const { plan } = await plans.create(admin, { ...input, limit: 1, topics: input.topics.slice(0, 1) });
  await plans.maintain();
  const current = await plans.detail(admin, plan.id);
  const paused = await plans.control(admin, plan.id, { action: 'pause', expectedRevision: current.plan.revision, idempotencyKey: randomUUID() });
  assert.equal(paused.status, 'paused');
  const job = await claim('publication_writing');
  assert.equal((await plans.begin(job)).topic, input.topics[0]);
  await assert.rejects(plans.begin(job), { code: 'publishing_writing_unconfirmed' });
  await assert.rejects(repo.reserveBrowser(job, 100, 60), { code: 'publication_writing_control_reserved' });

  const { draftId } = await plans.recordDraft(job, fixtureDraft);
  await pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [job.taskId]);
  const recovered = await claim('publication_writing', 'fixture-new-worker');
  assert.equal(recovered.recovered, true);
  assert.equal((await secondPlans.readForWorker(recovered)).started, true);
  assert.equal((await secondPlans.readForWorker(recovered)).draftId, draftId);
  await assert.rejects(plans.recordDraft(job, fixtureDraft), { code: 'lease_lost' });
  await assert.rejects(secondPlans.begin(recovered), { code: 'publishing_writing_unconfirmed' });
  await repo.completeJob(recovered, { ok: true, draftId }, { taskStatus: 'done' });
  await due(plan.id);
  await Promise.all([plans.maintain(), secondPlans.maintain()]);
  const settled = await plans.detail(admin, plan.id);
  assert.equal(settled.plan.status, 'completed');
  assert.deepEqual(settled.runs.map(run => [run.status, run.draftId]), [['ready', draftId]]);
  assert.equal((await publisher.getDraft(admin, draftId)).state, 'draft');
  assert.equal((await pool.query('SELECT 1 FROM publishing_submissions')).rowCount, 0);
});

test('a writing plan uses the timezone day cap at queueing and waits for the next open window', { skip }, async t => {
  const { pool, repo, plans, input, due, claim } = await fixture(t);
  const { rows: [db] } = await pool.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  const currentHour = db.now.getUTCHours();
  const offset = 12 - currentHour;
  const timezone = offset === 0 ? 'UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
  const { plan } = await plans.create(admin, { ...input, limit: null,
    dailySchedule: { timezone, start: '11:00', end: '14:00', dailyCap: 1 } });
  await plans.maintain();
  const job = await claim('publication_writing');
  await plans.begin(job);
  const { draftId } = await plans.recordDraft(job, fixtureDraft);
  await repo.completeJob(job, { ok: true, draftId }, { taskStatus: 'done' });
  await due(plan.id);
  await plans.maintain();
  const scheduled = await plans.detail(admin, plan.id);
  assert.equal(scheduled.plan.status, 'active');
  assert.equal(scheduled.runs[0].status, 'ready');
  const next = new Date(Date.parse(scheduled.plan.nextRunAt!));
  assert.ok(next.getTime() - db.now.getTime() > 20 * 60 * 60_000);
  const localHour = new Intl.DateTimeFormat('en', { timeZone: timezone, hour: 'numeric', hourCycle: 'h23' }).format(next);
  assert.equal(localHour, '11');
  await due(plan.id, db.now);
  await plans.maintain();
  assert.equal((await plans.detail(admin, plan.id)).runs.length, 1);
  assert.equal(await repo.claimJob('fixture-extra-worker', 30, 2), null);
});

test('a worker whose lease expires behind the task lock cannot mark writing started', { skip, timeout: 8_000 }, async t => {
  const { pool, repo, plans, input } = await fixture(t);
  const { plan } = await plans.create(admin, input);
  await plans.maintain();
  const job = await repo.claimJob('fixture-expiring-worker', 2, 2);
  assert.ok(job);

  const blocker = await pool.connect();
  let attempt: Promise<unknown> | undefined;
  try {
    await blocker.query('BEGIN');
    const { rows: [backend] } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query('SELECT id FROM cloud_tasks WHERE id=$1 FOR UPDATE', [job.taskId]);
    attempt = plans.begin(job).catch(error => error);
    let waiting = false;
    for (let retries = 0; retries < 80; retries++) {
      const { rowCount } = await pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE $1::integer=ANY(pg_blocking_pids(pid)) AND query LIKE '%FROM publishing_writing_runs%'`, [backend.pid]);
      if (rowCount) { waiting = true; break; }
      await delay(10);
    }
    assert.ok(waiting, 'the begin statement must wait on the previous lock');
    const { rows: [lease] } = await pool.query<{ remaining_ms: number }>(`SELECT
      greatest(0, ceil(extract(epoch FROM lease_until-clock_timestamp())*1000))::int AS remaining_ms
      FROM cloud_tasks WHERE id=$1`, [job.taskId]);
    await delay(lease.remaining_ms + 20);
    await blocker.query('COMMIT');
    assert.equal((await attempt as { code?: unknown }).code, 'lease_lost');
    const { rows: [row] } = await pool.query<{ started_at: Date | null }>(
      'SELECT started_at FROM publishing_writing_runs WHERE plan_id=$1', [plan.id]);
    assert.equal(row.started_at, null);
  } finally {
    await blocker.query('ROLLBACK').catch(() => {});
    blocker.release();
    await attempt;
  }
});

test('lease expiry during the draft transaction rolls back the draft and the writing receipt together', { skip, timeout: 8_000 }, async t => {
  const { pool, publisher, plans, input, claim } = await fixture(t);
  await plans.create(admin, input);
  await plans.maintain();
  const job = await claim('publication_writing');
  await plans.begin(job);
  await pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()+interval '1500 milliseconds' WHERE id=$1", [job.taskId]);

  let created = false;
  const slowStore = new PublishingWritingPlans(pool, {
    startManagedSubmission: publisher.startManagedSubmission.bind(publisher),
    async createDraft(principal, input, db) {
      assert.ok(db);
      const draft = await publisher.createDraft(principal, input, db);
      created = true;
      await db.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM lease_until-clock_timestamp()))::double precision+0.02)
        FROM cloud_tasks WHERE id=$1`, [job.taskId]);
      return draft;
    },
  });
  await assert.rejects(slowStore.recordDraft(job, fixtureDraft), { code: 'lease_lost' });
  assert.ok(created, 'the draft insert must precede the simulated lease expiry');
  const { rows: [counts] } = await pool.query(`SELECT (SELECT count(*)::int FROM publishing_drafts) AS drafts,
    (SELECT count(*)::int FROM publishing_writing_runs WHERE draft_id IS NOT NULL OR body_hash IS NOT NULL) AS linked,
    (SELECT count(*)::int FROM cloud_task_events WHERE type='task.publication_writing.ready') AS receipts`);
  assert.deepEqual(counts, { drafts: 0, linked: 0, receipts: 0 });
});

test('an uncertain original writing request stays blocked until an explicit resume creates a new run', { skip }, async t => {
  const { pool, repo, plans, secondPlans, input, due, claim } = await fixture(t);
  const { plan } = await plans.create(admin, input);
  await plans.maintain();
  const original = await claim('publication_writing');
  await plans.begin(original);
  await pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [original.taskId]);
  const recovered = await claim('publication_writing', 'fixture-new-worker');
  assert.equal(recovered.id, original.id);
  assert.equal((await secondPlans.readForWorker(recovered)).started, true);
  assert.equal((await secondPlans.readForWorker(recovered)).draftId, null);
  await assert.rejects(secondPlans.begin(recovered), { code: 'publishing_writing_unconfirmed' });
  await repo.completeJob(recovered, { ok: false, code: 'publishing_writing_unconfirmed' }, { failed: true, taskStatus: 'unknown' });
  await due(plan.id);
  await Promise.all([plans.maintain(), secondPlans.maintain()]);
  const blocked = await plans.detail(admin, plan.id);
  assert.equal(blocked.plan.status, 'blocked');
  assert.equal(blocked.runs[0].status, 'unknown');
  assert.equal(await repo.claimJob('fixture-new-worker', 30, 2), null);
  await secondPlans.control(admin, plan.id, { action: 'resume', expectedRevision: blocked.plan.revision, idempotencyKey: randomUUID() });
  await plans.maintain();
  const next = await claim('publication_writing');
  assert.notEqual(next.id, original.id);
  assert.notEqual(next.taskId, original.taskId);
  assert.equal((await plans.readForWorker(next)).started, false);
  assert.deepEqual((await plans.detail(admin, plan.id)).runs.map(run => run.status), ['running', 'unknown']);
});

test('independent writing plans cannot save a duplicate body for the same publishing account', { skip }, async t => {
  const { pool, plans, secondPlans, input, claim } = await fixture(t);
  await plans.create(admin, input);
  await secondPlans.create(admin, { ...input, idempotencyKey: randomUUID() });
  await Promise.all([plans.maintain(), secondPlans.maintain()]);
  const first = await claim('publication_writing');
  const second = await claim('publication_writing', 'fixture-second-worker');
  await plans.begin(first);
  await secondPlans.begin(second);
  const results = await Promise.allSettled([
    plans.recordDraft(first, fixtureDraft),
    secondPlans.recordDraft(second, { ...fixtureDraft, title: '另一篇稿件的独立标题' }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected');
  assert.equal(rejected?.reason.code, 'publishing_writing_duplicate');
  const { rows: [counts] } = await pool.query(`SELECT (SELECT count(*)::int FROM publishing_drafts) AS drafts,
    (SELECT count(*)::int FROM publishing_writing_runs WHERE draft_id IS NOT NULL) AS linked,
    (SELECT count(*)::int FROM publishing_submissions) AS submissions`);
  assert.deepEqual(counts, { drafts: 1, linked: 1, submissions: 0 });
});

test('automatic publication rejects unsupported, stale, and unconfigured accounts without creating a task', { skip }, async t => {
  const { pool, publisher, plans, autoInput } = await fixture(t, { browserConfigured: true });
  const withoutBrowser = new PublishingWritingPlans(pool, publisher);
  await assert.rejects(withoutBrowser.create(admin, autoInput), { code: 'cloud_browser_unavailable', status: 503 });
  await assert.rejects(plans.create(admin, {
    ...autoInput, autoPublish: { ...autoInput.autoPublish, expectedAccountRevision: autoInput.autoPublish.expectedAccountRevision + 1 },
  }), { code: 'publishing_writing_account_changed' });

  const toutiao = await fixture(t, { platform: 'toutiao', browserConfigured: true });
  await assert.rejects(toutiao.plans.create(admin, toutiao.autoInput), { code: 'publishing_writing_publish_unsupported' });
  for (const db of [pool, toutiao.pool]) {
    const { rows: [counts] } = await db.query(`SELECT (SELECT count(*)::int FROM publishing_writing_plans) AS plans,
      (SELECT count(*)::int FROM cloud_jobs WHERE kind IN ('publication','publication_writing')) AS jobs,
      (SELECT count(*)::int FROM publishing_submissions) AS submissions`);
    assert.deepEqual(counts, { plans: 0, jobs: 0, submissions: 0 });
  }
});

test('automatic publication resumes the same saved draft once and advances only after receipt, release, and terminal cleanup', { skip }, async t => {
  const { pool, repo, publisher, plans, secondPlans, autoInput, due, claim, completeFirstDraft, dispatchFirstPublication } =
    await fixture(t, { browserConfigured: true });
  const { plan } = await plans.create(admin, autoInput);
  const { writingTaskId, draftId } = await completeFirstDraft();
  const initial = await plans.detail(admin, plan.id);
  const pause = { action: 'pause' as const, expectedRevision: initial.plan.revision, idempotencyKey: randomUUID() };
  await plans.control(admin, plan.id, pause);
  await due(plan.id);
  await Promise.all([plans.maintain(), secondPlans.maintain()]);
  const paused = await plans.detail(admin, plan.id);
  assert.equal(paused.plan.status, 'paused');
  assert.equal(paused.runs[0].draftId, draftId);
  assert.equal(paused.runs[0].publication?.status, 'waiting');
  assert.equal((await pool.query('SELECT 1 FROM publishing_submissions')).rowCount, 0);
  assert.equal(await repo.claimJob('fixture-idle-worker', 30, 2), null);

  const resume = { action: 'resume' as const, expectedRevision: paused.plan.revision, idempotencyKey: randomUUID() };
  await Promise.all([plans.control(admin, plan.id, resume), secondPlans.control(admin, plan.id, resume)]);
  await due(plan.id);
  await Promise.all([plans.maintain(), secondPlans.maintain()]);
  const queued = await plans.detail(admin, plan.id);
  const publication = queued.runs[0].publication;
  assert.ok(publication?.submissionId && publication.taskId);
  assert.equal(publication.status, 'queued');
  assert.equal(queued.runs.length, 1);
  assert.equal(queued.runs[0].draftId, draftId);
  assert.equal(queued.runs[0].taskId, writingTaskId);
  assert.notEqual(publication.taskId, writingTaskId);
  const { rows: [ledger] } = await pool.query(`SELECT r.draft_revision,r.publication_day IS NOT NULL AS dated,
    s.task_id,s.draft_id,s.content_revision,s.state,s.content_snapshot
    FROM publishing_writing_runs r JOIN publishing_submissions s ON s.id=r.publication_submission_id
    WHERE r.plan_id=$1`, [plan.id]);
  assert.deepEqual(ledger, { draft_revision: 1, dated: true, task_id: publication.taskId,
    draft_id: draftId, content_revision: 1, state: 'authorized', content_snapshot: fixtureDraft });
  assert.equal((await pool.query("SELECT 1 FROM cloud_jobs WHERE kind='publication'")).rowCount, 1);

  const { submit, submissionId, sessionId, authorId } = await dispatchFirstPublication(draftId, publication);
  await publisher.recordObservation(submit, submissionId, {
    attemptId: submissionId, articleId: draftId, contentVersion: 1, authorId, origin: 'browser_probe',
    observedAt: Date.now(), url: 'https://mp.csdn.net/mp_blog/creation/success/1234567',
    title: fixtureDraft.title, text: '发布成功！正在审核中',
  });
  await repo.completeJob(submit, { ok: true }, { taskStatus: 'done' });
  const close = await claim('close');
  assert.equal(close.taskId, submit.taskId);

  async function assertWaitingForCleanup(browserStatus: 'release_pending' | 'released') {
    await repo.updateBrowser(close, { status: browserStatus, sessionId });
    await due(plan.id);
    await Promise.all([plans.maintain(), secondPlans.maintain()]);
    const current = await plans.detail(admin, plan.id);
    assert.equal(current.plan.nextRunAt, null);
    assert.equal(current.runs.length, 1);
    assert.equal(current.runs[0].publication?.status, 'submitted');
    assert.equal(current.runs[0].publication?.browserStatus, browserStatus);
    assert.equal(await repo.claimJob('fixture-idle-worker', 30, 2), null);
  }

  await assertWaitingForCleanup('release_pending');
  await assertWaitingForCleanup('released');
  await repo.completeJob(close, { ok: true });
  await due(plan.id);
  await plans.maintain();
  const settled = await plans.detail(admin, plan.id);
  assert.equal(settled.plan.status, 'active');
  assert.ok(settled.plan.nextRunAt && Date.parse(settled.plan.nextRunAt) > Date.now());
  assert.equal(settled.runs[0].publication?.browserStatus, 'released');
  await due(plan.id, new Date(Date.now() - 1000));
  await Promise.all([plans.maintain(), secondPlans.maintain()]);
  const next = await claim('publication_writing');
  assert.notEqual(next.taskId, writingTaskId);
  assert.equal((await plans.begin(next)).topic, autoInput.topics[1]);
});

test('editing a saved generated draft invalidates the frozen automatic publication revision', { skip }, async t => {
  const { pool, publisher, plans, autoInput, due, completeFirstDraft } = await fixture(t, { browserConfigured: true });
  const { plan } = await plans.create(admin, autoInput);
  const { draftId } = await completeFirstDraft();
  const edited = await publisher.updateDraft(admin, draftId, 1, { content: { ...fixtureDraft, body: fixtureDraft.body + '这是审核补充。' } });
  assert.equal(edited.revision, 2);
  await due(plan.id);
  await plans.maintain();
  const blocked = await plans.detail(admin, plan.id);
  assert.equal(blocked.plan.status, 'blocked');
  assert.equal(blocked.plan.lastError, 'publishing_writing_draft_changed');
  assert.equal(blocked.runs[0].draftId, draftId);
  assert.equal(blocked.runs[0].publication?.status, 'failed');
  assert.equal(blocked.runs[0].publication?.taskId, null);
  assert.deepEqual((await publisher.getDraft(admin, draftId)).content, edited.content);
  assert.equal((await pool.query("SELECT 1 FROM cloud_jobs WHERE kind='publication'")).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM publishing_submissions')).rowCount, 0);
});

test('stopping an automatic plan fences its original authorized task and does not create another permit', { skip }, async t => {
  const { pool, repo, publisher, plans, autoInput, due, claim, completeFirstDraft } = await fixture(t, { browserConfigured: true });
  const { plan } = await plans.create(admin, autoInput);
  const { draftId } = await completeFirstDraft();
  await due(plan.id);
  await plans.maintain();
  const current = await plans.detail(admin, plan.id);
  const publication = current.runs[0].publication;
  assert.ok(publication?.taskId && publication.submissionId);
  const submit = await claim('publication');
  assert.equal(submit.taskId, publication.taskId);
  const stop = { action: 'stop' as const, expectedRevision: current.plan.revision, idempotencyKey: randomUUID() };
  assert.equal((await plans.control(admin, plan.id, stop)).status, 'stopped');
  assert.equal((await plans.control(admin, plan.id, stop)).status, 'stopped');
  await assert.rejects(publisher.readForWorker(submit, publication.submissionId, { beforeWrite: true }), { code: 'task_cancelled' });
  await repo.completeJob(submit, { ok: false, code: 'task_cancelled' }, { failed: true, taskStatus: 'cancelled' });
  const close = await claim('close');
  assert.equal(close.taskId, submit.taskId);
  await repo.completeJob(close, { ok: true }, { taskStatus: 'cancelled' });
  await publisher.revokeInactiveManagedGrants();
  await due(plan.id);
  await plans.maintain();
  const stopped = await plans.detail(admin, plan.id);
  assert.equal(stopped.plan.status, 'stopped');
  assert.equal(stopped.runs.length, 1);
  assert.equal(stopped.runs[0].draftId, draftId);
  assert.equal(stopped.runs[0].publication?.submissionId, publication.submissionId);
  const { rows: [ledger] } = await pool.query('SELECT id,draft_id,state,dispatched_at FROM publishing_submissions');
  assert.deepEqual(ledger, { id: publication.submissionId, draft_id: draftId, state: 'revoked', dispatched_at: null });
  assert.equal(await repo.claimJob('fixture-idle-worker', 30, 2), null);
  assert.deepEqual(await repo.capacity(), { limit: 100, used: 0 });
});

test('uncertain automatic publication requires confirmed release, manual review, and then explicit resume', { skip }, async t => {
  const { pool, repo, publisher, plans, autoInput, due, claim, completeFirstDraft, dispatchFirstPublication } =
    await fixture(t, { browserConfigured: true });
  const { plan } = await plans.create(admin, autoInput);
  const { draftId } = await completeFirstDraft();
  await due(plan.id);
  await plans.maintain();
  const { runs: [run] } = await plans.detail(admin, plan.id);
  assert.ok(run.publication);
  const { submit, submissionId, sessionId } = await dispatchFirstPublication(draftId, run.publication);
  await publisher.markUnknown(submit, submissionId);
  await repo.completeJob(submit, { ok: false }, { failed: true, taskStatus: 'unknown' });
  const close = await claim('close');
  assert.equal(close.taskId, submit.taskId);
  const manual = { confirmed: true as const, note: '已在平台作品列表核对原提交。' };
  await repo.updateBrowser(close, { status: 'release_pending', sessionId });
  await assert.rejects(publisher.acknowledgeJuejinUnknown(admin, submissionId, manual), { code: 'publishing_review_unavailable' });
  await repo.updateBrowser(close, { status: 'released', sessionId });
  await assert.rejects(publisher.acknowledgeJuejinUnknown(admin, submissionId, manual), { code: 'publishing_review_unavailable' });
  await repo.completeJob(close, { ok: true });

  await due(plan.id);
  await plans.maintain();
  const blocked = await plans.detail(admin, plan.id);
  assert.equal(blocked.plan.status, 'blocked');
  assert.equal(blocked.plan.lastError, 'publishing_writing_publish_unknown');
  const resume = { action: 'resume' as const, expectedRevision: blocked.plan.revision, idempotencyKey: randomUUID() };
  await assert.rejects(plans.control(admin, plan.id, resume), { code: 'publishing_writing_publish_unreviewed' });
  const reviewed = await publisher.acknowledgeJuejinUnknown(admin, submissionId, manual);
  assert.equal(reviewed.state, 'unknown');
  assert.equal(reviewed.manualReview?.note, manual.note);
  await plans.maintain();
  assert.equal((await plans.detail(admin, plan.id)).plan.status, 'blocked');
  assert.equal(await repo.claimJob('fixture-idle-worker', 30, 2), null);

  await plans.control(admin, plan.id, resume);
  await plans.maintain();
  const next = await claim('publication_writing');
  assert.equal((await plans.begin(next)).topic, autoInput.topics[1]);
  assert.notEqual(next.taskId, run.taskId);
  const { rows: [ledger] } = await pool.query('SELECT id,draft_id,state,manual_reviewed_at IS NOT NULL AS reviewed FROM publishing_submissions');
  assert.deepEqual(ledger, { id: submissionId, draft_id: draftId, state: 'unknown', reviewed: true });
  assert.equal((await pool.query('SELECT 1 FROM publishing_submissions')).rowCount, 1);
});
