// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as delay } from 'node:timers/promises';
import type { DayuDispatchResult, DayuEditorProbe, DayuListProbe, DayuPublishingPort } from '../../../browser/dayu-publishing.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { DAYU_AUTHOR_ID, DAYU_POST_ID, dayuCoverRefs, isDayuCoverSelection, isDayuEditorUrl, isDayuListUrl, sameDayuCover } from '../../../contracts/publishing-settings.ts';
import type { DayuCover, DayuInformationSource } from '../../../contracts/publishing-settings.ts';
import { classifyPublicationReceipt, withinPublicationWindow } from '../evidence.ts';
import type { PublicationObservation, SubmissionBinding } from '../evidence.ts';
import { validateSubmissionPreparation } from '../submission.ts';
import type { PreSubmitBaseline, PublishingStore, TrustedPreparation } from '../store/store.ts';

type Store = Pick<PublishingStore, 'readForWorker' | 'claimSubmission' | 'markUnknown' | 'recordObservation'> &
  Partial<Pick<PublishingStore, 'bindDayuDispatchArticle'>>;
type Attempt = Awaited<ReturnType<Store['readForWorker']>>;
type Ledger = Awaited<ReturnType<Store['recordObservation']>>;
type Reader = Pick<DayuPublishingPort, 'inspect'>;
type ReceiptInput = { submissionId: string; signal?: AbortSignal; refreshList?: () => Promise<void> };
type BoundReceipt = SubmissionBinding & { expectedPlatformArticleId: string };
export type DayuWorkflowResult = { submissionId: string; dispatch: DayuDispatchResult | 'read_only';
  state: Ledger['state']; receipt: Ledger['receipt']; recovery: Ledger['recovery'] };

const MAX_POLLS = 4;
const BASELINE_POLLS = 12;
const POLL_INTERVAL_MS = 350;
const ORIGINAL_RECEIPT_TIMEOUT_MS = 11_000;
const ORIGINAL_RECEIPT_POLL_MS = 600;
const knownStatus = new Set(['published', 'submitted', 'rejected']);
const issue = (code: string, text: string) => new AppError(code, text, 409);
const unavailable = () => issue('submission_permit_unavailable', '大鱼号原稿的提交授权已失效或使用。');
const editorUnbound = () => issue('submission_preflight_failed', '请在原大鱼号预览页核对原标题、已登记正文、正文配图顺序、各封面槽位和信息来源。');
const scope = (attempt: Attempt) => ({ articleId: attempt.draftId, attemptId: attempt.id, contentVersion: attempt.contentRevision,
  authorId: attempt.authorId, origin: 'browser_probe' as const });
const result = (attempt: Ledger, dispatch: DayuWorkflowResult['dispatch']): DayuWorkflowResult => ({
  submissionId: attempt.id, dispatch, state: attempt.state, receipt: attempt.receipt, recovery: attempt.recovery,
});

function recent(observedAt: number) {
  const now = Date.now();
  return Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= now && now - observedAt < 90_000;
}

function matchesImageRefs(expected: readonly string[], observed: readonly string[] | undefined) {
  const refs = observed ?? [];
  return refs.length === expected.length && expected.every((ref, index) => ref === refs[index]);
}

async function inspectList(browser: Reader, tabId: number, authorId: string, signal?: AbortSignal,
  media?: { coverRef: string; dayuCover?: DayuCover; imageRefs?: readonly string[] }) {
  signal?.throwIfAborted();
  const read = await browser.inspect(tabId, signal, media).catch(() => {
    signal?.throwIfAborted();
    return null;
  });
  const probe = read?.probe;
  if (probe?.kind !== 'list' || !probe.ready || probe.authorId !== authorId || !DAYU_AUTHOR_ID.test(authorId) ||
      !recent(probe.observedAt) || !isDayuListUrl(probe.url) || probe.items.length > 1000) return null;
  const ids = new Set<string>();
  for (const item of probe.items) {
    if (item.authorId !== authorId || !DAYU_POST_ID.test(item.articleId) || ids.has(item.articleId)) return null;
    ids.add(item.articleId);
  }
  return probe;
}

async function readBaseline(browser: Reader, tabId: number, entry: Attempt, signal?: AbortSignal): Promise<PreSubmitBaseline> {
  const { authorId, content: { title } } = entry;
  for (let index = 0; index < BASELINE_POLLS; index++) {
    const list = await inspectList(browser, tabId, authorId, signal);
    if (list) {
      const matchingTitle = list.items.some(item => item.title === title);
      return { authorId, capturedAt: list.observedAt, articleIds: list.items.map(item => item.articleId), dayu: { title, matchingTitle } };
    }
    if (index + 1 < BASELINE_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  throw issue('submission_evidence_unbound', '提交前无法核对大鱼号原账号的作品列表。');
}

function receiptBinding(entry: Attempt): BoundReceipt | null {
  const baseline = entry.baseline, dispatchedAt = Date.parse(entry.dispatchedAt ?? '');
  const expectedId = entry.expectedPlatformArticleId;
  if (!DAYU_AUTHOR_ID.test(entry.authorId) || !Number.isFinite(dispatchedAt) || !baseline || baseline.authorId !== entry.authorId ||
      !Number.isSafeInteger(baseline.capturedAt) || baseline.capturedAt <= 0 || baseline.capturedAt > dispatchedAt ||
      baseline.dayu?.title !== entry.content.title || baseline.dayu.matchingTitle || baseline.articleIds.length > 1000 ||
      baseline.articleIds.some(id => !DAYU_POST_ID.test(id)) || new Set(baseline.articleIds).size !== baseline.articleIds.length ||
      !expectedId || !DAYU_POST_ID.test(expectedId) || baseline.articleIds.includes(expectedId) ||
      entry.receipt?.platformArticleId && entry.receipt.platformArticleId !== expectedId) return null;
  return { ...scope(entry), platformId: 'dayu', title: entry.content.title, dispatchedAt, baseline, expectedPlatformArticleId: expectedId };
}

async function recordList(store: Store, job: ClaimedJob, entry: Attempt, binding: BoundReceipt, list: DayuListProbe) {
  if (list.observedAt < binding.dispatchedAt) return null;
  const row = list.items.find(item => item.articleId === binding.expectedPlatformArticleId && item.title === binding.title);
  if (!row || !knownStatus.has(row.status) || row.body !== undefined && row.body.replace(/\r\n/g, '\n') !== entry.content.body.replace(/\r\n/g, '\n')) return null;
  const { articleId, authorId, title, status, publishedAt } = row;
  const observation: PublicationObservation = { ...scope(entry), observedAt: list.observedAt, url: list.url,
    listItems: [{ articleId, authorId, title, status, publishedAt }] };
  return classifyPublicationReceipt(binding, observation).status === 'unknown' ? null : await store.recordObservation(job, entry.id, observation);
}

async function readReceipt(store: Store, browser: Reader, job: ClaimedJob, entry: Attempt, tabId: number,
  { signal, refreshList }: ReceiptInput): Promise<Ledger> {
  const binding = receiptBinding(entry);
  if (!binding) return entry;
  for (let index = 0; index < MAX_POLLS; index++) {
    signal?.throwIfAborted();
    if (refreshList && (index === 0 || index === 2)) {
      try { await refreshList(); } catch { signal?.throwIfAborted(); }
    }
    const list = await inspectList(browser, tabId, entry.authorId, signal);
    const receipt = list && await recordList(store, job, entry, binding, list);
    if (receipt) return receipt;
    if (index + 1 < MAX_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  return entry;
}

async function observeOriginalTransition(browser: Reader, entry: Attempt, tabId: number, targetId: string,
  readEditorTarget: () => Promise<string>, clickNotBefore: number,
  originalMedia: Pick<DayuEditorProbe, 'bodyCoverCount' | 'bodyCoverRefs'>, signal?: AbortSignal) {
  const baseline = entry.baseline;
  const dispatchedAt = Date.parse(entry.dispatchedAt ?? '');
  const { title, coverRef, dayuCover, imageRefs = [] } = entry.content;
  if (!Number.isFinite(dispatchedAt) || !coverRef || !baseline || !baseline.dayu || baseline.dayu.title !== title || baseline.dayu.matchingTitle) return null;
  const previous = new Set(baseline.articleIds);
  const expectedBody = entry.content.body.replace(/\r\n/g, '\n');
  const earliest = Math.max(dispatchedAt, clickNotBefore);
  const timeout = AbortSignal.timeout(ORIGINAL_RECEIPT_TIMEOUT_MS);
  const active = signal ? AbortSignal.any([timeout, signal]) : timeout;
  try {
    while (!active.aborted) {
      if (await readEditorTarget().catch(() => null) !== targetId) return null;
      const list = await inspectList(browser, tabId, entry.authorId, active, { coverRef, dayuCover, imageRefs });
      if (list?.fromOriginalDispatch === true && list.observedAt >= earliest) {
        const candidates = list.items.filter(item => !previous.has(item.articleId) &&
          withinPublicationWindow(item.publishedAt, earliest, list.observedAt));
        const row = candidates[0];
        const body = row?.body?.replace(/\r\n/g, '\n');
        if (candidates.length === 1 && row === list.items[0] && row.title === title && row.publishedAt !== undefined && row.coverRef === coverRef &&
            sameDayuCover(dayuCover, row.dayuCover) && body === expectedBody && matchesImageRefs(imageRefs, row.bodyImageRefs) &&
            (dayuCover ? row.bodyCoverCount === originalMedia.bodyCoverCount && matchesImageRefs(originalMedia.bodyCoverRefs ?? [], row.bodyCoverRefs) :
              imageRefs.length === 0 || row.bodyCoverCount === originalMedia.bodyCoverCount) && knownStatus.has(row.status) &&
            list.items.filter(item => item.title === title).length === 1 &&
            await readEditorTarget().catch(() => null) === targetId && !active.aborted) {
          return { list, row, createdAt: row.publishedAt, body, coverRef };
        }
      }
      await delay(ORIGINAL_RECEIPT_POLL_MS, undefined, { signal: active });
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (!timeout.aborted) throw error;
  }
  return null;
}

/** Spend one use on the original editor's open preview with the chosen source and frozen cover. */
export async function executeDayuSubmission(store: Store, browser: DayuPublishingPort, job: ClaimedJob, input: ReceiptInput & {
  editorTabId: number; editorTargetId: string; editorDocumentKey: string; listTabId: number; informationSource: DayuInformationSource;
  readEditorTarget(): Promise<string>; beforeDispatch(): Promise<void>; beforeClick(): Promise<void>; assertWriteWindow?: () => void;
}): Promise<DayuWorkflowResult> {
  const { editorTabId, editorTargetId, editorDocumentKey, listTabId, submissionId, informationSource, signal, beforeDispatch, beforeClick,
    readEditorTarget, assertWriteWindow } = input;
  const bindArticle = store.bindDayuDispatchArticle?.bind(store);
  if (!bindArticle) throw issue('publishing_driver_unavailable', '当前工作台无法持久保存大鱼号原提交编号。');
  signal?.throwIfAborted();
  const entry = await store.readForWorker(job, submissionId);
  if (job.kind !== 'publication' || job.task.purpose !== 'publication' || entry.taskId !== job.taskId || entry.platformId !== 'dayu' ||
      !DAYU_AUTHOR_ID.test(entry.authorId) || entry.preparationTargetId !== editorDocumentKey || editorTabId === listTabId) {
    throw issue('publishing_task_unbound', '此任务未绑定大鱼号原稿与原编辑页。');
  }
  if (job.recovered || entry.accountArchived || entry.state !== 'authorized' || !(Date.parse(entry.expiresAt) > Date.now())) throw unavailable();
  const { coverRef, dayuCover, imageRefs = [], imageRequirement } = entry.content;
  if (!coverRef || !isDayuCoverSelection(coverRef, dayuCover, imageRefs) || imageRequirement === 'absent') throw editorUnbound();

  await beforeDispatch();
  const baseline = await readBaseline(browser, listTabId, entry, signal);
  if (await readEditorTarget() !== editorTargetId || await browser.documentKey(editorTabId, signal) !== editorDocumentKey) throw editorUnbound();
  const allowedCovers = dayuCoverRefs(coverRef, dayuCover);
  const matches = (probe: DayuEditorProbe) => probe.authorId === entry.authorId && !probe.blocking && recent(probe.observedAt) &&
    isDayuEditorUrl(probe.url) && probe.contentFrameVerified === true && probe.bodyRegistered === true && probe.coverRef === coverRef &&
    probe.panelOpen === true && probe.informationSource === informationSource && sameDayuCover(dayuCover, probe.dayuCover) &&
    Number.isSafeInteger(probe.bodyCoverCount) && probe.bodyCoverCount >= 0 && probe.bodyCoverCount <= allowedCovers.length &&
    (!dayuCover || probe.bodyCoverRefs?.length === probe.bodyCoverCount &&
      new Set(probe.bodyCoverRefs).size === probe.bodyCoverCount && probe.bodyCoverRefs.every(ref => allowedCovers.includes(ref))) &&
    matchesImageRefs(imageRefs, probe.bodyImageRefs) && probe.title === entry.content.title && probe.body === entry.content.body.replace(/\r\n/g, '\n');
  const { probe, finalRef } = await browser.inspect(editorTabId, signal, { coverRef, ...(dayuCover ? { dayuCover } : {}), imageRefs });
  if (probe.kind !== 'editor' || !finalRef || !matches(probe)) throw editorUnbound();
  const observation: TrustedPreparation = { ...scope(entry), tabId: editorTabId, observedAt: probe.observedAt, url: probe.url,
    contentFrameUrl: probe.contentFrameUrl, contentFrameVerified: true, title: probe.title, body: probe.body, observedCoverRef: probe.coverRef,
    observedImageRefs: probe.bodyImageRefs, observedDayuCover: probe.dayuCover,
    fieldChecks: [{ field: 'cover', required: true, state: 'present' }, { field: 'source', required: true, state: 'present' }],
    finalControl: { label: '确认发表', ref: finalRef, verifiedInContext: true },
    dayu: { targetId: editorDocumentKey, informationSource, bodyRegistered: true, bodyCoverCount: probe.bodyCoverCount,
      ...(dayuCover ? { bodyCoverRefs: probe.bodyCoverRefs } : {}), previewOpen: true } };
  if (!validateSubmissionPreparation({ ...scope(entry), platformId: 'dayu', draft: entry.content, intent: 'publish', publishAuthorized: true }, observation).ok ||
      await browser.documentKey(editorTabId, signal) !== editorDocumentKey) throw editorUnbound();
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
  let dispatch: DayuDispatchResult;
  try {
    signal?.throwIfAborted();
    if (await readEditorTarget() !== editorTargetId || await browser.documentKey(editorTabId, signal) !== editorDocumentKey) throw editorUnbound();
    dispatch = await browser.dispatch(editorTabId, finalRef, fresh => matches(fresh) && fresh.url === probe.url &&
      fresh.contentFrameUrl === probe.contentFrameUrl && fresh.bodyCoverCount === probe.bodyCoverCount &&
      matchesImageRefs(probe.bodyCoverRefs ?? [], fresh.bodyCoverRefs), signal, async () => {
      await beforeClick();
      const current = await store.readForWorker(job, submissionId, { beforeWrite: true });
      if (current.state !== 'dispatching' || current.accountArchived || current.platformId !== 'dayu' || current.taskId !== job.taskId ||
          current.accountId !== entry.accountId || current.draftId !== entry.draftId || current.contentRevision !== entry.contentRevision ||
          current.authorId !== entry.authorId || current.preparationTargetId !== editorDocumentKey) throw unavailable();
      signal?.throwIfAborted();
      assertWriteWindow?.();
      clickNotBefore = Date.now();
    });
  } catch {
    dispatch = clickNotBefore === undefined ? 'not_dispatched' : 'unknown';
  }
  if (dispatch === 'not_dispatched' || signal?.aborted || clickNotBefore === undefined) {
    return result(await store.markUnknown(job, submissionId), dispatch);
  }
  try {
    const spent = await store.readForWorker(job, submissionId);
    const original = await observeOriginalTransition(browser, spent, editorTabId, editorTargetId, readEditorTarget, clickNotBefore,
      probe, signal);
    if (!original) return result(await store.markUnknown(job, submissionId), dispatch);
    const { list, row, createdAt, body, coverRef } = original;
    await bindArticle(job, submissionId, { url: list.url, articleId: row.articleId, authorId: row.authorId, observedAt: list.observedAt,
      itemCreatedAt: createdAt, title: row.title, body, coverRef, bodyImageRefs: row.bodyImageRefs,
      ...(dayuCover ? { dayuCover, bodyCoverRefs: row.bodyCoverRefs } : {}), editorTargetId: editorDocumentKey });
    const current = await store.readForWorker(job, submissionId);
    const binding = receiptBinding(current);
    const receipt = binding && await recordList(store, job, current, binding, list);
    return result(receipt || await store.markUnknown(job, submissionId), dispatch);
  } catch (error) {
    try { return result(await store.markUnknown(job, submissionId), dispatch); }
    catch { throw error; }
  }
}

/** Only an already bound original article ID can be checked by a later job. */
export async function verifyDayuSubmission(store: Store, browser: Reader, job: ClaimedJob,
  input: ReceiptInput & { tabId: number }): Promise<DayuWorkflowResult> {
  input.signal?.throwIfAborted();
  const attempt = await store.readForWorker(job, input.submissionId);
  if (job.kind !== 'publication_verify' || job.task.purpose !== 'publication_receipt' || attempt.verificationTaskId !== job.taskId ||
      attempt.platformId !== 'dayu') throw issue('publishing_task_unbound', '此任务未绑定大鱼号的原提交回执。');
  if (attempt.state === 'published' || attempt.state === 'rejected') return result(attempt, 'read_only');
  if (!['unknown', 'submitted'].includes(attempt.state) || !receiptBinding(attempt)) {
    throw issue('submission_receipt_unavailable', '没有可只读核对的大鱼号原提交编号。');
  }
  return result(await readReceipt(store, browser, job, attempt, input.tabId, input), 'read_only');
}
