import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import type { SubmissionPreparation } from '../index.ts';
import type { PreSubmitBaseline, PublishingStore } from '../store/store.ts';
import { dispatchToutiaoSubmission, readToutiaoDispatchBaseline, readToutiaoVerifiedReceipt } from './toutiao.ts';
import type { ToutiaoArticleProof, ToutiaoDispatchPort, ToutiaoDispatchResult, ToutiaoPublishingPort } from './toutiao.ts';

type WorkerSubmission = Awaited<ReturnType<PublishingStore['readForWorker']>> & {
  baseline: PreSubmitBaseline | null;
  expectedPlatformArticleId: string | null;
};
type WorkflowStore = Pick<PublishingStore, 'claimSubmission' | 'markUnknown' | 'recordObservation'> & {
  readForWorker(job: ClaimedJob, id: string): Promise<WorkerSubmission>;
};
type LedgerState = Awaited<ReturnType<PublishingStore['recordObservation']>>;
type ReceiptInput = {
  signal?: AbortSignal;
  refreshList?: () => Promise<void>;
  inspectArticle(url: string, signal?: AbortSignal): Promise<ToutiaoArticleProof | null>;
};
export type ToutiaoWorkflowResult = {
  submissionId: string;
  dispatch: ToutiaoDispatchResult | 'read_only';
  state: LedgerState['state'];
  receipt: LedgerState['receipt'];
  recovery: LedgerState['recovery'];
};

const issue = (code: string, text: string) => new AppError(code, text, 409);
const MAX_RECEIPT_POLLS = 4;
const RECEIPT_POLL_DELAY = 350;

function attemptInput(entry: WorkerSubmission): SubmissionPreparation {
  return { platformId: 'toutiao', articleId: entry.draftId, attemptId: entry.id, contentVersion: entry.contentRevision,
    authorId: entry.authorId, draft: entry.content, intent: 'publish', publishAuthorized: true };
}

function result(entry: LedgerState, dispatch: ToutiaoWorkflowResult['dispatch']): ToutiaoWorkflowResult {
  return { submissionId: entry.id, dispatch, state: entry.state, receipt: entry.receipt, recovery: entry.recovery };
}

function claimBaselineMatches(stored: PreSubmitBaseline | null, captured: PreSubmitBaseline) {
  return stored?.authorId === captured.authorId && stored.capturedAt === captured.capturedAt &&
    stored.articleIds.length === captured.articleIds.length && stored.articleIds.every((id, index) => id === captured.articleIds[index]);
}

async function verifyReceipt(store: WorkflowStore, browser: ToutiaoPublishingPort, job: ClaimedJob, entry: WorkerSubmission, input: ReceiptInput & { tabId: number }) {
  const { baseline } = entry;
  const dispatchedAt = Date.parse(entry.dispatchedAt ?? '');
  if (!baseline || !Number.isSafeInteger(dispatchedAt) || dispatchedAt <= 0) return entry;
  const attempt = attemptInput(entry);
  const { tabId, signal, refreshList, inspectArticle } = input;
  let current: LedgerState = entry;
  for (let index = 0; index < MAX_RECEIPT_POLLS; index++) {
    signal?.throwIfAborted();
    if (index === 1 && refreshList) {
      try { await refreshList(); }
      catch { signal?.throwIfAborted(); }
    }
    // Every candidate comes from a fresh, complete same-author works list.
    // Its public page must also return the original full body and identity.
    const observation = await readToutiaoVerifiedReceipt(browser, {
      attempt, tabId, baseline, dispatchedAt, signal, inspectArticle,
      expectedPlatformArticleId: current.receipt?.platformArticleId ?? entry.expectedPlatformArticleId ?? undefined,
    }).catch(() => {
      signal?.throwIfAborted();
      return null;
    });
    if (observation) {
      current = await store.recordObservation(job, entry.id, observation);
      if (current.state === 'published' || current.state === 'rejected' || current.state === 'submitted' && entry.state !== 'submitted') return current;
    }
    if (index + 1 < MAX_RECEIPT_POLLS) await delay(RECEIPT_POLL_DELAY, undefined, { signal });
  }
  return current;
}

/** Dedicated submission may click the already-open original confirmation once. */
export async function executeToutiaoSubmission(store: WorkflowStore, browser: ToutiaoDispatchPort, job: ClaimedJob, input: ReceiptInput & {
  submissionId: string; editorTabId: number; listTabId: number; beforeDispatch(): Promise<void>;
}): Promise<ToutiaoWorkflowResult> {
  const { submissionId, editorTabId, listTabId, signal, beforeDispatch } = input;
  signal?.throwIfAborted();
  const entry = await store.readForWorker(job, submissionId);
  if (job.kind !== 'publication' || job.task.purpose !== 'publication' || entry.platformId !== 'toutiao' || entry.taskId !== job.taskId) {
    throw issue('publishing_task_unbound', '此任务未绑定头条号原稿提交。');
  }
  if (job.recovered || entry.accountArchived || entry.state !== 'authorized' || !(Date.parse(entry.expiresAt) > Date.now())) {
    throw issue('submission_permit_unavailable', '头条号原稿提交授权已失效或使用。');
  }
  if (editorTabId === listTabId) throw issue('submission_evidence_unbound', '头条号编辑器与作品列表须位于同一浏览器的独立标签页。');
  await beforeDispatch();
  await input.refreshList?.();
  const baseline = await readToutiaoDispatchBaseline(browser, listTabId, entry.authorId, signal);

  let claiming = false, claimed = false;
  let dispatched: ToutiaoDispatchResult;
  try {
    dispatched = await dispatchToutiaoSubmission(browser, {
      attempt: attemptInput(entry), baseline, editorTabId, signal,
      claim: async (observation, options) => {
        await beforeDispatch();
        signal?.throwIfAborted();
        claiming = true;
        const permit = await store.claimSubmission(job, submissionId, observation, options);
        claimed = true;
        await beforeDispatch();
        signal?.throwIfAborted();
        return permit;
      },
    });
  } catch (error) {
    if (claimed) return result(await store.markUnknown(job, submissionId), 'not_dispatched');
    if (!claiming || error instanceof AppError) throw error;
    // COMMIT may survive delivery loss. The missing permit never authorizes a click.
    const current = await store.readForWorker(job, submissionId);
    if (current.state !== 'dispatching') throw error;
    return result(await store.markUnknown(job, submissionId), 'not_dispatched');
  }

  if (dispatched === 'not_dispatched' || signal?.aborted) return result(await store.markUnknown(job, submissionId), dispatched);
  try {
    const current = await store.readForWorker(job, submissionId);
    if (!claimBaselineMatches(current.baseline, baseline.snapshot)) {
      return result(await store.markUnknown(job, submissionId), dispatched);
    }
    const verified = await verifyReceipt(store, browser, job, current, { ...input, tabId: listTabId });
    return result(verified.state === 'dispatching' ? await store.markUnknown(job, submissionId) : verified, dispatched);
  } catch (error) {
    try { return result(await store.markUnknown(job, submissionId), dispatched); }
    catch { throw error; }
  }
}

/** Read a bound original attempt without obtaining a submit permit. */
export async function verifyToutiaoSubmission(store: WorkflowStore, browser: ToutiaoPublishingPort, job: ClaimedJob, input: ReceiptInput & {
  submissionId: string; tabId: number;
}): Promise<ToutiaoWorkflowResult> {
  input.signal?.throwIfAborted();
  const entry = await store.readForWorker(job, input.submissionId);
  if (job.kind !== 'publication_verify' || job.task.purpose !== 'publication_receipt' ||
      entry.platformId !== 'toutiao' || entry.verificationTaskId !== job.taskId) {
    throw issue('publishing_task_unbound', '此任务未绑定头条号原提交回执。');
  }
  if (entry.state === 'published' || entry.state === 'rejected') return result(entry, 'read_only');
  if (entry.state !== 'unknown' && entry.state !== 'submitted') {
    throw issue('submission_receipt_unavailable', '没有可供只读核对的头条号原提交。');
  }
  return result(await verifyReceipt(store, browser, job, entry, input), 'read_only');
}
