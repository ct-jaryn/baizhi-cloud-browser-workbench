// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as delay } from 'node:timers/promises';
import type { BaijiahaoDispatchResult, BaijiahaoEditorProbe, BaijiahaoPublishingPort } from '../../../browser/baijiahao-publishing.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { BAIJIAHAO_AUTHOR_ID, BAIJIAHAO_POST_ID, baijiahaoDispatchArticleId, isBaijiahaoEditorUrl,
  isBaijiahaoImageSelection, isBaijiahaoListUrl } from '../../../contracts/publishing-settings.ts';
import { classifyPublicationReceipt } from '../evidence.ts';
import type { PublicationObservation, SubmissionBinding } from '../evidence.ts';
import { validateSubmissionPreparation } from '../submission.ts';
import type { PreSubmitBaseline, PublishingStore, TrustedPreparation } from '../store/store.ts';

type Store = Pick<PublishingStore, 'readForWorker' | 'claimSubmission' | 'markUnknown' | 'recordObservation'> &
  Partial<Pick<PublishingStore, 'bindBaijiahaoDispatchArticle'>>;
type Attempt = Awaited<ReturnType<Store['readForWorker']>>;
type Ledger = Awaited<ReturnType<Store['recordObservation']>>;
type Reader = Pick<BaijiahaoPublishingPort, 'inspect'>;
type ReceiptInput = { submissionId: string; signal?: AbortSignal; refreshList?: () => Promise<void> };
type BoundReceipt = SubmissionBinding & { baseline: PreSubmitBaseline; expectedPlatformArticleId: string };
export type BaijiahaoWorkflowResult = { submissionId: string; dispatch: BaijiahaoDispatchResult | 'read_only';
  state: Ledger['state']; receipt: Ledger['receipt']; recovery: Ledger['recovery'] };

const MAX_POLLS = 4;
const POLL_INTERVAL_MS = 350;
const issue = (code: string, message: string) => new AppError(code, message, 409);
const unavailable = () => issue('submission_permit_unavailable', '百家号原稿的提交授权已失效或使用。');
const editorUnbound = () => issue('submission_preflight_failed', '请在原百家号编辑页核对标题、已登记正文、正文配图和有序封面。');
const scope = (attempt: Attempt) => ({ articleId: attempt.draftId, attemptId: attempt.id,
  contentVersion: attempt.contentRevision, authorId: attempt.authorId, origin: 'browser_probe' as const });
const result = (attempt: Ledger, dispatch: BaijiahaoWorkflowResult['dispatch']): BaijiahaoWorkflowResult => ({
  submissionId: attempt.id, dispatch, state: attempt.state, receipt: attempt.receipt, recovery: attempt.recovery,
});

function recent(observedAt: number) {
  const now = Date.now();
  return Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= now && now - observedAt < 90_000;
}

async function inspectList(browser: Reader, tabId: number, authorId: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const read = await browser.inspect(tabId, signal).catch(() => {
    signal?.throwIfAborted();
    return null;
  });
  const probe = read?.probe;
  if (probe?.kind !== 'list' || !probe.ready || probe.authorId !== authorId || !BAIJIAHAO_AUTHOR_ID.test(authorId) ||
      !recent(probe.observedAt) || !isBaijiahaoListUrl(probe.url) || probe.items.length > 1000) return null;
  const ids = new Set<string>();
  for (const item of probe.items) {
    if (item.authorId !== authorId || !BAIJIAHAO_POST_ID.test(item.articleId) || ids.has(item.articleId)) return null;
    ids.add(item.articleId);
  }
  return probe;
}

async function readBaseline(browser: Reader, tabId: number, authorId: string, signal?: AbortSignal): Promise<PreSubmitBaseline> {
  for (let index = 0; index < MAX_POLLS; index++) {
    const list = await inspectList(browser, tabId, authorId, signal);
    if (list) return { authorId, capturedAt: list.observedAt, articleIds: list.items.map(item => item.articleId) };
    if (index + 1 < MAX_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  throw issue('submission_evidence_unbound', '提交前无法核对百家号原账号的内容管理列表。');
}

function receiptBinding(entry: Attempt): BoundReceipt | null {
  const baseline = entry.baseline, dispatchedAt = Date.parse(entry.dispatchedAt ?? '');
  const expectedId = entry.receipt?.platformArticleId || entry.expectedPlatformArticleId || undefined;
  if (!BAIJIAHAO_AUTHOR_ID.test(entry.authorId) || !Number.isFinite(dispatchedAt) || !baseline || baseline.authorId !== entry.authorId ||
      !Number.isSafeInteger(baseline.capturedAt) || baseline.capturedAt <= 0 || baseline.capturedAt > dispatchedAt ||
      baseline.articleIds.length > 1000 || baseline.articleIds.some(id => !BAIJIAHAO_POST_ID.test(id)) ||
      new Set(baseline.articleIds).size !== baseline.articleIds.length || !expectedId || !BAIJIAHAO_POST_ID.test(expectedId) ||
      baseline.articleIds.includes(expectedId)) return null;
  return { ...scope(entry), platformId: 'baijiahao', title: entry.content.title, dispatchedAt, baseline, expectedPlatformArticleId: expectedId };
}

async function readReceipt(store: Store, browser: Reader, job: ClaimedJob, entry: Attempt, tabId: number,
  { signal, refreshList }: ReceiptInput): Promise<Ledger> {
  const binding = receiptBinding(entry);
  if (!binding) return entry;
  const previous = new Set(binding.baseline.articleIds);
  for (let index = 0; index < MAX_POLLS; index++) {
    signal?.throwIfAborted();
    if (refreshList && (index === 0 || index === 2)) {
      try { await refreshList(); } catch { signal?.throwIfAborted(); }
    }
    const list = await inspectList(browser, tabId, entry.authorId, signal);
    if (list && list.observedAt >= binding.dispatchedAt) {
      const matching = list.items.filter(item => !previous.has(item.articleId) && item.title === binding.title &&
        item.articleId === binding.expectedPlatformArticleId);
      if (matching.length === 1 && ['published', 'submitted', 'rejected'].includes(matching[0].status)) {
        const { articleId, authorId, title, status, publishedAt } = matching[0];
        const observation: PublicationObservation = { ...scope(entry), observedAt: list.observedAt, url: list.url,
          listItems: [{ articleId, authorId, title, status, publishedAt }] };
        if (classifyPublicationReceipt(binding, observation).status !== 'unknown') return store.recordObservation(job, entry.id, observation);
      }
    }
    if (index + 1 < MAX_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  return entry;
}

async function bindDispatchArticle(bindArticle: PublishingStore['bindBaijiahaoDispatchArticle'], browser: Reader, job: ClaimedJob, entry: Attempt, tabId: number,
  editorTargetId: string, readEditorTarget: () => Promise<string>, signal?: AbortSignal) {
  const dispatchedAt = Date.parse(entry.dispatchedAt ?? '');
  if (!Number.isFinite(dispatchedAt) || !entry.baseline) return false;
  for (let index = 0; index < MAX_POLLS; index++) {
    signal?.throwIfAborted();
    const target = await readEditorTarget().catch(() => null);
    if (target && target !== editorTargetId) return false;
    if (target === editorTargetId) {
      const read = await browser.inspect(tabId, signal).catch(() => {
        signal?.throwIfAborted();
        return null;
      });
      const proof = read?.probe;
      if (proof?.kind === 'dispatch_receipt' && proof.authorId === entry.authorId && recent(proof.observedAt) &&
          proof.observedAt >= dispatchedAt && !entry.baseline.articleIds.includes(proof.articleId) &&
          baijiahaoDispatchArticleId(proof.url) === proof.articleId) {
        const confirmed = await readEditorTarget().catch(() => null);
        if (confirmed && confirmed !== editorTargetId) return false;
        if (confirmed === editorTargetId) {
          await bindArticle(job, entry.id, proof);
          return true;
        }
      }
    }
    if (index + 1 < MAX_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  return false;
}

/** Claim one click for the original editor and the verified media after handback. */
export async function executeBaijiahaoSubmission(store: Store, browser: BaijiahaoPublishingPort, job: ClaimedJob, input: ReceiptInput & {
  editorTabId: number; editorTargetId: string; editorDocumentKey: string; listTabId: number; readEditorTarget(): Promise<string>;
  beforeDispatch(): Promise<void>; beforeClick(): Promise<void>; assertWriteWindow?: () => void;
}): Promise<BaijiahaoWorkflowResult> {
  const { editorTabId, editorTargetId, editorDocumentKey, listTabId, submissionId, signal, beforeDispatch, beforeClick,
    readEditorTarget, assertWriteWindow } = input;
  const bindArticle = store.bindBaijiahaoDispatchArticle?.bind(store);
  if (!bindArticle) throw issue('publishing_driver_unavailable', '当前工作台无法持久保存百家号原提交编号。');
  signal?.throwIfAborted();
  const entry = await store.readForWorker(job, submissionId);
  if (job.kind !== 'publication' || job.task.purpose !== 'publication' || entry.taskId !== job.taskId || entry.platformId !== 'baijiahao' ||
      !BAIJIAHAO_AUTHOR_ID.test(entry.authorId) || entry.preparationTargetId !== editorDocumentKey || editorTabId === listTabId) {
    throw issue('publishing_task_unbound', '此任务未绑定百家号原稿与原编辑页。');
  }
  if (job.recovered || entry.accountArchived || entry.state !== 'authorized' || !(Date.parse(entry.expiresAt) > Date.now())) throw unavailable();
  const { coverRef, baijiahaoAdditionalCoverRefs, imageRefs, imageRequirement } = entry.content;
  if (!coverRef || !isBaijiahaoImageSelection(coverRef, baijiahaoAdditionalCoverRefs, imageRefs) ||
      imageRequirement === 'absent' && imageRefs?.length) throw editorUnbound();
  const media = { coverRef, ...(baijiahaoAdditionalCoverRefs ? { baijiahaoAdditionalCoverRefs } : {}),
    ...(imageRefs?.length ? { imageRefs } : {}) };
  const sameRefs = (expected?: readonly string[], actual?: readonly string[]) =>
    (expected?.length ?? 0) === (actual?.length ?? 0) && (expected ?? []).every((ref, index) => ref === actual?.[index]);

  await beforeDispatch();
  const baseline = await readBaseline(browser, listTabId, entry.authorId, signal);
  if (await readEditorTarget() !== editorTargetId || await browser.documentKey(editorTabId, signal) !== editorDocumentKey) throw editorUnbound();
  const matches = (probe: BaijiahaoEditorProbe) => probe.authorId === entry.authorId && !probe.blocking && recent(probe.observedAt) &&
    isBaijiahaoEditorUrl(probe.url) && probe.contentFrameVerified === true && probe.bodyRegistered === true && probe.coverRef === coverRef &&
    probe.title === entry.content.title && probe.body === entry.content.body.replace(/\r\n/g, '\n') &&
    sameRefs(baijiahaoAdditionalCoverRefs, probe.baijiahaoAdditionalCoverRefs) && sameRefs(imageRefs, probe.bodyImageRefs);
  const { probe, finalRef } = await browser.inspect(editorTabId, signal, media);
  if (probe.kind !== 'editor' || !finalRef || !matches(probe)) throw editorUnbound();
  const observation: TrustedPreparation = { ...scope(entry), tabId: editorTabId, observedAt: probe.observedAt, url: probe.url,
    contentFrameUrl: probe.contentFrameUrl, contentFrameVerified: true, title: probe.title, body: probe.body,
    fieldChecks: [{ field: 'cover', required: true, state: 'present' }], observedCoverRef: probe.coverRef,
    observedBaijiahaoAdditionalCoverRefs: probe.baijiahaoAdditionalCoverRefs, observedImageRefs: probe.bodyImageRefs,
    finalControl: { label: '发布', ref: finalRef, verifiedInContext: true }, baijiahao: { targetId: editorDocumentKey, bodyRegistered: true } };
  if (!validateSubmissionPreparation({ ...scope(entry), platformId: 'baijiahao', draft: entry.content, intent: 'publish',
    publishAuthorized: true }, observation).ok || await browser.documentKey(editorTabId, signal) !== editorDocumentKey) throw editorUnbound();

  signal?.throwIfAborted();
  assertWriteWindow?.();
  const permit = await store.claimSubmission(job, submissionId, observation, { baseline }).catch(async error => {
    if (error instanceof AppError) throw error;
    const current = await store.readForWorker(job, submissionId);
    if (current.state !== 'dispatching') throw error;
    return null;
  });
  if (!permit || permit.tabId !== editorTabId || permit.ref !== finalRef) {
    return result(await store.markUnknown(job, submissionId), 'not_dispatched');
  }
  let clickAuthorized = false;
  let dispatch: BaijiahaoDispatchResult;
  try {
    signal?.throwIfAborted();
    if (await readEditorTarget() !== editorTargetId || await browser.documentKey(editorTabId, signal) !== editorDocumentKey) throw editorUnbound();
    dispatch = await browser.dispatch(editorTabId, finalRef, fresh => matches(fresh) &&
      fresh.url === probe.url && fresh.contentFrameUrl === probe.contentFrameUrl, signal, async () => {
      await beforeClick();
      const current = await store.readForWorker(job, submissionId, { beforeWrite: true });
      if (current.state !== 'dispatching' || current.accountArchived || current.platformId !== 'baijiahao' || current.taskId !== job.taskId ||
          current.accountId !== entry.accountId || current.draftId !== entry.draftId || current.contentRevision !== entry.contentRevision ||
          current.authorId !== entry.authorId || current.preparationTargetId !== editorDocumentKey) throw unavailable();
      signal?.throwIfAborted();
      assertWriteWindow?.();
      clickAuthorized = true;
    });
  } catch {
    dispatch = clickAuthorized ? 'unknown' : 'not_dispatched';
  }
  if (dispatch === 'not_dispatched' || signal?.aborted) return result(await store.markUnknown(job, submissionId), dispatch);
  try {
    const spent = await store.readForWorker(job, submissionId);
    if (!await bindDispatchArticle(bindArticle, browser, job, spent, editorTabId, editorTargetId, readEditorTarget, signal)) {
      return result(await store.markUnknown(job, submissionId), dispatch);
    }
    const current = await store.readForWorker(job, submissionId);
    const receipt = await readReceipt(store, browser, job, current, listTabId, input);
    return result(receipt.state === 'dispatching' ? await store.markUnknown(job, submissionId) : receipt, dispatch);
  } catch (error) {
    try { return result(await store.markUnknown(job, submissionId), dispatch); }
    catch { throw error; }
  }
}

/** Verification can only read the original account list and persisted attempt. */
export async function verifyBaijiahaoSubmission(store: Store, browser: Reader, job: ClaimedJob,
  input: ReceiptInput & { tabId: number }): Promise<BaijiahaoWorkflowResult> {
  input.signal?.throwIfAborted();
  const attempt = await store.readForWorker(job, input.submissionId);
  if (job.kind !== 'publication_verify' || job.task.purpose !== 'publication_receipt' || attempt.verificationTaskId !== job.taskId ||
      attempt.platformId !== 'baijiahao') throw issue('publishing_task_unbound', '此任务未绑定百家号的原提交回执。');
  if (attempt.state === 'published' || attempt.state === 'rejected') return result(attempt, 'read_only');
  if (!['unknown', 'submitted'].includes(attempt.state) || !receiptBinding(attempt)) {
    throw issue('submission_receipt_unavailable', '没有可只读核对的百家号原提交。');
  }
  return result(await readReceipt(store, browser, job, attempt, input.tabId, input), 'read_only');
}
