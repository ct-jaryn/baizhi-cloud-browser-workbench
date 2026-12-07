// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as delay } from 'node:timers/promises';
import type { TextPostPort } from '../../../browser/text-post.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { X_MAX_BODY_LENGTH, X_POST_ID, isXAuthorPostsUrl, isXStatusUrl, xAuthorPostsUrl, xStatusId, xWeightedLength } from '../../../contracts/publishing-settings.ts';
import { classifyPublicationReceipt, getPublishingAdapter, publicationBodyFingerprint, validateSubmissionPreparation } from '../index.ts';
import type { PublicationObservation, SubmissionBinding } from '../index.ts';
import type { TrustedPreparation } from '../store/store.ts';
import type { PublishingStore } from '../store/store.ts';

type Store = Pick<PublishingStore, 'readForWorker' | 'claimSubmission' | 'markUnknown' | 'recordObservation'>;
type Attempt = Awaited<ReturnType<Store['readForWorker']>>;
type Ledger = Awaited<ReturnType<Store['recordObservation']>>;
type Dispatch = 'verified_dispatch' | 'not_dispatched' | 'unknown';
export type XWorkflowResult = { submissionId: string; dispatch: Dispatch | 'read_only';
  state: Ledger['state']; receipt: Ledger['receipt']; recovery: Ledger['recovery'] };

const adapter = getPublishingAdapter('x')!;
const MAX_POLLS = 4;
const POLL_INTERVAL_MS = 800;
const issue = (code: string, message: string) => new AppError(code, message, 409);
const unavailable = () => issue('submission_permit_unavailable', 'X 短帖的提交授权已失效或使用。');
const preflight = () => issue('submission_preflight_failed', 'X 原发布页的正文、账号或发布按钮未通过读回复核。');
const scope = (attempt: Attempt) => ({ articleId: attempt.draftId, attemptId: attempt.id,
  contentVersion: attempt.contentRevision, authorId: attempt.authorId, origin: 'browser_probe' as const });
const result = (attempt: Ledger, dispatch: XWorkflowResult['dispatch']): XWorkflowResult => ({
  submissionId: attempt.id, dispatch, state: attempt.state, receipt: attempt.receipt, recovery: attempt.recovery,
});
const normalize = (value: string) => value.normalize('NFKC').replace(/[\s\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '');

function baselineBinding(entry: Attempt): SubmissionBinding | null {
  const baseline = entry.baseline, dispatchedAt = Date.parse(entry.dispatchedAt ?? '');
  if (!baseline || baseline.authorId !== entry.authorId || !Number.isFinite(dispatchedAt) ||
      !Number.isSafeInteger(baseline.capturedAt) || baseline.capturedAt <= 0 || baseline.capturedAt > dispatchedAt ||
      baseline.articleIds.length > 1000 || baseline.articleIds.some(id => !X_POST_ID.test(id)) ||
      new Set(baseline.articleIds).size !== baseline.articleIds.length) return null;
  return { ...scope(entry), platformId: 'x', authorId: entry.authorId, title: entry.content.title,
    bodyHash: publicationBodyFingerprint(entry.content.body), imageCount: 0, dispatchedAt, baseline };
}

async function readBaseline(port: TextPostPort, tabId: number, handle: string, signal?: AbortSignal) {
  for (let index = 0; index < MAX_POLLS; index++) {
    signal?.throwIfAborted();
    const url = await port.url(tabId, signal).catch(() => null);
    if (url && isXAuthorPostsUrl(url, handle)) {
      const posts = await port.posts(tabId, signal).catch(() => null);
      if (posts) return { authorId: '', capturedAt: Date.now(), ids: posts.map(post => post.id) };
    }
    if (index + 1 < MAX_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  return null;
}

/** Read only the original account timeline and settle a new status against the frozen draft. */
async function settle(store: Store, port: TextPostPort, job: ClaimedJob, entry: Attempt, handle: string,
  listTabId: number, signal?: AbortSignal): Promise<Ledger> {
  const binding = baselineBinding(entry);
  if (!binding?.bodyHash || !entry.baseline) return entry;
  const previous = new Set(entry.baseline.articleIds);
  for (let index = 0; index < MAX_POLLS; index++) {
    signal?.throwIfAborted();
    await port.navigate(listTabId, xAuthorPostsUrl(handle), signal).catch(() => undefined);
    const posts = await port.posts(listTabId, signal).catch(() => null);
    for (const post of posts ?? []) {
      if (previous.has(post.id)) continue;
      const statusUrl = xStatusId(post.url) === post.id ? post.url : `https://x.com/${handle}/status/${post.id}`;
      if (!isXStatusUrl(statusUrl) || new URL(statusUrl).pathname.split('/')[1]?.toLowerCase() !== handle.toLowerCase()) continue;
      const statusTab = await port.open(statusUrl, signal).catch(() => null);
      if (!statusTab) continue;
      try {
        const text = await port.text(statusTab, signal).catch(() => '');
        if (!normalize(text).includes(normalize(entry.content.body))) continue;
        const observation: PublicationObservation = { ...scope(entry), observedAt: Date.now(), url: statusUrl,
          authorId: entry.authorId, text, x: { kind: 'status', articleId: post.id, bodyHash: binding.bodyHash } };
        if (classifyPublicationReceipt(binding, observation).status === 'published') {
          return await store.recordObservation(job, entry.id, observation);
        }
      } finally { await port.close(statusTab).catch(() => undefined); }
    }
    if (index + 1 < MAX_POLLS) await delay(POLL_INTERVAL_MS, undefined, { signal });
  }
  return entry;
}

/** Spend the permit only for the original composer, text and publish control. */
export async function executeXSubmission(store: Store, port: TextPostPort, job: ClaimedJob, input: {
  submissionId: string; editorTabId: number; listTabId: number; signal?: AbortSignal;
  beforeDispatch(): Promise<void>; beforeClick?(): Promise<void>; assertWriteWindow?(): void;
}): Promise<XWorkflowResult> {
  const { submissionId, editorTabId, listTabId, signal, beforeDispatch } = input;
  signal?.throwIfAborted();
  const entry = await store.readForWorker(job, submissionId);
  const handle = entry.accountHandle?.replace(/^@/, '') ?? '';
  const body = entry.content.body;
  if (job.kind !== 'publication' || job.task.purpose !== 'publication' || entry.taskId !== job.taskId || entry.platformId !== 'x' ||
      !handle || !/^[A-Za-z0-9_]{1,15}$/.test(handle) || editorTabId === listTabId || !body.trim() ||
      xWeightedLength(body) > X_MAX_BODY_LENGTH || body.includes('\r') || entry.content.coverRef || entry.content.imageRefs?.length) throw preflight();
  if (job.recovered || entry.accountArchived || entry.state !== 'authorized' || !(Date.parse(entry.expiresAt) > Date.now())) throw unavailable();
  const baseline = await readBaseline(port, listTabId, handle, signal);
  if (!baseline) throw issue('submission_evidence_unbound', '提交前无法核对 X 原账号的时间线。');
  let clickedOnce = false;
  try {
    await port.fill(editorTabId, body, signal);
    const editor = await port.editor(editorTabId, signal);
    if (editor.length !== body.length || !body.startsWith(editor.body.slice(0, Math.min(editor.body.length, 200)))) throw preflight();
    await beforeDispatch();
    const control = await port.submit(editorTabId, adapter.editor.finalLabels);
    const url = await port.url(editorTabId, signal);
    if (!control || !url || !adapter.editor.hosts.includes(new URL(url).hostname)) throw preflight();
    const observation: TrustedPreparation = { ...scope(entry), tabId: editorTabId, observedAt: Date.now(), url, body,
      fieldChecks: [], finalControl: { label: control.label, ref: control.ref, verifiedInContext: true } };
    if (!validateSubmissionPreparation({ platformId: 'x', articleId: entry.draftId, attemptId: entry.id,
          contentVersion: entry.contentRevision, authorId: entry.authorId, intent: 'publish', publishAuthorized: true,
          draft: entry.content }, observation).ok) throw preflight();
    signal?.throwIfAborted();
    input.assertWriteWindow?.();
    const permit = await store.claimSubmission(job, submissionId, observation, { baseline: {
      authorId: entry.authorId, capturedAt: baseline.capturedAt, articleIds: baseline.ids } }).catch(async error => {
      if (error instanceof AppError) throw error;
      const current = await store.readForWorker(job, submissionId);
      if (current.state !== 'dispatching') throw error;
      return null;
    });
    if (!permit || permit.tabId !== editorTabId || permit.ref !== control.ref) {
      return result(await store.markUnknown(job, submissionId), 'not_dispatched');
    }
    const current = await store.readForWorker(job, submissionId, { beforeWrite: true });
    if (current.state !== 'dispatching' || current.accountArchived || current.platformId !== 'x' ||
        current.taskId !== job.taskId || current.authorId !== entry.authorId ||
        current.contentRevision !== entry.contentRevision) throw unavailable();
    signal?.throwIfAborted();
    await input.beforeClick?.();
    input.assertWriteWindow?.();
    clickedOnce = true;
    const dispatch = await port.click(editorTabId, control.ref, signal);
    if (dispatch !== 'clicked') return result(await store.markUnknown(job, submissionId), 'unknown');
    try {
      const settled = await settle(store, port, job, current, handle, listTabId, signal);
      return result(settled.state === 'dispatching' ? await store.markUnknown(job, submissionId) : settled, 'verified_dispatch');
    } catch {
      return result(await store.markUnknown(job, submissionId), 'unknown');
    }
  } catch (error) {
    if (!clickedOnce && error instanceof AppError) throw error;
    return result(await store.markUnknown(job, submissionId), clickedOnce ? 'unknown' : 'not_dispatched');
  }
}

/** A read-only verification may settle a new status without spending a permit. */
export async function verifyXSubmission(store: Store, port: TextPostPort, job: ClaimedJob,
  input: { submissionId: string; listTabId: number; signal?: AbortSignal }): Promise<XWorkflowResult> {
  input.signal?.throwIfAborted();
  const attempt = await store.readForWorker(job, input.submissionId);
  if (job.kind !== 'publication_verify' || job.task.purpose !== 'publication_receipt' ||
      attempt.verificationTaskId !== job.taskId || attempt.platformId !== 'x') {
    throw issue('publishing_task_unbound', '此任务未绑定 X 的原提交回执。');
  }
  if (attempt.state === 'published' || attempt.state === 'rejected') return result(attempt, 'read_only');
  if (!['unknown', 'submitted'].includes(attempt.state) || !baselineBinding(attempt)) {
    throw issue('submission_receipt_unavailable', '没有可只读核对的 X 原提交。');
  }
  const handle = attempt.accountHandle?.replace(/^@/, '') ?? '';
  if (!handle) throw issue('submission_receipt_unavailable', '缺少可核对的原 X 账号 handle。');
  const settled = await settle(store, port, job, attempt, handle, input.listTabId, input.signal);
  return result(settled, 'read_only');
}
