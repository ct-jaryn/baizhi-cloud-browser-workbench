import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob, Principal } from '../../../contracts/index.ts';
import type { PublicationObservation, SubmissionPreparation } from '../index.ts';
import type { PublishingStore } from '../store/store.ts';
import { dispatchCsdnSubmission, readCsdnBaseline, readCsdnReceipt } from './csdn.ts';
import type { CsdnDispatchResult, CsdnPublishingPort } from './csdn.ts';
import { CSDN_MANAGEMENT_LIST } from './csdn-probe.ts';

type WorkflowStore = Pick<PublishingStore, 'readForWorker' | 'claimSubmission' | 'markUnknown' | 'recordObservation'>;
type WorkerSubmission = Awaited<ReturnType<WorkflowStore['readForWorker']>>;
type LedgerState = Awaited<ReturnType<WorkflowStore['recordObservation']>>;

export type CsdnWorkflowResult = {
  submissionId: string;
  dispatch: CsdnDispatchResult | 'read_only';
  state: LedgerState['state'];
  receipt: LedgerState['receipt'];
  recovery: LedgerState['recovery'];
};

const issue = (code: string, message: string) => new AppError(code, message, 409);
const MAX_RECEIPT_POLLS = 4;
const RECEIPT_POLL_DELAY = 350;
const listPage = new URL(CSDN_MANAGEMENT_LIST);
const acceptancePath = /^\/mp_blog\/creation\/success\/([1-9]\d{5,19})\/?$/;

function attemptInput(attempt: WorkerSubmission): SubmissionPreparation {
  return { platformId: 'csdn', articleId: attempt.draftId, attemptId: attempt.id, contentVersion: attempt.contentRevision,
    authorId: attempt.authorId, draft: attempt.content, intent: 'publish', publishAuthorized: true };
}

const scope = (attempt: WorkerSubmission) => ({ articleId: attempt.draftId, attemptId: attempt.id, contentVersion: attempt.contentRevision, authorId: attempt.authorId });
const result = (entry: LedgerState, dispatch: CsdnWorkflowResult['dispatch']): CsdnWorkflowResult => ({
  submissionId: entry.id, dispatch, state: entry.state, receipt: entry.receipt, recovery: entry.recovery,
});

function requireCsdn(attempt: WorkerSubmission) {
  if (attempt.platformId !== 'csdn') throw issue('publishing_driver_unsupported', '当前工作流仅处理 CSDN 原稿件');
}

async function browserReceipt(port: CsdnPublishingPort, attempt: WorkerSubmission, tabId: number, evidence: {
  kind: 'acceptance'; baselineIds: ReadonlySet<string>;
} | { kind: 'list'; articleId: string }, signal?: AbortSignal) {
  try {
    const observation = await readCsdnReceipt(port, { ...scope(attempt), tabId, signal });
    const url = new URL(observation.url);
    if (url.origin !== listPage.origin || url.username || url.password) return null;
    if (evidence.kind === 'acceptance') {
      const articleId = acceptancePath.exec(url.pathname)?.[1];
      if (!articleId || evidence.baselineIds.has(articleId)) return null;
    } else if (url.pathname.replace(/\/$/, '') !== listPage.pathname ||
      !observation.listItems?.some(item => item.articleId === evidence.articleId && item.authorId === attempt.authorId)) return null;
    return observation;
  } catch {
    signal?.throwIfAborted();
    // Account mismatch and a foreign/unready page never become receipts.
    return null;
  }
}

async function fetchReceipt(store: WorkflowStore, browser: CsdnPublishingPort, job: ClaimedJob, attempt: WorkerSubmission, options: {
  listTabId: number; signal?: AbortSignal; refreshList?: () => Promise<void>;
  acceptance?: { editorTabId: number; baselineIds: ReadonlySet<string> };
}) {
  const { signal, listTabId, refreshList, acceptance } = options;
  let last: LedgerState = attempt;
  if (!acceptance && !last.receipt?.platformArticleId) return last;
  for (let index = 0; index < MAX_RECEIPT_POLLS; index++) {
    signal?.throwIfAborted();
    if (index === 1 && refreshList) {
      try { await refreshList(); }
      catch { signal?.throwIfAborted(); }
    }
    if (acceptance && !last.receipt?.platformArticleId) {
      const observation = await browserReceipt(browser, attempt, acceptance.editorTabId,
        { kind: 'acceptance', baselineIds: acceptance.baselineIds }, signal);
      if (observation) last = await store.recordObservation(job, attempt.id, observation);
    }
    // The list can confirm the accepted article ID. A different publication
    // by the same author with the same title is possible.
    const articleId = last.receipt?.platformArticleId;
    if (articleId) {
      const observation: PublicationObservation | null = await browserReceipt(browser, attempt, listTabId, { kind: 'list', articleId }, signal);
      if (observation) last = await store.recordObservation(job, attempt.id, observation);
    }
    if (last.state === 'published' || last.state === 'rejected' || last.state === 'submitted' && attempt.state !== 'submitted') return last;
    if (index + 1 < MAX_RECEIPT_POLLS) await delay(RECEIPT_POLL_DELAY, undefined, { signal });
  }
  return last;
}

/** Dedicated worker path. Browser ports and refresh callbacks are created by the worker. */
export async function executeCsdnSubmission(store: WorkflowStore, browser: CsdnPublishingPort, job: ClaimedJob, input: {
  submissionId: string; editorTabId: number; listTabId: number; signal?: AbortSignal;
  beforeDispatch: () => Promise<void>; refreshList?: () => Promise<void>;
}): Promise<CsdnWorkflowResult> {
  const { submissionId, editorTabId, listTabId, signal } = input;
  signal?.throwIfAborted();
  const attempt = await store.readForWorker(job, submissionId);
  requireCsdn(attempt);
  if (attempt.taskId !== job.taskId || job.recovered || attempt.state !== 'authorized' || !(Date.parse(attempt.expiresAt) > Date.now())) {
    throw issue('submission_permit_unavailable', '提交授权已使用、失效或关联其他任务，请核对原稿件');
  }
  if (editorTabId === listTabId) throw issue('submission_evidence_unbound', '编辑器与作品列表须位于同一浏览器的独立标签页');
  await input.beforeDispatch();
  await input.refreshList?.();
  const baseline = await readCsdnBaseline(browser, listTabId, attempt.authorId, signal);
  let claimed = false;
  let claiming = false;
  let dispatched: CsdnDispatchResult;
  try {
    dispatched = await dispatchCsdnSubmission(browser, { attempt: attemptInput(attempt), baseline, editorTabId, signal,
      // Browser actionability checks may wait; re-read the durable authority immediately before dispatching the click.
      beforeClick: async () => {
        const current = await store.readForWorker(job, submissionId, { beforeWrite: true });
        if (current.state !== 'dispatching' || current.accountArchived || current.platformId !== 'csdn' || current.authorId !== attempt.authorId) {
          throw issue('submission_permit_unavailable', '原稿提交授权已变化。');
        }
        signal?.throwIfAborted();
      },
      claim: async (observation, options) => {
        await input.beforeDispatch();
        signal?.throwIfAborted();
        claiming = true;
        const permit = await store.claimSubmission(job, submissionId, observation, options);
        claimed = true;
        // Revoked/lost authority after the SQL claim consumes the permit but
        // prevents all subsequent browser writes.
        await input.beforeDispatch();
        signal?.throwIfAborted();
        return permit;
      } });
  } catch (error) {
    if (claimed) return result(await store.markUnknown(job, submissionId), 'not_dispatched');
    if (!claiming || error instanceof AppError) throw error;
    // A dropped SQL acknowledgement can follow COMMIT. Never use it as
    // permission to dispatch. Retain the original attempt for reconciliation.
    const current = await store.readForWorker(job, submissionId);
    if (current.state !== 'dispatching') throw error;
    return result(await store.markUnknown(job, submissionId), 'not_dispatched');
  }

  if (dispatched === 'not_dispatched' || signal?.aborted) return result(await store.markUnknown(job, submissionId), dispatched);
  try {
    const current = await store.readForWorker(job, submissionId);
    const entry = await fetchReceipt(store, browser, job, current, { signal, refreshList: input.refreshList, listTabId,
      acceptance: { editorTabId, baselineIds: new Set(baseline.articleIds) } });
    return result(entry.state === 'dispatching' ? await store.markUnknown(job, submissionId) : entry, dispatched);
  } catch (error) {
    // An observation or ledger error never returns an unpersisted success.
    // If the receipt was committed but its acknowledgement was lost,
    // markUnknown leaves the already settled state intact.
    try { return result(await store.markUnknown(job, submissionId), dispatched); }
    catch { throw error; }
  }
}

/** Admin binds a new same-Profile external task without a publish permit. */
export function bindCsdnVerificationTask(store: Pick<PublishingStore, 'bindVerificationTask'>, principal: Principal, submissionId: string, verificationTaskId: string) {
  return store.bindVerificationTask(principal, submissionId, verificationTaskId);
}

/** Recovery never opens or accepts the original success tab on a different task. */
export async function verifyCsdnSubmission(store: WorkflowStore, browser: CsdnPublishingPort, job: ClaimedJob, input: {
  submissionId: string; tabId: number; signal?: AbortSignal; refreshList?: () => Promise<void>;
}): Promise<CsdnWorkflowResult> {
  input.signal?.throwIfAborted();
  const attempt = await store.readForWorker(job, input.submissionId);
  requireCsdn(attempt);
  if (attempt.state === 'published' || attempt.state === 'rejected') return result(attempt, 'read_only');
  if (!['dispatching', 'unknown', 'submitted'].includes(attempt.state)) {
    throw issue('submission_receipt_unavailable', '没有可只读核对的原提交');
  }
  const entry = await fetchReceipt(store, browser, job, attempt, { signal: input.signal, refreshList: input.refreshList,
    listTabId: input.tabId });
  return result(entry.state === 'dispatching' && attempt.taskId === job.taskId ? await store.markUnknown(job, attempt.id) : entry, 'read_only');
}
