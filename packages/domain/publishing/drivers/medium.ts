// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as delay } from 'node:timers/promises';
import type { MediumDispatchResult, MediumEditorProbe, MediumPublishingPort } from '../../../browser/medium-publishing.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { isMediumPublishedListUrl, isMediumSiteIssue, MEDIUM_POST_ID, mediumPersonalStoryUrl, mediumSavedEditorId, mediumSiteIssueLabels, sameMediumTopics } from '../../../contracts/publishing-settings.ts';
import type { MediumSiteIssue } from '../../../contracts/publishing-settings.ts';
import { classifyPublicationReceipt } from '../evidence.ts';
import type { PublicationObservation, SubmissionBinding } from '../evidence.ts';
import { validatePublicationDraft, validateSubmissionPreparation } from '../submission.ts';
import type { PublishingStore, TrustedPreparation } from '../store/store.ts';

type Store = Pick<PublishingStore, 'readForWorker' | 'claimSubmission' | 'markUnknown' | 'recordObservation'>;
type Attempt = Awaited<ReturnType<Store['readForWorker']>>;
type Ledger = Awaited<ReturnType<Store['recordObservation']>>;
type Reader = Pick<MediumPublishingPort, 'inspect'>;
type ReceiptInput = { submissionId: string; signal?: AbortSignal; refreshList?: () => Promise<void> };
type OriginalEditor = { editorTabId: number; editorTargetId: string; readEditorTarget(): Promise<string> };
export type MediumWorkflowResult = { submissionId: string; dispatch: MediumDispatchResult | 'read_only';
  state: Ledger['state']; receipt: Ledger['receipt']; recovery: Ledger['recovery']; siteIssue?: MediumSiteIssue };

const MAX_POLLS = 4;
const POLL_INTERVAL_MS = 350;
const issue = (code: string, message: string) => new AppError(code, message, 409);
const unavailable = () => issue('submission_permit_unavailable', 'Medium 原稿的提交授权已失效或使用。');
const editorUnbound = () => issue('submission_preflight_failed', '请在原 Medium 草稿核对原文、配图顺序、主题、发布目标与付费设置。');
const normalizeTarget = (value: string) => value.normalize('NFC').replace(/\s+/g, ' ').trim();
const scope = (attempt: Attempt) => ({ articleId: attempt.draftId, attemptId: attempt.id,
  contentVersion: attempt.contentRevision, authorId: attempt.authorId, origin: 'browser_probe' as const });
const result = (attempt: Ledger, dispatch: MediumWorkflowResult['dispatch'], siteIssue?: MediumSiteIssue): MediumWorkflowResult => ({
  submissionId: attempt.id, dispatch, state: attempt.state, receipt: attempt.receipt, recovery: attempt.recovery,
  ...(attempt.state === 'unknown' && siteIssue ? { siteIssue } : {}),
});

function recent(observedAt: number) {
  const now = Date.now();
  return Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= now && now - observedAt < 90_000;
}

async function inspect(browser: Reader, tabId: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return browser.inspect(tabId, signal).catch(() => {
    signal?.throwIfAborted();
    return null;
  });
}

async function inspectList(browser: Reader, tabId: number, authorId: string, signal?: AbortSignal) {
  const read = await inspect(browser, tabId, signal);
  const probe = read?.probe;
  if (probe?.kind !== 'list' || !probe.ready || probe.authorId !== authorId || !recent(probe.observedAt) ||
      !isMediumPublishedListUrl(probe.url) || probe.items.length > 1000) return null;
  const ids = new Set<string>();
  for (const item of probe.items) {
    if (item.authorId !== authorId || !MEDIUM_POST_ID.test(item.articleId) || ids.has(item.articleId) ||
        !mediumPersonalStoryUrl(item.url, authorId, item.articleId)) return null;
    ids.add(item.articleId);
  }
  return probe;
}

async function readBaseline(browser: Reader, listTabId: number, authorId: string, signal?: AbortSignal) {
  for (let index = 0; index < MAX_POLLS; index++) {
    const proof = await inspectList(browser, listTabId, authorId, signal);
    if (proof) return { authorId, capturedAt: proof.observedAt, articleIds: proof.items.map(item => item.articleId) };
    if (index + 1 < MAX_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  throw issue('submission_evidence_unbound', '提交前无法核对 Medium 原账号已发布的作品列表。');
}

function receiptBinding(entry: Attempt): SubmissionBinding | null {
  const id = entry.platformDraftId, baseline = entry.baseline;
  const dispatchedAt = Date.parse(entry.dispatchedAt ?? '');
  if (!id || !MEDIUM_POST_ID.test(id) || id !== entry.expectedPlatformArticleId ||
      entry.receipt?.platformArticleId && entry.receipt.platformArticleId !== id || !Number.isFinite(dispatchedAt) ||
      !baseline || baseline.authorId !== entry.authorId || !Number.isSafeInteger(baseline.capturedAt) ||
      baseline.capturedAt <= 0 || baseline.capturedAt > dispatchedAt || baseline.articleIds.length > 1000 ||
      baseline.articleIds.includes(id) || baseline.articleIds.some(prior => !MEDIUM_POST_ID.test(prior)) ||
      new Set(baseline.articleIds).size !== baseline.articleIds.length) return null;
  return { ...scope(entry), platformId: 'medium', title: entry.content.title, dispatchedAt, baseline,
    expectedPlatformArticleId: id, expectedPlatformDraftId: id };
}

async function inspectOriginal(browser: Reader, editor: OriginalEditor, signal?: AbortSignal) {
  if (await editor.readEditorTarget().catch(() => null) !== editor.editorTargetId) return null;
  const probe = (await inspect(browser, editor.editorTabId, signal))?.probe;
  return await editor.readEditorTarget().catch(() => null) === editor.editorTargetId ? probe : null;
}

function editorBound(probe: MediumEditorProbe, authorId: string, draftId: string) {
  return probe.authorId === authorId && probe.draftId === draftId && mediumSavedEditorId(probe.url) === draftId && recent(probe.observedAt);
}

function observedIssue(probe: Awaited<ReturnType<typeof inspectOriginal>>, authorId: string, draftId: string, since = 0) {
  if (probe?.kind === 'editor' && probe.blocking && isMediumSiteIssue(probe.siteIssue) && probe.observedAt >= since &&
      editorBound(probe, authorId, draftId)) return probe.siteIssue;
}

function originalAcceptance(probe: Awaited<ReturnType<typeof inspectOriginal>>, binding: SubmissionBinding) {
  const articleId = binding.expectedPlatformArticleId!;
  const url = `https://medium.com/p/${articleId}/submission`;
  if (probe?.kind === 'acceptance' && (probe.url === url || probe.url === url + '/') && probe.articleId === articleId &&
      probe.authorId === binding.authorId && probe.text && (!probe.title || probe.title === binding.title) &&
      recent(probe.observedAt) && probe.observedAt >= binding.dispatchedAt) return probe;
}

async function readReceipt(store: Store, browser: Reader, job: ClaimedJob, entry: Attempt, tabId: number,
  { signal, refreshList }: ReceiptInput, editor?: OriginalEditor): Promise<{ ledger: Ledger; siteIssue?: MediumSiteIssue }> {
  const binding = receiptBinding(entry);
  if (!binding) return { ledger: entry };
  const articleId = binding.expectedPlatformArticleId!;
  let ledger: Ledger = entry, siteIssue: MediumSiteIssue | undefined;
  for (let index = 0; index < MAX_POLLS; index++) {
    signal?.throwIfAborted();
    if (editor && ledger.state === 'dispatching') {
      const probe = await inspectOriginal(browser, editor, signal);
      siteIssue = observedIssue(probe, entry.authorId, articleId, binding.dispatchedAt) ?? siteIssue;
      const acceptance = originalAcceptance(probe, binding);
      if (acceptance) {
        const observation: PublicationObservation = { ...scope(entry), observedAt: acceptance.observedAt, url: acceptance.url,
          title: acceptance.title || undefined, text: acceptance.text, medium: { kind: 'acceptance', articleId } };
        if (classifyPublicationReceipt(binding, observation).status === 'submitted') ledger = await store.recordObservation(job, entry.id, observation);
      }
    }
    if (refreshList && (index === 0 || index === 2)) {
      try { await refreshList(); } catch { signal?.throwIfAborted(); }
    }
    const list = await inspectList(browser, tabId, entry.authorId, signal);
    if (list && list.observedAt >= binding.dispatchedAt) {
      const match = list.items.find(item => item.articleId === articleId && item.title === binding.title);
      if (match) {
        const observation: PublicationObservation = { ...scope(entry), observedAt: list.observedAt, url: list.url,
          listItems: [{ ...match, status: 'published' }], medium: { kind: 'published_list', articleId } };
        if (classifyPublicationReceipt(binding, observation).status === 'published') return { ledger: await store.recordObservation(job, entry.id, observation) };
      }
    }
    if (index + 1 < MAX_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  return { ledger, siteIssue };
}

/** Spend the permit only for the original, returned editor, its target, topics and paywall state. */
export async function executeMediumSubmission(store: Store, browser: MediumPublishingPort, job: ClaimedJob, input: ReceiptInput & OriginalEditor & {
  listTabId: number; topics: readonly string[]; publication?: string | null; paywalled?: boolean;
  beforeDispatch(): Promise<void>; beforeClick?(): Promise<void>; assertWriteWindow?: () => void;
}): Promise<MediumWorkflowResult> {
  const { editorTabId, editorTargetId, listTabId, submissionId, topics, publication, paywalled, signal, beforeDispatch, readEditorTarget, assertWriteWindow } = input;
  const expectedPublication = publication?.trim() ? normalizeTarget(publication) : null;
  signal?.throwIfAborted();
  const entry = await store.readForWorker(job, submissionId);
  const draftId = entry.platformDraftId;
  if (job.kind !== 'publication' || job.task.purpose !== 'publication' || entry.taskId !== job.taskId || entry.platformId !== 'medium' ||
      !draftId || !MEDIUM_POST_ID.test(draftId) || entry.preparationTargetId !== editorTargetId || editorTabId === listTabId) {
    throw issue('publishing_task_unbound', '此任务未绑定 Medium 的原草稿与编辑页。');
  }
  if (job.recovered || entry.accountArchived || entry.state !== 'authorized' || !(Date.parse(entry.expiresAt) > Date.now())) throw unavailable();
  if (!validatePublicationDraft('medium', entry.content).ok) throw editorUnbound();
  const imageRefs = entry.content.imageRefs ?? [];
  await beforeDispatch();
  const checkIssue = (probe: Awaited<ReturnType<typeof inspectOriginal>>) => {
    const siteIssue = observedIssue(probe, entry.authorId, draftId);
    if (siteIssue) throw issue(siteIssue, mediumSiteIssueLabels[siteIssue]);
  };
  const preflight = await inspectOriginal(browser, input, signal);
  if (!preflight) throw editorUnbound();
  checkIssue(preflight);
  const baseline = await readBaseline(browser, listTabId, entry.authorId, signal);
  if (baseline.articleIds.includes(draftId)) throw issue('submission_evidence_unbound', 'Medium 已发布列表中已有此草稿编号。');
  if (await readEditorTarget() !== editorTargetId) throw editorUnbound();
  const targetMatches = (probe: MediumEditorProbe) => expectedPublication
    ? probe.target?.kind === 'publication' && normalizeTarget(probe.target.name) === expectedPublication
    : probe.target?.kind === 'personal';
  const paywallMatches = (probe: MediumEditorProbe) => paywalled === true ? probe.paywalled === true : probe.paywalled !== true;
  const matches = (probe: MediumEditorProbe) => editorBound(probe, entry.authorId, draftId) && !probe.blocking &&
    probe.saved && probe.panelOpen && probe.publishable && targetMatches(probe) && paywallMatches(probe) &&
    probe.title === entry.content.title && probe.body === entry.content.body.replace(/\r\n/g, '\n') &&
    (probe.imageCount ?? 0) === imageRefs.length && sameMediumTopics(probe.topics, topics);
  const { probe, finalRef, observedImageRefs } = await browser.inspect(editorTabId, signal, imageRefs);
  if (await readEditorTarget() !== editorTargetId) throw editorUnbound();
  checkIssue(probe);
  if (probe.kind !== 'editor' || !finalRef || !probe.finalLabel || !matches(probe)) throw editorUnbound();
  const finalLabel = probe.finalLabel;
  const observation: TrustedPreparation = { ...scope(entry), tabId: editorTabId, observedAt: probe.observedAt, url: probe.url,
    title: probe.title, body: probe.body, fieldChecks: [], observedImageRefs, finalControl: { label: finalLabel, ref: finalRef, verifiedInContext: true },
    medium: { draftId, targetId: editorTargetId, topics: probe.topics,
      publication: probe.target?.kind === 'publication' ? probe.target.name : null, paywalled: probe.paywalled === true } };
  if (!validateSubmissionPreparation({ ...scope(entry), platformId: 'medium', draft: entry.content, intent: 'publish',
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
  let dispatch: MediumDispatchResult;
  try {
    signal?.throwIfAborted();
    if (await readEditorTarget() !== editorTargetId) throw editorUnbound();
    dispatch = await browser.dispatch(editorTabId, finalRef, fresh => matches(fresh) && fresh.finalLabel === finalLabel, signal, async () => {
      await input.beforeClick?.();
      const current = await store.readForWorker(job, submissionId, { beforeWrite: true });
      if (current.state !== 'dispatching' || current.accountArchived || current.platformId !== 'medium' || current.taskId !== job.taskId ||
          current.accountId !== entry.accountId || current.draftId !== entry.draftId || current.contentRevision !== entry.contentRevision ||
          current.authorId !== entry.authorId || current.platformDraftId !== draftId || current.expectedPlatformArticleId !== draftId ||
          current.preparationTargetId !== editorTargetId) throw unavailable();
      signal?.throwIfAborted();
      assertWriteWindow?.();
      clickAuthorized = true;
    });
  } catch {
    dispatch = clickAuthorized ? 'unknown' : 'not_dispatched';
  }
  if (signal?.aborted) return result(await store.markUnknown(job, submissionId), dispatch);
  try {
    const current = await store.readForWorker(job, submissionId);
    if (dispatch === 'not_dispatched') {
      const since = Date.parse(current.dispatchedAt ?? '');
      const cause = observedIssue(await inspectOriginal(browser, input, signal), entry.authorId, draftId, since);
      return result(await store.markUnknown(job, submissionId, cause), dispatch, cause);
    }
    const { ledger, siteIssue } = await readReceipt(store, browser, job, current, listTabId, input, input);
    return result(ledger.state === 'dispatching' ? await store.markUnknown(job, submissionId, siteIssue) : ledger, dispatch, siteIssue);
  } catch (error) {
    try { return result(await store.markUnknown(job, submissionId), dispatch); }
    catch { throw error; }
  }
}

/** A separate job reads only the original owner’s Published list, even if the permalink is public. */
export async function verifyMediumSubmission(store: Store, browser: Reader, job: ClaimedJob,
  input: ReceiptInput & { tabId: number }): Promise<MediumWorkflowResult> {
  input.signal?.throwIfAborted();
  const attempt = await store.readForWorker(job, input.submissionId);
  if (job.kind !== 'publication_verify' || job.task.purpose !== 'publication_receipt' || attempt.verificationTaskId !== job.taskId ||
      attempt.platformId !== 'medium') throw issue('publishing_task_unbound', '此任务未绑定 Medium 的原提交回执。');
  if (attempt.state === 'published' || attempt.state === 'rejected') return result(attempt, 'read_only');
  if (!['unknown', 'submitted'].includes(attempt.state) || !receiptBinding(attempt)) {
    throw issue('submission_receipt_unavailable', '没有可只读核对的 Medium 原提交。');
  }
  const { ledger } = await readReceipt(store, browser, job, attempt, input.tabId, input);
  return result(ledger, 'read_only');
}
