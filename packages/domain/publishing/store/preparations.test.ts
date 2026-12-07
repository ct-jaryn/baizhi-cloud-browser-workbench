import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { CapyBrowser } from '../../../browser/capybrowser.ts';
import { createHumanControl } from '../../../browser/human-control.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob, Principal } from '../../../contracts/index.ts';
import { BILIBILI_EDITOR_FRAME_URL, BILIBILI_EDITOR_URL, BILIBILI_LIST_FRAME_URL, BILIBILI_LIST_URL, BILIBILI_MAX_BODY_IMAGES,
  DAYU_EDITOR_URL, DAYU_LIST_URL, dayuCoverRefs, isBilibiliBodyImageFile, isBilibiliBodyImageSelection, isDayuCoverSelection,
  MEDIUM_MAX_BODY_IMAGES, isMediumImageFile, isMediumImageSelection,
  sameDayuCover } from '../../../contracts/publishing-settings.ts';
import type { DayuCover } from '../../../contracts/publishing-settings.ts';
import { migrate, Repository } from '../../../storage/index.ts';
import { TaskHandoffStore } from '../../task-execution/handoff.ts';
import { AssetRepository, DiskAssetObjects } from '../../assets/index.ts';
import { TOUTIAO_MANAGEMENT_LIST, TOUTIAO_PUBLISH_EDITOR } from '../drivers/toutiao-probe.ts';
import { executeToutiaoSubmission } from '../drivers/toutiao-workflow.ts';
import type { ToutiaoDispatchPort } from '../drivers/toutiao.ts';
import { JUEJIN_EDITOR_URL, juejinAuthorPostsUrl } from '../../../browser/index.ts';
import type { JuejinEditorProbe, JuejinPublishingPort } from '../../../browser/index.ts';
import { validatePublicationDraft } from '../submission.ts';
import { executeJuejinSubmission, verifyJuejinSubmission } from '../drivers/juejin-workflow.ts';
import { PublishingStore } from './store.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const operator: Principal = { orgId: 'toutiao-preparation-fixture', actorId: 'fixture-operator', role: 'admin' };
const otherActor: Principal = { ...operator, actorId: 'unrelated-admin' };
const foreign: Principal = { ...operator, orgId: 'unrelated-org' };
const author = '9999999999', profileId = 'fixture-toutiao-profile', sessionId = 'sess_original_toutiao_fixture';
const draft = { title: '头条号稿件准备夹具', body: '第一段原文\n\n第二段原文。', bodyFormat: 'plain' as const };
const juejinDraft = { title: '掘金原稿', body: '# 章节\r\n\r\n```ts\r\n  const a = 1;\r\n```', bodyFormat: 'markdown' as const };
const platformDraftId = '7012345678912345670';
const juejinTarget = 'fixture-juejin-editor';
const mediumDraftId = 'ace012345678', mediumTarget = 'fixture-medium-editor';
const baijiahaoTarget = 'fixture-baijiahao-editor';
const dayuTarget = 'fixture-dayu-editor';
const bilibiliTarget = 'fixture-bilibili-editor';
const prepInput = { expectedRevision: 1, idempotencyKey: 'fixture-preparation' };
const until = new Date(Date.now() + 10 * 60_000).toISOString();
const enterBefore = new Date(Date.now() + 5 * 60_000).toISOString();
const link = 'https://capybrowser.app.baizhi.cloud/human#fixture-preparation-secret';
const conflict = (error: unknown) => error instanceof AppError && error.status === 409;
const staticPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG9sAAAAASUVORK5CYII=', 'base64');

async function claim(repo: Repository, taskId: string, kind: ClaimedJob['kind'], worker = 'fixture-worker') {
  const job = await repo.claimJob(worker, 60, 2);
  assert.ok(job);
  assert.equal(job.taskId, taskId);
  assert.equal(job.kind, kind);
  return job;
}

async function fixture(t: TestContext, platformId: 'toutiao' | 'juejin' | 'medium' | 'baijiahao' | 'dayu' | 'bilibili' = 'toutiao') {
  const control = new Pool({ connectionString });
  const schema = `publishing_prep_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const baijiahaoUrl = 'https://baijiahao.baidu.com/builder/rc/edit?type=news';
  const isBaijiahao = platformId === 'baijiahao';
  const isDayu = platformId === 'dayu';
  const isBilibili = platformId === 'bilibili';
  const isMedium = platformId === 'medium';
  let assets: AssetRepository | undefined, coverRef: string | undefined;
  if (isBaijiahao || isDayu || isBilibili || isMedium) {
    const directory = await mkdtemp(join(tmpdir(), 'publishing-prep-cover-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    assets = new AssetRepository(pool, new DiskAssetObjects(directory));
    if (!isBilibili && !isMedium) {
      const library = await assets.createLibrary(operator, { name: '单图封面' });
      coverRef = (await assets.addItem(operator, library.id, { filename: 'isolated-cover.png', bytes: staticPng })).id;
    }
  }
  const store = new PublishingStore(pool, assets);
  const { task } = await repo.createTask(operator, { title: '确认账号', goal: '读取账号身份', mode: 'external',
    idempotencyKey: 'fixture-toutiao-identity', profileId });
  const isJuejin = platformId === 'juejin';
  await repo.enqueue(operator, task.id, { kind: 'tool', requestId: 'identity-proof', payload: { name: 'account_identity', args: { platformId } } });
  const identity = await claim(repo, task.id, 'tool');
  await repo.completeJob(identity, { ok: true, data: { platformId, name: '夹具账号', userId: author,
    url: isJuejin ? JUEJIN_EDITOR_URL : isMedium ? 'https://medium.com/new-story' : isBaijiahao ? baijiahaoUrl :
      isDayu ? DAYU_EDITOR_URL : isBilibili ? BILIBILI_EDITOR_URL : TOUTIAO_PUBLISH_EDITOR,
    tabId: 1, source: 'browser_tool', stable: true, identityGrade: 'stable_id', observedAt: Date.now() } }, { taskStatus: 'done' });
  const account = await store.bindAccount(operator, { identityJobId: identity.id });
  const content = isJuejin ? juejinDraft : isBaijiahao ? { ...draft, title: '百家号受控图文夹具', coverRef } :
    isDayu ? { ...draft, title: '大鱼号受控图文夹具', coverRef } : isBilibili ? { ...draft, title: 'B 站原专栏稿件' } : draft;
  const original = await store.createDraft(operator, { accountId: account.id, content, idempotencyKey: 'fixture-original-draft' });

  let human: 'none' | 'waiting' | 'completed' = 'none';
  let currentSessionId = sessionId;
  let handoffPosts = 0;
  const fixtureProvider = new CapyBrowser({ apiKey: 'fixture_only', fetchImpl: async (request, init) => {
    const path = new URL(String(request)).pathname;
    if (init?.method === 'GET') {
      assert.ok(path.endsWith('/' + currentSessionId));
      return Response.json({ code: 'ok', data: { session_id: currentSessionId, status: 'ready', expires_at: until,
        human_action_status: human, control_state: human === 'waiting' ? 'human_action_pending' : 'agent',
        human_action: human === 'waiting' ? { url: null, expires_at: enterBefore } : null } });
    }
    assert.ok(path.endsWith('/' + currentSessionId + '/handoff'));
    handoffPosts++;
    human = 'waiting';
    return Response.json({ code: 'ok', data: { session_id: currentSessionId, control_state: 'human_action_pending', human_action: { url: link, expires_at: enterBefore } } });
  } });
  const provider = createHumanControl(fixtureProvider);
  const handoffs = new TaskHandoffStore(pool, provider);

  async function park(taskId: string, expected = original, savedDraftId = isMedium ? mediumDraftId : platformDraftId, fixtureSessionId = sessionId) {
    currentSessionId = fixtureSessionId;
    const job = await claim(repo, taskId, 'publication_prepare');
    const command = await store.readPreparationForWorker(job, expected.id);
    assert.equal(command.draftId, expected.id);
    assert.equal(command.contentRevision, expected.revision);
    assert.equal(command.authorId, author);
    assert.deepEqual(command.content, expected.content);
    assert.equal(command.platformId, platformId);
    await assert.rejects(store.readPreparationForWorker({ ...job, fence: job.fence + 1 }, expected.id), { code: 'lease_lost' });
    await repo.reserveBrowser(job, 100, 120);
    await repo.updateBrowser(job, { status: 'ready', sessionId: fixtureSessionId, expiresAt: until });
    await store.parkPreparation(job, expected.id, isJuejin ? juejinTarget : isMedium ? mediumTarget :
      isBaijiahao ? baijiahaoTarget : isDayu ? dayuTarget : isBilibili ? bilibiliTarget : 'fixture-toutiao-editor',
      isJuejin || isMedium ? savedDraftId : undefined);
    return job;
  }

  async function humanReceipt(taskId: string) {
    human = 'none';
    const before = handoffPosts;
    const current = await handoffs.read(operator, taskId);
    assert.ok(current.available);
    assert.equal(current.handoff?.status, 'none');
    assert.notEqual(current.revision, null);
    const granted = await handoffs.mutate(operator, taskId, { action: 'begin', requestId: 'fixture-human-begin',
      expectedRevision: current.revision!, expectedStatus: 'none' });
    assert.equal(granted.operation.status, 'applied');
    assert.equal(granted.url, link);
    assert.equal(handoffPosts, before + 1);
    human = 'completed';
    assert.equal((await provider.read(currentSessionId)).status, 'completed');
    const proof = await store.preparationControl(operator, taskId);
    assert.ok(proof);
    assert.equal(proof.sessionId, currentSessionId);
    assert.ok(proof.handoffSeq);
    return proof;
  }

  const publish = (preparationTaskId: string) => ({
    expectedRevision: original.revision, idempotencyKey: 'fixture-adoption', publishAuthorized: true as const, preparationTaskId,
  });
  return { pool, repo, store, assets, original, park, humanReceipt, publish, baijiahaoUrl };
}

test('Baijiahao spends one authorized cover permit on the original same-origin editor and reviews the original list', { skip }, async t => {
  const { pool, repo, store, original, park, humanReceipt, publish, baijiahaoUrl } = await fixture(t, 'baijiahao');
  const invalid = await store.createDraft(operator, { accountId: original.accountId, idempotencyKey: 'missing-fixture-cover',
    content: { ...original.content, coverRef: randomUUID() } });
  await assert.rejects(store.startPreparation(operator, invalid.id, prepInput), { code: 'asset_not_found' });
  await assert.rejects(new PublishingStore(pool).startPreparation(operator, original.id, prepInput), { code: 'asset_storage_unavailable' });
  const { preparation } = await store.startPreparation(operator, original.id, prepInput);
  await park(preparation.taskId);
  const settings = publish(preparation.taskId);
  const proof = await humanReceipt(preparation.taskId);
  await assert.rejects(store.startManagedSubmission(operator, original.id, { ...settings, tags: [] }, proof), { code: 'publishing_settings_invalid' });
  const { submission } = await store.startManagedSubmission(operator, original.id, settings, proof);
  const job = await claim(repo, preparation.taskId, 'publication');
  assert.deepEqual(job.payload, { submissionId: submission.id });
  const observedAt = Date.now();
  const scope = { articleId: original.id, attemptId: submission.id, contentVersion: original.revision, authorId: author,
    origin: 'browser_probe' as const };
  const observation = { ...scope, observedAt, tabId: 1, url: baijiahaoUrl, contentFrameUrl: 'about:blank', contentFrameVerified: true,
    title: original.content.title, body: original.content.body, observedCoverRef: original.content.coverRef,
    baijiahao: { targetId: baijiahaoTarget, bodyRegistered: true as const },
    fieldChecks: [{ field: 'cover', required: true, state: 'present' as const }],
    finalControl: { label: '发布', ref: 'fixture-final', verifiedInContext: true } };
  const baseline = { authorId: author, capturedAt: observedAt - 1, articleIds: ['16240968999999'] };
  for (const changed of [{ observedCoverRef: randomUUID() }, { contentFrameVerified: false }, { contentFrameUrl: 'https://foreign.example' },
    { baijiahao: { ...observation.baijiahao, targetId: 'another-native-target' } }]) {
    await assert.rejects(store.claimSubmission(job, submission.id, { ...observation, ...changed }, { baseline }),
      { code: 'submission_preflight_failed' });
  }
  await store.claimSubmission(job, submission.id, observation, { baseline });
  const articleId = '16240968000001';
  const originalProof = { articleId, authorId: author, observedAt: Date.now(),
    url: `https://baijiahao.baidu.com/builder/rc/clue?from=news&article_id=${articleId}` };
  await assert.rejects(store.bindBaijiahaoDispatchArticle(job, submission.id, { ...originalProof, url: baijiahaoUrl }),
    { code: 'submission_evidence_unbound' });
  await assert.rejects(store.bindBaijiahaoDispatchArticle(job, submission.id, { ...originalProof, articleId: baseline.articleIds[0],
    url: originalProof.url.replace(articleId, baseline.articleIds[0]) }), { code: 'submission_evidence_unbound' });
  await store.bindBaijiahaoDispatchArticle(job, submission.id, originalProof);
  assert.equal((await store.readForWorker(job, submission.id)).expectedPlatformArticleId, articleId);
  const item = { articleId, authorId: author, title: original.content.title, status: '审核中', publishedAt: Date.now() };
  const list = 'https://baijiahao.baidu.com/builder/rc/content';
  const accepted = await store.recordObservation(job, submission.id, { ...scope, url: list, observedAt: Date.now(), listItems: [item] });
  assert.equal(accepted.state, 'submitted');
  assert.equal(accepted.receipt?.platformArticleId, articleId);
  await repo.completeJob(job, { ok: true }, { taskStatus: 'done' });
  const closer = await claim(repo, job.taskId, 'close');
  await repo.updateBrowser(closer, { status: 'released', sessionId });
  await repo.completeJob(closer, { ok: true });
  const review = await store.startManagedVerification(operator, submission.id, 'fixture-baijiahao-verify');
  const reviewer = await claim(repo, review.submission.verificationTaskId!, 'publication_verify');
  const verified = await store.recordObservation(reviewer, submission.id, {
    ...scope, url: list, observedAt: Date.now(), listItems: [{ ...item, publishedAt: undefined, status: '已发布' }],
  });
  assert.equal(verified.state, 'published');
  assert.equal(verified.receipt?.url, list);
});

test('Dayu freezes explicit source and binds a fresh work to the original one-time confirmation', { skip }, async t => {
  const { repo, store, assets, original, park, humanReceipt, publish } = await fixture(t, 'dayu');
  assert.ok(assets);
  const media = await assets.createLibrary(operator, { name: '大鱼号格式预检' });
  const gif = await assets.addItem(operator, media.id, {
    filename: 'not-a-static-cover.gif', bytes: Buffer.from('R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', 'base64'),
  });
  const unsupported = await store.createDraft(operator, {
    accountId: original.accountId, idempotencyKey: 'fixture-unsupported-dayu-cover', content: { ...original.content, coverRef: gif.id },
  });
  await assert.rejects(store.startPreparation(operator, unsupported.id, prepInput), { code: 'invalid_asset_selection' });
  const { preparation } = await store.startPreparation(operator, original.id, prepInput);
  await park(preparation.taskId);
  const control = await humanReceipt(preparation.taskId);
  const base = publish(preparation.taskId), informationSource = '个人观点' as const;
  await assert.rejects(store.startManagedSubmission(operator, original.id, base, control), { code: 'publishing_settings_invalid' });
  await assert.rejects(store.startManagedSubmission(operator, original.id, { ...base, informationSource, tags: [] }, control),
    { code: 'publishing_settings_invalid' });
  const { submission } = await store.startManagedSubmission(operator, original.id, { ...base, informationSource }, control);
  assert.equal((await store.startManagedSubmission(operator, original.id, { ...base, informationSource })).submission.id, submission.id);
  await assert.rejects(store.startManagedSubmission(operator, original.id, { ...base, informationSource: 'AI生成' }),
    { code: 'idempotency_conflict' });
  const job = await claim(repo, preparation.taskId, 'publication');
  assert.deepEqual(job.payload, { submissionId: submission.id, informationSource });
  const scope = { articleId: original.id, attemptId: submission.id, contentVersion: original.revision, authorId: author, origin: 'browser_probe' as const };
  const title = original.content.title;
  const baseline = { authorId: author, capturedAt: Date.now(), articleIds: ['854839000001'], dayu: { title, matchingTitle: false } };
  const observation = { ...scope, observedAt: Date.now(), tabId: 1, url: DAYU_EDITOR_URL, contentFrameUrl: 'about:blank',
    contentFrameVerified: true, title, body: original.content.body, observedCoverRef: original.content.coverRef,
    dayu: { targetId: dayuTarget, bodyRegistered: true as const, bodyCoverCount: 1 as const, previewOpen: true as const, informationSource },
    fieldChecks: [{ field: 'cover', required: true, state: 'present' as const }, { field: 'source', required: true, state: 'present' as const }],
    finalControl: { label: '确认发表', ref: 'fixture-dayu-final', verifiedInContext: true } };
  await assert.rejects(store.claimSubmission(job, submission.id, { ...observation,
    dayu: { ...observation.dayu, informationSource: 'AI生成' } }, { baseline }), { code: 'submission_preflight_failed' });
  await assert.rejects(store.claimSubmission(job, submission.id, { ...observation, url: DAYU_EDITOR_URL + '?draftId=123456' }, { baseline }),
    { code: 'submission_preflight_failed' });
  await assert.rejects(store.claimSubmission(job, submission.id, { ...observation,
    finalControl: { ...observation.finalControl, label: '发表' } }, { baseline }), { code: 'submission_preflight_failed' });
  const claimed = await store.claimSubmission(job, submission.id, observation, { baseline });
  await assert.rejects(store.claimSubmission(job, submission.id, observation, { baseline }), { code: 'submission_permit_spent' });
  const articleId = '854839000002', itemCreatedAt = Date.parse(claimed.dispatchedAt!);
  const proof = { url: DAYU_LIST_URL, articleId, authorId: author, title, body: original.content.body, editorTargetId: dayuTarget,
    coverRef: original.content.coverRef!, observedAt: Date.now(), itemCreatedAt };
  for (const changed of [{ editorTargetId: 'other-tab' }, { itemCreatedAt: itemCreatedAt - 1000 }, { url: DAYU_LIST_URL + '?page=2' },
    { articleId: baseline.articleIds[0] }, { body: '同一标题的另一篇正文' }, { coverRef: randomUUID() }]) {
    await assert.rejects(store.bindDayuDispatchArticle(job, submission.id, { ...proof, ...changed }), { code: 'submission_evidence_unbound' });
  }
  await store.bindDayuDispatchArticle(job, submission.id, proof);
  const accepted = await store.recordObservation(job, submission.id, { ...scope, url: DAYU_LIST_URL, observedAt: Date.now(),
    listItems: [{ authorId: author, articleId, title, status: '审核中', publishedAt: itemCreatedAt }] });
  assert.equal(accepted.state, 'submitted');
  assert.equal(accepted.receipt?.platformArticleId, articleId);
  await repo.completeJob(job, { ok: true }, { taskStatus: 'done' });
  const closer = await claim(repo, job.taskId, 'close');
  await repo.updateBrowser(closer, { status: 'released', sessionId });
  await repo.completeJob(closer, { ok: true });
  const review = await store.startManagedVerification(operator, submission.id, 'fixture-dayu-verify');
  const reviewer = await claim(repo, review.submission.verificationTaskId!, 'publication_verify');
  const verified = await store.recordObservation(reviewer, submission.id, {
    ...scope, url: DAYU_LIST_URL, observedAt: Date.now(), listItems: [{ authorId: author, articleId, title, status: '已发布' }],
  });
  assert.equal(verified.state, 'published');
  assert.equal(verified.receipt?.url, DAYU_LIST_URL);
});

test('Dayu freezes nine independent owned body images and scopes the native submission and receipt to their exact order', { skip }, async t => {
  const { repo, store, assets, original, park, humanReceipt, publish } = await fixture(t,'dayu');
  assert.ok(assets);
  const coverRef = original.content.coverRef!;
  const library = await assets.createLibrary(operator,{ name:'大鱼号正文素材' });
  const media: string[] = [];
  for (let index = 0; index < 9; index++) {
    const item = await assets.addItem(operator,library.id,{ filename:`body-${index+1}.png`, bytes:staticPng });
    media.push(item.id);
  }
  const gif = await assets.addItem(operator,library.id,{ filename:'body.gif',
    bytes:Buffer.from('R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=','base64') });
  const foreignLibrary = await assets.createLibrary(foreign,{ name:'外部工作区' });
  const foreignImage = await assets.addItem(foreign,foreignLibrary.id,{ filename:'other-workspace.png', bytes:staticPng });
  const create = (alias: string, imageRefs: string[]) => store.createDraft(operator, {
    accountId:original.accountId,idempotencyKey:`fixture-dayu-body-${alias}`,content:{ ...original.content,imageRefs },
  });
  for (const [alias,imageRefs,error] of [
    ['duplicate', [media[0],media[0].toUpperCase()],'publishing_driver_unsupported'],
    ['cover-copy', [...media.slice(0,8),coverRef.toUpperCase()],'publishing_driver_unsupported'],
    ['foreign', [foreignImage.id],'asset_not_found'],
    ['gif', [gif.id],'invalid_asset_selection'],
  ] as const) {
    const rejected = await create(alias,[...imageRefs]);
    await assert.rejects(store.startPreparation(operator,rejected.id,prepInput),{ code:error });
  }

  const withImages = await create('ordered',media);
  const { preparation } = await store.startPreparation(operator,withImages.id,prepInput);
  await park(preparation.taskId,withImages);
  const human = await humanReceipt(preparation.taskId);
  const informationSource = '个人观点' as const;
  const { submission } = await store.startManagedSubmission(operator,withImages.id,
    { ...publish(preparation.taskId),informationSource },human);
  const job = await claim(repo,preparation.taskId,'publication');
  assert.deepEqual((await store.readForWorker(job,submission.id)).content.imageRefs,media);
  const scope = { articleId:withImages.id,attemptId:submission.id,contentVersion:withImages.revision,authorId:author,origin:'browser_probe' as const };
  const title = withImages.content.title;
  const baseline = { authorId:author,capturedAt:Date.now(),articleIds:[],dayu:{title,matchingTitle:false} };
  const observation = { ...scope,observedAt:Date.now(),tabId:1,url:DAYU_EDITOR_URL,contentFrameUrl:'about:blank',
    contentFrameVerified:true,title,body:withImages.content.body,observedCoverRef:coverRef,observedImageRefs:media,
    dayu:{ targetId:dayuTarget,bodyRegistered:true as const,bodyCoverCount:1 as const,previewOpen:true as const,informationSource },
    fieldChecks:[{ field:'cover',required:true,state:'present' as const },{ field:'source',required:true,state:'present' as const }],
    finalControl:{ label:'确认发表',ref:'fixture-dayu-order',verifiedInContext:true } };
  for (const imageRefs of [undefined,media.slice(1),[...media].reverse(),[...media.slice(0,8),coverRef]]) {
    await assert.rejects(store.claimSubmission(job,submission.id,{ ...observation,observedImageRefs:imageRefs },{ baseline }),
      { code:'submission_preflight_failed' });
  }
  const claimed = await store.claimSubmission(job,submission.id,observation,{ baseline });
  const articleId = '854839000003', itemCreatedAt = Date.parse(claimed.dispatchedAt!);
  const proof = { url:DAYU_LIST_URL,articleId,authorId:author,title,body:withImages.content.body,editorTargetId:dayuTarget,
    coverRef,observedAt:Date.now(),itemCreatedAt };
  for (const bodyImageRefs of [undefined,[],[...media].reverse(),[...media.slice(0,8),coverRef]]) {
    await assert.rejects(store.bindDayuDispatchArticle(job,submission.id,{ ...proof,bodyImageRefs }),
      { code:'submission_evidence_unbound' });
  }
  await store.bindDayuDispatchArticle(job,submission.id,{ ...proof,bodyImageRefs:media });
  const accepted = await store.recordObservation(job,submission.id,{ ...scope,url:DAYU_LIST_URL,observedAt:Date.now(),
    listItems:[{ authorId:author,articleId,title,status:'审核中',publishedAt:itemCreatedAt }] });
  assert.equal(accepted.state,'submitted');
  assert.equal(accepted.receipt?.platformArticleId,articleId);
});

test('Dayu refuses to spend a permit after deleting one of the frozen independent body images', { skip }, async t => {
  const { repo,store,assets,original,park,humanReceipt,publish } = await fixture(t,'dayu');
  assert.ok(assets);
  const library = await assets.createLibrary(operator,{ name:'大鱼号撤回的素材' });
  const item = await assets.addItem(operator,library.id,{ filename:'reserved-body.png',bytes:staticPng });
  const draftWithImage = await store.createDraft(operator,{ accountId:original.accountId,idempotencyKey:'fixture-dayu-body-deleted',
    content:{ ...original.content,imageRefs:[item.id] } });
  const { preparation } = await store.startPreparation(operator,draftWithImage.id,prepInput);
  await park(preparation.taskId,draftWithImage);
  const control = await humanReceipt(preparation.taskId), informationSource = '无需标注' as const;
  const { submission } = await store.startManagedSubmission(operator,draftWithImage.id,{ ...publish(preparation.taskId),informationSource },control);
  const job = await claim(repo,preparation.taskId,'publication');
  await assets.deleteItem(operator,item.id);
  const title = draftWithImage.content.title;
  const baseline = { authorId:author,capturedAt:Date.now(),articleIds:[],dayu:{title,matchingTitle:false} };
  await assert.rejects(store.claimSubmission(job,submission.id,{
    articleId:draftWithImage.id,attemptId:submission.id,contentVersion:draftWithImage.revision,authorId:author,origin:'browser_probe',
    observedAt:Date.now(),tabId:1,url:DAYU_EDITOR_URL,contentFrameUrl:'about:blank',contentFrameVerified:true,
    title,body:draftWithImage.content.body,observedCoverRef:draftWithImage.content.coverRef,observedImageRefs:[item.id],
    dayu:{ targetId:dayuTarget,bodyRegistered:true,bodyCoverCount:0,previewOpen:true,informationSource },
    fieldChecks:[{ field:'cover',required:true,state:'present' },{ field:'source',required:true,state:'present' }],
    finalControl:{ label:'确认发表',ref:'fixture-dayu-revised-assets',verifiedInContext:true },
  },{ baseline }),{ code:'asset_not_found' });
  assert.equal((await store.readForWorker(job,submission.id)).state,'authorized');
});

test('Dayu cover slot identity distinguishes horizontal ordering, vertical and body assets', () => {
  const coverRef = randomUUID(), second = randomUUID(), third = randomUUID(), verticalRef = randomUUID();
  const dayuCover: DayuCover = { additionalHorizontalRefs: [second, third], verticalRef };
  assert.deepEqual(dayuCoverRefs(coverRef, dayuCover), [coverRef, second, third, verticalRef]);
  assert.equal(isDayuCoverSelection(coverRef, dayuCover, [randomUUID()]), true);
  assert.equal(isDayuCoverSelection(coverRef, {}, []), false);
  assert.equal(isDayuCoverSelection(coverRef, dayuCover, [verticalRef.toUpperCase()]), false);
  assert.equal(isDayuCoverSelection(coverRef, { verticalRef: coverRef.toUpperCase() }, []), false);
  assert.equal(isDayuCoverSelection(undefined, dayuCover, []), false);
  assert.equal(sameDayuCover(dayuCover, { additionalHorizontalRefs: [third, second], verticalRef }), false);
  const content = { ...draft, title: '大鱼号稿件', coverRef, dayuCover };
  assert.equal(validatePublicationDraft('dayu', content).ok, true);
  assert.equal(validatePublicationDraft('bilibili', content).ok, false);
});

test('Dayu freezes three horizontal covers and one portrait cover before allowing only one native submit', { skip }, async t => {
  const { repo, store, assets, original, park, humanReceipt, publish } = await fixture(t, 'dayu');
  assert.ok(assets);
  const coverRef = original.content.coverRef!;
  const library = await assets.createLibrary(operator, { name: '大鱼三横一竖夹具' });
  const ids: string[] = [];
  for (let index = 0; index < 12; index++) {
    ids.push((await assets.addItem(operator, library.id, { filename: `approved-asset-${index + 1}.png`, bytes: staticPng })).id);
  }
  const [second, third, verticalRef, ...imageRefs] = ids;
  const dayuCover: DayuCover = { additionalHorizontalRefs: [second, third], verticalRef };
  const content = { ...original.content, dayuCover, imageRefs };
  const selected = await store.createDraft(operator, { accountId: original.accountId,
    idempotencyKey: 'fixture-dayu-triple-and-portrait', content });
  const { preparation } = await store.startPreparation(operator, selected.id, prepInput);
  assert.deepEqual(await store.publicationPreparationAssets(operator, preparation.taskId), {
    platformId: 'dayu', contentRevision: selected.revision, coverRef, dayuCover, imageRefs,
  });
  await park(preparation.taskId, selected);
  const informationSource = '个人观点' as const;
  const { submission } = await store.startManagedSubmission(operator, selected.id,
    { ...publish(preparation.taskId), informationSource }, await humanReceipt(preparation.taskId));
  const job = await claim(repo, preparation.taskId, 'publication');
  assert.deepEqual((await store.readForWorker(job, submission.id)).content, content);

  const title = content.title;
  const bodyCoverRefs = [coverRef, third, verticalRef];
  const baseline = { authorId: author, capturedAt: Date.now(), articleIds: [], dayu: { title, matchingTitle: false } };
  const observation = {
    articleId: selected.id, attemptId: submission.id, contentVersion: selected.revision, authorId: author,
    origin: 'browser_probe' as const, observedAt: Date.now(), tabId: 1, url: DAYU_EDITOR_URL, contentFrameUrl: 'about:blank',
    contentFrameVerified: true, title, body: content.body, observedCoverRef: coverRef, observedDayuCover: dayuCover, observedImageRefs: imageRefs,
    dayu: { targetId: dayuTarget, bodyRegistered: true as const, previewOpen: true as const, informationSource,
      bodyCoverCount: bodyCoverRefs.length, bodyCoverRefs },
    fieldChecks: [{ field: 'cover', required: true, state: 'present' as const }, { field: 'source', required: true, state: 'present' as const }],
    finalControl: { label: '确认发表', ref: 'fixture-dayu-triple-publish', verifiedInContext: true },
  };
  for (const wrong of [
    { observedDayuCover: { additionalHorizontalRefs: [third, second] as const, verticalRef } },
    { observedDayuCover: { additionalHorizontalRefs: [second, third] as const } },
    { dayu: { ...observation.dayu, bodyCoverRefs: undefined } },
    { dayu: { ...observation.dayu, bodyCoverRefs: [coverRef, coverRef, verticalRef] } },
    { dayu: { ...observation.dayu, bodyCoverRefs: [coverRef, third, imageRefs[0]] } },
  ]) await assert.rejects(store.claimSubmission(job, submission.id, { ...observation, ...wrong }, { baseline }), { code: 'submission_preflight_failed' });
  const claimed = await store.claimSubmission(job, submission.id, observation, { baseline });
  await assert.rejects(store.claimSubmission(job, submission.id, observation, { baseline }), { code: 'submission_permit_spent' });

  const articleId = '849383126321';
  const proof = { url: DAYU_LIST_URL, articleId, authorId: author, title, body: content.body, coverRef, dayuCover,
    bodyImageRefs: imageRefs, bodyCoverRefs, editorTargetId: dayuTarget, observedAt: Date.now(), itemCreatedAt: Date.parse(claimed.dispatchedAt!) };
  await assert.rejects(store.bindDayuDispatchArticle(job, submission.id, { ...proof, dayuCover: undefined }), { code: 'submission_evidence_unbound' });
  await store.bindDayuDispatchArticle(job, submission.id, proof);
  assert.equal((await store.readForWorker(job, submission.id)).expectedPlatformArticleId, articleId);
});

test('Bilibili binds the original modal and exact Opus ID to one permit and verifies that ID only', { skip }, async t => {
  const { repo, store, original, park, humanReceipt, publish } = await fixture(t, 'bilibili');
  const { preparation } = await store.startPreparation(operator, original.id, prepInput);
  assert.deepEqual(await store.publicationPreparationAssets(operator, preparation.taskId), {
    platformId: 'bilibili', contentRevision: original.revision, imageRefs: [],
  });
  await park(preparation.taskId);
  const settings = publish(preparation.taskId), proof = await humanReceipt(preparation.taskId);
  await assert.rejects(store.startManagedSubmission(operator, original.id, { ...settings, tags: ['额外标签'] }, proof),
    { code: 'publishing_settings_invalid' });
  const { submission } = await store.startManagedSubmission(operator, original.id, settings, proof);
  const job = await claim(repo, preparation.taskId, 'publication');
  assert.deepEqual(job.payload, { submissionId: submission.id });
  const scope = { articleId: original.id, attemptId: submission.id, contentVersion: original.revision, authorId: author, origin: 'browser_probe' as const };
  const title = original.content.title;
  const baseline = { authorId: author, capturedAt: Date.now(), articleIds: [], bilibili: { editorTargetId: bilibiliTarget, acceptanceAbsent: true as const } };
  const observed = { ...scope, observedAt: Date.now(), url: BILIBILI_EDITOR_URL, tabId: 1, contentFrameUrl: BILIBILI_EDITOR_FRAME_URL,
    contentFrameVerified: true, title, body: original.content.body, fieldChecks: [],
    bilibili: { targetId: bilibiliTarget, settingsOpen: true as const, publicNow: true as const, customCover: false, acceptanceAbsent: true as const },
    finalControl: { label: '发布', ref: 'fixture-bilibili-final', verifiedInContext: true } };
  for (const changed of [{ contentFrameUrl: BILIBILI_EDITOR_FRAME_URL + '?other=1' }, { contentFrameVerified: false },
    { observedCoverRef: randomUUID() }, { bilibili: { ...observed.bilibili, customCover: true } },
    { finalControl: { ...observed.finalControl, label: '发布设置' } }]) {
    await assert.rejects(store.claimSubmission(job, submission.id, { ...observed, ...changed }, { baseline }), { code: 'submission_preflight_failed' });
  }
  await assert.rejects(store.claimSubmission(job, submission.id, observed, { baseline: { ...baseline, bilibili: undefined } }),
    { code: 'submission_preflight_failed' });
  await store.claimSubmission(job, submission.id, observed, { baseline });
  await assert.rejects(store.claimSubmission(job, submission.id, observed, { baseline }), { code: 'submission_permit_spent' });
  const articleId = '867530900001', articleUrl = 'https://www.bilibili.com/opus/' + articleId;
  const acceptance = { ...scope, observedAt: Date.now(), url: BILIBILI_EDITOR_URL, title,
    bilibili: { kind: 'acceptance' as const, articleId, receiptSource: 'native_create' as const, editorTargetId: bilibiliTarget } };
  const accepted = await store.recordObservation(job, submission.id, acceptance);
  assert.equal(accepted.state, 'submitted');
  assert.equal(accepted.receipt?.platformArticleId, articleId);
  assert.equal(accepted.receipt?.url, undefined);
  await repo.completeJob(job, { ok: true }, { taskStatus: 'done' });
  const closer = await claim(repo, job.taskId, 'close');
  await repo.updateBrowser(closer, { status: 'released', sessionId });
  await repo.completeJob(closer, { ok: true });
  const review = await store.startManagedVerification(operator, submission.id, 'fixture-bilibili-verify');
  const reviewer = await claim(repo, review.submission.verificationTaskId!, 'publication_verify');
  await assert.rejects(store.recordObservation(reviewer, submission.id, { ...acceptance, observedAt: Date.now() }),
    { code: 'submission_evidence_unbound' });
  const published = await store.recordObservation(reviewer, submission.id, { ...scope, observedAt: Date.now(), url: BILIBILI_LIST_URL,
    bilibili: { kind: 'list', contentFrameUrl: BILIBILI_LIST_FRAME_URL },
    listItems: [{ articleId, authorId: author, title, url: articleUrl, status: '已发布' }] });
  assert.equal(published.state, 'published');
  assert.equal(published.receipt?.url, articleUrl);
});

test('Bilibili draft media keeps cover and ordered body selection independent', () => {
  const coverRef = 'ab12', imageRefs = Array.from({ length: BILIBILI_MAX_BODY_IMAGES }, (_, index) => `body-${index}`);
  assert.equal(isBilibiliBodyImageSelection(coverRef, imageRefs), true);
  for (const invalid of [[...imageRefs, 'body-more'], ['first', 'FIRST'], ['AB12'], ['https://wrong.example/image']]) {
    assert.equal(isBilibiliBodyImageSelection(coverRef, invalid), false);
  }
  const required = { ...draft, imageRequirement: 'required' as const };
  assert.equal(validatePublicationDraft('bilibili', { ...required, imageRefs }).ok, true);
  assert.equal(validatePublicationDraft('bilibili', { ...required, coverRef }).ok, true);
  assert.equal(validatePublicationDraft('bilibili', required).ok, false);
  assert.equal(validatePublicationDraft('bilibili', { ...required, coverRef, imageRefs: ['AB12'] }).ok, false);
  assert.equal(validatePublicationDraft('bilibili', { ...draft, imageRequirement: 'absent', imageRefs }).ok, false);
  assert.equal(validatePublicationDraft('bilibili', { ...draft, imageRequirement: 'absent', coverRef }).ok, false);
  assert.equal(validatePublicationDraft('bilibili', { ...draft, imageRequirement: 'absent' }).ok, true);
  assert.equal(isBilibiliBodyImageFile('image/png', 8 * 1024 * 1024), true);
  assert.equal(isBilibiliBodyImageFile('image/jpeg', 1), true);
  assert.equal(isBilibiliBodyImageFile('image/gif', 1), false);
  assert.equal(isBilibiliBodyImageFile('image/jpeg', 8 * 1024 * 1024 + 1), false);
});

test('Bilibili authorizes nine separate body assets and a cover under one combined byte limit', async () => {
  const coverRef = randomUUID(), imageRefs = Array.from({ length: BILIBILI_MAX_BODY_IMAGES }, () => randomUUID());
  const selections: string[][] = [];
  const client = {} as PoolClient;
  const mib = 1024 * 1024;
  let sizeCover = 5 * mib;
  const store = new PublishingStore({} as Pool, {
    async assertBrowserSelection(receivedClient, principal, ids) {
      assert.equal(receivedClient, client);
      assert.equal(principal, operator);
      selections.push([...ids]);
      return ids.map(id => ({ mime: 'image/png', size: id === coverRef ? sizeCover : 3 * mib }));
    },
  });
  const content = { ...draft, coverRef, imageRefs };
  await store.assertManagedDraftAssets(client, operator, 'bilibili', content);
  assert.deepEqual(selections, [[coverRef], imageRefs]);
  sizeCover++;
  await assert.rejects(store.assertManagedDraftAssets(client, operator, 'bilibili', content), { code: 'asset_batch_too_large' });
});

test('Bilibili binds body-only media to the current preparation and requires its original order before spending authorization', { skip }, async t => {
  const { pool, repo, store, assets, original, park, humanReceipt, publish } = await fixture(t, 'bilibili');
  assert.ok(assets);
  const library = await assets.createLibrary(operator, { name: 'B 站正文配图夹具' });
  const first = await assets.addItem(operator, library.id, { filename: 'first.png', bytes: staticPng });
  const second = await assets.addItem(operator, library.id, { filename: 'second.png', bytes: staticPng });
  const gif = await assets.addItem(operator, library.id, { filename: 'animation.gif', bytes: Buffer.from('GIF89a') });
  const otherLibrary = await assets.createLibrary(foreign, { name: '其他工作区的图片' });
  const other = await assets.addItem(foreign, otherLibrary.id, { filename: 'foreign.png', bytes: staticPng });
  const imageRefs = [first.id, second.id];
  const content = { ...original.content, imageRequirement: 'required' as const, imageRefs };
  const create = (idempotencyKey: string, refs: string[]) => store.createDraft(operator, { accountId: original.accountId,
    idempotencyKey, content: { ...content, imageRefs: refs } });
  for (const item of [{ ref: gif.id, code: 'invalid_asset_selection' }, { ref: other.id, code: 'asset_not_found' }]) {
    const invalid = await create(`bilibili-invalid-body-${item.code}`, [item.ref]);
    await assert.rejects(store.startPreparation(operator, invalid.id, prepInput), { code: item.code });
  }
  const selected = await create('bilibili-body-only', imageRefs);
  await assert.rejects(new PublishingStore(pool).startPreparation(operator, selected.id, prepInput), { code: 'asset_storage_unavailable' });
  const { preparation } = await store.startPreparation(operator, selected.id, prepInput);
  assert.deepEqual(await store.publicationPreparationAssets(operator, preparation.taskId), {
    platformId: 'bilibili', contentRevision: selected.revision, imageRefs,
  });
  assert.equal(await store.publicationPreparationAssets(foreign, preparation.taskId), undefined);
  await park(preparation.taskId, selected);
  const { submission } = await store.startManagedSubmission(operator, selected.id, publish(preparation.taskId),
    await humanReceipt(preparation.taskId));
  const job = await claim(repo, preparation.taskId, 'publication');
  assert.deepEqual((await store.readForWorker(job, submission.id)).content, content);
  const baseline = { authorId: author, capturedAt: Date.now(), articleIds: [], bilibili: { editorTargetId: bilibiliTarget, acceptanceAbsent: true as const } };
  const observation = {
    articleId: selected.id, attemptId: submission.id, contentVersion: selected.revision, authorId: author, origin: 'browser_probe' as const,
    observedAt: Date.now(), url: BILIBILI_EDITOR_URL, tabId: 1, contentFrameUrl: BILIBILI_EDITOR_FRAME_URL,
    contentFrameVerified: true, title: content.title, body: content.body, fieldChecks: [], observedImageRefs: imageRefs,
    bilibili: { targetId: bilibiliTarget, settingsOpen: true as const, publicNow: true as const, customCover: false, acceptanceAbsent: true as const },
    finalControl: { label: '发布', ref: 'bilibili-body-only-publish', verifiedInContext: true },
  };
  for (const unproved of [undefined, [first.id], [second.id, first.id], [first.id, other.id]]) {
    await assert.rejects(store.claimSubmission(job, submission.id, { ...observation, observedImageRefs: unproved }, { baseline }),
      { code: 'submission_preflight_failed' });
  }
  await store.claimSubmission(job, submission.id, observation, { baseline });
  await assert.rejects(store.claimSubmission(job, submission.id, observation, { baseline }), { code: 'submission_permit_spent' });
});

test('Medium adopts the original browser and topics, preserves an unknown send and verifies only the listed original story', { skip }, async t => {
  const { repo, store, original, park, humanReceipt, publish } = await fixture(t, 'medium');
  const { preparation } = await store.startPreparation(operator, original.id, prepInput);
  await park(preparation.taskId);
  const settings = { ...publish(preparation.taskId), tags: ['Open Source', 'Authentication'] };
  const proof = await humanReceipt(preparation.taskId);
  await assert.rejects(store.startManagedSubmission(operator, original.id, { ...settings, tags: ['Ｍedium', 'medium'] }, proof),
    { code: 'publishing_settings_invalid' });
  await assert.rejects(store.startManagedSubmission(operator, original.id, settings), { code: 'publishing_preparation_unavailable' });
  const { submission } = await store.startManagedSubmission(operator, original.id, settings, proof);
  assert.equal(submission.taskId, preparation.taskId);
  const job = await claim(repo, preparation.taskId, 'publication');
  assert.deepEqual(job.payload, { submissionId: submission.id, tags: settings.tags });
  const observedAt = Date.now();
  const scope = { articleId: original.id, attemptId: submission.id, contentVersion: original.revision, authorId: author,
    origin: 'browser_probe' as const };
  const medium = { draftId: mediumDraftId, targetId: mediumTarget, topics: ['authentication', 'Open Source'], publication: null, paywalled: false as const };
  const observation = { ...scope, tabId: 1, observedAt, url: `https://medium.com/p/${mediumDraftId}/edit`,
    title: original.content.title, body: original.content.body, medium, fieldChecks: [],
    finalControl: { label: 'Publish', ref: 'original-panel-publish', verifiedInContext: true } };
  const baseline = { authorId: author, capturedAt: observedAt - 1, articleIds: ['111112222233'] };
  const claimOptions = { platformArticleId: mediumDraftId, baseline };
  await assert.rejects(store.claimSubmission(job, submission.id, { ...observation, medium: { ...medium, topics: ['Changed topic'] } }, claimOptions),
    { code: 'submission_preflight_failed' });
  await assert.rejects(store.claimSubmission(job, submission.id, observation, { ...claimOptions, platformArticleId: '111112222244' }),
    { code: 'submission_preflight_failed' });
  await store.claimSubmission(job, submission.id, observation, claimOptions);
  const note = { confirmed: true as const, note: '已核对原稿和 Medium 作品列表，保留待确认。' };
  const unknown = await store.markUnknown(job, submission.id);
  assert.equal(unknown.recovery?.expectedPlatformArticleId, mediumDraftId);
  await assert.rejects(store.acknowledgeJuejinUnknown(operator, submission.id, note), { code: 'publishing_review_unavailable' });
  await repo.completeJob(job, { ok: false }, { taskStatus: 'unknown' });
  const closer = await claim(repo, job.taskId, 'close');
  await repo.updateBrowser(closer, { status: 'released', sessionId });
  await repo.completeJob(closer, { ok: true });
  assert.equal((await store.acknowledgeJuejinUnknown(operator, submission.id, note)).state, 'unknown');
  const { submission: review } = await store.startManagedVerification(operator, submission.id, 'fixture-medium-verify');
  const verifier = await claim(repo, review.verificationTaskId!, 'publication_verify');
  assert.equal((await store.readForWorker(verifier, submission.id)).platformDraftId, mediumDraftId);
  const proofScope = { ...scope, observedAt: Date.now(), title: original.content.title };
  await assert.rejects(store.recordObservation(verifier, submission.id, { ...proofScope, url: `https://medium.com/p/${mediumDraftId}/submission`,
    medium: { kind: 'acceptance', articleId: mediumDraftId }, text: 'Your story has been published and sent!' }),
    { code: 'submission_evidence_unbound' });
  const url = `https://medium.com/@${author}/one-public-story-${mediumDraftId}`;
  assert.equal((await store.recordObservation(verifier, submission.id,
    { ...proofScope, url, medium: { kind: 'article', articleId: mediumDraftId } })).state, 'unknown');
  const settled = await store.recordObservation(verifier, submission.id, { ...proofScope, observedAt: Date.now(),
    url: 'https://medium.com/me/stories/public', medium: { kind: 'published_list', articleId: mediumDraftId },
    listItems: [{ articleId: mediumDraftId, url, authorId: author, title: original.content.title, status: 'published' }] });
  assert.equal(settled.state, 'published');
  assert.equal(settled.receipt?.url, url);
});

test('Medium freezes ordered workspace images across draft, preparation, return and the trusted submission claim', { skip }, async t => {
  const { pool, repo, store, assets, original, park, humanReceipt } = await fixture(t, 'medium');
  assert.ok(assets);
  const library = await assets.createLibrary(operator, { name: 'Medium 正文配图' });
  const foreignLibrary = await assets.createLibrary(foreign, { name: '其他工作区 Medium 配图' });
  const first = await assets.addItem(operator, library.id, { filename: 'first.png', bytes: staticPng });
  const second = await assets.addItem(operator, library.id, { filename: 'second.jpg', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
  const animated = await assets.addItem(operator, library.id, { filename: 'animated.gif',
    bytes: Buffer.from('R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', 'base64') });
  const foreignImage = await assets.addItem(foreign, foreignLibrary.id, { filename: 'foreign.png', bytes: staticPng });
  assert.equal(isMediumImageSelection(Array.from({ length: MEDIUM_MAX_BODY_IMAGES }, () => randomUUID())), true);
  assert.equal(isMediumImageSelection(Array.from({ length: MEDIUM_MAX_BODY_IMAGES + 1 }, () => randomUUID())), false);
  assert.equal(isMediumImageSelection([first.id, first.id.toUpperCase()]), false);
  assert.equal(isMediumImageFile('image/png', 8 * 1024 * 1024), true);
  assert.equal(isMediumImageFile('image/jpeg', 1), true);
  assert.equal(isMediumImageFile('image/gif', 1), false);
  assert.equal(isMediumImageFile('image/png', 8 * 1024 * 1024 + 1), false);

  const selectedRefs = [first.id, second.id];
  const imageContent = { ...original.content, imageRefs: selectedRefs, imageRequirement: 'required' as const };
  await assert.rejects(new PublishingStore(pool).createDraft(operator, { accountId: original.accountId,
    idempotencyKey: 'medium-images-no-storage', content: imageContent }), { code: 'asset_storage_unavailable' });
  const selected = await store.createDraft(operator, { accountId: original.accountId, idempotencyKey: 'medium-images-create', content: imageContent });
  assert.deepEqual(selected.content.imageRefs, selectedRefs);
  assert.equal((await store.createDraft(operator, { accountId: original.accountId,
    idempotencyKey: 'medium-images-create', content: imageContent })).id, selected.id);
  await assert.rejects(store.createDraft(operator, { accountId: original.accountId, idempotencyKey: 'medium-images-foreign',
    content: { ...imageContent, imageRefs: [foreignImage.id] } }), { code: 'asset_not_found' });
  await assert.rejects(store.createDraft(operator, { accountId: original.accountId, idempotencyKey: 'medium-images-gif',
    content: { ...imageContent, imageRefs: [animated.id] } }), { code: 'invalid_asset_selection' });
  await assert.rejects(store.createDraft(operator, { accountId: original.accountId, idempotencyKey: 'medium-images-duplicate',
    content: { ...imageContent, imageRefs: [first.id, first.id.toUpperCase()] } }), { code: 'invalid_asset_selection' });
  await assert.rejects(store.createDraft(operator, { accountId: original.accountId, idempotencyKey: 'medium-images-cover',
    content: { ...imageContent, coverRef: first.id } }), { code: 'invalid_asset_selection' });

  const reorderedRefs = [second.id, first.id];
  await assert.rejects(store.updateDraft(operator, selected.id, selected.revision,
    { content: { ...imageContent, imageRefs: [foreignImage.id] } }), { code: 'asset_not_found' });
  assert.equal((await store.getDraft(operator, selected.id)).revision, selected.revision);
  const updated = await store.updateDraft(operator, selected.id, selected.revision,
    { content: { ...imageContent, imageRefs: reorderedRefs } });
  assert.deepEqual(updated.content.imageRefs, reorderedRefs);

  const client = await pool.connect();
  try {
    const maxFile = new PublishingStore(pool, { assertBrowserSelection: async (_client, _principal, refs) =>
      refs.map(() => ({ mime: 'image/png' as const, size: 8 * 1024 * 1024 })) });
    await maxFile.assertManagedDraftAssets(client, operator, 'medium', { ...imageContent, imageRefs: [first.id] });
    const oversized = new PublishingStore(pool, { assertBrowserSelection: async (_client, _principal, refs) =>
      refs.map(() => ({ mime: 'image/png' as const, size: 8 * 1024 * 1024 + 1 })) });
    await assert.rejects(oversized.assertManagedDraftAssets(client, operator, 'medium', { ...imageContent, imageRefs: [first.id] }),
      { code: 'invalid_asset_selection' });
    const overBatch = new PublishingStore(pool, { assertBrowserSelection: async (_client, _principal, refs) =>
      refs.map(() => ({ mime: 'image/jpeg' as const, size: 8 * 1024 * 1024 })) });
    await assert.rejects(overBatch.assertManagedDraftAssets(client, operator, 'medium', {
      ...imageContent, imageRefs: Array.from({ length: 5 }, () => randomUUID()),
    }), { code: 'asset_batch_too_large' });
  } finally { client.release(); }

  const { preparation } = await store.startPreparation(operator, updated.id,
    { ...prepInput, expectedRevision: updated.revision, idempotencyKey: 'medium-images-prepare' });
  assert.deepEqual(await store.publicationPreparationAssets(operator, preparation.taskId), {
    platformId: 'medium', contentRevision: updated.revision, imageRefs: reorderedRefs,
  });
  assert.equal(await store.publicationPreparationAssets(foreign, preparation.taskId), undefined);
  await park(preparation.taskId, updated);
  const proof = await humanReceipt(preparation.taskId);
  const settings = { expectedRevision: updated.revision, idempotencyKey: 'medium-images-authorize', publishAuthorized: true as const,
    preparationTaskId: preparation.taskId, tags: ['Open Source', 'Authentication'] };
  const { submission } = await store.startManagedSubmission(operator, updated.id, settings, proof);
  const job = await claim(repo, preparation.taskId, 'publication');
  assert.deepEqual((await store.readForWorker(job, submission.id)).content.imageRefs, reorderedRefs);

  const observedAt = Date.now();
  const scope = { articleId: updated.id, attemptId: submission.id, contentVersion: updated.revision, authorId: author,
    origin: 'browser_probe' as const };
  const medium = { draftId: mediumDraftId, targetId: mediumTarget, topics: ['authentication', 'Open Source'], publication: null, paywalled: false as const };
  const observation = { ...scope, tabId: 1, observedAt, url: `https://medium.com/p/${mediumDraftId}/edit`,
    title: updated.content.title, body: updated.content.body, observedImageRefs: reorderedRefs, medium, fieldChecks: [],
    finalControl: { label: 'Publish', ref: 'original-panel-publish-with-images', verifiedInContext: true } };
  const baseline = { authorId: author, capturedAt: observedAt - 1, articleIds: ['111112222233'] };
  for (const refs of [undefined, [...reorderedRefs].reverse(), [reorderedRefs[0]], [reorderedRefs[0], randomUUID()]] as const) {
    await assert.rejects(store.claimSubmission(job, submission.id, { ...observation, observedImageRefs: refs },
      { platformArticleId: mediumDraftId, baseline }), { code: 'submission_preflight_failed' });
  }
  await store.claimSubmission(job, submission.id, observation, { platformArticleId: mediumDraftId, baseline });
  await assert.rejects(store.claimSubmission(job, submission.id, observation, { platformArticleId: mediumDraftId, baseline }),
    { code: 'submission_permit_spent' });
});

test('Medium claim rechecks that every frozen source image still exists before spending authorization', { skip }, async t => {
  const { repo, store, assets, original, park, humanReceipt } = await fixture(t, 'medium');
  assert.ok(assets);
  const library = await assets.createLibrary(operator, { name: 'Medium 配图收尾检查' });
  const image = await assets.addItem(operator, library.id, { filename: 'authorized.png', bytes: staticPng });
  const selected = await store.updateDraft(operator, original.id, original.revision,
    { content: { ...original.content, imageRefs: [image.id], imageRequirement: 'required' } });
  const { preparation } = await store.startPreparation(operator, selected.id,
    { ...prepInput, expectedRevision: selected.revision, idempotencyKey: 'medium-image-missing-claim-prepare' });
  await park(preparation.taskId, selected);
  const proof = await humanReceipt(preparation.taskId);
  const { submission } = await store.startManagedSubmission(operator, selected.id, {
    expectedRevision: selected.revision, idempotencyKey: 'medium-image-missing-claim-submit', publishAuthorized: true,
    preparationTaskId: preparation.taskId, tags: ['Authentication'],
  }, proof);
  const job = await claim(repo, preparation.taskId, 'publication');
  const observedAt = Date.now();
  await assets.deleteItem(operator, image.id);
  await assert.rejects(store.claimSubmission(job, submission.id, {
    articleId: selected.id, attemptId: submission.id, contentVersion: selected.revision, authorId: author,
    origin: 'browser_probe', observedAt, tabId: 1, url: `https://medium.com/p/${mediumDraftId}/edit`,
    title: selected.content.title, body: selected.content.body, observedImageRefs: [image.id],
    medium: { draftId: mediumDraftId, targetId: mediumTarget, topics: ['Authentication'], publication: null, paywalled: false },
    fieldChecks: [], finalControl: { label: 'Publish', ref: 'medium-image-publish-after-delete', verifiedInContext: true },
  }, { platformArticleId: mediumDraftId, baseline: { authorId: author, capturedAt: observedAt - 1, articleIds: ['111112222233'] } }),
  { code: 'asset_not_found' });
  assert.equal((await store.getSubmission(operator, submission.id)).state, 'authorized');
  assert.equal((await store.getSubmission(operator, submission.id)).dispatchedAt, null);
});

test('Juejin spends one permit on the saved original editor, category and tags and verifies only its bound post', { skip }, async t => {
  const { pool, repo, store, original, park, humanReceipt, publish } = await fixture(t, 'juejin');
  const { preparation } = await store.startPreparation(operator, original.id, prepInput);
  await park(preparation.taskId);
  const proof = await humanReceipt(preparation.taskId);
  const settings = { ...publish(preparation.taskId), category: '后端' as const, tags: ['Node.js', 'TypeScript'] };
  await assert.rejects(store.startManagedSubmission(operator, original.id, { ...settings, category: undefined }, proof), { code: 'publishing_settings_invalid' });
  await assert.rejects(store.startManagedSubmission(operator, original.id, { ...settings, tags: ['a','b','c','d'] }, proof), { code: 'publishing_settings_invalid' });
  const request = await store.startManagedSubmission(operator, original.id, settings, proof);
  assert.equal((await store.startManagedSubmission(operator, original.id, settings)).submission.id, request.submission.id);
  await assert.rejects(store.startManagedSubmission(operator, original.id, { ...settings, category: '前端' }), { code: 'idempotency_conflict' });
  await assert.rejects(store.startManagedSubmission(operator, original.id, { ...settings, tags: [] }), { code: 'idempotency_conflict' });
  const job = await claim(repo, preparation.taskId, 'publication');
  assert.equal((await store.readForWorker(job, request.submission.id)).platformDraftId, platformDraftId);
  assert.deepEqual(job.payload, { submissionId: request.submission.id, category: settings.category, tags: settings.tags });

  const editor = `https://juejin.cn/editor/drafts/${platformDraftId}`;
  const articleId = '7012345678912345671', existing = '7012345678912345672';
  const list = juejinAuthorPostsUrl(author);
  let observed: JuejinEditorProbe = { kind: 'editor', url: editor, draftId: platformDraftId, authorId: author, observedAt: Date.now(),
    title: juejinDraft.title, body: juejinDraft.body.replaceAll('\r\n','\n'), blocking: false, hasMedia: false, panelReady: true,
    categoryOptions: ['后端','前端'], selectedCategory: '前端', selectedTags: settings.tags,
    fieldChecks: [{ field: 'category', required: true, state: 'present' }], finalConfirmationPresent: true };
  let clicks = 0;
  const port: JuejinPublishingPort = {
    async prepareDraft() { throw new Error('existing editor only'); },
    async inspect(tabId) {
      const observedAt = Date.now();
      if (tabId === 2) return { probe: { kind: 'list', url: list, authorId: author, observedAt, ready: true, complete: false,
        items: [{ articleId: existing, url: `https://juejin.cn/post/${existing}`, authorId: author, status: '已发布',
          title: juejinDraft.title, titleComplete: true }] } };
      if (!clicks) return { probe: { ...observed, observedAt }, finalRef: 'fixture-final' };
      return { probe: { kind: 'receipt', url: editor + '/published', draftId: platformDraftId, authorId: author, observedAt,
        title: '发布成功', text: '发布成功', articleId, accepted: true } };
    },
    async dispatch(_tabId, _ref, matches) {
      assert.equal((await store.readForWorker(job, request.submission.id)).state, 'dispatching');
      if (!matches(observed)) return 'not_dispatched';
      clicks++;
      return 'unknown';
    },
    async inspectArticle() { return null; },
  };
  const input = { submissionId: request.submission.id, editorTabId: 1, editorTargetId: juejinTarget, listTabId: 2,
    category: settings.category, tags: settings.tags, beforeDispatch: async () => {}, inspectArticle: async () => null };
  await assert.rejects(executeJuejinSubmission(store, port, job, input), { code: 'submission_preflight_failed' });
  observed = { ...observed, selectedCategory: '后端', selectedTags: ['Node.js'] };
  await assert.rejects(executeJuejinSubmission(store, port, job, input), { code: 'submission_preflight_failed' });
  observed = { ...observed, selectedTags: [...settings.tags].reverse() };
  observed = { ...observed, selectedTags: ['changed-after-authorization'] };
  await assert.rejects(executeJuejinSubmission(store, port, job, { ...input, tags: observed.selectedTags! }),
    { code: 'submission_preflight_failed' });
  observed = { ...observed, selectedTags: [...settings.tags].reverse() };
  assert.equal(clicks, 0);
  const outcome = await executeJuejinSubmission(store, port, job, input);
  assert.equal(clicks, 1);
  assert.equal(outcome.state, 'submitted');
  assert.equal(outcome.receipt?.platformArticleId, articleId);
  await assert.rejects(executeJuejinSubmission(store, port, { ...job, recovered: true }, input), { code: 'submission_permit_unavailable' });
  assert.equal(clicks, 1);

  await repo.completeJob(job, { ok: true, status: 'submitted' }, { taskStatus: 'done' });
  const closer = await claim(repo, job.taskId, 'close');
  await repo.updateBrowser(closer, { status: 'released', sessionId });
  await repo.completeJob(closer, { ok: true });
  const verify = await store.startManagedVerification(operator, request.submission.id, 'verify-original-juejin');
  const read = await claim(repo, verify.submission.verificationTaskId!, 'publication_verify');
  const wrongAuthor = await verifyJuejinSubmission(store, read, request.submission.id, {
    inspectArticle: async id => ({ url: `https://juejin.cn/post/${id}`, authorId: '13', observedAt: Date.now(), title: juejinDraft.title, articleId: id }),
  });
  assert.equal(wrongAuthor.state, 'submitted');
  const verified = await verifyJuejinSubmission(store, read, request.submission.id, {
    inspectArticle: async id => ({ url: `https://juejin.cn/post/${id}`, authorId: author, observedAt: Date.now(), title: juejinDraft.title, articleId: id }),
  });
  assert.equal(verified.state, 'published');
  assert.equal(verified.receipt?.url, `https://juejin.cn/post/${articleId}`);
  const { rows: [jobs] } = await pool.query("SELECT count(*)::int AS count FROM cloud_jobs WHERE kind='publication'");
  assert.equal(jobs.count, 1);
  assert.equal(clicks, 1);
});

test('Juejin manual review frees the account only after original release and never clears the spent draft or fingerprint', { skip }, async t => {
  const { pool, repo, store, original, park, humanReceipt, publish } = await fixture(t, 'juejin');
  const { preparation } = await store.startPreparation(operator, original.id, prepInput);
  await park(preparation.taskId);
  const handed = await humanReceipt(preparation.taskId);
  const submission = (await store.startManagedSubmission(operator, original.id,
    { ...publish(preparation.taskId), category: '前端', tags: [] }, handed)).submission;
  const worker = await claim(repo, preparation.taskId, 'publication');
  const observedAt = Date.now(), note = { confirmed: true as const, note: '已核对原账号的作品与草稿，结果仍待确认。' };
  await store.claimSubmission(worker, submission.id, {
    articleId: original.id, attemptId: submission.id, contentVersion: original.revision, authorId: author,
    url: `https://juejin.cn/editor/drafts/${platformDraftId}`, origin: 'browser_probe', observedAt, tabId: 1,
    title: juejinDraft.title, body: juejinDraft.body, fieldChecks: [{ field: 'category', required: true, state: 'present' }],
    finalControl: { label: '确定并发布', ref: 'final', verifiedInContext: true },
    juejin: { draftId: platformDraftId, targetId: juejinTarget, category: '前端', tags: [] },
  }, { baseline: { authorId: author, capturedAt: observedAt - 1, articleIds: [] } });
  await store.markUnknown(worker, submission.id);
  await assert.rejects(store.acknowledgeJuejinUnknown(foreign, submission.id, note), { code: 'publishing_not_found' });
  await assert.rejects(store.acknowledgeJuejinUnknown({ ...operator, role: 'external' }, submission.id, note), { code: 'permission_denied' });
  await assert.rejects(store.acknowledgeJuejinUnknown(operator, submission.id, note), { code: 'publishing_review_unavailable' });
  await repo.completeJob(worker, { ok: false, status: 'unknown' }, { taskStatus: 'unknown' });
  const closer = await claim(repo, worker.taskId, 'close');
  await assert.rejects(store.acknowledgeJuejinUnknown(operator, submission.id, note), { code: 'publishing_review_unavailable' });
  await repo.updateBrowser(closer, { status: 'released', sessionId });
  await repo.completeJob(closer, { ok: true });
  const review = await store.acknowledgeJuejinUnknown(operator, submission.id, note);
  assert.deepEqual(await store.acknowledgeJuejinUnknown(operator, submission.id, note), review);
  assert.equal(review.state, 'unknown');
  assert.equal(review.receipt, null);
  assert.equal(review.manualReview?.note, note.note);
  assert.equal((await store.getDraft(operator, original.id)).state, 'unknown');
  await assert.rejects(store.startPreparation(operator, original.id, { ...prepInput, idempotencyKey: 'replay-original-fails' }),
    { code: 'publication_already_dispatched' });
  await assert.rejects(store.startManagedVerification(operator, submission.id, 'verify-missing-original-id'),
    { code: 'submission_verification_unavailable' });
  const { rows: [db] } = await pool.query(`SELECT dispatched_at,body_fingerprint,manual_reviewed_at FROM publishing_submissions WHERE id=$1`, [submission.id]);
  assert.ok(db.dispatched_at && db.body_fingerprint && db.manual_reviewed_at);
  const { rows: [history] } = await pool.query(`SELECT
    (SELECT count(*)::int FROM publishing_receipts) AS receipts,
    (SELECT count(*)::int FROM publishing_audit WHERE action='submission.manual_reviewed') AS reviews`);
  assert.deepEqual(history, { receipts: 0, reviews: 1 });
  await migrate(pool);
  assert.equal((await pool.query("SELECT to_regclass('publishing_account_dispatch_guard') AS old")).rows[0].old, null);
  const commitAnother = async (body: string, shouldReject: boolean, savedDraftId: string) => {
    const next = await store.createDraft(operator, { accountId: original.accountId,
      content: { ...juejinDraft, title: '另一原稿', body }, idempotencyKey: randomUUID() });
    const { preparation } = await store.startPreparation(operator, next.id, { ...prepInput, idempotencyKey: randomUUID() });
    const fixtureSessionId = 'sess_juejin_' + savedDraftId;
    await park(preparation.taskId, next, savedDraftId, fixtureSessionId);
    const proof = await humanReceipt(preparation.taskId);
    const { submission: entry } = await store.startManagedSubmission(operator, next.id, {
      ...publish(preparation.taskId), idempotencyKey: randomUUID(), category: '前端', tags: [],
    }, proof);
    const job = await claim(repo, preparation.taskId, 'publication'), observedAt = Date.now();
    const permit = store.claimSubmission(job, entry.id, {
      articleId: next.id, attemptId: entry.id, contentVersion: next.revision, authorId: author,
      url: `https://juejin.cn/editor/drafts/${savedDraftId}`, origin: 'browser_probe', observedAt, tabId: 1,
      title: next.content.title, body: next.content.body, fieldChecks: [{ field: 'category', required: true, state: 'present' }],
      finalControl: { label: '确定并发布', ref: 'final', verifiedInContext: true },
      juejin: { draftId: savedDraftId, targetId: juejinTarget, category: '前端', tags: [] },
    }, { baseline: { authorId: author, capturedAt: observedAt - 1, articleIds: [] } });
    if (shouldReject) await assert.rejects(permit, { code: 'publishing_duplicate_body' });
    else assert.equal((await permit).state, 'dispatching');
    await repo.completeJob(job, { ok: false }, { taskStatus: 'failed' });
    const closing = await claim(repo, job.taskId, 'close');
    await repo.updateBrowser(closing, { status: 'released', sessionId: fixtureSessionId });
    await repo.completeJob(closing, { ok: true });
  };
  await commitAnother(juejinDraft.body, true, '7012345678912345673');
  await commitAnother('另一篇正文，复用同一发布账号。', false, '7012345678912345674');
});

test('preparation and adoption are idempotent and transfer the same task and original browser slot only once', { skip }, async t => {
  const { pool, repo, store, original, park, humanReceipt, publish } = await fixture(t);
  await assert.rejects(store.startPreparation(foreign, original.id, prepInput), { code: 'publishing_not_found' });
  await assert.rejects(store.startPreparation({ ...operator, role: 'external' }, original.id, prepInput), { code: 'permission_denied' });
  await assert.rejects(store.startPreparation(operator, original.id, { ...prepInput, expectedRevision: 2 }), { code: 'publishing_revision_changed' });
  const pair = await Promise.all([store.startPreparation(operator, original.id, prepInput), store.startPreparation(operator, original.id, prepInput)]);
  const [{ preparation }, replay] = pair;
  assert.equal(pair.filter(item => item.created).length, 1);
  assert.equal(replay.preparation.taskId, preparation.taskId);
  assert.equal(preparation.contentRevision, original.revision);
  assert.ok((await store.listPreparations(operator, original.id)).some(item => item.taskId === preparation.taskId));

  const preparedJob = await park(preparation.taskId);
  assert.equal((await repo.getJob(operator, preparation.taskId, preparedJob.id))?.status, 'done');
  const run = await repo.getBrowser(preparation.taskId);
  assert.equal(run?.sessionId, sessionId);
  assert.equal(await store.preparationControl(operator, preparation.taskId), null);
  await assert.rejects(store.startManagedSubmission(operator, original.id, publish(preparation.taskId)), conflict);

  const proof = await humanReceipt(preparation.taskId);
  await assert.rejects(store.startManagedSubmission(operator, original.id, { ...publish(preparation.taskId), expectedRevision: 2 }, proof),
    { code: 'publishing_revision_changed' });
  await assert.rejects(store.startManagedSubmission(operator, original.id, publish(preparation.taskId), { ...proof, sessionId: 'sess_other' }), conflict);
  await assert.rejects(store.startManagedSubmission(operator, original.id, publish(preparation.taskId), { ...proof, handoffSeq: '9999999' }), conflict);
  await assert.rejects(store.startManagedSubmission(otherActor, original.id, publish(preparation.taskId), proof));
  const adopted = await store.startManagedSubmission(operator, original.id, publish(preparation.taskId), proof);
  assert.equal(adopted.created, true);
  assert.equal(adopted.submission.taskId, preparation.taskId);
  assert.equal((await repo.getBrowser(preparation.taskId))?.createKey, run?.createKey);
  assert.equal((await repo.getBrowser(preparation.taskId))?.sessionId, sessionId);
  const repeated = await store.startManagedSubmission(operator, original.id, publish(preparation.taskId));
  assert.equal(repeated.created, false);
  assert.equal(repeated.submission.id, adopted.submission.id);
  assert.equal(await store.preparationControl(operator, preparation.taskId), null);
  const jobs = await pool.query('SELECT kind,status FROM cloud_jobs WHERE task_id=$1 ORDER BY seq', [preparation.taskId]);
  assert.deepEqual(jobs.rows, [{ kind: 'publication_prepare', status: 'done' }, { kind: 'publication', status: 'queued' }]);
  const publisher = await claim(repo, preparation.taskId, 'publication');
  assert.equal(publisher.task.purpose, 'publication');
  const workerSubmission = await store.readForWorker(publisher, adopted.submission.id);
  assert.equal(workerSubmission.contentRevision, original.revision);
  assert.equal(workerSubmission.preparationTargetId, 'fixture-toutiao-editor');
  await migrate(pool);
  assert.equal((await repo.getBrowser(preparation.taskId))?.sessionId, sessionId);
});

test('prepared task and adoption use a caller transaction without consuming a rolled-back proof', { skip, timeout: 8000 }, async t => {
  const { pool, repo, store, original, park, humanReceipt, publish } = await fixture(t);
  const prepareClient = await pool.connect();
  let taskId: string;
  try {
    await prepareClient.query('BEGIN');
    const temporary = await store.startPreparation(operator, original.id, prepInput, prepareClient);
    await prepareClient.query('ROLLBACK');
    assert.equal(await repo.getTask(operator, temporary.preparation.taskId), null);
    assert.deepEqual(await store.listPreparations(operator, original.id), []);

    await prepareClient.query('BEGIN');
    const initial = await store.startPreparation(operator, original.id, prepInput, prepareClient);
    const replay = await store.startPreparation(operator, original.id, prepInput, prepareClient);
    assert.equal(initial.created, true);
    assert.deepEqual(replay, { ...initial, created: false });
    taskId = initial.preparation.taskId;
    await prepareClient.query('COMMIT');
  } finally {
    await prepareClient.query('ROLLBACK').catch(() => {});
    prepareClient.release();
  }
  await park(taskId);
  const proof = await humanReceipt(taskId);

  const adoptionClient = await pool.connect();
  try {
    await adoptionClient.query('BEGIN');
    const adoption = await store.startManagedSubmission(operator, original.id, publish(taskId), proof, adoptionClient);
    assert.equal(adoption.created, true);
    assert.equal(adoption.submission.taskId, taskId);
    assert.deepEqual((await adoptionClient.query('SELECT purpose FROM cloud_tasks WHERE id=$1', [taskId])).rows, [{ purpose: 'publication' }]);
    await adoptionClient.query('ROLLBACK');
  } finally {
    await adoptionClient.query('ROLLBACK').catch(() => {});
    adoptionClient.release();
  }
  assert.equal((await repo.getTask(operator, taskId))?.purpose, 'publication_prepare');
  assert.deepEqual(await store.listSubmissions(operator, original.id), []);
  assert.deepEqual(await store.preparationControl(operator, taskId), proof);
  const committed = await store.startManagedSubmission(operator, original.id, publish(taskId), proof);
  assert.equal(committed.created, true);
  assert.equal(committed.submission.taskId, taskId);
});

test('a queued close wins a competing adoption and keeps the original preparation out of the submission queue', { skip }, async t => {
  const { pool, repo, store, original, park, humanReceipt, publish } = await fixture(t);
  const { preparation } = await store.startPreparation(operator, original.id, prepInput);
  await park(preparation.taskId);
  const proof = await humanReceipt(preparation.taskId);
  await repo.enqueue(operator, preparation.taskId, { kind: 'close', requestId: 'fixture-close-prep',
    payload: { status: 'cancelled', summary: '关闭原准备会话' } });
  assert.equal(await store.preparationControl(operator, preparation.taskId), null);
  await assert.rejects(store.startManagedSubmission(operator, original.id, publish(preparation.taskId), proof), conflict);
  assert.equal((await store.listSubmissions(operator, original.id)).length, 0);
  const { rows: [pending] } = await pool.query("SELECT count(*)::int AS count FROM cloud_jobs WHERE task_id=$1 AND kind='publication'", [preparation.taskId]);
  assert.equal(pending.count, 0);
  assert.equal((await repo.getBrowser(preparation.taskId))?.sessionId, sessionId);
});

test('unverifiable confirmation and expiry never dispatch; a new preparation waits for the original Profile slot', { skip }, async t => {
  const { pool, repo, store, original, park, humanReceipt, publish } = await fixture(t);
  const { preparation } = await store.startPreparation(operator, original.id, prepInput);
  await park(preparation.taskId);
  const proof = await humanReceipt(preparation.taskId);
  const { submission } = await store.startManagedSubmission(operator, original.id, publish(preparation.taskId), proof);
  const job = await claim(repo, preparation.taskId, 'publication');
  let reads = 0;
  const browser: ToutiaoDispatchPort = {
    inspect: async tabId => {
      reads++;
      const stamp = { authorId: author, observedAt: Date.now() };
      return tabId === 1 ? { probe: { ...stamp, kind: 'editor', url: TOUTIAO_PUBLISH_EDITOR, title: draft.title, body: draft.body,
        hasInlineMedia: false, noCoverSelected: true, exclusivity: 'unchecked', microPost: 'unchecked', blocking: false,
        previewMaySubmit: true, finalConfirmationPresent: false } } :
        { probe: { ...stamp, kind: 'list', url: TOUTIAO_MANAGEMENT_LIST, ready: true, complete: true, items: [] } };
    },
    dispatch: async () => assert.fail('unverified modal cannot dispatch'),
  };
  const input = { submissionId: submission.id, editorTabId: 1, listTabId: 2, beforeDispatch: async () => {},
    inspectArticle: async () => assert.fail('the attempt has not consumed a submission permit') };
  await assert.rejects(executeToutiaoSubmission(store, browser, job, input), { code: 'submission_preflight_failed' });
  assert.equal(reads, 2);
  assert.equal((await store.getSubmission(operator, submission.id)).dispatchedAt, null);
  await assert.rejects(store.startManagedVerification(operator, submission.id, 'fixture-receipt-unsent'), { code: 'submission_verification_unavailable' });

  await pool.query("UPDATE publishing_submissions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [submission.id]);
  await assert.rejects(executeToutiaoSubmission(store, browser, job, input), { code: 'submission_permit_unavailable' });
  assert.equal(reads, 2);
  await store.revokeInactiveManagedGrants();
  assert.equal((await store.getSubmission(operator, submission.id)).state, 'revoked');
  const next = await store.startPreparation(operator, original.id, { ...prepInput, idempotencyKey: 'fixture-new-preparation' });
  assert.notEqual(next.preparation.taskId, preparation.taskId);
  const resumed = await claim(repo, next.preparation.taskId, 'publication_prepare', 'new-fixture-worker');
  assert.equal(await repo.reserveBrowser(resumed, 100, 120), null);

  await repo.completeJob(job, { ok: false, code: 'submission_preflight_failed' }, { failed: true, taskStatus: 'failed' });
  const closer = await claim(repo, preparation.taskId, 'close');
  await repo.updateBrowser(closer, { status: 'released', sessionId });
  await repo.completeJob(closer, { ok: true }, { taskStatus: 'failed' });
  assert.ok(await repo.reserveBrowser(resumed, 100, 120));
});


test('Baijiahao freezes twelve independent media roles and checks the aggregate batch and exact permit readback', { skip }, async t => {
  const { pool, repo, store, assets, original, park, humanReceipt, publish, baijiahaoUrl } = await fixture(t, 'baijiahao');
  assert.ok(assets);
  const library = await assets.createLibrary(operator, { name: '三图和九张正文图' });
  const media: string[] = [];
  for (let index = 0; index < 11; index++) {
    media.push((await assets.addItem(operator, library.id, { filename: `independent-${index}.png`, bytes: staticPng })).id);
  }
  const additional = [media[0], media[1]] as const, imageRefs = media.slice(2);
  const updated = await store.updateDraft(operator, original.id, original.revision, { content: { ...original.content,
    baijiahaoAdditionalCoverRefs: additional, imageRefs, imageRequirement: 'required' } });
  const refs = [original.content.coverRef!, ...media];
  // Each lookup fits the per-query cap, while all roles together exceed 32 MiB.
  await pool.query('UPDATE cloud_asset_items SET size=$2 WHERE id=ANY($1::uuid[])', [refs, 3 * 1024 * 1024]);
  await assert.rejects(store.startPreparation(operator, original.id, { ...prepInput, expectedRevision: updated.revision }), { code: 'asset_batch_too_large' });
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM publishing_preparations')).rows[0].n, 0);
  await pool.query('UPDATE cloud_asset_items SET size=$2 WHERE id=ANY($1::uuid[])', [refs, staticPng.length]);
  const { preparation } = await store.startPreparation(operator, original.id, { ...prepInput, expectedRevision: updated.revision });
  await park(preparation.taskId, updated);
  assert.deepEqual(await store.publicationPreparationAssets(operator, preparation.taskId), { platformId: 'baijiahao',
    contentRevision: updated.revision, coverRef: original.content.coverRef, baijiahaoAdditionalCoverRefs: additional, imageRefs });
  assert.equal(await store.publicationPreparationAssets(foreign, preparation.taskId), undefined);
  const { submission } = await store.startManagedSubmission(operator, original.id,
    { ...publish(preparation.taskId), expectedRevision: updated.revision }, await humanReceipt(preparation.taskId));
  assert.deepEqual((await pool.query('SELECT content_snapshot FROM publishing_submissions WHERE id=$1', [submission.id])).rows[0].content_snapshot,
    updated.content);
  const job = await claim(repo, preparation.taskId, 'publication'), observedAt = Date.now();
  const observation = { articleId: updated.id, attemptId: submission.id, contentVersion: updated.revision, authorId: author,
    origin: 'browser_probe' as const, observedAt, tabId: 1, url: baijiahaoUrl, contentFrameUrl: 'about:blank', contentFrameVerified: true,
    title: updated.content.title, body: updated.content.body, observedCoverRef: updated.content.coverRef,
    observedBaijiahaoAdditionalCoverRefs: additional, observedImageRefs: imageRefs,
    baijiahao: { targetId: baijiahaoTarget, bodyRegistered: true as const },
    fieldChecks: [{ field: 'cover', required: true, state: 'present' as const }],
    finalControl: { label: '发布', ref: 'original-final', verifiedInContext: true } };
  const baseline = { authorId: author, capturedAt: observedAt - 1, articleIds: [] };
  for (const patch of [{ observedBaijiahaoAdditionalCoverRefs: [additional[1], additional[0]] as const },
    { observedBaijiahaoAdditionalCoverRefs: undefined }, { observedImageRefs: [...imageRefs].reverse() },
    { observedImageRefs: [...imageRefs.slice(0, -1), updated.content.coverRef!] }]) {
    await assert.rejects(store.claimSubmission(job, submission.id, { ...observation, ...patch }, { baseline }),
      { code: 'submission_preflight_failed' });
  }
  await store.claimSubmission(job, submission.id, observation, { baseline });
  await assert.rejects(store.claimSubmission(job, submission.id, observation, { baseline }), { code: 'submission_permit_spent' });
});

test('Baijiahao rechecks media authorization immediately before consuming its one-time permit', { skip }, async t => {
  const { pool, repo, store, assets, original, park, humanReceipt, publish, baijiahaoUrl } = await fixture(t, 'baijiahao');
  assert.ok(assets);
  const library = await assets.createLibrary(operator, { name: '正文素材' });
  const picture = await assets.addItem(operator, library.id, { filename: 'body.png', bytes: staticPng });
  const updated = await store.updateDraft(operator, original.id, original.revision,
    { content: { ...original.content, imageRefs: [picture.id] } });
  const { preparation } = await store.startPreparation(operator, original.id, { ...prepInput, expectedRevision: updated.revision });
  await park(preparation.taskId, updated);
  const { submission } = await store.startManagedSubmission(operator, original.id,
    { ...publish(preparation.taskId), expectedRevision: updated.revision }, await humanReceipt(preparation.taskId));
  const job = await claim(repo, preparation.taskId, 'publication'), observedAt = Date.now();
  await assets.deleteItem(operator, picture.id);
  await assert.rejects(store.claimSubmission(job, submission.id, {
    articleId: updated.id, attemptId: submission.id, contentVersion: updated.revision, authorId: author,
    origin: 'browser_probe', observedAt, tabId: 1, url: baijiahaoUrl, contentFrameUrl: 'about:blank', contentFrameVerified: true,
    title: updated.content.title, body: updated.content.body, observedCoverRef: updated.content.coverRef, observedImageRefs: [picture.id],
    baijiahao: { targetId: baijiahaoTarget, bodyRegistered: true },
    fieldChecks: [{ field: 'cover', required: true, state: 'present' }],
    finalControl: { label: '发布', ref: 'original-final', verifiedInContext: true },
  }, { baseline: { authorId: author, capturedAt: observedAt - 1, articleIds: [] } }), { code: 'asset_not_found' });
  const row = (await pool.query('SELECT state,dispatched_at FROM publishing_submissions WHERE id=$1', [submission.id])).rows[0];
  assert.equal(row.state, 'authorized');
  assert.equal(row.dispatched_at, null);
});
