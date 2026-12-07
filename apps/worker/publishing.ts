import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { ClaimedJob, TerminalStatus } from '../../packages/contracts/index.ts';
import { CapyBrowserError, csdnPublishingPort, JUEJIN_EDITOR_URL, juejinAuthorPostsUrl, juejinPublishingPort, toutiaoPublishingPort,
  WEIBO_EDITOR_URL, weiboAuthorPostsUrl, weiboPublishingPort, X_EDITOR_URL, xAuthorPostsUrl, CNBLOGS_EDITOR_URL, CNBLOGS_LIST_URL, cnblogsPublishingPort,
  MEDIUM_LIST_URL, mediumPublishingPort, BAIJIAHAO_EDITOR_URL, BAIJIAHAO_LIST_URL, baijiahaoPublishingPort,
  DAYU_EDITOR_URL, DAYU_LIST_URL, dayuPublishingPort, BILIBILI_EDITOR_URL, BILIBILI_LIST_URL, bilibiliPublishingPort } from '../../packages/browser/index.ts';
import type { BrowserConnection } from '../../packages/browser/index.ts';
import { BILIBILI_OPUS_ID, JUEJIN_PUBLIC_ARTICLE_ID, MEDIUM_POST_ID, isBaijiahaoEditorUrl, isBilibiliEditorUrl, isDayuEditorUrl, juejinSavedEditorId, mediumSavedEditorId,
  mediumSiteIssueLabels, sameMediumTopics } from '../../packages/contracts/publishing-settings.ts';
import { CSDN_EDITOR_URL, prepareCsdnEditor } from '../../packages/domain/publishing/drivers/csdn.ts';
import { CSDN_MANAGEMENT_LIST } from '../../packages/domain/publishing/drivers/csdn-probe.ts';
import { executeCsdnSubmission, verifyCsdnSubmission } from '../../packages/domain/publishing/drivers/workflow.ts';
import type { CsdnWorkflowResult } from '../../packages/domain/publishing/drivers/workflow.ts';
import { TOUTIAO_MANAGEMENT_LIST, TOUTIAO_PUBLISH_EDITOR } from '../../packages/domain/publishing/drivers/toutiao-probe.ts';
import { executeToutiaoSubmission, verifyToutiaoSubmission } from '../../packages/domain/publishing/drivers/toutiao-workflow.ts';
import type { ToutiaoWorkflowResult } from '../../packages/domain/publishing/drivers/toutiao-workflow.ts';
import { executeJuejinSubmission, verifyJuejinSubmission } from '../../packages/domain/publishing/drivers/juejin-workflow.ts';
import type { JuejinWorkflowResult } from '../../packages/domain/publishing/drivers/juejin-workflow.ts';
import { executeWeiboSubmission, verifyWeiboSubmission } from '../../packages/domain/publishing/drivers/weibo.ts';
import { textPostPort } from '../../packages/browser/text-post.ts';
import type { WeiboWorkflowResult } from '../../packages/domain/publishing/drivers/weibo.ts';
import { executeCnblogsSubmission, verifyCnblogsSubmission } from '../../packages/domain/publishing/drivers/cnblogs.ts';
import type { CnblogsWorkflowResult } from '../../packages/domain/publishing/drivers/cnblogs.ts';
import { executeMediumSubmission, verifyMediumSubmission } from '../../packages/domain/publishing/drivers/medium.ts';
import { executeXSubmission, verifyXSubmission } from '../../packages/domain/publishing/drivers/x.ts';
import type { MediumWorkflowResult } from '../../packages/domain/publishing/drivers/medium.ts';
import { executeBaijiahaoSubmission, verifyBaijiahaoSubmission } from '../../packages/domain/publishing/drivers/baijiahao.ts';
import type { BaijiahaoWorkflowResult } from '../../packages/domain/publishing/drivers/baijiahao.ts';
import { executeDayuSubmission, verifyDayuSubmission } from '../../packages/domain/publishing/drivers/dayu.ts';
import type { DayuWorkflowResult } from '../../packages/domain/publishing/drivers/dayu.ts';
import { executeBilibiliSubmission, verifyBilibiliSubmission } from '../../packages/domain/publishing/drivers/bilibili.ts';
import type { BilibiliWorkflowResult } from '../../packages/domain/publishing/drivers/bilibili.ts';
import { managedSubmissionInput } from '../../packages/domain/publishing/store/store.ts';
import type { PublishingStore } from '../../packages/domain/publishing/store/store.ts';
import { planWriteWindowError } from '../../packages/domain/publishing/store/schedule-window.ts';
import type { createBrowsers } from './browser.ts';

const csdnHosts = ['editor.csdn.net', 'mp.csdn.net', 'blog.csdn.net'];
const toutiaoHosts = ['mp.toutiao.com', 'www.toutiao.com'];
const juejinHosts = ['juejin.cn'];
const weiboHosts = ['weibo.com', 'www.weibo.com'];
const xHosts = ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'];
const cnblogsHosts = ['i.cnblogs.com'];
const mediumHosts = ['medium.com'];
const baijiahaoHosts = ['baijiahao.baidu.com'];
const dayuHosts = ['mp.dayu.com'];
const bilibiliHosts = ['member.bilibili.com'];
const bilibiliVerificationHosts = [...bilibiliHosts, 'www.bilibili.com'];
const submissionIdentity = z.object({ submissionId: z.uuid() });
const payload = submissionIdentity.strict();
const submissionPayload = payload.extend({ tags: managedSubmissionInput.shape.tags });
const juejinPayload = payload.extend({ category: managedSubmissionInput.shape.category.unwrap(),
  tags: managedSubmissionInput.shape.tags.unwrap().refine(tags => tags.length <= 3) });
const mediumPayload = payload.extend({ tags: managedSubmissionInput.shape.tags.unwrap().refine(tags => sameMediumTopics(tags, tags)),
  mediumPublication: managedSubmissionInput.shape.mediumPublication,
  mediumPaywall: managedSubmissionInput.shape.mediumPaywall });
const dayuPayload = payload.extend({ informationSource: managedSubmissionInput.shape.informationSource.unwrap() });
const preparationPayload = z.strictObject({ draftId: z.uuid() });
const tabResult = z.object({ tabId: z.number().int().positive() });
const openTabs = z.array(tabResult.extend({ url: z.string(), controlled: z.boolean() }));
const toutiaoProofUrl = /^https:\/\/www\.toutiao\.com\/article\/\d{19}\/$/;
type Browsers = Pick<ReturnType<typeof createBrowsers>, 'execute' | 'publicationConnection' | 'beforePublicationWrite' | 'disconnect'>;
type PreparationStore = Pick<PublishingStore, 'readPreparationForWorker' | 'parkPreparation' | 'observeMediumRateLimit'>;
type SubmissionStore = Pick<PublishingStore, 'readForWorker' | 'claimSubmission' | 'markUnknown' | 'recordObservation' | 'observeMediumRateLimit'> &
  Partial<Pick<PublishingStore, 'bindBaijiahaoDispatchArticle' | 'bindDayuDispatchArticle'>>;
type PublishingOutcome = CsdnWorkflowResult | ToutiaoWorkflowResult | JuejinWorkflowResult | WeiboWorkflowResult | CnblogsWorkflowResult |
  MediumWorkflowResult | BaijiahaoWorkflowResult | DayuWorkflowResult | BilibiliWorkflowResult;

const originalToutiaoEditor = () => new AppError('publishing_preparation_unavailable', '请在原云会话保留原来准备的头条号图文编辑器。', 409);
const originalJuejinEditor = () => new AppError('publishing_preparation_unavailable', '请在原云会话保留原来准备的掘金草稿和发布设置。', 409);
const originalMediumEditor = () => new AppError('publishing_preparation_unavailable', '请在原云会话保留原 Medium 草稿和个人公开发布设置。', 409);
const originalBaijiahaoEditor = () => new AppError('publishing_preparation_unavailable', '请在原云会话保留原百家号编辑页和已确认封面。', 409);
const originalDayuEditor = () => new AppError('publishing_preparation_unavailable', '请在原云会话保留原大鱼号编辑页、封面和打开的文章预览。', 409);
const originalBilibiliEditor = () => new AppError('publishing_preparation_unavailable', '请在原云会话保留 B 站专栏的完整正文与配图，以及打开的发布设置。', 409);

function planWriteGuard(checkedAt: number, remainingMs: number | undefined) {
  if (remainingMs === undefined) return undefined;
  // Start counting before the database read to allow for network and transaction time.
  return () => { if (performance.now() - checkedAt >= remainingMs) throw planWriteWindowError(); };
}

function nativeEditorId(connection: BrowserConnection, tabId: number, fail = originalToutiaoEditor) {
  if (!connection.nativeTargetId) throw fail();
  return connection.nativeTargetId(tabId);
}

function outcome(result: PublishingOutcome, platform: 'CSDN' | '头条号' | '掘金' | '微博' | 'X' | '博客园' | 'Medium' | '百家号' | '大鱼号' | 'B 站专栏'): { status: TerminalStatus; summary: string } {
  switch (result.state) {
    case 'published': {
      if (platform === '掘金') return { status: 'done', summary: '已核对掘金原草稿对应的公开作品。' };
      if (platform === 'B 站专栏' && result.receipt?.reason === 'bilibili_bound_public_article') {
        return { status: 'done', summary: '已核对 B 站原投稿对应的正式作品页。' };
      }
      return { status: 'done', summary: '已在 ' + platform + ' 原账号作品列表核对发布回执。' };
    }
    case 'submitted': return { status: 'done', summary: '已有 ' + platform + ' 受理回执，作品发布状态仍待平台确认。' };
    case 'rejected': return { status: 'failed', summary: platform + ' 回执显示原稿未通过。' };
    default: return { status: 'unknown', summary: '原提交结果待核对，请查看原稿件与回执。' };
  }
}

function pages(browsers: Browsers, job: ClaimedJob, hosts: readonly string[], signal: AbortSignal, originalConnection?: BrowserConnection) {
  return {
    async open(url: string, activeSignal = signal) {
      const result = await browsers.execute(job, 'tabs_create', { url, reuse: false }, activeSignal, hosts, undefined, originalConnection);
      const data = tabResult.safeParse(result.data);
      if (!result.ok || !data.success) throw new AppError('publishing_page_unavailable', '无法打开平台固定工作页面。', 409);
      return data.data.tabId;
    },
    async refresh(tabId: number, url: string, activeSignal = signal) {
      const result = await browsers.execute(job, 'navigate', { tabId, url }, activeSignal, hosts, undefined, originalConnection);
      if (!result.ok) throw new AppError('publishing_page_unavailable', '平台原页面暂不可读。', 409);
    },
  };
}

async function waitForManualEditor<T>(inspect: () => Promise<T>, signal: AbortSignal, assertWriteWindow?: () => void) {
  const deadline = performance.now() + 4_000;
  for (;;) {
    signal.throwIfAborted();
    assertWriteWindow?.();
    try { return await inspect(); }
    catch (error) {
      if (!(error instanceof CapyBrowserError) || error.code !== 'publication_editor_not_ready' || error.uncertain ||
          performance.now() >= deadline) throw error;
      await delay(300, undefined, { signal });
    }
  }
}

async function recordMediumEditorLimit(store: Pick<PublishingStore, 'observeMediumRateLimit'>, job: ClaimedJob, error: unknown): Promise<never> {
  if ((error instanceof CapyBrowserError || error instanceof AppError) && error.code === 'medium_rate_limited') {
    await store.observeMediumRateLimit(job);
  }
  throw error;
}

/** Prepare the dedicated editor and leave the original cloud session parked for human control. */
export async function runPublishingPreparation(store: PreparationStore, browsers: Browsers, job: ClaimedJob, signal: AbortSignal): Promise<void> {
  if (job.kind !== 'publication_prepare' || job.task.purpose !== 'publication_prepare' || job.recovered) {
    throw new AppError('publishing_task_unbound', '无法确认原稿件准备任务。', 409);
  }
  const { draftId } = preparationPayload.parse(job.payload);
  const checkedAt = performance.now();
  const initial = await store.readPreparationForWorker(job, draftId);
  if (initial.draftId !== draftId || initial.accountArchived || !['toutiao', 'juejin', 'medium', 'baijiahao', 'dayu', 'bilibili'].includes(initial.platformId)) {
    throw new AppError('publishing_preparation_unavailable', '原稿件或账号已变化。', 409);
  }
  const juejin = initial.platformId === 'juejin', medium = initial.platformId === 'medium', baijiahao = initial.platformId === 'baijiahao';
  const dayu = initial.platformId === 'dayu', bilibili = initial.platformId === 'bilibili';
  const hosts = bilibili ? bilibiliHosts : dayu ? dayuHosts : baijiahao ? baijiahaoHosts : medium ? mediumHosts : juejin ? juejinHosts : toutiaoHosts;
  const assertWriteWindow = planWriteGuard(checkedAt, initial.writeWindowMs);
  const connection = await browsers.publicationConnection(job, signal, hosts, { assertWriteWindow });
  const beforeMutation = async () => {
    signal.throwIfAborted();
    const current = await store.readPreparationForWorker(job, draftId);
    if (current.draftId !== draftId || current.accountArchived || current.contentRevision !== initial.contentRevision ||
        current.authorId !== initial.authorId || current.platformId !== initial.platformId) {
      throw new AppError('publishing_preparation_unavailable', '原稿件或账号已变化。', 409);
    }
    await browsers.beforePublicationWrite(job, signal);
  };
  const input = { authorId: initial.authorId, draft: initial.content, beforeMutation, assertWriteWindow };
  let tabId: number;
  let platformDraftId: string | undefined;
  let preparedDocumentKey: string | undefined;
  assertWriteWindow?.();
  if (medium) {
    const prepared = await mediumPublishingPort(connection).prepareDraft(input, signal)
      .catch(error => recordMediumEditorLimit(store, job, error));
    tabId = prepared.tabId;
    const { probe } = prepared;
    platformDraftId = mediumSavedEditorId(probe.url) ?? undefined;
    if (!platformDraftId || probe.draftId !== platformDraftId || !probe.saved || probe.blocking || probe.authorId !== initial.authorId ||
        probe.title !== initial.content.title || probe.body !== initial.content.body.replace(/\r\n/g, '\n') || probe.imageCount) throw originalMediumEditor();
  } else {
    const { open } = pages(browsers, job, hosts, signal, connection);
    tabId = await open(bilibili ? BILIBILI_EDITOR_URL : dayu ? DAYU_EDITOR_URL : baijiahao ? BAIJIAHAO_EDITOR_URL : juejin ? JUEJIN_EDITOR_URL : TOUTIAO_PUBLISH_EDITOR);
    if (dayu || bilibili) {
      const manualInput = { authorId: initial.authorId, draft: initial.content };
      const probe = bilibili
        ? await waitForManualEditor(() => bilibiliPublishingPort(connection).prepareDraft(tabId, manualInput, signal), signal, assertWriteWindow)
        : await waitForManualEditor(() => dayuPublishingPort(connection).prepareDraft(tabId, manualInput, signal), signal, assertWriteWindow);
      const allowed = bilibili ? isBilibiliEditorUrl(probe.url) : isDayuEditorUrl(probe.url);
      if (!probe.requiresManualEntry || probe.title || probe.body || probe.bodyRegistered || !allowed ||
          probe.authorId !== initial.authorId || probe.contentFrameVerified !== true || probe.blocking || !probe.documentKey) {
        throw (bilibili ? originalBilibiliEditor : originalDayuEditor)();
      }
      preparedDocumentKey = probe.documentKey;
    } else if (baijiahao) {
      const port = baijiahaoPublishingPort(connection);
      const probe = await port.prepareDraft(tabId, input, signal);
      const manualMedia = Boolean(initial.content.baijiahaoAdditionalCoverRefs || initial.content.imageRefs?.length);
      if (!isBaijiahaoEditorUrl(probe.url) || probe.authorId !== initial.authorId || probe.contentFrameVerified !== true || !probe.bodyRegistered || probe.blocking ||
          !initial.content.coverRef || probe.coverRef !== (manualMedia ? undefined : initial.content.coverRef) ||
          Boolean(probe.requiresManualMedia) !== manualMedia || probe.title !== initial.content.title ||
          probe.body !== initial.content.body.replace(/\r\n/g, '\n') || !probe.documentKey) throw originalBaijiahaoEditor();
      preparedDocumentKey = probe.documentKey;
    } else if (juejin) {
      const observation = await juejinPublishingPort(connection).prepareDraft(tabId, input, signal);
      platformDraftId = juejinSavedEditorId(observation.url) ?? undefined;
      if (!platformDraftId || observation.draftId !== platformDraftId) throw originalJuejinEditor();
    } else await toutiaoPublishingPort(connection).prepareDraft(tabId, input, signal);
  }
  await beforeMutation();
  const unavailable = bilibili ? originalBilibiliEditor : dayu ? originalDayuEditor : baijiahao ? originalBaijiahaoEditor : medium ? originalMediumEditor : juejin ? originalJuejinEditor : originalToutiaoEditor;
  const editorTargetId = bilibili ? await bilibiliPublishingPort(connection).documentKey(tabId, signal) : dayu
    ? await dayuPublishingPort(connection).documentKey(tabId, signal) : baijiahao
    ? await baijiahaoPublishingPort(connection).documentKey(tabId, signal) : await nativeEditorId(connection, tabId, unavailable);
  if ((bilibili || dayu || baijiahao) && editorTargetId !== preparedDocumentKey) throw unavailable();
  signal.throwIfAborted();
  await browsers.disconnect(job.taskId);
  signal.throwIfAborted();
  await store.parkPreparation(job, draftId, editorTargetId, platformDraftId);
}

export async function runPublishingJob(store: SubmissionStore, browsers: Browsers, job: ClaimedJob, signal: AbortSignal) {
  const submit = job.kind === 'publication' && job.task.purpose === 'publication';
  const verify = job.kind === 'publication_verify' && job.task.purpose === 'publication_receipt';
  if (!submit && !verify) throw new AppError('publishing_task_unbound', '此任务未绑定受控发布流程。', 409);
  const { submissionId } = submissionIdentity.parse(job.payload);
  const checkedAt = performance.now();
  const attempt = await store.readForWorker(job, submissionId);
  if (!['csdn', 'toutiao', 'juejin', 'weibo', 'x', 'cnblogs', 'medium', 'baijiahao', 'dayu', 'bilibili'].includes(attempt.platformId) ||
      (submit ? attempt.taskId : attempt.verificationTaskId) !== job.taskId) {
    throw new AppError('publishing_task_unbound', '此任务未绑定原稿或回执。', 409);
  }
  if (submit && (job.recovered || attempt.state !== 'authorized' || attempt.accountArchived || Date.parse(attempt.expiresAt) <= Date.now())) {
    throw new AppError('submission_permit_unavailable', '原稿提交授权已失效。', 409);
  }
  const checkWriteAuthority = async (allowClaimed: boolean) => {
    signal.throwIfAborted();
    const current = await store.readForWorker(job, submissionId, { beforeWrite: true });
    if (current.accountArchived || current.state !== 'authorized' && !(allowClaimed && current.state === 'dispatching') ||
        current.state === 'authorized' && Date.parse(current.expiresAt) <= Date.now()) {
      throw new AppError('submission_permit_unavailable', '此原稿提交授权已变化。', 409);
    }
    if (attempt.platformId === 'toutiao' && current.preparationTargetId !== attempt.preparationTargetId) throw originalToutiaoEditor();
    if (attempt.platformId === 'juejin' && (current.preparationTargetId !== attempt.preparationTargetId ||
        current.platformDraftId !== attempt.platformDraftId || current.authorId !== attempt.authorId)) throw originalJuejinEditor();
    if (attempt.platformId === 'medium' && (current.preparationTargetId !== attempt.preparationTargetId ||
        current.platformDraftId !== attempt.platformDraftId || current.authorId !== attempt.authorId ||
        current.contentRevision !== attempt.contentRevision)) throw originalMediumEditor();
    if (attempt.platformId === 'baijiahao' && (current.preparationTargetId !== attempt.preparationTargetId ||
        current.authorId !== attempt.authorId || current.contentRevision !== attempt.contentRevision)) throw originalBaijiahaoEditor();
    if (attempt.platformId === 'dayu' && (current.preparationTargetId !== attempt.preparationTargetId ||
        current.authorId !== attempt.authorId || current.contentRevision !== attempt.contentRevision)) throw originalDayuEditor();
    if (attempt.platformId === 'bilibili' && (current.preparationTargetId !== attempt.preparationTargetId ||
        current.authorId !== attempt.authorId || current.contentRevision !== attempt.contentRevision)) throw originalBilibiliEditor();
    if (['weibo', 'x', 'cnblogs'].includes(attempt.platformId) && (current.authorId !== attempt.authorId || current.contentRevision !== attempt.contentRevision)) {
      throw new AppError('submission_permit_unavailable', '原稿的账号或内容版本已变化。', 409);
    }
  };
  const beforeWrite = async (allowClaimed: boolean) => {
    await checkWriteAuthority(allowClaimed);
    await browsers.beforePublicationWrite(job, signal, { requireReturnedControl: ['juejin', 'medium', 'baijiahao', 'dayu', 'bilibili'].includes(attempt.platformId) });
    await checkWriteAuthority(allowClaimed);
  };

  if (attempt.platformId === 'bilibili') {
    payload.parse(job.payload);
    if (submit && !attempt.preparationTargetId) throw originalBilibiliEditor();
    const hosts = submit ? bilibiliHosts : bilibiliVerificationHosts;
    const assertWriteWindow = submit ? planWriteGuard(checkedAt, attempt.writeWindowMs) : undefined;
    assertWriteWindow?.();
    const connection = await browsers.publicationConnection(job, signal, hosts, { requireExisting: submit, assertWriteWindow });
    const port = bilibiliPublishingPort(connection);
    if (!submit) {
      const { open, refresh } = pages(browsers, job, hosts, signal, connection);
      const tabId = await open(BILIBILI_LIST_URL);
      const result = await verifyBilibiliSubmission(store, port, job, { submissionId, tabId, signal, refreshList: () => refresh(tabId, BILIBILI_LIST_URL),
        inspectArticle: async articleId => BILIBILI_OPUS_ID.test(articleId) ? (await port.inspect(await open(`https://www.bilibili.com/opus/${articleId}`), signal)).probe : null });
      return { result, ...outcome(result, 'B 站专栏') };
    }
    const found = await connection.execute('tabs_list', {}, signal);
    const tabs = openTabs.safeParse(found.data);
    const candidates = found.ok && tabs.success ? tabs.data.filter(tab => tab.controlled && isBilibiliEditorUrl(tab.url)) : [];
    if (candidates.length !== 1 || await port.documentKey(candidates[0].tabId, signal) !== attempt.preparationTargetId) throw originalBilibiliEditor();
    const editorTabId = candidates[0].tabId;
    const readEditorTarget = () => nativeEditorId(connection, editorTabId, originalBilibiliEditor);
    const result = await executeBilibiliSubmission(store, port, job, { submissionId, signal, editorTabId, editorTargetId: await readEditorTarget(),
      readEditorTarget, editorDocumentKey: attempt.preparationTargetId!, beforeDispatch: () => beforeWrite(false), beforeClick: () => beforeWrite(true), assertWriteWindow });
    return { result, ...outcome(result, 'B 站专栏') };
  }

  if (attempt.platformId === 'dayu') {
    const settings = submit ? dayuPayload.parse(job.payload) : undefined;
    if (!settings) payload.parse(job.payload);
    if (submit && !attempt.preparationTargetId) throw originalDayuEditor();
    const assertWriteWindow = submit ? planWriteGuard(checkedAt, attempt.writeWindowMs) : undefined;
    assertWriteWindow?.();
    const connection = await browsers.publicationConnection(job, signal, dayuHosts, { requireExisting: submit, assertWriteWindow });
    const port = dayuPublishingPort(connection), { open, refresh } = pages(browsers, job, dayuHosts, signal, connection);
    if (!settings) {
      const tabId = await open(DAYU_LIST_URL);
      const result = await verifyDayuSubmission(store, port, job, { submissionId, tabId, signal, refreshList: () => refresh(tabId, DAYU_LIST_URL) });
      return { result, ...outcome(result, '大鱼号') };
    }
    const found = await connection.execute('tabs_list', {}, signal);
    const tabs = openTabs.safeParse(found.data);
    const candidates = found.ok && tabs.success ? tabs.data.filter(tab => tab.controlled && isDayuEditorUrl(tab.url)) : [];
    if (candidates.length !== 1 || await port.documentKey(candidates[0].tabId, signal) !== attempt.preparationTargetId) throw originalDayuEditor();
    const editorTabId = candidates[0].tabId;
    const readEditorTarget = () => nativeEditorId(connection, editorTabId, originalDayuEditor);
    const editorTargetId = await readEditorTarget();
    const listTabId = await open(DAYU_LIST_URL);
    const result = await executeDayuSubmission(store, port, job, { submissionId, signal, informationSource: settings.informationSource, editorTabId,
      listTabId, editorTargetId, readEditorTarget, editorDocumentKey: attempt.preparationTargetId!, beforeDispatch: () => beforeWrite(false),
      beforeClick: () => beforeWrite(true), assertWriteWindow });
    return { result, ...outcome(result, '大鱼号') };
  }

  if (attempt.platformId === 'baijiahao') {
    payload.parse(job.payload);
    if (submit && !attempt.preparationTargetId) throw originalBaijiahaoEditor();
    const assertWriteWindow = submit ? planWriteGuard(checkedAt, attempt.writeWindowMs) : undefined;
    assertWriteWindow?.();
    const connection = await browsers.publicationConnection(job, signal, baijiahaoHosts, { requireExisting: submit, assertWriteWindow });
    const port = baijiahaoPublishingPort(connection), { open, refresh } = pages(browsers, job, baijiahaoHosts, signal, connection);
    if (!submit) {
      const tabId = await open(BAIJIAHAO_LIST_URL);
      const result = await verifyBaijiahaoSubmission(store, port, job, { submissionId, tabId, signal, refreshList: () => refresh(tabId, BAIJIAHAO_LIST_URL) });
      return { result, ...outcome(result, '百家号') };
    }
    const found = await connection.execute('tabs_list', {}, signal);
    const tabs = openTabs.safeParse(found.data);
    const candidates = found.ok && tabs.success ? tabs.data.filter(tab => tab.controlled && isBaijiahaoEditorUrl(tab.url)) : [];
    if (candidates.length !== 1 || await port.documentKey(candidates[0].tabId, signal) !== attempt.preparationTargetId) {
      throw originalBaijiahaoEditor();
    }
    const editorTabId = candidates[0].tabId;
    const readEditorTarget = () => nativeEditorId(connection, editorTabId, originalBaijiahaoEditor);
    const editorTargetId = await readEditorTarget();
    const listTabId = await open(BAIJIAHAO_LIST_URL);
    const result = await executeBaijiahaoSubmission(store, port, job, { submissionId, signal, editorTabId, listTabId, editorTargetId, readEditorTarget,
      editorDocumentKey: attempt.preparationTargetId!, beforeDispatch: () => beforeWrite(false), beforeClick: () => beforeWrite(true),
      refreshList: () => refresh(listTabId, BAIJIAHAO_LIST_URL), assertWriteWindow });
    return { result, ...outcome(result, '百家号') };
  }

  if (attempt.platformId === 'medium') {
    const settings = submit ? mediumPayload.parse(job.payload) : undefined;
    if (!submit) payload.parse(job.payload);
    if (submit && (!attempt.preparationTargetId || !attempt.platformDraftId || !MEDIUM_POST_ID.test(attempt.platformDraftId))) throw originalMediumEditor();
    const assertWriteWindow = submit ? planWriteGuard(checkedAt, attempt.writeWindowMs) : undefined;
    assertWriteWindow?.();
    const connection = await browsers.publicationConnection(job, signal, mediumHosts, { requireExisting: submit, assertWriteWindow });
    const port = mediumPublishingPort(connection), { open, refresh } = pages(browsers, job, mediumHosts, signal, connection);
    if (!settings) {
      const tabId = await open(MEDIUM_LIST_URL);
      const result = await verifyMediumSubmission(store, port, job, { submissionId, tabId, signal, refreshList: () => refresh(tabId, MEDIUM_LIST_URL) });
      return { result, ...outcome(result, 'Medium') };
    }
    const found = await connection.execute('tabs_list', {}, signal);
    const tabs = openTabs.safeParse(found.data);
    const candidates = found.ok && tabs.success ? tabs.data.filter(tab => tab.controlled && mediumSavedEditorId(tab.url) === attempt.platformDraftId) : [];
    if (candidates.length !== 1 || await nativeEditorId(connection, candidates[0].tabId, originalMediumEditor) !== attempt.preparationTargetId) {
      throw originalMediumEditor();
    }
    const editorTabId = candidates[0].tabId;
    const listTabId = await open(MEDIUM_LIST_URL);
    const result = await executeMediumSubmission(store, port, job, { submissionId, signal, topics: settings.tags, editorTabId, listTabId,
      publication: settings.mediumPublication, paywalled: settings.mediumPaywall === true,
      editorTargetId: attempt.preparationTargetId!, readEditorTarget: () => nativeEditorId(connection, editorTabId, originalMediumEditor),
      beforeDispatch: () => beforeWrite(false), beforeClick: () => beforeWrite(true), refreshList: () => refresh(listTabId, MEDIUM_LIST_URL), assertWriteWindow })
      .catch(error => recordMediumEditorLimit(store, job, error));
    if (result.siteIssue) return { result: { ...result, code: result.siteIssue }, status: 'unknown' as const,
      summary: mediumSiteIssueLabels[result.siteIssue] + '原提交结果待核对。' };
    return { result, ...outcome(result, 'Medium') };
  }

  if (attempt.platformId === 'cnblogs') {
    payload.parse(job.payload);
    const assertWriteWindow = submit ? planWriteGuard(checkedAt, attempt.writeWindowMs) : undefined;
    assertWriteWindow?.();
    const connection = await browsers.publicationConnection(job, signal, cnblogsHosts, { assertWriteWindow });
    const port = cnblogsPublishingPort(connection);
    const { open, refresh } = pages(browsers, job, cnblogsHosts, signal, connection);
    const listTabId = await open(CNBLOGS_LIST_URL);
    const evidence = { submissionId, signal, refreshList: () => refresh(listTabId, CNBLOGS_LIST_URL) };
    if (!submit) {
      const result = await verifyCnblogsSubmission(store, port, job, { ...evidence, tabId: listTabId });
      return { result, ...outcome(result, '博客园') };
    }
    assertWriteWindow?.();
    const result = await executeCnblogsSubmission(store, port, job, { ...evidence, listTabId, editorTabId: await open(CNBLOGS_EDITOR_URL),
      beforeMutation: () => beforeWrite(false), beforeDispatch: () => beforeWrite(false), assertWriteWindow });
    return { result, ...outcome(result, '博客园') };
  }

  if (attempt.platformId === 'x') {
    payload.parse(job.payload);
    const handle = attempt.accountHandle?.replace(/^@/, '');
    if (!handle || !/^[A-Za-z0-9_]{1,15}$/.test(handle)) {
      throw new AppError('publishing_target_unbound', '请先重新核验并绑定带可见 handle 的 X 账号。', 409);
    }
    const assertWriteWindow = submit ? planWriteGuard(checkedAt, attempt.writeWindowMs) : undefined;
    assertWriteWindow?.();
    const connection = await browsers.publicationConnection(job, signal, xHosts, { assertWriteWindow });
    const port = textPostPort(connection), { open } = pages(browsers, job, xHosts, signal, connection);
    const listTabId = await open(xAuthorPostsUrl(handle));
    if (!submit) {
      const result = await verifyXSubmission(store, port, job, { submissionId, signal, listTabId });
      return { result, ...outcome(result, 'X') };
    }
    const editorTabId = await open(X_EDITOR_URL);
    const result = await executeXSubmission(store, port, job, { submissionId, signal, editorTabId, listTabId,
      beforeDispatch: () => beforeWrite(false), beforeClick: () => beforeWrite(true), assertWriteWindow });
    return { result, ...outcome(result, 'X') };
  }

  if (attempt.platformId === 'weibo') {
    payload.parse(job.payload);
    const listUrl = weiboAuthorPostsUrl(attempt.authorId);
    const assertWriteWindow = submit ? planWriteGuard(checkedAt, attempt.writeWindowMs) : undefined;
    assertWriteWindow?.();
    const connection = await browsers.publicationConnection(job, signal, weiboHosts, { assertWriteWindow });
    const port = weiboPublishingPort(connection);
    const { open, refresh } = pages(browsers, job, weiboHosts, signal, connection);
    const listTabId = await open(listUrl);
    const evidence = { submissionId, signal, refreshList: () => refresh(listTabId, listUrl) };
    if (!submit) {
      const result = await verifyWeiboSubmission(store, port, job, { ...evidence, tabId: listTabId });
      return { result, ...outcome(result, '微博') };
    }
    assertWriteWindow?.();
    const result = await executeWeiboSubmission(store, port, job, { ...evidence, listTabId, editorTabId: await open(WEIBO_EDITOR_URL),
      beforeMutation: () => beforeWrite(false), beforeDispatch: () => beforeWrite(false), assertWriteWindow });
    return { result, ...outcome(result, '微博') };
  }

  if (attempt.platformId === 'juejin') {
    const settings = submit ? juejinPayload.parse(job.payload) : undefined;
    if (!submit) payload.parse(job.payload);
    const connection = await browsers.publicationConnection(job, signal, juejinHosts, { requireExisting: submit });
    const port = juejinPublishingPort(connection), { open } = pages(browsers, job, juejinHosts, signal, connection);
    const inspectArticle = async (id: string) => {
      if (!JUEJIN_PUBLIC_ARTICLE_ID.test(id)) return null;
      return port.inspectArticle(await open(`https://juejin.cn/post/${id}`), signal);
    };
    if (!settings) {
      const result = await verifyJuejinSubmission(store, job, submissionId, { inspectArticle, signal });
      return { result, ...outcome(result, '掘金') };
    }
    if (!attempt.preparationTargetId || !attempt.platformDraftId) throw originalJuejinEditor();
    const found = await connection.execute('tabs_list', {}, signal);
    const tabs = openTabs.safeParse(found.data);
    const candidates = found.ok && tabs.success ? tabs.data.filter(tab => tab.controlled &&
      juejinSavedEditorId(tab.url) === attempt.platformDraftId) : [];
    if (candidates.length !== 1 || await nativeEditorId(connection, candidates[0].tabId, originalJuejinEditor) !== attempt.preparationTargetId) {
      throw originalJuejinEditor();
    }
    const result = await executeJuejinSubmission(store, port, job, { submissionId, signal, inspectArticle,
      editorTabId: candidates[0].tabId, editorTargetId: attempt.preparationTargetId, listTabId: await open(juejinAuthorPostsUrl(attempt.authorId)),
      category: settings.category, tags: settings.tags, beforeDispatch: () => beforeWrite(true),
    });
    return { result, ...outcome(result, '掘金') };
  }

  if (attempt.platformId === 'toutiao') {
    payload.parse(job.payload);
    if (submit && !attempt.preparationTargetId) throw originalToutiaoEditor();
    const connection = await browsers.publicationConnection(job, signal, toutiaoHosts, { requireExisting: submit });
    const port = toutiaoPublishingPort(connection);
    let editorTabId: number | undefined;
    if (submit) {
      const found = await connection.execute('tabs_list', {}, signal);
      const tabs = openTabs.safeParse(found.data);
      const candidates = found.ok && tabs.success ? tabs.data.filter(tab => tab.controlled &&
        (tab.url === TOUTIAO_PUBLISH_EDITOR || tab.url === TOUTIAO_PUBLISH_EDITOR + '/')) : [];
      if (candidates.length !== 1 || await nativeEditorId(connection, candidates[0].tabId) !== attempt.preparationTargetId) throw originalToutiaoEditor();
      editorTabId = candidates[0].tabId;
    }
    const { open, refresh } = pages(browsers, job, toutiaoHosts, signal, connection);
    const listTabId = await open(TOUTIAO_MANAGEMENT_LIST);
    const refreshList = () => refresh(listTabId, TOUTIAO_MANAGEMENT_LIST);
    let proofTabId: number | undefined;
    let proofUrl: string | undefined;
    const inspectArticle = async (url: string, activeSignal?: AbortSignal) => {
      if (!toutiaoProofUrl.test(url)) return null;
      if (proofTabId === undefined) proofTabId = await open(url, activeSignal);
      else if (proofUrl !== url) await refresh(proofTabId, url, activeSignal);
      proofUrl = url;
      return port.inspectArticle(proofTabId, activeSignal);
    };
    const evidence = { submissionId, signal, refreshList, inspectArticle };
    const result = editorTabId === undefined
      ? await verifyToutiaoSubmission(store, port, job, { ...evidence, tabId: listTabId })
      : await executeToutiaoSubmission(store, port, job, { ...evidence, editorTabId, listTabId, beforeDispatch: () => beforeWrite(true) });
    return { result, ...outcome(result, '头条号') };
  }

  const tags = submit ? submissionPayload.parse(job.payload).tags : undefined;
  if (!submit) payload.parse(job.payload);
  if (submit && !tags?.length) throw new AppError('publishing_tags_invalid', '请明确提供 CSDN 发文标签。', 409);
  const assertWriteWindow = planWriteGuard(checkedAt, attempt.writeWindowMs);
  const connection = await browsers.publicationConnection(job, signal, csdnHosts, { assertWriteWindow });
  const port = csdnPublishingPort(connection);
  const { open, refresh } = pages(browsers, job, csdnHosts, signal, connection);
  const listTabId = await open(CSDN_MANAGEMENT_LIST);
  const refreshList = () => refresh(listTabId, CSDN_MANAGEMENT_LIST);
  if (!tags) {
    const result = await verifyCsdnSubmission(store, port, job, { submissionId, tabId: listTabId, signal, refreshList });
    return { result, ...outcome(result, 'CSDN') };
  }
  assertWriteWindow?.();
  const editorTabId = await open(CSDN_EDITOR_URL);
  const prepared = await prepareCsdnEditor(port, {
    tabId: editorTabId, authorId: attempt.authorId, draft: attempt.content, tags,
    signal, beforeMutation: () => beforeWrite(false), assertWriteWindow,
  });
  const result = await executeCsdnSubmission(store, prepared.submissionPort, job, {
    submissionId, editorTabId, listTabId, signal, beforeDispatch: () => beforeWrite(true), refreshList,
  });
  return { result, ...outcome(result, 'CSDN') };
}
