// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as delay } from 'node:timers/promises';
import type { BilibiliDispatchResult, BilibiliEditorProbe, BilibiliPublishingPort } from '../../../browser/bilibili-publishing.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { BILIBILI_AUTHOR_ID, BILIBILI_LIST_FRAME_URL, BILIBILI_OPUS_ID, bilibiliOpusId, isBilibiliBodyImageSelection, isBilibiliEditorUrl,
  isBilibiliListUrl } from '../../../contracts/publishing-settings.ts';
import { classifyPublicationReceipt } from '../evidence.ts';
import type { PublicationObservation, SubmissionBinding } from '../evidence.ts';
import { validateSubmissionPreparation } from '../submission.ts';
import type { PreSubmitBaseline, PublishingStore, TrustedPreparation } from '../store/store.ts';

type Store = Pick<PublishingStore, 'readForWorker' | 'claimSubmission' | 'markUnknown' | 'recordObservation'>;
type Attempt = Awaited<ReturnType<Store['readForWorker']>>;
type Ledger = Awaited<ReturnType<Store['recordObservation']>>;
type Reader = Pick<BilibiliPublishingPort, 'inspect'>;
type Read = Awaited<ReturnType<Reader['inspect']>>['probe'];
type ReceiptInput = { submissionId: string; signal?: AbortSignal };
type VerifyInput = ReceiptInput & { tabId: number; refreshList?: () => Promise<void>; inspectArticle?: (articleId: string) => Promise<Read | null> };
type OriginalEditor = { editorTabId: number; editorTargetId: string; editorDocumentKey: string; readEditorTarget(): Promise<string> };
export type BilibiliWorkflowResult = { submissionId: string; dispatch: BilibiliDispatchResult | 'read_only';
  state: Ledger['state']; receipt: Ledger['receipt']; recovery: Ledger['recovery'] };

const LIST_POLLS = 3;
const POLL_INTERVAL_MS = 350;
const ACCEPTANCE_WAIT_MS = 6_000;
const knownStatus = new Set(['published', 'submitted', 'rejected']);
const issue = (code: string, text: string) => new AppError(code, text, 409);
const unavailable = () => issue('submission_permit_unavailable', 'B 站专栏原稿的提交授权已失效或使用。');
const editorUnbound = () => issue('submission_preflight_failed', '请在原 B 站专栏编辑页核对标题、正文、配图、封面和发布设置。');
const scope = (attempt: Attempt) => ({ articleId: attempt.draftId, attemptId: attempt.id,
  contentVersion: attempt.contentRevision, authorId: attempt.authorId, origin: 'browser_probe' as const });
const result = (attempt: Ledger, dispatch: BilibiliWorkflowResult['dispatch']): BilibiliWorkflowResult => ({
  submissionId: attempt.id, dispatch, state: attempt.state, receipt: attempt.receipt, recovery: attempt.recovery,
});

function recent(observedAt: number) {
  const now = Date.now();
  return Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= now && now - observedAt < 90_000;
}

function receiptBinding(entry: Attempt): (SubmissionBinding & { baseline: PreSubmitBaseline }) | null {
  const dispatchedAt = Date.parse(entry.dispatchedAt ?? '');
  const baseline = entry.baseline;
  const articleId = entry.receipt?.platformArticleId;
  if (!BILIBILI_AUTHOR_ID.test(entry.authorId) || !Number.isFinite(dispatchedAt) || !baseline || baseline.authorId !== entry.authorId ||
      !Number.isSafeInteger(baseline.capturedAt) || baseline.capturedAt <= 0 || baseline.capturedAt > dispatchedAt || baseline.articleIds.length ||
      !baseline.bilibili?.acceptanceAbsent || !baseline.bilibili.editorTargetId || articleId && !BILIBILI_OPUS_ID.test(articleId)) return null;
  return { ...scope(entry), platformId: 'bilibili', title: entry.content.title, dispatchedAt, baseline, expectedPlatformArticleId: articleId };
}

async function inspect(browser: Reader, tabId: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return browser.inspect(tabId, signal).catch(() => {
    signal?.throwIfAborted();
    return null;
  });
}

async function originalAcceptance(browser: Reader, entry: Attempt, editor: OriginalEditor, notBefore: number, signal?: AbortSignal) {
  const binding = receiptBinding(entry);
  if (!binding || binding.baseline.bilibili?.editorTargetId !== editor.editorDocumentKey) return null;
  const timeout = AbortSignal.timeout(ACCEPTANCE_WAIT_MS);
  const active = signal ? AbortSignal.any([timeout, signal]) : timeout;
  try {
    while (!active.aborted) {
      if (await editor.readEditorTarget().catch(() => null) !== editor.editorTargetId) return null;
      const probe = (await inspect(browser, editor.editorTabId, active))?.probe;
      if (probe?.kind === 'acceptance' && probe.fromOriginalDispatch === true && isBilibiliEditorUrl(probe.url) &&
          probe.authorId === entry.authorId && recent(probe.observedAt) && probe.observedAt >= Math.max(binding.dispatchedAt, notBefore) &&
          BILIBILI_OPUS_ID.test(probe.articleId) &&
          await editor.readEditorTarget().catch(() => null) === editor.editorTargetId && !active.aborted) {
        const receipt = { kind: 'acceptance' as const, articleId: probe.articleId, editorTargetId: editor.editorDocumentKey };
        const bilibili = probe.receiptSource === 'native_create' && probe.articleUrl === undefined
          ? { ...receipt, receiptSource: 'native_create' as const }
          : probe.receiptSource === 'modal_link' && typeof probe.articleUrl === 'string' && bilibiliOpusId(probe.articleUrl) === probe.articleId
            ? { ...receipt, receiptSource: 'modal_link' as const, articleUrl: probe.articleUrl } : null;
        if (!bilibili) return null;
        const observation: PublicationObservation = { ...scope(entry), observedAt: probe.observedAt, url: probe.url, title: entry.content.title,
          bilibili };
        return classifyPublicationReceipt(binding, observation).status === 'submitted' ? observation : null;
      }
      await delay(POLL_INTERVAL_MS, undefined, { signal: active });
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (!timeout.aborted) throw error;
  }
  return null;
}

/** Spend one permit on the returned original tab and accept its new native success dialog only. */
export async function executeBilibiliSubmission(store: Store, browser: BilibiliPublishingPort, job: ClaimedJob,
  input: ReceiptInput & OriginalEditor & { beforeDispatch(): Promise<void>; beforeClick(): Promise<void>; assertWriteWindow?: () => void }): Promise<BilibiliWorkflowResult> {
  const { editorTabId, editorTargetId, editorDocumentKey, readEditorTarget, submissionId, signal, beforeDispatch, beforeClick, assertWriteWindow } = input;
  signal?.throwIfAborted();
  const entry = await store.readForWorker(job, submissionId);
  if (job.kind !== 'publication' || job.task.purpose !== 'publication' || entry.taskId !== job.taskId || entry.platformId !== 'bilibili' ||
      !BILIBILI_AUTHOR_ID.test(entry.authorId) || entry.preparationTargetId !== editorDocumentKey) {
    throw issue('publishing_task_unbound', '此任务未绑定 B 站专栏原稿与原编辑页。');
  }
  if (job.recovered || entry.accountArchived || entry.state !== 'authorized' || !(Date.parse(entry.expiresAt) > Date.now())) throw unavailable();
  const coverRef = entry.content.coverRef;
  const imageRefs = entry.content.imageRefs ?? [];
  const hasMedia = Boolean(coverRef || imageRefs.length);
  if (!isBilibiliBodyImageSelection(coverRef, imageRefs) || hasMedia && entry.content.imageRequirement === 'absent' ||
      !hasMedia && entry.content.imageRequirement === 'required') throw editorUnbound();

  await beforeDispatch();
  if (await readEditorTarget() !== editorTargetId || await browser.documentKey(editorTabId, signal) !== editorDocumentKey) throw editorUnbound();
  const matches = (probe: BilibiliEditorProbe) => probe.authorId === entry.authorId && !probe.blocking && recent(probe.observedAt) &&
    isBilibiliEditorUrl(probe.url) && probe.contentFrameVerified === true && probe.bodyRegistered === true && probe.settingsOpen === true && probe.publicNow === true &&
    probe.customCover === Boolean(coverRef) && probe.coverRef === coverRef && probe.title === entry.content.title &&
    (probe.bodyImageRefs?.length ?? 0) === imageRefs.length && imageRefs.every((ref, index) => probe.bodyImageRefs?.[index] === ref) &&
    probe.body === entry.content.body.replace(/\r\n/g, '\n');
  const media = { ...(coverRef ? { coverRef } : {}), ...(imageRefs.length ? { imageRefs } : {}) };
  const { probe, finalRef } = await browser.inspect(editorTabId, signal, hasMedia ? media : undefined);
  if (probe.kind !== 'editor' || !finalRef || !matches(probe)) throw editorUnbound();
  const observation: TrustedPreparation = { ...scope(entry), tabId: editorTabId, observedAt: probe.observedAt, url: probe.url,
    contentFrameUrl: probe.contentFrameUrl, contentFrameVerified: true, title: probe.title, body: probe.body,
    observedCoverRef: probe.coverRef, observedImageRefs: probe.bodyImageRefs,
    fieldChecks: coverRef ? [{ field: 'cover', required: true, state: 'present' }] : [],
    finalControl: { label: '发布', ref: finalRef, verifiedInContext: true },
    bilibili: { targetId: editorDocumentKey, settingsOpen: true, publicNow: true, customCover: Boolean(coverRef), acceptanceAbsent: true } };
  if (!validateSubmissionPreparation({ ...scope(entry), platformId: 'bilibili', draft: entry.content, intent: 'publish', publishAuthorized: true }, observation).ok ||
      await browser.documentKey(editorTabId, signal) !== editorDocumentKey) throw editorUnbound();
  const baseline: PreSubmitBaseline = { authorId: entry.authorId, capturedAt: probe.observedAt, articleIds: [],
    bilibili: { editorTargetId: editorDocumentKey, acceptanceAbsent: true } };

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
  let clickNotBefore: number | undefined;
  let dispatch: BilibiliDispatchResult;
  try {
    signal?.throwIfAborted();
    if (await readEditorTarget() !== editorTargetId || await browser.documentKey(editorTabId, signal) !== editorDocumentKey) throw editorUnbound();
    dispatch = await browser.dispatch(editorTabId, finalRef, fresh => matches(fresh) && fresh.url === probe.url &&
      fresh.contentFrameUrl === probe.contentFrameUrl, signal, async () => {
      await beforeClick();
      const current = await store.readForWorker(job, submissionId, { beforeWrite: true });
      if (current.state !== 'dispatching' || current.accountArchived || current.platformId !== 'bilibili' || current.taskId !== job.taskId ||
          current.accountId !== entry.accountId || current.draftId !== entry.draftId || current.contentRevision !== entry.contentRevision ||
          current.authorId !== entry.authorId || current.preparationTargetId !== editorDocumentKey) throw unavailable();
      signal?.throwIfAborted();
      assertWriteWindow?.();
      clickNotBefore = Date.now();
    });
  } catch {
    dispatch = clickNotBefore === undefined ? 'not_dispatched' : 'unknown';
  }
  if (dispatch === 'not_dispatched' || signal?.aborted || clickNotBefore === undefined) return result(await store.markUnknown(job, submissionId), dispatch);
  try {
    const current = await store.readForWorker(job, submissionId);
    const acceptance = await originalAcceptance(browser, current, input, clickNotBefore, signal);
    const delivered = acceptance ? await store.recordObservation(job, submissionId, acceptance) : await store.markUnknown(job, submissionId);
    return result(delivered, dispatch);
  } catch (error) {
    try { return result(await store.markUnknown(job, submissionId), dispatch); }
    catch { throw error; }
  }
}

async function readReceipt(store: Store, browser: Reader, job: ClaimedJob, entry: Attempt, binding: SubmissionBinding,
  { tabId, signal, refreshList, inspectArticle }: VerifyInput): Promise<Ledger> {
  const articleId = binding.expectedPlatformArticleId!;
  let latest: Ledger = entry;
  for (let index = 0; index < LIST_POLLS; index++) {
    if (index === 1 && refreshList) {
      try { await refreshList(); } catch { signal?.throwIfAborted(); }
    }
    const proof = (await inspect(browser, tabId, signal))?.probe;
    if (proof?.kind === 'list' && proof.ready && proof.authorId === entry.authorId && recent(proof.observedAt) && proof.observedAt >= binding.dispatchedAt &&
        isBilibiliListUrl(proof.url) && [BILIBILI_LIST_FRAME_URL, BILIBILI_LIST_FRAME_URL + '/'].includes(proof.contentFrameUrl)) {
      const rows = proof.items.filter(item => item.articleId === articleId);
      const row = rows[0];
      if (rows.length === 1 && row.authorId === binding.authorId && row.title === binding.title && knownStatus.has(row.status) &&
          (!row.url || bilibiliOpusId(row.url) === articleId)) {
        const observation: PublicationObservation = { ...scope(entry), observedAt: proof.observedAt, url: proof.url,
          listItems: [row], bilibili: { kind: 'list', contentFrameUrl: proof.contentFrameUrl } };
        const classification = classifyPublicationReceipt(binding, observation);
        if (classification.status !== 'unknown') {
          if (classification.status === 'submitted' && latest.state === 'submitted' && latest.receipt?.platformArticleId === articleId) break;
          latest = await store.recordObservation(job, entry.id, observation);
          if (latest.state === 'published' || latest.state === 'rejected') return latest;
          break;
        }
      }
    }
    if (index + 1 < LIST_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  if (!inspectArticle) return latest;
  signal?.throwIfAborted();
  const proof = await inspectArticle(articleId).catch(() => { signal?.throwIfAborted(); return null; });
  if (proof?.kind !== 'article' || proof.authorId !== binding.authorId || proof.title !== binding.title || proof.articleId !== articleId ||
      bilibiliOpusId(proof.url) !== articleId || !recent(proof.observedAt) || proof.observedAt < binding.dispatchedAt) return latest;
  const observation: PublicationObservation = { ...scope(entry), observedAt: proof.observedAt, url: proof.url, title: proof.title,
    bilibili: { kind: 'article', articleId } };
  return classifyPublicationReceipt(binding, observation).status === 'published' ? store.recordObservation(job, entry.id, observation) : latest;
}

/** Check only the previously accepted exact opus ID. A different work with the same title is irrelevant. */
export async function verifyBilibiliSubmission(store: Store, browser: Reader, job: ClaimedJob, input: VerifyInput): Promise<BilibiliWorkflowResult> {
  input.signal?.throwIfAborted();
  const attempt = await store.readForWorker(job, input.submissionId);
  if (job.kind !== 'publication_verify' || job.task.purpose !== 'publication_receipt' || attempt.verificationTaskId !== job.taskId ||
      attempt.platformId !== 'bilibili') throw issue('publishing_task_unbound', '此任务未绑定 B 站专栏的原提交回执。');
  if (attempt.state === 'published' || attempt.state === 'rejected') return result(attempt, 'read_only');
  const binding = receiptBinding(attempt);
  if (!['unknown', 'submitted'].includes(attempt.state) || !binding?.expectedPlatformArticleId) {
    throw issue('submission_receipt_unavailable', '没有可只读核对的 B 站专栏原提交编号。');
  }
  return result(await readReceipt(store, browser, job, attempt, binding, input), 'read_only');
}
