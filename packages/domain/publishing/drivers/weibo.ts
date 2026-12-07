// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as delay } from 'node:timers/promises';
import type { WeiboDispatchResult, WeiboEditorProbe, WeiboListProbe, WeiboPublishingPort } from '../../../browser/weibo-publishing.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { WEIBO_AUTHOR_ID, WEIBO_POST_ID } from '../../../contracts/publishing-settings.ts';
import { classifyPublicationReceipt, editorAllowed, getPublishingAdapter, publishingUrl,
  validateSubmissionPreparation } from '../index.ts';
import type { PublicationObservation, SubmissionBinding } from '../index.ts';
import { weiboReceiptBodyFingerprint, withinPublicationWindow } from '../evidence.ts';
import type { PreSubmitBaseline, PublishingStore, TrustedPreparation } from '../store/store.ts';

type Store = Pick<PublishingStore, 'readForWorker' | 'claimSubmission' | 'markUnknown' | 'recordObservation'>;
type Attempt = Awaited<ReturnType<Store['readForWorker']>>;
type Ledger = Awaited<ReturnType<Store['recordObservation']>>;
type ListItem = WeiboListProbe['items'][number];
type ReceiptInput = { submissionId: string; signal?: AbortSignal; refreshList?: () => Promise<void> };
export type WeiboWorkflowResult = { submissionId: string; dispatch: WeiboDispatchResult | 'read_only';
  state: Ledger['state']; receipt: Ledger['receipt']; recovery: Ledger['recovery'] };

const adapter = getPublishingAdapter('weibo')!;
const MAX_POLLS = 4;
const POLL_INTERVAL_MS = 350;
const MAX_EXPANSIONS = 3;
const issue = (code: string, message: string) => new AppError(code, message, 409);
const unavailable = () => issue('submission_permit_unavailable', '微博原稿的提交授权已失效或使用。');
const scope = (attempt: Attempt) => ({ articleId: attempt.draftId, attemptId: attempt.id,
  contentVersion: attempt.contentRevision, authorId: attempt.authorId, origin: 'browser_probe' as const });
const result = (attempt: Ledger, dispatch: WeiboWorkflowResult['dispatch']): WeiboWorkflowResult => ({
  submissionId: attempt.id, dispatch, state: attempt.state, receipt: attempt.receipt, recovery: attempt.recovery,
});

function officialPage(value: string, path: string) {
  const url = publishingUrl(value);
  return Boolean(url && adapter.editor.hosts.includes(url.hostname) && !url.search && !url.hash &&
    (url.pathname === path || url.pathname === `${path}/`));
}

function recentObservation(observedAt: number) {
  const now = Date.now();
  return Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= now && now - observedAt < 90_000;
}

async function inspectList(browser: Pick<WeiboPublishingPort, 'inspect'>, tabId: number, authorId: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const read = await browser.inspect(tabId, signal).catch(() => {
    signal?.throwIfAborted();
    return null;
  });
  const probe = read?.probe;
  if (probe?.kind !== 'list' || !probe.ready || probe.authorId !== authorId || !WEIBO_AUTHOR_ID.test(authorId) ||
      !recentObservation(probe.observedAt) || !officialPage(probe.url, `/u/${authorId}`) || probe.items.length > 1000) return null;
  const ids = new Set<string>();
  for (const item of probe.items) {
    if (item.authorId !== authorId || !WEIBO_POST_ID.test(item.articleId) || ids.has(item.articleId) ||
        !officialPage(item.url, `/${authorId}/${item.articleId}`) || !Number.isSafeInteger(item.imageCount) || item.imageCount < 0) return null;
    ids.add(item.articleId);
  }
  return probe;
}

async function readBaseline(browser: Pick<WeiboPublishingPort, 'inspect'>, tabId: number, authorId: string,
  signal?: AbortSignal): Promise<PreSubmitBaseline> {
  for (let index = 0; index < MAX_POLLS; index++) {
    const list = await inspectList(browser, tabId, authorId, signal);
    if (list) return { authorId, capturedAt: list.observedAt, articleIds: list.items.map(item => item.articleId) };
    if (index + 1 < MAX_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  throw issue('submission_evidence_unbound', '提交前无法核对微博原账号的作品列表。');
}

function matchesEditor(probe: WeiboEditorProbe, entry: Attempt) {
  const expected = entry.content.imageRefs ?? [];
  return probe.authorId === entry.authorId && !probe.blocking && !entry.content.coverRef &&
    editorAllowed(adapter, probe.url) && recentObservation(probe.observedAt) &&
    probe.body === entry.content.body.replace(/\r\n/g, '\n') && probe.imageRefs.length === expected.length &&
    expected.every((id, index) => probe.imageRefs[index] === id);
}

function foldedMatch(item: ListItem, draft: string) {
  if (item.body !== null) return false;
  if (!item.collapsedPrefix) return true;
  const normalize = (value: string) => value.normalize('NFKC').replace(/[\s\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '');
  const prefix = normalize(item.collapsedPrefix).replace(/\.{3,}$/, '');
  return !prefix || normalize(draft).startsWith(prefix);
}

function receiptBinding(entry: Attempt): SubmissionBinding | null {
  const dispatchedAt = Date.parse(entry.dispatchedAt ?? '');
  const baseline = entry.baseline;
  const expectedId = entry.receipt?.platformArticleId || entry.expectedPlatformArticleId || undefined;
  if (!WEIBO_AUTHOR_ID.test(entry.authorId) || !Number.isFinite(dispatchedAt) || !baseline || baseline.authorId !== entry.authorId ||
      !Number.isSafeInteger(baseline.capturedAt) || baseline.capturedAt <= 0 || baseline.capturedAt > dispatchedAt ||
      baseline.articleIds.length > 1000 || baseline.articleIds.some(id => !WEIBO_POST_ID.test(id)) ||
      new Set(baseline.articleIds).size !== baseline.articleIds.length || expectedId && !WEIBO_POST_ID.test(expectedId)) return null;
  return { ...scope(entry), platformId: 'weibo', dispatchedAt, baseline, expectedPlatformArticleId: expectedId,
    title: entry.content.title, bodyHash: weiboReceiptBodyFingerprint(entry.content.body), imageCount: entry.content.imageRefs?.length ?? 0 };
}

async function readReceipt(store: Store, browser: Pick<WeiboPublishingPort, 'inspect' | 'expand'>, job: ClaimedJob,
  entry: Attempt, tabId: number, { signal, refreshList }: ReceiptInput): Promise<Ledger> {
  const binding = receiptBinding(entry);
  if (!binding || !binding.bodyHash) return entry;
  const previous = new Set(binding.baseline!.articleIds);
  const expanded = new Set<string>();
  const candidates = (list: WeiboListProbe) => list.items.filter(item => !previous.has(item.articleId) &&
    item.imageCount === binding.imageCount && withinPublicationWindow(item.publishedAt, binding.dispatchedAt, list.observedAt) &&
    (!binding.expectedPlatformArticleId || binding.expectedPlatformArticleId === item.articleId));
  for (let index = 0; index < MAX_POLLS; index++) {
    signal?.throwIfAborted();
    if (refreshList && (index === 0 || index === 2)) {
      try { await refreshList(); } catch { signal?.throwIfAborted(); }
    }
    let list = await inspectList(browser, tabId, entry.authorId, signal);
    while (list && list.observedAt >= binding.dispatchedAt && expanded.size < MAX_EXPANSIONS) {
      const item = candidates(list).find(item => !expanded.has(item.articleId) && item.collapsedPrefix && foldedMatch(item, entry.content.body));
      if (!item) break;
      expanded.add(item.articleId);
      const opened = await browser.expand(tabId, entry.authorId, item.articleId, signal).catch(() => {
        signal?.throwIfAborted();
        return false;
      });
      if (opened) list = await inspectList(browser, tabId, entry.authorId, signal);
    }
    if (list && list.observedAt >= binding.dispatchedAt && !candidates(list).some(item => foldedMatch(item, entry.content.body))) {
      const observation: PublicationObservation = { ...scope(entry), observedAt: list.observedAt, url: list.url,
        listItems: candidates(list).flatMap(item => item.body === null ? [] : [{ articleId: item.articleId, authorId: item.authorId,
          url: item.url.replace(/\/$/, ''), bodyHash: weiboReceiptBodyFingerprint(item.body), imageCount: item.imageCount,
          publishedAt: item.publishedAt, status: '已发布' }]) };
      if (classifyPublicationReceipt(binding, observation).status === 'published') return store.recordObservation(job, entry.id, observation);
    }
    if (index + 1 < MAX_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  return entry;
}

/** A fresh, frozen permit allows one native click on the exact composer. */
export async function executeWeiboSubmission(store: Store, browser: WeiboPublishingPort, job: ClaimedJob, input: ReceiptInput & {
  editorTabId: number; listTabId: number; beforeMutation(): Promise<void>; beforeDispatch(): Promise<void>; assertWriteWindow?: () => void;
}): Promise<WeiboWorkflowResult> {
  const { editorTabId, listTabId, submissionId, signal, beforeMutation, beforeDispatch, assertWriteWindow } = input;
  signal?.throwIfAborted();
  const entry = await store.readForWorker(job, submissionId);
  if (job.kind !== 'publication' || job.task.purpose !== 'publication' || entry.taskId !== job.taskId || entry.platformId !== 'weibo' ||
      !WEIBO_AUTHOR_ID.test(entry.authorId) || editorTabId === listTabId) throw issue('publishing_task_unbound', '此任务未绑定微博原稿与原账号。');
  if (job.recovered || entry.accountArchived || entry.state !== 'authorized' || !(Date.parse(entry.expiresAt) > Date.now())) throw unavailable();
  const initial = await readBaseline(browser, listTabId, entry.authorId, signal);
  await browser.prepareDraft(editorTabId, { authorId: entry.authorId, draft: entry.content, beforeMutation, assertWriteWindow }, signal);
  await beforeDispatch();
  await input.refreshList?.();
  const latest = await readBaseline(browser, listTabId, entry.authorId, signal);
  const baseline = { ...latest, articleIds: [...new Set([...initial.articleIds, ...latest.articleIds])] };
  const { probe, finalRef } = await browser.inspect(editorTabId, signal);
  const observation: TrustedPreparation | null = probe.kind === 'editor' && finalRef && matchesEditor(probe, entry)
    ? { ...scope(entry), tabId: editorTabId, observedAt: probe.observedAt, url: probe.url, body: probe.body,
      fieldChecks: [], observedImageRefs: probe.imageRefs, finalControl: { label: '发送', verifiedInContext: true, ref: finalRef } } : null;
  if (!observation || !validateSubmissionPreparation({ ...scope(entry), platformId: 'weibo', draft: entry.content,
    intent: 'publish', publishAuthorized: true }, observation).ok) {
    throw issue('submission_preflight_failed', '微博原稿的正文、配图或发送按钮未通过读回复核。');
  }
  signal?.throwIfAborted();
  assertWriteWindow?.();
  const permit = await store.claimSubmission(job, submissionId, observation, { baseline }).catch(async error => {
    if (error instanceof AppError) throw error;
    // A dropped acknowledgement can follow a committed permit. Reconcile the ledger without clicking.
    const current = await store.readForWorker(job, submissionId);
    if (current.state !== 'dispatching') throw error;
    return null;
  });
  if (!permit || permit.tabId !== editorTabId || permit.ref !== finalRef) {
    return result(await store.markUnknown(job, submissionId), 'not_dispatched');
  }
  let clickAuthorized = false;
  let dispatch: WeiboDispatchResult;
  try {
    signal?.throwIfAborted();
    dispatch = await browser.dispatch(editorTabId, finalRef, fresh => matchesEditor(fresh, entry), signal, async () => {
      const current = await store.readForWorker(job, submissionId, { beforeWrite: true });
      if (current.state !== 'dispatching' || current.accountArchived || current.platformId !== 'weibo' || current.taskId !== job.taskId ||
          current.authorId !== entry.authorId || current.contentRevision !== entry.contentRevision) throw unavailable();
      signal?.throwIfAborted();
      assertWriteWindow?.();
      clickAuthorized = true;
    });
  } catch {
    // If the native click acknowledgement was lost, only the original list can settle its outcome.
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

/** A separate verification job may inspect the original baseline without a publish permit. */
export async function verifyWeiboSubmission(store: Store, browser: Pick<WeiboPublishingPort, 'inspect' | 'expand'>, job: ClaimedJob,
  input: ReceiptInput & { tabId: number }): Promise<WeiboWorkflowResult> {
  input.signal?.throwIfAborted();
  const attempt = await store.readForWorker(job, input.submissionId);
  if (job.kind !== 'publication_verify' || job.task.purpose !== 'publication_receipt' || attempt.verificationTaskId !== job.taskId ||
      attempt.platformId !== 'weibo') throw issue('publishing_task_unbound', '此任务未绑定微博的原提交回执。');
  if (attempt.state === 'published' || attempt.state === 'rejected') return result(attempt, 'read_only');
  if (!['dispatching', 'unknown', 'submitted'].includes(attempt.state) || !receiptBinding(attempt)) {
    throw issue('submission_receipt_unavailable', '没有可只读核对的微博原提交。');
  }
  return result(await readReceipt(store, browser, job, attempt, input.tabId, input), 'read_only');
}
