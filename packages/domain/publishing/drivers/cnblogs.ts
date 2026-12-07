// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as delay } from 'node:timers/promises';
import type { CnblogsDispatchResult, CnblogsEditorProbe, CnblogsListProbe, CnblogsPublishingPort } from '../../../browser/cnblogs-publishing.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { CNBLOGS_AUTHOR_ID, CNBLOGS_POST_ID, cnblogsPublicationBody } from '../../../contracts/publishing-settings.ts';
import { classifyPublicationReceipt, withinPublicationWindow } from '../evidence.ts';
import type { PublicationObservation, SubmissionBinding } from '../evidence.ts';
import { editorAllowed, getPublishingAdapter, publishingUrl, validateSubmissionPreparation } from '../index.ts';
import type { PreSubmitBaseline, PublishingStore, TrustedPreparation } from '../store/store.ts';

type Store = Pick<PublishingStore, 'readForWorker' | 'claimSubmission' | 'markUnknown' | 'recordObservation'>;
type Attempt = Awaited<ReturnType<Store['readForWorker']>>;
type Ledger = Awaited<ReturnType<Store['recordObservation']>>;
type ReceiptInput = { submissionId: string; signal?: AbortSignal; refreshList?: () => Promise<void> };
type ListPort = Pick<CnblogsPublishingPort, 'inspect'>;
export type CnblogsWorkflowResult = { submissionId: string; dispatch: CnblogsDispatchResult | 'read_only';
  state: Ledger['state']; receipt: Ledger['receipt']; recovery: Ledger['recovery'] };

const adapter = getPublishingAdapter('cnblogs')!;
const MAX_POLLS = 4;
const POLL_INTERVAL_MS = 350;
const issue = (code: string, message: string) => new AppError(code, message, 409);
const unavailable = () => issue('submission_permit_unavailable', '博客园原稿的提交授权已失效或使用。');
const editorUnbound = () => issue('submission_preflight_failed', '博客园原稿的标题、Markdown 正文或发布按钮未通过读回复核。');
const scope = (attempt: Attempt) => ({ articleId: attempt.draftId, attemptId: attempt.id,
  contentVersion: attempt.contentRevision, authorId: attempt.authorId, origin: 'browser_probe' as const });
const result = (attempt: Ledger, dispatch: CnblogsWorkflowResult['dispatch']): CnblogsWorkflowResult => ({
  submissionId: attempt.id, dispatch, state: attempt.state, receipt: attempt.receipt, recovery: attempt.recovery,
});

function recentObservation(observedAt: number) {
  const now = Date.now();
  return Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= now && now - observedAt < 90_000;
}

async function inspectList(browser: ListPort, tabId: number, authorId: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const read = await browser.inspect(tabId, signal).catch(() => {
    signal?.throwIfAborted();
    return null;
  });
  const probe = read?.probe;
  if (probe?.kind !== 'list' || !probe.ready || probe.authorId !== authorId || !recentObservation(probe.observedAt) ||
      ![adapter.listUrl, adapter.listUrl + '/'].includes(probe.url) || probe.items.length > 1000) return null;
  const ids = new Set<string>();
  for (const item of probe.items) {
    if (item.authorId !== authorId || !CNBLOGS_POST_ID.test(item.articleId) || ids.has(item.articleId)) return null;
    ids.add(item.articleId);
  }
  return probe;
}

async function readBaseline(browser: ListPort, tabId: number, authorId: string, signal?: AbortSignal): Promise<CnblogsListProbe> {
  for (let index = 0; index < MAX_POLLS; index++) {
    const list = await inspectList(browser, tabId, authorId, signal);
    if (list) return list;
    if (index + 1 < MAX_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  throw issue('submission_evidence_unbound', '提交前无法核对博客园原账号的管理列表。');
}

function matchesEditor(probe: CnblogsEditorProbe, entry: Attempt, body: string) {
  const url = publishingUrl(probe.url);
  const path = probe.draftId ? `/posts/edit/${probe.draftId}` : '/posts/edit';
  return probe.authorId === entry.authorId && !probe.blocking && recentObservation(probe.observedAt) &&
    Boolean(url && !url.search && !url.hash && editorAllowed(adapter, probe.url) && [path, path + '/'].includes(url.pathname)) &&
    probe.title === entry.content.title && probe.body === body &&
    (probe.finalLabel === '发布' || probe.finalLabel === '发布草稿' && Boolean(probe.draftId)) &&
    (!probe.draftId || CNBLOGS_POST_ID.test(probe.draftId));
}

function dispatchBaseline(initial: CnblogsListProbe, latest: CnblogsListProbe, entry: Attempt, draftId?: string): PreSubmitBaseline {
  if (draftId) {
    const saved = latest.items.find(item => item.articleId === draftId);
    if (initial.items.some(item => item.articleId === draftId) ||
        saved && (saved.status !== 'draft' || saved.title !== entry.content.title.trim() || saved.authorId !== entry.authorId)) throw editorUnbound();
  }
  const articleIds = [...new Set([...initial.items, ...latest.items].map(item => item.articleId))].filter(id => id !== draftId);
  if (articleIds.length > 1000) throw issue('submission_evidence_unbound', '博客园原账号的作品基线超出核验范围。');
  return { authorId: entry.authorId, capturedAt: latest.observedAt, articleIds };
}

function receiptBinding(entry: Attempt): (SubmissionBinding & { baseline: PreSubmitBaseline }) | null {
  const dispatchedAt = Date.parse(entry.dispatchedAt ?? '');
  const baseline = entry.baseline;
  const expectedId = entry.receipt?.platformArticleId || entry.expectedPlatformArticleId || undefined;
  if (!CNBLOGS_AUTHOR_ID.test(entry.authorId) || !Number.isFinite(dispatchedAt) || !baseline || baseline.authorId !== entry.authorId ||
      !Number.isSafeInteger(baseline.capturedAt) || baseline.capturedAt <= 0 || baseline.capturedAt > dispatchedAt ||
      baseline.articleIds.length > 1000 || baseline.articleIds.some(id => !CNBLOGS_POST_ID.test(id)) ||
      new Set(baseline.articleIds).size !== baseline.articleIds.length || expectedId && !CNBLOGS_POST_ID.test(expectedId)) return null;
  return { ...scope(entry), platformId: 'cnblogs', dispatchedAt, baseline, expectedPlatformArticleId: expectedId,
    title: entry.content.title };
}

async function readReceipt(store: Store, browser: ListPort, job: ClaimedJob, entry: Attempt,
  tabId: number, { signal, refreshList }: ReceiptInput): Promise<Ledger> {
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
      const matching = list.items.filter(item => !previous.has(item.articleId) && item.title === binding.title.trim() &&
        (binding.expectedPlatformArticleId ? item.articleId === binding.expectedPlatformArticleId :
          withinPublicationWindow(item.postedAt, binding.dispatchedAt, list.observedAt)));
      if (matching.length === 1 && ['published', 'submitted', 'rejected'].includes(matching[0].status)) {
        const { postedAt, ...item } = matching[0];
        const observation: PublicationObservation = { ...scope(entry), observedAt: list.observedAt, url: list.url,
          listItems: [{ ...item, publishedAt: postedAt }] };
        if (classifyPublicationReceipt(binding, observation).status !== 'unknown') return store.recordObservation(job, entry.id, observation);
      }
    }
    if (index + 1 < MAX_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  return entry;
}

/** Create an original editor from the frozen draft and bind its single final action to the ledger. */
export async function executeCnblogsSubmission(store: Store, browser: CnblogsPublishingPort, job: ClaimedJob, input: ReceiptInput & {
  editorTabId: number; listTabId: number; beforeMutation(): Promise<void>; beforeDispatch(): Promise<void>; assertWriteWindow?: () => void;
}): Promise<CnblogsWorkflowResult> {
  const { editorTabId, listTabId, submissionId, signal, beforeMutation, beforeDispatch, assertWriteWindow } = input;
  signal?.throwIfAborted();
  const entry = await store.readForWorker(job, submissionId);
  if (job.kind !== 'publication' || job.task.purpose !== 'publication' || entry.taskId !== job.taskId || entry.platformId !== 'cnblogs' ||
      !CNBLOGS_AUTHOR_ID.test(entry.authorId) || editorTabId === listTabId) throw issue('publishing_task_unbound', '此任务未绑定博客园原稿与原账号。');
  if (job.recovered || entry.accountArchived || entry.state !== 'authorized' || !(Date.parse(entry.expiresAt) > Date.now())) throw unavailable();
  const initial = await readBaseline(browser, listTabId, entry.authorId, signal);
  const prepared = await browser.prepareDraft(editorTabId, { authorId: entry.authorId, draft: entry.content, beforeMutation, assertWriteWindow,
    previousArticleIds: initial.items.map(item => item.articleId) }, signal);
  const uploaded = prepared.uploadedImages;
  const body = cnblogsPublicationBody(entry.content.body, entry.content.imageRefs, uploaded);
  if (body === null || prepared.body !== body) throw editorUnbound();
  await beforeDispatch();
  await input.refreshList?.();
  const latest = await readBaseline(browser, listTabId, entry.authorId, signal);
  const { probe, finalRef } = await browser.inspect(editorTabId, signal);
  if (probe.kind !== 'editor' || !finalRef || !probe.finalLabel || !matchesEditor(probe, entry, body)) throw editorUnbound();
  const { draftId, finalLabel } = probe;
  const baseline = dispatchBaseline(initial, latest, entry, draftId);
  const observation: TrustedPreparation = { ...scope(entry), tabId: editorTabId, observedAt: probe.observedAt, url: probe.url,
    title: probe.title, body: probe.body, fieldChecks: [], finalControl: { label: finalLabel, verifiedInContext: true, ref: finalRef },
    ...(uploaded?.length ? { cnblogsImages: uploaded, observedImageRefs: uploaded.map(image => image.ref) } : {}),
    ...(draftId ? { cnblogsDraftId: draftId } : {}) };
  if (!validateSubmissionPreparation({ ...scope(entry), platformId: 'cnblogs', draft: entry.content, intent: 'publish',
    publishAuthorized: true }, observation).ok) throw editorUnbound();

  signal?.throwIfAborted();
  assertWriteWindow?.();
  const permit = await store.claimSubmission(job, submissionId, observation, { baseline, platformArticleId: draftId }).catch(async error => {
    if (error instanceof AppError) throw error;
    const current = await store.readForWorker(job, submissionId);
    if (current.state !== 'dispatching') throw error;
    return null;
  });
  if (!permit || permit.tabId !== editorTabId || permit.ref !== finalRef) {
    return result(await store.markUnknown(job, submissionId), 'not_dispatched');
  }
  let clickAuthorized = false;
  let dispatch: CnblogsDispatchResult;
  try {
    signal?.throwIfAborted();
    dispatch = await browser.dispatch(editorTabId, finalRef, fresh => matchesEditor(fresh, entry, body) &&
      fresh.url === probe.url && fresh.draftId === draftId && fresh.finalLabel === finalLabel, signal, async () => {
      const current = await store.readForWorker(job, submissionId, { beforeWrite: true });
      if (current.state !== 'dispatching' || current.accountArchived || current.platformId !== 'cnblogs' || current.taskId !== job.taskId ||
          current.accountId !== entry.accountId || current.draftId !== entry.draftId ||
          current.authorId !== entry.authorId || current.contentRevision !== entry.contentRevision ||
          current.expectedPlatformArticleId !== (draftId ?? null)) throw unavailable();
      signal?.throwIfAborted();
      assertWriteWindow?.();
      clickAuthorized = true;
    });
  } catch {
    // A lost native acknowledgement can be reconciled only through the original list.
    dispatch = clickAuthorized ? 'unknown' : 'not_dispatched';
  }
  if (dispatch === 'not_dispatched' || signal?.aborted) return result(await store.markUnknown(job, submissionId), dispatch);
  try {
    const current = await store.readForWorker(job, submissionId);
    const observed = await readReceipt(store, browser, job, current, listTabId, input);
    return result(observed.state === 'dispatching' ? await store.markUnknown(job, submissionId) : observed, dispatch);
  } catch (error) {
    try { return result(await store.markUnknown(job, submissionId), dispatch); }
    catch { throw error; }
  }
}

/** Read a receipt for the original attempt and its persisted baseline. */
export async function verifyCnblogsSubmission(store: Store, browser: ListPort, job: ClaimedJob,
  input: ReceiptInput & { tabId: number }): Promise<CnblogsWorkflowResult> {
  input.signal?.throwIfAborted();
  const attempt = await store.readForWorker(job, input.submissionId);
  if (job.kind !== 'publication_verify' || job.task.purpose !== 'publication_receipt' || attempt.verificationTaskId !== job.taskId ||
      attempt.platformId !== 'cnblogs') throw issue('publishing_task_unbound', '此任务未绑定博客园的原提交回执。');
  if (attempt.state === 'published' || attempt.state === 'rejected') return result(attempt, 'read_only');
  if (!['dispatching', 'unknown', 'submitted'].includes(attempt.state) || !receiptBinding(attempt)) {
    throw issue('submission_receipt_unavailable', '没有可只读核对的博客园原提交。');
  }
  return result(await readReceipt(store, browser, job, attempt, input.tabId, input), 'read_only');
}
