import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { publishingRoutes } from '../../../../apps/api/publishing.ts';
import type { ClaimedJob, Principal } from '../../../contracts/index.ts';
import { migrate, Repository } from '../../../storage/index.ts';
import { inspectDeploymentState } from '../../../storage/deployment-state.ts';
import { AssetRepository, DiskAssetObjects } from '../../assets/index.ts';
import { OperationsStore } from '../../operations/index.ts';
import { BILIBILI_EDITOR_URL, DAYU_EDITOR_URL } from '../../../contracts/publishing-settings.ts';
import { publicationBodyFingerprint, weiboReceiptBodyFingerprint } from '../evidence.ts';
import { PLAN_START_GRACE_MS } from './schedule-window.ts';
import { PublishingPlanRuns } from './plan-runs.ts';
import { PublishingStore } from './store.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = !connectionString && 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { orgId: 'plan-fixture', actorId: 'fixture-operator', role: 'admin' };
const foreign: Principal = { ...admin, orgId: 'other' };
const available = { browserConfigured: true, handoffConfigured: true };
const profileId = 'prof_plan_fixture';
const authorId = '77889900';
const cnblogsAuthor = 'fixtureoperator';
const preps = { csdn: 'https://editor.csdn.net/md/', toutiao: 'https://mp.toutiao.com/profile_v4/graphic/publish',
  juejin: 'https://juejin.cn/editor/drafts/new?v=2', weibo: 'https://weibo.com/', cnblogs: 'https://i.cnblogs.com/posts/edit',
  medium: 'https://medium.com/new-story', baijiahao: 'https://baijiahao.baidu.com/builder/rc/edit?type=news', dayu: DAYU_EDITOR_URL,
  bilibili: BILIBILI_EDITOR_URL };
type Platform = keyof typeof preps;

function timezoneAtHour(now: Date, hour: number) {
  const offset = (hour - now.getUTCHours() + 36) % 24 - 12;
  return offset === 0 ? 'UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
}

async function fixture(t: TestContext, platform: Platform = 'csdn') {
  const control = new Pool({ connectionString });
  const schema = 'plan_runs_' + randomUUID().replaceAll('-', '');
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, max: 1 });
  await control.query('CREATE SCHEMA ' + schema);
  t.after(async () => {
    await pool.end();
    try { await control.query('DROP SCHEMA ' + schema + ' CASCADE'); } finally { await control.end(); }
  });
  await migrate(pool);
  let assets: AssetRepository | undefined, coverRef: string | undefined;
  if (platform === 'weibo' || platform === 'baijiahao' || platform === 'dayu' || platform === 'medium') {
    const directory = await mkdtemp(join(tmpdir(), 'publishing-plan-assets-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    assets = new AssetRepository(pool, new DiskAssetObjects(directory));
    if (platform === 'baijiahao' || platform === 'dayu') {
      const library = await assets.createLibrary(admin, { name: '图文批次素材' });
      coverRef = (await assets.addItem(admin, library.id, { filename: 'cover.png',
        bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG9sAAAAASUVORK5CYII=', 'base64') })).id;
    }
  }
  const repo = new Repository(pool), publisher = new PublishingStore(pool, assets), runs = new PublishingPlanRuns(pool, publisher);
  async function claim(taskId: string, kind: ClaimedJob['kind']) {
    const job = await repo.claimJob('fixture-plan-worker', 60, 2);
    assert.ok(job);
    assert.equal(job.taskId, taskId);
    assert.equal(job.kind, kind);
    return job;
  }
  async function bindAccount(userId: string, browserProfileId: string) {
    const { task } = await repo.createTask(admin, { title: '身份测试', goal: '核对身份', mode: 'external',
      idempotencyKey: randomUUID(), profileId: browserProfileId });
    await repo.enqueue(admin, task.id, { kind: 'tool', requestId: 'identity-proof', payload: { name: 'account_identity', args: { platformId: platform } } });
    const identity = await claim(task.id, 'tool');
    await repo.completeJob(identity, { ok: true, data: { platformId: platform, name: '同一测试账号', userId, url: preps[platform],
      tabId: 1, source: 'browser_tool', stable: true, identityGrade: 'stable_id', observedAt: Date.now() } }, { taskStatus: 'done' });
    return publisher.bindAccount(admin, { identityJobId: identity.id });
  }
  const account = await bindAccount(platform === 'cnblogs' ? cnblogsAuthor : authorId, profileId);
  const drafts = [];
  for (const index of [1,2]) drafts.push(await publisher.createDraft(admin, { accountId: account.id, idempotencyKey: randomUUID(),
    content: { title: '计划稿件' + index, body: '这是一篇独立的完整原稿 ' + index,
      bodyFormat: ['toutiao', 'weibo', 'medium', 'baijiahao', 'dayu', 'bilibili'].includes(platform) ? 'plain' : 'markdown',
      ...(coverRef ? { coverRef } : {}) } }));
  const plan = await publisher.createPlan(admin, { accountId: account.id, label: '原始顺序', draftIds: drafts.map(draft => draft.id), idempotencyKey: randomUUID() });
  const input = { expectedRevision: plan.revision, idempotencyKey: randomUUID(), confirmed: true as const,
    items: drafts.map((draft, index) => ({ draftId: draft.id, expectedRevision: draft.revision, ...(platform === 'csdn' ? { tags: ['标签' + index] } : {}) })) };
  const ensureDue = () => pool.query("UPDATE publishing_plan_runs SET next_check_at=clock_timestamp()-interval '1 second'");
  const stopTask = (principal: Principal, taskId: string, requestId: string) => repo.enqueue(principal, taskId, {
    kind: 'close', requestId, payload: { status: 'cancelled', summary: '测试停止' },
  });
  const tick = () => runs.maintain(available, stopTask);
  const controlRun = (run: { id: string; revision: number }, action: 'pause' | 'resume' | 'stop', idempotencyKey = randomUUID()) =>
    runs.control(admin, run.id, { expectedRevision: run.revision, idempotencyKey, action }, available);
  const counts = async () => (await pool.query<{ jobs: number; submissions: number }>(`SELECT
    (SELECT count(*)::int FROM cloud_jobs WHERE kind IN ('publication','publication_prepare')) jobs,
    (SELECT count(*)::int FROM publishing_submissions) submissions`)).rows[0];
  return { pool, publisher, runs, repo, assets, account, plan, drafts, input, ensureDue, claim, counts, controlRun, tick, bindAccount };
}

test('Weibo batches authorize only workspace images and await the original browser release without handoff', { skip }, async t => {
  const { pool, publisher, runs, repo, assets, plan, drafts, input, ensureDue, claim, counts } = await fixture(t, 'weibo');
  assert.ok(assets);
  const library = await assets.createLibrary(admin, { name: '微博测试图片' });
  const elsewhere = await assets.createLibrary(foreign, { name: '其他工作区图片' });
  const gif = Buffer.from('R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', 'base64');
  const attachment = await assets.addItem(admin, library.id, { filename: 'one.gif', bytes: gif });
  const otherAttachment = await assets.addItem(foreign, elsewhere.id, { filename: 'foreign.gif', bytes: gif });
  const shortPost = { ...drafts[0].content, title: '', body: '整篇普通测试短帖\n#测试# 🐾', imageRequirement: 'required' as const };
  const update = (revision: number, imageRefs: string[]) =>
    publisher.updateDraft(admin, drafts[0].id, revision, { content: { ...shortPost, imageRefs } });
  const noHandoff = { ...available, handoffConfigured: false };
  const batch = (revision: number) => ({ ...input, items: [{ ...input.items[0], expectedRevision: revision }, input.items[1]] });
  const foreignPost = await update(drafts[0].revision, [otherAttachment.id]);
  await assert.rejects(runs.start(admin, plan.id, batch(foreignPost.revision), noHandoff), { code: 'asset_not_found' });
  const duplicated = await update(foreignPost.revision, [attachment.id, attachment.id.toUpperCase()]);
  await assert.rejects(runs.start(admin, plan.id, batch(duplicated.revision), noHandoff), { code: 'invalid_asset_selection' });
  const imageRef = attachment.id.toUpperCase();
  const allowed = await update(duplicated.revision, [imageRef]);
  const permit = { expectedRevision: allowed.revision, idempotencyKey: randomUUID(), publishAuthorized: true as const };
  await assert.rejects(publisher.startManagedSubmission(admin, allowed.id, { ...permit, tags: [] }), { code: 'publishing_settings_invalid' });
  await assert.rejects(new PublishingStore(pool).startManagedSubmission(admin, allowed.id, permit), { code: 'asset_storage_unavailable' });
  assert.deepEqual(await counts(), { jobs: 0, submissions: 0 });

  const timezone = timezoneAtHour(new Date(), 12);
  const { run } = await runs.start(admin, plan.id, { ...batch(allowed.revision),
    dailySchedule: { timezone, start: '08:00', end: '18:00', dailyCap: 1 } }, noHandoff);
  const tick = () => runs.maintain(noHandoff, async () => assert.fail('No stop requested'));
  await tick();
  const { items: [first] } = await runs.get(admin, run.id);
  assert.ok(first.taskId && first.submissionId);
  const job = await claim(first.taskId, 'publication');
  const submissionId = first.submissionId;
  assert.deepEqual(job.payload, { submissionId });
  assert.deepEqual((await publisher.readForWorker(job, submissionId)).content.imageRefs, [imageRef]);
  await repo.reserveBrowser(job, 100, 120);
  const sessionId = 'sess_weibo_plan_fixture';
  await repo.updateBrowser(job, { status: 'ready', sessionId });
  const scope = { attemptId: submissionId, articleId: allowed.id, contentVersion: allowed.revision, authorId, origin: 'browser_probe' as const };
  const observedAt = Date.now();
  const editor = { ...scope, tabId: 11, observedAt, url: preps.weibo, body: shortPost.body, fieldChecks: [],
    finalControl: { label: '发送', ref: 'verified-send', verifiedInContext: true } };
  const oldId = 'OldPost123', newId = 'NewPost456';
  const baseline = { authorId, capturedAt: observedAt - 1, articleIds: [oldId] };
  await assert.rejects(publisher.claimSubmission(job, submissionId, { ...editor, observedImageRefs: [otherAttachment.id] }, { baseline }),
    { code: 'submission_preflight_failed' });
  const prepared = { ...editor, observedImageRefs: [imageRef] };
  await assert.rejects(publisher.claimSubmission(job, submissionId, prepared, { baseline, platformArticleId: newId }),
    { code: 'submission_evidence_unbound' });
  await publisher.claimSubmission(job, submissionId, prepared, { baseline });
  const post = (articleId: string, publishedAt = Date.now()) => ({
    articleId, authorId, url: `https://weibo.com/${authorId}/${articleId}`, status: '已发布',
    bodyHash: weiboReceiptBodyFingerprint(shortPost.body), imageCount: 1, publishedAt,
  });
  const ownerList = `https://weibo.com/u/${authorId}`;
  const listItems = [post(oldId), post('OldOmitted42', observedAt - 86_400_000), post(newId)];
  const confirmed = await publisher.recordObservation(job, submissionId, { ...scope, url: ownerList, observedAt: Date.now(), listItems });
  assert.equal(confirmed.state, 'published');
  assert.equal(confirmed.receipt?.url, post(newId).url);
  await repo.completeJob(job, { ok: true }, { taskStatus: 'done' });
  await ensureDue();
  await tick();
  assert.deepEqual((await runs.get(admin, run.id)).items.map(item => item.status), ['active', 'pending']);
  const close = await claim(first.taskId, 'close');
  await repo.updateBrowser(close, { status: 'released', sessionId });
  await repo.completeJob(close, { ok: true });
  await ensureDue();
  await tick();
  const running = await runs.get(admin, run.id);
  assert.deepEqual(running.items.map(item => item.status), ['completed', 'pending']);
  assert.equal(running.waitReason, 'daily_cap');
});

test('read-only verification of an uncertain Weibo send updates the original receipt without reviving its batch', { skip }, async t => {
  const { publisher, runs, repo, plan, input, drafts, claim, counts, ensureDue, tick } = await fixture(t, 'weibo');
  const { run } = await runs.start(admin, plan.id, input, available);
  await tick();
  const { items: [first] } = await runs.get(admin, run.id);
  assert.ok(first.taskId && first.submissionId);
  const job = await claim(first.taskId, 'publication');
  const submissionId = first.submissionId;
  const draft = drafts[0];
  const scope = { attemptId: submissionId, articleId: draft.id, contentVersion: draft.revision, authorId, origin: 'browser_probe' as const };
  const observedAt = Date.now();
  await publisher.claimSubmission(job, submissionId, { ...scope, tabId: 1, observedAt, url: preps.weibo,
    body: draft.content.body, fieldChecks: [], finalControl: { label: '发送', ref: 'verified-send', verifiedInContext: true } },
  { baseline: { authorId, capturedAt: observedAt - 1, articleIds: ['OldPost123'] } });
  await publisher.markUnknown(job, submissionId);
  await repo.completeJob(job, { ok: false }, { taskStatus: 'unknown' });
  await ensureDue();
  await tick();
  assert.equal((await runs.get(admin, run.id)).status, 'blocked');

  const review = await publisher.startManagedVerification(admin, submissionId, 'weibo-original-review');
  const reviewer = await claim(review.submission.verificationTaskId!, 'publication_verify');
  assert.deepEqual(reviewer.payload, { submissionId });
  const url = `https://weibo.com/${authorId}/WonPost456`;
  const listItems = [{ articleId: 'WonPost456', authorId, url, status: '已发布', publishedAt: Date.now(),
    bodyHash: weiboReceiptBodyFingerprint(draft.content.body), imageCount: 0 }];
  const confirmed = await publisher.recordObservation(reviewer, submissionId,
    { ...scope, url: `https://weibo.com/u/${authorId}`, observedAt: Date.now(), listItems });
  assert.equal(confirmed.state, 'published');
  assert.equal(confirmed.receipt?.url, url);
  await repo.completeJob(reviewer, { ok: true }, { taskStatus: 'done' });
  await ensureDue();
  await tick();
  assert.deepEqual((await runs.get(admin, run.id)).items.map(item => item.status), ['blocked', 'skipped']);
  assert.deepEqual(await counts(), { jobs: 1, submissions: 1 });
});

test('Cnblogs drafts preserve Markdown source and batch admission binds the original new editor ID', { skip }, async t => {
  const { publisher, runs, repo, plan, drafts, input, ensureDue, claim } = await fixture(t, 'cnblogs');
  const original = drafts[0];
  const body = '    code at the start\r\n\r\n![原文配图](https://images.example.test/reference.png)\r\n\r\n';
  const content = { ...original.content, body };
  const draftUrl = new URL('https://fixture.example/api/publishing/drafts/' + original.id);
  const patched = await publishingRoutes(publisher, admin, 'PATCH', draftUrl, async () => ({ expectedRevision: 1, content }));
  assert.equal(patched?.status, 200);
  const frozen = await publisher.getDraft(admin, original.id);
  assert.equal(frozen.content.body, body);
  const permit = { expectedRevision: frozen.revision, idempotencyKey: randomUUID(), publishAuthorized: true as const };
  await assert.rejects(publisher.startManagedSubmission(admin, frozen.id, { ...permit, tags: [] }), { code: 'publishing_settings_invalid' });
  const noHandoff = { ...available, handoffConfigured: false };
  const { run } = await runs.start(admin, plan.id, { ...input,
    items: [{ ...input.items[0], expectedRevision: frozen.revision }, input.items[1]] }, noHandoff);
  const tick = () => runs.maintain(noHandoff, async () => assert.fail('No stop requested'));
  await tick();
  const { items: [first] } = await runs.get(admin, run.id);
  assert.ok(first.taskId && first.submissionId);
  const job = await claim(first.taskId, 'publication');
  const submissionId = first.submissionId;
  assert.deepEqual(job.payload, { submissionId });
  assert.equal((await publisher.readForWorker(job, submissionId)).content.body, body);

  await repo.reserveBrowser(job, 100, 120);
  const sessionId = 'sess_cnblogs_plan_fixture';
  await repo.updateBrowser(job, { status: 'ready', sessionId });
  const draftId = '16240968', before = Date.now();
  const scope = { attemptId: submissionId, articleId: frozen.id, contentVersion: frozen.revision, authorId: cnblogsAuthor,
    origin: 'browser_probe' as const };
  const readback = { ...scope, observedAt: before, tabId: 91, url: preps.cnblogs + '/' + draftId, title: content.title,
    body: body.replaceAll('\r\n', '\n'), fieldChecks: [],
    finalControl: { label: '发布草稿', ref: 'native-publish', verifiedInContext: true } };
  const baseline = { authorId: cnblogsAuthor, capturedAt: before - 5, articleIds: ['16240000'] };
  await assert.rejects(publisher.claimSubmission(job, submissionId, readback, { baseline, platformArticleId: draftId }),
    { code: 'submission_preflight_failed' });
  const linked = { ...readback, cnblogsDraftId: draftId };
  await assert.rejects(publisher.claimSubmission(job, submissionId, linked, { platformArticleId: draftId,
    baseline: { ...baseline, articleIds: [...baseline.articleIds, draftId] } }), { code: 'submission_evidence_unbound' });
  await publisher.claimSubmission(job, submissionId, linked, { baseline, platformArticleId: draftId });
  assert.equal((await publisher.readForWorker(job, submissionId)).expectedPlatformArticleId, draftId);
  const row = { articleId: draftId, authorId: cnblogsAuthor, title: content.title, status: 'submitted' };
  const receipt = { ...scope, observedAt: Date.now(), url: 'https://i.cnblogs.com/posts', listItems: [row] };
  assert.equal((await publisher.recordObservation(job, submissionId, receipt)).state, 'submitted');
  await repo.completeJob(job, { ok: true }, { taskStatus: 'done' });
  await ensureDue();
  await tick();
  assert.deepEqual((await runs.get(admin, run.id)).items.map(item => item.status), ['active', 'pending']);
  const close = await claim(first.taskId, 'close');
  await repo.updateBrowser(close, { status: 'released', sessionId });
  await repo.completeJob(close, { ok: true });
  const review = await publisher.startManagedVerification(admin, submissionId, 'cnblogs-receipt');
  const reviewer = await claim(review.submission.verificationTaskId!, 'publication_verify');
  const publicUrl = `https://www.cnblogs.com/${cnblogsAuthor}/p/${draftId}.html`;
  const confirmed = await publisher.recordObservation(reviewer, submissionId, { ...receipt, observedAt: Date.now(),
    listItems: [{ ...row, status: 'published', url: publicUrl }] });
  assert.equal(confirmed.receipt?.url, publicUrl);
  await repo.completeJob(reviewer, { ok: true }, { taskStatus: 'done' });
  await ensureDue();
  await tick();
  assert.deepEqual((await runs.get(admin, run.id)).items.map(item => item.status), ['completed', 'pending']);
  await ensureDue();
  await tick();
  const advanced = await runs.get(admin, run.id);
  assert.deepEqual(advanced.items.map(item => item.status), ['completed', 'active']);
});

test('schema replay retains already persisted Medium and Cnblogs plan runs in the same database', { skip }, async t => {
  const { pool, publisher, repo, runs, plan, input, claim } = await fixture(t, 'medium');
  const { run: medium } = await runs.start(admin, plan.id, input, available);
  const { task } = await repo.createTask(admin, { title: '核对博客园身份', goal: '确认原作者', mode: 'external',
    idempotencyKey: randomUUID(), profileId: 'second-saved-profile' });
  await repo.enqueue(admin, task.id, { kind: 'tool', requestId: 'cnblogs-identity-proof', payload: { name: 'account_identity', args: { platformId: 'cnblogs' } } });
  const identity = await claim(task.id, 'tool');
  await repo.completeJob(identity, { ok: true, data: { platformId: 'cnblogs', userId: cnblogsAuthor, name: '博客园夹具账号',
    url: preps.cnblogs, tabId: 1, source: 'browser_tool', stable: true, identityGrade: 'stable_id', observedAt: Date.now() } }, { taskStatus: 'done' });
  const account = await publisher.bindAccount(admin, { identityJobId: identity.id });
  const draft = await publisher.createDraft(admin, { accountId: account.id, idempotencyKey: randomUUID(),
    content: { title: '持久化稿件', body: '原稿正文。', bodyFormat: 'markdown' } });
  const otherPlan = await publisher.createPlan(admin, { accountId: account.id, idempotencyKey: randomUUID(), label: '博客园批次', draftIds: [draft.id] });
  const { run: cnblogs } = await runs.start(admin, otherPlan.id, {
    expectedRevision: otherPlan.revision, idempotencyKey: randomUUID(), confirmed: true,
    items: [{ draftId: draft.id, expectedRevision: draft.revision }],
  }, available);
  await migrate(pool);
  await migrate(pool);
  assert.equal((await runs.get(admin, medium.id)).platformId, 'medium');
  assert.equal((await runs.get(admin, cnblogs.id)).platformId, 'cnblogs');
});

test('Medium batch admission rechecks workspace images and freezes their order into its preparation', { skip }, async t => {
  const { publisher, runs, assets, plan, drafts, input, claim, tick, counts } = await fixture(t, 'medium');
  assert.ok(assets);
  const library = await assets.createLibrary(admin, { name: 'Medium 批次正文图' });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG9sAAAAASUVORK5CYII=', 'base64');
  const firstImage = await assets.addItem(admin, library.id, { filename: 'first.png', bytes: png });
  const deletedImage = await assets.addItem(admin, library.id, { filename: 'deleted.png', bytes: png });
  const selectedFirst = await publisher.updateDraft(admin, drafts[0].id, drafts[0].revision,
    { content: { ...drafts[0].content, imageRefs: [firstImage.id], imageRequirement: 'required' } });
  const selectedSecond = await publisher.updateDraft(admin, drafts[1].id, drafts[1].revision,
    { content: { ...drafts[1].content, imageRefs: [deletedImage.id], imageRequirement: 'required' } });
  await assets.deleteItem(admin, deletedImage.id);
  const batchInput = { ...input, items: [
    { draftId: selectedFirst.id, expectedRevision: selectedFirst.revision },
    { draftId: selectedSecond.id, expectedRevision: selectedSecond.revision },
  ] };
  await assert.rejects(runs.start(admin, plan.id, batchInput, available), { code: 'asset_not_found' });
  assert.deepEqual(await counts(), { jobs: 0, submissions: 0 });

  const replacement = await assets.addItem(admin, library.id, { filename: 'second.png', bytes: png });
  const updatedSecond = await publisher.updateDraft(admin, selectedSecond.id, selectedSecond.revision,
    { content: { ...selectedSecond.content, imageRefs: [replacement.id] } });
  const validInput = { ...input, items: [
    { draftId: selectedFirst.id, expectedRevision: selectedFirst.revision },
    { draftId: updatedSecond.id, expectedRevision: updatedSecond.revision },
  ] };
  const { run } = await runs.start(admin, plan.id, validInput, available);
  assert.deepEqual(await counts(), { jobs: 0, submissions: 0 });
  await tick();
  const active = (await runs.get(admin, run.id)).items[0];
  assert.equal(active.status, 'active');
  assert.ok(active.taskId);
  const job = await claim(active.taskId, 'publication_prepare');
  const frozen = await publisher.readPreparationForWorker(job, selectedFirst.id);
  assert.deepEqual(frozen.content.imageRefs, [firstImage.id]);
  assert.deepEqual(await publisher.publicationPreparationAssets(admin, active.taskId), {
    platformId: 'medium', contentRevision: selectedFirst.revision, imageRefs: [firstImage.id],
  });
});

test('ordered CSDN run is idempotent and advances only after its original receipt and provider release', { skip, timeout: 10_000 }, async t => {
  const { pool, publisher, runs, repo, plan, drafts, input, ensureDue, claim, counts, controlRun, tick } = await fixture(t);
  await assert.rejects(runs.list(foreign, plan.id), { code: 'publishing_not_found' });
  await assert.rejects(runs.start({ ...admin, role: 'external' }, plan.id, input, available), { code: 'permission_denied' });
  await assert.rejects(runs.start(admin, plan.id, { ...input, items: [...input.items].reverse() }, available), { code: 'publishing_plan_member_changed' });
  const pair = await Promise.all([runs.start(admin, plan.id, input, available), runs.start(admin, plan.id, input, available)]);
  const run = pair[0].run;
  assert.equal(pair.filter(result => result.created).length, 1);
  assert.equal(pair[1].run.id, run.id);
  assert.deepEqual(run.items.map(item => item.tags), [['标签0'],['标签1']]);
  assert.deepEqual(await counts(), { jobs: 0, submissions: 0 });
  assert.ok((await inspectDeploymentState(pool)).blockers.some(row => row.key === 'activePublishingPlanRuns' && row.count === 1));
  await assert.rejects(publisher.startManagedSubmission(admin, drafts[1].id,
    { expectedRevision: 1, idempotencyKey: randomUUID(), publishAuthorized: true, tags: ['手动标签'] }), { code: 'publishing_plan_account_busy' });
  await assert.rejects(runs.start(admin, plan.id, { ...input, idempotencyKey: randomUUID() }, available), { code: 'publishing_plan_account_busy' });
  await Promise.all([tick(), tick()]);
  const first = await runs.get(admin, run.id), item = first.items[0];
  assert.deepEqual(first.items.map(item => item.status), ['active','pending']);
  assert.deepEqual(await counts(), { jobs: 1, submissions: 1 });
  const pauseKey = randomUUID(), paused = await controlRun(first, 'pause', pauseKey);
  assert.equal((await controlRun(first, 'pause', pauseKey)).status, 'paused');
  await assert.rejects(controlRun(first, 'resume', pauseKey), { code: 'idempotency_conflict' });
  assert.equal(paused.status, 'paused');

  const job = await claim(item.taskId!, 'publication');
  assert.deepEqual(job.payload, { submissionId: item.submissionId, tags: ['标签0'] });
  await repo.reserveBrowser(job, 100, 120);
  const sessionId = 'sess_plan_fixture_one', expiresAt = new Date(Date.now() + 60_000).toISOString();
  await repo.updateBrowser(job, { status: 'ready', sessionId, expiresAt });
  const observedAt = Date.now();
  await publisher.claimSubmission(job, item.submissionId!, { attemptId: item.submissionId!, articleId: item.draftId, contentVersion: 1,
    authorId, tabId: 1, origin: 'browser_probe', observedAt, url: preps.csdn, title: drafts[0].content.title, body: drafts[0].content.body,
    fieldChecks: [{ field: 'tags', required: true, state: 'present' }], finalControl: { label: '发布文章', verifiedInContext: true, ref: 'verified-button' } },
  { baseline: { authorId, capturedAt: observedAt - 1, articleIds: [] } });
  await publisher.recordObservation(job, item.submissionId!, { attemptId: item.submissionId!, articleId: item.draftId, contentVersion: 1,
    authorId, origin: 'browser_probe', observedAt: Date.now(), url: 'https://mp.csdn.net/mp_blog/creation/success/1234567',
    title: drafts[0].content.title, text: '发布成功！正在审核中' });
  await repo.completeJob(job, { ok: true }, { taskStatus: 'done' });
  await ensureDue();
  await tick();
  assert.deepEqual((await runs.get(admin, run.id)).items.map(row => row.status), ['active','pending']);
  const close = await claim(item.taskId!, 'close');
  await repo.updateBrowser(close, { status: 'release_pending', sessionId });
  await ensureDue();
  await tick();
  assert.deepEqual(await counts(), { jobs: 1, submissions: 1 });
  await repo.updateBrowser(close, { status: 'released', sessionId });
  await repo.completeJob(close, { ok: true });
  await ensureDue();
  await tick();
  const stillPaused = await runs.get(admin, run.id);
  assert.deepEqual(stillPaused.items.map(row => row.status), ['completed','pending']);
  assert.equal(stillPaused.status, 'paused');
  assert.equal(stillPaused.items[0].submissionState, 'submitted');
  assert.ok((await inspectDeploymentState(pool)).blockers.some(row => row.key === 'activePublishingPlanRuns'));

  await controlRun(stillPaused, 'resume');
  await tick();
  const next = await runs.get(admin, run.id);
  assert.deepEqual(next.items.map(row => row.status), ['completed','active']);
  assert.deepEqual(await counts(), { jobs: 2, submissions: 2 });
  assert.equal(next.items[1].draftId, drafts[1].id);
  assert.equal((await runs.list(admin, plan.id))[0].id, run.id);
});

test('future edited drafts are blocked without side effects and a pre-launch stop leaves zero tasks', { skip, timeout: 10_000 }, async t => {
  const { publisher, runs, plan, drafts, input, counts, controlRun, tick } = await fixture(t);
  const { run } = await runs.start(admin, plan.id, input, available);
  const stopped = await controlRun(run, 'stop');
  assert.equal(stopped.status, 'stopped');
  assert.deepEqual(stopped.items.map(row => row.status), ['skipped','skipped']);
  await tick();
  assert.deepEqual(await counts(), { jobs: 0, submissions: 0 });
  const next = await runs.start(admin, plan.id, { ...input, idempotencyKey: randomUUID() }, available);
  const latest = await publisher.updateDraft(admin, drafts[0].id, 1, { content: { ...drafts[0].content, body: '这篇之后被重新编辑。' } });
  assert.equal(latest.revision, 2);
  await tick();
  const blocked = await runs.get(admin, next.run.id);
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(blocked.items.map(row => row.status), ['blocked','skipped']);
  assert.equal(blocked.items[0].failureCode, 'publishing_revision_changed');
  assert.deepEqual(await counts(), { jobs: 0, submissions: 0 });
});

for (const platform of ['toutiao','juejin','medium','baijiahao','dayu','bilibili'] as const) {
  test(`${platform} runs only the current preparation, requires the original human permit and cannot adopt while paused or stopping`, { skip, timeout: 10_000 }, async t => {
    const { pool, publisher, runs, repo, plan, drafts, input, ensureDue, claim, counts, controlRun, tick } = await fixture(t, platform);
    const { run } = await runs.start(admin, plan.id, input, available);
    if (platform === 'baijiahao' || platform === 'dayu' || platform === 'bilibili') await migrate(pool);
    await Promise.all([tick(), tick()]);
    const first = await runs.get(admin, run.id), current = first.items[0];
    assert.equal(current.status, 'active');
    assert.equal(current.submissionId, null);
    assert.deepEqual(await counts(), { jobs: 1, submissions: 0 });
    await assert.rejects(publisher.startPreparation(admin, drafts[1].id, { expectedRevision: 1, idempotencyKey: randomUUID() }),
      { code: 'publishing_plan_account_busy' });
    const worker = await claim(current.taskId!, 'publication_prepare'), sessionId = 'sess_plan_assisted_fixture';
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    await repo.reserveBrowser(worker, 100, 120);
    await repo.updateBrowser(worker, { status: 'ready', sessionId, expiresAt });
    const draftNumber = platform === 'juejin' ? '1234567890123456789' : platform === 'medium' ? '00aabbccdde1' : undefined;
    await publisher.parkPreparation(worker, current.draftId, 'fixed-editor', draftNumber);
    await pool.query(`INSERT INTO cloud_task_handoff_requests(task_id,request_id,action,status,expected_status,expected_revision,session_id,
      actor_id,result_status,result_control_state,result_expires_at,deadline_at)
      VALUES($1,'fixture-handoff','begin','applied','none',1,$2,$3,'waiting','human_action_pending',$4,clock_timestamp()+interval '1 minute')`,
    [current.taskId, sessionId, admin.actorId, Date.now() + 45_000]);
    const proof = await publisher.preparationControl(admin, current.taskId!);
    assert.ok(proof);
    const authorize = { expectedRevision: 1, idempotencyKey: randomUUID(), publishAuthorized: true as const, preparationTaskId: current.taskId!,
      ...(platform === 'juejin' ? { category: '前端' as const, tags: [] } : {}),
      ...(platform === 'dayu' ? { informationSource: '个人观点' as const } : {}) };
    const paused = await controlRun(first, 'pause');
    await assert.rejects(publisher.startManagedSubmission(admin, current.draftId, authorize, proof), { code: 'publishing_plan_account_busy' });
    await controlRun(paused, 'resume');
    const { submission } = await publisher.startManagedSubmission(admin, current.draftId, authorize, proof);
    const aboutToStop = await runs.get(admin, run.id);
    assert.equal(aboutToStop.items[0].submissionId, submission.id);
    assert.equal(submission.taskId, current.taskId);
    const stopping = await controlRun(aboutToStop, 'stop');
    assert.equal(stopping.status, 'stopping');
    assert.deepEqual(stopping.items.map(row => row.status), ['active','skipped']);
    const job = await claim(current.taskId!, 'publication');
    if (platform === 'medium') assert.deepEqual(job.payload, { submissionId: submission.id, tags: [] });
    if (platform === 'dayu') assert.deepEqual(job.payload, { submissionId: submission.id, informationSource: '个人观点' });
    if (platform === 'bilibili') assert.deepEqual(job.payload, { submissionId: submission.id });
    await assert.rejects(publisher.readForWorker(job, submission.id), { code: 'task_cancelled' });
    const observedAt = Date.now();
    await assert.rejects(publisher.claimSubmission(job, submission.id, {
      articleId: current.draftId, attemptId: submission.id, authorId, contentVersion: 1, origin: 'browser_probe', tabId: 1,
      observedAt, url: preps[platform], fieldChecks: [],
    }, { baseline: { authorId, capturedAt: observedAt, articleIds: [] } }), { code: 'task_cancelled' });
    await repo.completeJob(job, { ok: false, code: 'task_cancelled' }, { taskStatus: 'cancelled' });
    const close = await claim(current.taskId!, 'close');
    await repo.updateBrowser(close, { status: 'released', sessionId });
    await repo.completeJob(close, { ok: true });
    await publisher.revokeInactiveManagedGrants();
    await ensureDue();
    await tick();
    const stopped = await runs.get(admin, run.id);
    assert.equal(stopped.status, 'stopped');
    assert.deepEqual(stopped.items.map(row => row.status), ['skipped','skipped']);
    assert.deepEqual(await counts(), { jobs: 2, submissions: 1 });
  });
}

test('an item with an unknown result blocks the batch only after release and never launches the next draft', { skip, timeout: 10_000 }, async t => {
  const { pool, runs, repo, publisher, plan, drafts, input, ensureDue, claim, counts, tick } = await fixture(t);
  const { run } = await runs.start(admin, plan.id, input, available);
  await tick();
  const first = (await runs.get(admin, run.id)).items[0], job = await claim(first.taskId!, 'publication');
  const sessionId = 'sess_plan_unknown_fixture';
  await repo.reserveBrowser(job, 100, 120);
  await repo.updateBrowser(job, { status: 'ready', sessionId, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const observedAt = Date.now();
  await publisher.claimSubmission(job, first.submissionId!, { attemptId: first.submissionId!, articleId: first.draftId, contentVersion: 1,
    authorId, tabId: 1, origin: 'browser_probe', observedAt, url: preps.csdn, title: drafts[0].content.title, body: drafts[0].content.body,
    fieldChecks: [{ field: 'tags', required: true, state: 'present' }], finalControl: { label: '发布文章', verifiedInContext: true, ref: 'verified-button' } },
  { baseline: { authorId, capturedAt: observedAt - 1, articleIds: [] } });
  await publisher.markUnknown(job, first.submissionId!);
  await repo.completeJob(job, { ok: false, code: 'publishing_unknown' }, { taskStatus: 'unknown' });
  await ensureDue();
  await tick();
  assert.equal((await runs.get(admin, run.id)).status, 'running');
  const close = await claim(first.taskId!, 'close');
  await repo.updateBrowser(close, { status: 'released', sessionId });
  await repo.completeJob(close, { ok: true });
  await ensureDue();
  await tick();
  const output = await runs.get(admin, run.id);
  assert.equal(output.status, 'blocked');
  assert.deepEqual(output.items.map(row => row.status), ['blocked','skipped']);
  assert.equal(output.items[0].failureCode, 'publishing_plan_item_unknown');
  assert.deepEqual(await counts(), { jobs: 1, submissions: 1 });
  assert.equal((await pool.query('SELECT body_fingerprint FROM publishing_submissions WHERE id=$1', [first.submissionId])).rows[0].body_fingerprint,
    publicationBodyFingerprint(drafts[0].content.body));
});

test('a Medium warning blocks the original batch and delays only the original account without replaying a submission', { skip, timeout: 10_000 }, async t => {
  const { pool, runs, repo, publisher, account, plan, drafts, input, ensureDue, claim, counts, tick, bindAccount, controlRun } = await fixture(t, 'medium');
  async function separatePlan(accountId: string, title: string) {
    const draft = await publisher.createDraft(admin, { accountId, idempotencyKey: randomUUID(),
      content: { title, body: `${title}的独立正文`, bodyFormat: 'plain' } });
    const plan = await publisher.createPlan(admin, { accountId, label: title, draftIds: [draft.id], idempotencyKey: randomUUID() });
    const input = { expectedRevision: plan.revision, idempotencyKey: randomUUID(), confirmed: true as const,
      items: [{ draftId: draft.id, expectedRevision: draft.revision }] };
    return { draft, plan, input };
  }
  const appointment = await separatePlan(account.id, '同账号预约');
  const upcoming = await separatePlan(account.id, '同账号立即');
  const standalone = await separatePlan(account.id, '同账号单发');
  const otherAccount = await bindAccount('another-medium-writer', 'prof_other_fixture');
  const independent = await separatePlan(otherAccount.id, '另一账号立即');
  const scheduledAt = new Date(Date.now() + 180_000).toISOString();
  const { run: scheduled } = await runs.start(admin, appointment.plan.id, { ...appointment.input, scheduledAt }, available);
  const { run } = await runs.start(admin, plan.id, input, available);
  await tick();
  const first = (await runs.get(admin, run.id)).items[0], draft = drafts[0];
  assert.ok(first.taskId);
  assert.equal(first.draftId, draft.id);
  const taskId = first.taskId, sessionId = 'sess_medium_plan_warning_fixture', draftId = '00aabbccdde1';
  const editorTargetId = 'medium-original-editor', tags = ['Engineering'], code = 'medium_rate_limited';
  const opening = await claim(taskId, 'publication_prepare');
  await repo.reserveBrowser(opening, 100, 120);
  await repo.updateBrowser(opening, { status: 'ready', sessionId, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  await publisher.parkPreparation(opening, draft.id, editorTargetId, draftId);
  await pool.query(`INSERT INTO cloud_task_handoff_requests(task_id,request_id,action,status,expected_status,expected_revision,session_id,
    actor_id,result_status,result_control_state,result_expires_at,deadline_at)
    VALUES($1,'fixture-handoff','begin','applied','none',1,$2,$3,'waiting','human_action_pending',$4,clock_timestamp()+interval '1 minute')`,
  [taskId, sessionId, admin.actorId, Date.now() + 45_000]);
  const proof = await publisher.preparationControl(admin, taskId);
  assert.ok(proof);
  assert.equal(proof.sessionId, sessionId);
  const approved = { expectedRevision: draft.revision, idempotencyKey: randomUUID(), publishAuthorized: true as const, preparationTaskId: taskId, tags };
  const { submission } = await publisher.startManagedSubmission(admin, draft.id, approved, proof);
  assert.equal(submission.taskId, taskId);
  const job = await claim(taskId, 'publication');
  const observedAt = Date.now();
  await publisher.claimSubmission(job, submission.id, { attemptId: submission.id, articleId: draft.id, contentVersion: draft.revision,
    authorId, tabId: 1, origin: 'browser_probe', observedAt, url: `https://medium.com/p/${draftId}/edit`,
    title: draft.content.title, body: draft.content.body, fieldChecks: [],
    medium: { draftId, targetId: editorTargetId, topics: tags, publication: null, paywalled: false },
    finalControl: { label: 'Publish now', verifiedInContext: true, ref: 'verified-button' } },
  { platformArticleId: draftId, baseline: { authorId, capturedAt: observedAt - 1, articleIds: [] } });
  const measure = async () => (await pool.query<{ until: Date | null; now: Date }>(`SELECT medium_cooldown_until AS until, clock_timestamp() AS now
    FROM publishing_accounts WHERE org_id=$1 AND id=$2`, [admin.orgId, account.id])).rows[0];
  const originalClock = await measure();
  assert.equal(originalClock.until, null);
  assert.equal((await publisher.markUnknown(job, submission.id, code)).state, 'unknown');
  const cooldown = await measure();
  assert.ok(cooldown.until);
  const day = 24 * 60 * 60 * 1000;
  assert.ok(cooldown.until.getTime() >= originalClock.now.getTime() + day && cooldown.until.getTime() <= cooldown.now.getTime() + day);
  assert.equal((await publisher.markUnknown(job, submission.id, code)).state, 'unknown');
  assert.deepEqual((await measure()).until, cooldown.until);
  await repo.completeJob(job, { ok: false, code }, { failed: true, taskStatus: 'unknown' });

  const close = await claim(taskId, 'close');
  await repo.updateBrowser(close, { status: 'release_pending', sessionId });
  const { run: cooling } = await runs.start(admin, upcoming.plan.id, upcoming.input, available);
  assert.equal(cooling.status, 'scheduled');
  assert.equal(cooling.waitReason, 'medium_cooldown');
  assert.equal(cooling.nextDispatchAt, cooldown.until.toISOString());
  assert.equal(cooling.scheduledAt, null);
  assert.equal((await runs.start(admin, upcoming.plan.id, upcoming.input, available)).run.id, cooling.id);
  const paused = await controlRun(cooling, 'pause');
  const resumed = await controlRun(paused, 'resume');
  assert.equal(resumed.status, 'scheduled');
  assert.equal(resumed.waitReason, 'medium_cooldown');
  assert.equal(resumed.nextDispatchAt, cooling.nextDispatchAt);
  const direct = { expectedRevision: standalone.draft.revision, idempotencyKey: randomUUID() };
  await assert.rejects(publisher.startPreparation(admin, standalone.draft.id, direct), { code: 'publishing_medium_cooldown' });
  await assert.rejects(publisher.startManagedSubmission(admin, standalone.draft.id, { ...direct, publishAuthorized: true }),
    { code: 'publishing_medium_cooldown' });
  const preparationReplay = await publisher.startPreparation(admin, draft.id,
    { expectedRevision: draft.revision, idempotencyKey: `publishing-plan:${first.id}` });
  assert.equal(preparationReplay.created, false);
  assert.equal(preparationReplay.preparation.taskId, taskId);
  const submissionReplay = await publisher.startManagedSubmission(admin, draft.id, approved);
  assert.equal(submissionReplay.created, false);
  assert.equal(submissionReplay.submission.id, submission.id);
  await ensureDue();
  await tick();
  const waiting = await runs.get(admin, run.id);
  assert.equal(waiting.status, 'running');
  assert.deepEqual(waiting.items.map(item => [item.status, item.taskId, item.failureCode]),
    [['active', taskId, null], ['pending', null, null]]);
  assert.equal(waiting.items[0].browserStatus, 'release_pending');
  assert.deepEqual(await counts(), { jobs: 2, submissions: 1 });
  assert.deepEqual((await runs.get(admin, cooling.id)).items.map(item => [item.status, item.taskId, item.submissionId]), [['pending', null, null]]);
  assert.equal((await runs.get(admin, scheduled.id)).scheduledAt, scheduledAt);

  await repo.updateBrowser(close, { status: 'released', sessionId });
  await repo.completeJob(close, { ok: true });
  await ensureDue();
  await tick();
  const blocked = await runs.get(admin, run.id);
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(blocked.items.map(item => [item.status, item.taskId, item.failureCode]),
    [['blocked', taskId, code], ['skipped', null, null]]);
  assert.equal(blocked.items[0].submissionState, 'unknown');
  assert.deepEqual(await counts(), { jobs: 2, submissions: 1 });
  const { rows } = await pool.query(`SELECT status,slot,session_id FROM cloud_browser_runs WHERE task_id=$1`, [taskId]);
  assert.deepEqual(rows, [{ status: 'released', slot: null, session_id: sessionId }]);

  const { rows: storedAudit } = await pool.query(`SELECT detail FROM publishing_audit WHERE entity_id=$1 AND action='submission.unknown'`, [submission.id]);
  assert.deepEqual(storedAudit, [{ detail: { taskId, code } }]);
  const audit = await new OperationsStore(pool).listAudit(admin, { source: 'publishing' });
  assert.deepEqual(audit.items.find(item => item.entityId === submission.id && item.action === 'submission.unknown')?.detail, { taskId, code });
  assert.deepEqual(audit.items.find(item => item.entityId === run.id && item.action === 'plan_run.blocked')?.detail, { draftId: draft.id, taskId, code });
  const limits = audit.items.filter(item => item.action === 'account.medium_rate_limit');
  assert.deepEqual(limits.map(item => [item.entityId, item.detail.code]), [[account.id, code]]);

  const { submission: verification } = await publisher.startManagedVerification(admin, submission.id, 'cooldown-original-receipt');
  assert.ok(verification.verificationTaskId);
  const reader = await claim(verification.verificationTaskId, 'publication_verify');
  assert.deepEqual(reader.payload, { submissionId: submission.id });
  await repo.completeJob(reader, { ok: false }, { failed: true, taskStatus: 'unknown' });

  const { run: independentRun } = await runs.start(admin, independent.plan.id, independent.input, available);
  await tick();
  const other = await runs.get(admin, independentRun.id);
  assert.equal(other.waitReason, null);
  assert.equal(other.items[0].status, 'active');
  assert.ok(other.items[0].taskId);
  await repo.completeJob(await claim(other.items[0].taskId, 'publication_prepare'), { ok: false }, { failed: true, taskStatus: 'cancelled' });

  const makeAppointmentDue = async (elapsedSeconds: number) => (await pool.query<{ scheduled_at: Date }>(`UPDATE publishing_plan_runs
    SET scheduled_at=clock_timestamp()-make_interval(secs=>$2),next_check_at=clock_timestamp(),next_dispatch_at=clock_timestamp()
    WHERE id=$1 RETURNING scheduled_at`, [scheduled.id, elapsedSeconds])).rows[0].scheduled_at.toISOString();
  const appointmentDue = await makeAppointmentDue(1);
  await tick();
  const postponed = await runs.get(admin, scheduled.id);
  assert.equal(postponed.status, 'scheduled');
  assert.equal(postponed.scheduledAt, appointmentDue);
  assert.equal(postponed.waitReason, 'medium_cooldown');
  assert.equal(postponed.nextDispatchAt, cooling.nextDispatchAt);
  assert.deepEqual(postponed.items.map(item => [item.status, item.taskId]), [['pending', null]]);

  await makeAppointmentDue(PLAN_START_GRACE_MS / 1000);
  await tick();
  const expired = await runs.get(admin, scheduled.id);
  assert.equal(expired.status, 'expired');
  assert.deepEqual(expired.items.map(item => [item.status, item.taskId]), [['skipped', null]]);

  await pool.query(`UPDATE publishing_accounts SET medium_cooldown_until=clock_timestamp()-interval '1 second' WHERE id=$1`, [account.id]);
  const makeWaitingRunDue = () => pool.query(`UPDATE publishing_plan_runs SET next_check_at=clock_timestamp()-interval '1 second',
    next_dispatch_at=clock_timestamp()-interval '1 second' WHERE id=$1`, [cooling.id]);
  await makeWaitingRunDue();
  await tick();
  assert.deepEqual((await runs.get(admin, cooling.id)).items.map(item => [item.status, item.taskId]), [['pending', null]]);
  assert.deepEqual(await counts(), { jobs: 3, submissions: 1 });

  const reviewed = await publisher.acknowledgeJuejinUnknown(admin, submission.id, { confirmed: true, note: '已核对原投稿和已发布列表，保留待确认。' });
  assert.equal(reviewed.state, 'unknown');
  await makeWaitingRunDue();
  await tick();
  const ready = await runs.get(admin, cooling.id);
  const next = ready.items[0];
  assert.equal(ready.waitReason, null);
  assert.equal(next.status, 'active');
  assert.equal(next.draftId, upcoming.draft.id);
  assert.ok(next.taskId && next.taskId !== taskId);
  assert.equal(next.submissionId, null);
  const nextPreparation = await claim(next.taskId, 'publication_prepare');
  assert.equal((await publisher.readPreparationForWorker(nextPreparation, upcoming.draft.id)).draftId, upcoming.draft.id);
  assert.deepEqual(await counts(), { jobs: 4, submissions: 1 });
  assert.equal((await publisher.listSubmissions(admin, draft.id))[0].state, 'unknown');
  const { rows: originalJobs } = await pool.query(`SELECT id FROM cloud_jobs WHERE task_id=$1 AND kind='publication'`, [taskId]);
  assert.deepEqual(originalJobs, [{ id: job.id }]);
});

test('a stop committed after spending the permit fences the final write but leaves its uncertain receipt queryable', { skip }, async t => {
  const { runs, publisher, plan, drafts, input, ensureDue, claim, counts, tick, controlRun, repo } = await fixture(t);
  const { run } = await runs.start(admin, plan.id, input, available);
  await tick();
  const current = await runs.get(admin, run.id), first = current.items[0], worker = await claim(first.taskId!, 'publication');
  const observedAt = Date.now();
  await publisher.claimSubmission(worker, first.submissionId!, { attemptId: first.submissionId!, articleId: first.draftId, contentVersion: 1,
    authorId, tabId: 1, origin: 'browser_probe', observedAt, url: preps.csdn, title: drafts[0].content.title, body: drafts[0].content.body,
    fieldChecks: [{ field: 'tags', required: true, state: 'present' }], finalControl: { label: '发布文章', verifiedInContext: true, ref: 'verified-button' } },
  { baseline: { authorId, capturedAt: observedAt - 1, articleIds: [] } });
  await controlRun(current, 'stop');
  await assert.rejects(publisher.readForWorker(worker, first.submissionId!, { beforeWrite: true }), { code: 'task_cancelled' });
  assert.equal((await publisher.readForWorker(worker, first.submissionId!)).state, 'dispatching');
  await publisher.markUnknown(worker, first.submissionId!);
  await repo.completeJob(worker, { ok: false }, { taskStatus: 'unknown' });
  await ensureDue();
  await tick();
  const stopped = await runs.get(admin, run.id);
  assert.equal(stopped.status, 'stopped');
  assert.deepEqual(stopped.items.map(row => row.status), ['blocked','skipped']);
  assert.deepEqual(await counts(), { jobs: 1, submissions: 1 });
});

test('a confirmed startup failure with a provider ID ends the run safely without advancing the next item', { skip }, async t => {
  const { runs, publisher, plan, input, ensureDue, claim, counts, tick, repo } = await fixture(t);
  const { run } = await runs.start(admin, plan.id, input, available);
  await tick();
  const item = (await runs.get(admin, run.id)).items[0], worker = await claim(item.taskId!, 'publication');
  await repo.reserveBrowser(worker, 100, 120);
  await repo.updateBrowser(worker, { status: 'failed', sessionId: 'sess_plan_confirmed_start_failure' });
  await repo.completeJob(worker, { ok: false, code: 'cloud_browser_not_ready' }, { taskStatus: 'failed', failed: true });
  await publisher.revokeInactiveManagedGrants();
  await ensureDue();
  await tick();
  const blocked = await runs.get(admin, run.id);
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(blocked.items.map(row => [row.status,row.browserStatus]), [['blocked','failed'],['skipped',null]]);
  assert.equal(blocked.items[0].failureCode, 'cloud_browser_not_ready');
  assert.deepEqual(await counts(), { jobs: 1, submissions: 1 });
  assert.equal((await runs.start(admin, plan.id, { ...input, idempotencyKey: randomUUID() }, available)).created, true);
});

test('a scheduled batch holds its original time, reserves only its members, expires without opening a browser and replays by the original key', { skip }, async t => {
  const { pool, runs, publisher, account, plan, input, drafts, counts, tick, controlRun } = await fixture(t);
  const scheduledAt = new Date(Date.now() + 120_000).toISOString();
  const options = { ...input, scheduledAt, minIntervalMinutes: 9 };
  const { run } = await runs.start(admin, plan.id, options, available);
  assert.equal(run.status, 'scheduled');
  assert.equal(run.nextDispatchAt, scheduledAt);
  assert.equal(run.minIntervalMinutes, 9);
  assert.ok((await inspectDeploymentState(pool)).blockers.some(row => row.key === 'activePublishingPlanRuns'));
  await tick();
  assert.deepEqual(await counts(), { jobs: 0, submissions: 0 });
  await assert.rejects(publisher.startManagedSubmission(admin, drafts[0].id,
    { expectedRevision: 1, idempotencyKey: randomUUID(), tags: ['同稿'], publishAuthorized: true }), { code: 'publishing_plan_account_busy' });
  const unrelated = await publisher.createDraft(admin, { accountId: account.id, idempotencyKey: randomUUID(),
    content: { title: '预约前的另一稿', body: '与预约稿件无关的正文', bodyFormat: 'markdown' } });
  assert.equal((await publisher.startManagedSubmission(admin, unrelated.id,
    { expectedRevision: 1, idempotencyKey: randomUUID(), tags: ['其它稿'], publishAuthorized: true })).created, true);
  const paused = await controlRun(run, 'pause');
  assert.equal(paused.nextDispatchAt, scheduledAt);
  assert.equal((await controlRun(paused, 'resume')).status, 'scheduled');
  const current = await runs.get(admin, run.id);
  await controlRun(current, 'pause');
  await pool.query(`UPDATE publishing_plan_runs SET scheduled_at=clock_timestamp()-make_interval(secs=>$2),next_check_at=clock_timestamp()
    WHERE id=$1`, [run.id, PLAN_START_GRACE_MS / 1000]);
  await tick();
  const expired = await runs.get(admin, run.id);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.nextDispatchAt, null);
  assert.deepEqual(expired.items.map(item => [item.status,item.taskId]), [['skipped',null],['skipped',null]]);
  assert.equal((await runs.start(admin, plan.id, options, { browserConfigured: false, handoffConfigured: false })).run.id, run.id);
  await assert.rejects(runs.start(admin, plan.id, { ...options, minIntervalMinutes: 8 }, available), { code: 'idempotency_conflict' });
  assert.deepEqual(await counts(), { jobs: 1, submissions: 1 });
});

test('scheduling waits for an independent preparation on the same draft and permits another draft on the same account', { skip }, async t => {
  const { publisher, repo, runs, account, drafts: [first, second], claim, counts, tick } = await fixture(t, 'toutiao');
  const [same, disjoint] = await Promise.all([first, second].map(draft => publisher.createPlan(admin, {
    accountId: account.id, label: draft.content.title, draftIds: [draft.id], idempotencyKey: randomUUID(),
  })));
  const scheduledAt = new Date(Date.now() + 120_000).toISOString();
  const options = (plan: typeof same, draft: typeof first) => ({ expectedRevision: plan.revision, confirmed: true as const,
    items: [{ draftId: draft.id, expectedRevision: draft.revision }], idempotencyKey: randomUUID(), scheduledAt });
  const sameRequest = options(same, first);
  const { preparation } = await publisher.startPreparation(admin, first.id, { expectedRevision: first.revision, idempotencyKey: randomUUID() });
  const assertOccupied = () => assert.rejects(runs.start(admin, same.id, sameRequest, available), { code: 'publishing_plan_account_busy' });
  await assertOccupied();
  assert.deepEqual(await runs.list(admin, same.id), []);

  const { run } = await runs.start(admin, disjoint.id, options(disjoint, second), available);
  assert.equal(run.status, 'scheduled');
  assert.deepEqual(run.items.map(item => [item.draftId, item.taskId]), [[second.id, null]]);
  await tick();
  assert.deepEqual(await counts(), { jobs: 1, submissions: 0 });

  const opening = await claim(preparation.taskId, 'publication_prepare');
  const sessionId = 'sess_independent_scheduled_fixture';
  await repo.reserveBrowser(opening, 100, 120);
  await repo.updateBrowser(opening, { status: 'ready', sessionId, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  await repo.completeJob(opening, { ok: false }, { failed: true, taskStatus: 'cancelled' });
  const close = await claim(preparation.taskId, 'close');
  await repo.updateBrowser(close, { status: 'release_pending', sessionId });
  await assertOccupied();
  await repo.updateBrowser(close, { status: 'released', sessionId });
  await repo.completeJob(close, { ok: true });

  const retried = await runs.start(admin, same.id, sameRequest, available);
  assert.equal(retried.run.status, 'scheduled');
  assert.equal(retried.created, true);
  assert.deepEqual(await counts(), { jobs: 1, submissions: 0 });
});

test('a first CSDN task queued near the appointment cannot write after its grace period', { skip }, async t => {
  const { pool, runs, repo, publisher, plan, input, counts, claim, ensureDue, tick } = await fixture(t);
  const { run } = await runs.start(admin, plan.id, { ...input, scheduledAt: new Date(Date.now() + 120_000).toISOString() }, available);
  const moveTo = (secondsAgo: number) => pool.query(`UPDATE publishing_plan_runs
    SET scheduled_at=clock_timestamp()-make_interval(secs=>$2),next_check_at=clock_timestamp(),next_dispatch_at=clock_timestamp()
    WHERE id=$1`, [run.id, secondsAgo]);
  await moveTo(540);
  await Promise.all([tick(), tick()]);
  const active = await runs.get(admin, run.id);
  assert.equal(active.status, 'running');
  assert.deepEqual(await counts(), { jobs: 1, submissions: 1 });
  const item = active.items[0], job = await claim(item.taskId!, 'publication');
  assert.equal((await publisher.readForWorker(job, item.submissionId!)).state, 'authorized');
  await moveTo(600);
  await assert.rejects(publisher.readForWorker(job, item.submissionId!, { beforeWrite: true }), { code: 'publishing_plan_schedule_expired' });
  await repo.completeJob(job, { ok: false, code: 'publishing_plan_schedule_expired' }, { taskStatus: 'failed', failed: true });
  await publisher.revokeInactiveManagedGrants();
  await ensureDue();
  await tick();
  const settled = await runs.get(admin, run.id);
  assert.equal(settled.status, 'expired');
  assert.deepEqual(settled.items.map(i => i.status), ['skipped','skipped']);
  assert.equal((await repo.getTask(admin, item.taskId!))?.browser, undefined);
});

test('inter-draft delay starts at the observed original release and survives repeated pause/resume', { skip }, async t => {
  const { pool, runs, publisher, repo, plan, input, drafts, counts, claim, ensureDue, tick, controlRun } = await fixture(t);
  const { run } = await runs.start(admin, plan.id, {
    ...input, scheduledAt: new Date(Date.now() + 120_000).toISOString(), minIntervalMinutes: 18,
  }, available);
  await pool.query(`UPDATE publishing_plan_runs SET scheduled_at=clock_timestamp()-interval '9 minutes',
    next_dispatch_at=clock_timestamp(),next_check_at=clock_timestamp() WHERE id=$1`, [run.id]);
  await tick();
  const head = (await runs.get(admin, run.id)).items[0];
  const worker = await claim(head.taskId!, 'publication');
  const sessionId = 'sess_plan_delay_fixture', observedAt = Date.now();
  await repo.reserveBrowser(worker, 100, 120);
  await repo.updateBrowser(worker, { status: 'ready', sessionId, expiresAt: new Date(observedAt + 60_000).toISOString() });
  await publisher.claimSubmission(worker, head.submissionId!, { attemptId: head.submissionId!, articleId: head.draftId, contentVersion: 1,
    authorId, tabId: 1, origin: 'browser_probe', observedAt, url: preps.csdn, title: drafts[0].content.title, body: drafts[0].content.body,
    fieldChecks: [{ field: 'tags', required: true, state: 'present' }], finalControl: { label: '发布文章', verifiedInContext: true, ref: 'verified-button' } },
  { baseline: { authorId, capturedAt: observedAt - 1, articleIds: [] } });
  await pool.query("UPDATE publishing_plan_runs SET scheduled_at=clock_timestamp()-interval '10 minutes' WHERE id=$1", [run.id]);
  await assert.rejects(publisher.readForWorker(worker, head.submissionId!, { beforeWrite: true }), { code: 'publishing_plan_schedule_expired' });
  assert.equal((await publisher.readForWorker(worker, head.submissionId!)).state, 'dispatching');
  await publisher.recordObservation(worker, head.submissionId!, { attemptId: head.submissionId!, articleId: head.draftId, contentVersion: 1,
    authorId, origin: 'browser_probe', observedAt: Date.now(), url: 'https://mp.csdn.net/mp_blog/creation/success/1234567',
    title: drafts[0].content.title, text: '发布成功！正在审核中' });
  await repo.completeJob(worker, { ok: true }, { taskStatus: 'done' });
  const close = await claim(head.taskId!, 'close');
  await repo.updateBrowser(close, { status: 'released', sessionId });
  await repo.completeJob(close, { ok: true });
  await ensureDue();
  const { rows: [{ observed }] } = await pool.query<{ observed: Date }>('SELECT clock_timestamp() AS observed');
  await tick();
  const waiting = await runs.get(admin, run.id);
  assert.ok(Date.parse(waiting.nextDispatchAt!) >= observed.getTime() + 18 * 60_000);
  const paused = await controlRun(waiting, 'pause');
  const resumed = await controlRun(paused, 'resume');
  assert.equal(resumed.nextDispatchAt, waiting.nextDispatchAt);
  await ensureDue();
  await tick();
  assert.deepEqual(await counts(), { jobs: 1, submissions: 1 });
  await pool.query("UPDATE publishing_plan_runs SET next_dispatch_at=clock_timestamp()-interval '1 second' WHERE id=$1", [run.id]);
  await ensureDue();
  await tick();
  assert.deepEqual(await counts(), { jobs: 2, submissions: 2 });
});

test('a closed daily window rejects an outside appointment and waits past a missed dispatch without queuing drafts', { skip }, async t => {
  const { pool, runs, plan, input, counts, tick } = await fixture(t);
  const { rows: [{ now }] } = await pool.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  const timezone = timezoneAtHour(now, 12);
  const dailySchedule = { timezone, start: '22:00', end: '03:00', dailyCap: 2 };
  await assert.rejects(runs.start(admin, plan.id, { ...input, dailySchedule, scheduledAt: new Date(now.getTime() + 120_000).toISOString() }, available),
    { code: 'publishing_plan_appointment_outside_window' });
  const { run } = await runs.start(admin, plan.id, { ...input, dailySchedule }, available);
  assert.deepEqual(run.dailySchedule, dailySchedule);
  assert.equal(run.scheduledAt, null);

  // Only shift the scheduler cursor to model a process outage through the previous window.
  const { rows: [{ opens }] } = await pool.query<{ opens: Date }>(`UPDATE publishing_plan_runs SET
    next_check_at=((((clock_timestamp() AT TIME ZONE $2)::date-1)+time '22:00') AT TIME ZONE $2),
    next_dispatch_at=((((clock_timestamp() AT TIME ZONE $2)::date-1)+time '22:00') AT TIME ZONE $2)
    WHERE id=$1 RETURNING (((clock_timestamp() AT TIME ZONE $2)::date+time '22:00') AT TIME ZONE $2) AS opens`, [run.id, timezone]);
  await Promise.all([tick(), tick()]);
  const waiting = await runs.get(admin, run.id);
  assert.equal(waiting.waitReason, 'daily_window');
  assert.equal(waiting.nextDispatchAt, opens.toISOString());
  assert.deepEqual(waiting.items.map(item => [item.status, item.taskId]), [['pending',null],['pending',null]]);
  assert.deepEqual(await counts(), { jobs: 0, submissions: 0 });
  assert.equal((await pool.query('SELECT 1 FROM cloud_browser_runs')).rowCount, 0);
});

test('an explicit appointment expires before the next daily window opens', { skip }, async t => {
  const { pool, runs, plan, input, counts, tick } = await fixture(t);
  const { rows: [{ now, start, end }] } = await pool.query<{ now: Date; start: string; end: string }>(`SELECT
    clock_timestamp() AS now,to_char(clock_timestamp() AT TIME ZONE 'UTC' - interval '20 minutes','HH24:MI') AS start,
    to_char(clock_timestamp() AT TIME ZONE 'UTC' - interval '1 minute','HH24:MI') AS end`);
  const { run } = await runs.start(admin, plan.id, { ...input,
    scheduledAt: new Date(now.getTime() + 86_400_000 - 300_000).toISOString(),
    dailySchedule: { timezone: 'UTC', start, end, dailyCap: 2 },
  }, available);
  await pool.query(`UPDATE publishing_plan_runs SET scheduled_at=$2,next_dispatch_at=$2,next_check_at=$2 WHERE id=$1`,
    [run.id, new Date(now.getTime() - 300_000)]);
  await tick();
  const expired = await runs.get(admin, run.id);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.waitReason, null);
  assert.equal(expired.nextDispatchAt, null);
  assert.deepEqual(await counts(), { jobs: 0, submissions: 0 });
});

test('a job whose database enqueue timestamp crosses the window end rolls back before it becomes visible', { skip }, async t => {
  const { pool, publisher, repo, plan, drafts, input, counts } = await fixture(t);
  const { rows: [{ start, end, afterClose }] } = await pool.query<{ start: string; end: string; afterClose: Date }>(`SELECT
    to_char(clock_timestamp() AT TIME ZONE 'UTC' - interval '10 minutes','HH24:MI') AS start,
    to_char(clock_timestamp() AT TIME ZONE 'UTC' + interval '10 minutes','HH24:MI') AS end,
    clock_timestamp()+interval '20 minutes' AS "afterClose"`);
  const runs = new PublishingPlanRuns(pool, {
    assertManagedDraftAssets: publisher.assertManagedDraftAssets.bind(publisher),
    startPreparation: publisher.startPreparation.bind(publisher),
    async startManagedSubmission(...args) {
      const result = await publisher.startManagedSubmission(...args);
      await args[4]!.query('UPDATE cloud_jobs SET available_at=$2 WHERE task_id=$1', [result.submission.taskId, afterClose]);
      return result;
    },
  });
  const { run } = await runs.start(admin, plan.id, {
    ...input, dailySchedule: { timezone: 'UTC', start, end, dailyCap: 1 },
  }, available);
  await runs.maintain(available, async () => assert.fail('the rolled-back task is never started'));
  const waiting = await runs.get(admin, run.id);
  assert.equal(waiting.status, 'scheduled');
  assert.equal(waiting.waitReason, 'daily_window');
  assert.deepEqual(waiting.items.map(item => [item.status,item.taskId]), [['pending',null],['pending',null]]);
  assert.equal((await publisher.getDraft(admin, drafts[0].id)).state, 'draft');
  assert.deepEqual(await counts(), { jobs: 0, submissions: 0 });
  assert.equal(await repo.claimJob('fixture-late-launch-worker', 60, 2), null);
});

test('reapplying migrations preserves distinct paused daily runs before either takes the same account lane', { skip }, async t => {
  const { pool, runs, publisher, drafts, account, controlRun, counts } = await fixture(t);
  const { rows: [{ now }] } = await pool.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  const dailySchedule = { timezone: timezoneAtHour(now, 12), start: '22:00', end: '03:00', dailyCap: 1 };
  const paused = [];
  for (const draft of drafts) {
    const plan = await publisher.createPlan(admin, { accountId: account.id, label: draft.content.title,
      draftIds: [draft.id], idempotencyKey: randomUUID() });
    const { run } = await runs.start(admin, plan.id, { expectedRevision: plan.revision, confirmed: true, idempotencyKey: randomUUID(), dailySchedule,
      items: [{ draftId: draft.id, expectedRevision: draft.revision, tags: ['预约标签'] }] }, available);
    paused.push(await controlRun(run, 'pause'));
  }
  assert.deepEqual(paused.map(run => run.status), ['paused','paused']);
  await migrate(pool);
  await migrate(pool);
  assert.deepEqual(await Promise.all(paused.map(run => runs.get(admin, run.id))), paused);
  assert.deepEqual(await counts(), { jobs: 0, submissions: 0 });
  const unrelated = await publisher.createDraft(admin, { accountId: account.id, idempotencyKey: randomUUID(),
    content: { title: '无关单稿', body: '同一账号中的另一篇稿件。', bodyFormat: 'markdown' } });
  const native = await publisher.startManagedSubmission(admin, unrelated.id,
    { expectedRevision: unrelated.revision, idempotencyKey: randomUUID(), tags: ['其它稿'], publishAuthorized: true });
  assert.equal(native.created, true);
  assert.deepEqual(await counts(), { jobs: 1, submissions: 1 });
});

test('cross-midnight daily quota advances only after the original receipt and release and resets on the local calendar date', { skip }, async t => {
  const { pool, runs, publisher, repo, plan, input, drafts, counts, claim, ensureDue, tick, controlRun } = await fixture(t);
  const { rows: [{ now }] } = await pool.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  const timezone = timezoneAtHour(now, 22);
  const dailySchedule = { timezone, start: '22:00', end: '03:00', dailyCap: 1 };
  const { rows: [{ today, midnight }] } = await pool.query<{ today: string; midnight: Date }>(`SELECT
    (clock_timestamp() AT TIME ZONE $1)::date::text AS today,
    ((((clock_timestamp() AT TIME ZONE $1)::date+1)+time '00:00') AT TIME ZONE $1) AS midnight`, [timezone]);
  const { run } = await runs.start(admin, plan.id, { ...input, dailySchedule }, available);
  await Promise.all([tick(), tick()]);
  const first = (await runs.get(admin, run.id)).items[0];
  assert.equal(first.status, 'active');
  assert.deepEqual((await pool.query('SELECT launch_day::text AS day FROM publishing_plan_run_items WHERE id=$1', [first.id])).rows,
    [{ day: today }]);
  const worker = await claim(first.taskId!, 'publication'), sessionId = 'sess_plan_daily_quota_fixture';
  const observedAt = Date.now();
  await repo.reserveBrowser(worker, 100, 120);
  await repo.updateBrowser(worker, { status: 'ready', sessionId, expiresAt: new Date(observedAt + 60_000).toISOString() });
  const scope = { articleId: first.draftId, attemptId: first.submissionId!, contentVersion: first.draftRevision, authorId, origin: 'browser_probe' as const };
  await publisher.claimSubmission(worker, first.submissionId!, { ...scope, observedAt, url: preps.csdn, tabId: 1,
    title: drafts[0].content.title, body: drafts[0].content.body, fieldChecks: [{ field: 'tags', required: true, state: 'present' }],
    finalControl: { label: '发布文章', verifiedInContext: true, ref: 'verified-button' } },
  { baseline: { authorId, capturedAt: observedAt - 1, articleIds: [] } });
  await publisher.recordObservation(worker, first.submissionId!, { ...scope, observedAt: Date.now(), url: 'https://mp.csdn.net/mp_blog/creation/success/1234567',
    title: drafts[0].content.title, text: '发布成功！正在审核中' });
  await repo.completeJob(worker, { ok: true }, { taskStatus: 'done' });
  const close = await claim(first.taskId!, 'close');
  await repo.updateBrowser(close, { status: 'release_pending', sessionId });
  await ensureDue();
  await tick();
  const unreleased = await runs.get(admin, run.id);
  assert.deepEqual(unreleased.items.map(item => item.status), ['active','pending']);
  assert.equal(unreleased.waitReason, null);

  await repo.updateBrowser(close, { status: 'released', sessionId });
  await repo.completeJob(close, { ok: true });
  await ensureDue();
  await tick();
  const waiting = await runs.get(admin, run.id);
  assert.deepEqual(waiting.items.map(item => item.status), ['completed','pending']);
  assert.equal(waiting.waitReason, 'daily_cap');
  assert.equal(waiting.nextDispatchAt, midnight.toISOString());
  const paused = await controlRun(waiting, 'pause');
  const resumed = await controlRun(paused, 'resume');
  assert.equal(resumed.nextDispatchAt, waiting.nextDispatchAt);
  await ensureDue();
  await tick();
  assert.deepEqual(await counts(), { jobs: 1, submissions: 1 });

  // Shift the persisted first launch to the previous local day, with this run now due inside the next day.
  await pool.query('UPDATE publishing_plan_run_items SET launch_day=launch_day-1 WHERE id=$1', [first.id]);
  await pool.query(`UPDATE publishing_plan_runs SET next_dispatch_at=clock_timestamp()-interval '1 second',
    next_check_at=clock_timestamp()-interval '1 second' WHERE id=$1`, [run.id]);
  await Promise.all([tick(), tick()]);
  const advanced = await runs.get(admin, run.id);
  assert.equal(advanced.waitReason, null);
  assert.deepEqual(advanced.items.map(item => item.status), ['completed','active']);
  assert.deepEqual(await counts(), { jobs: 2, submissions: 2 });
  assert.deepEqual((await pool.query('SELECT launch_day::text AS day FROM publishing_plan_run_items WHERE id=$1', [advanced.items[1].id])).rows,
    [{ day: today }]);
});
