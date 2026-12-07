import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { JUEJIN_EDITOR_DRAFT_ID, JUEJIN_PUBLIC_ARTICLE_ID, juejinSavedEditorId, sameJuejinTags } from '../../../contracts/publishing-settings.ts';
import { juejinAuthorPostsUrl } from '../../../browser/juejin-publishing.ts';
import type { JuejinArticleProof, JuejinDispatchResult, JuejinEditorProbe, JuejinPublishingPort } from '../../../browser/juejin-publishing.ts';
import type { PublicationObservation } from '../index.ts';
import type { PublishingStore, TrustedPreparation } from '../store/store.ts';

type Store = Pick<PublishingStore, 'readForWorker' | 'claimSubmission' | 'markUnknown' | 'recordObservation'>;
type Entry = Awaited<ReturnType<Store['readForWorker']>>;
type Ledger = Awaited<ReturnType<Store['recordObservation']>>;
type ReceiptInput = { signal?: AbortSignal; inspectArticle(id: string): Promise<JuejinArticleProof | null> };
export type JuejinWorkflowResult = {
  submissionId: string; dispatch: JuejinDispatchResult | 'read_only';
  state: Ledger['state']; receipt: Ledger['receipt']; recovery: Ledger['recovery'];
};
const result = (entry: Ledger, dispatch: JuejinWorkflowResult['dispatch']): JuejinWorkflowResult => ({
  submissionId: entry.id, dispatch, state: entry.state, receipt: entry.receipt, recovery: entry.recovery,
});
const issue = (code: string, text: string) => new AppError(code, text, 409);
const receiptScope = (entry: Entry) => ({ articleId: entry.draftId, attemptId: entry.id, contentVersion: entry.contentRevision, authorId: entry.authorId,
  origin: 'browser_probe' as const });
function receiptReady(entry: Entry): entry is Entry & { platformDraftId: string; baseline: NonNullable<Entry['baseline']>; dispatchedAt: string } {
  return Boolean(entry.platformDraftId && JUEJIN_EDITOR_DRAFT_ID.test(entry.platformDraftId) && entry.baseline && entry.dispatchedAt);
}

async function inspectBoundArticle(store: Store, job: ClaimedJob, entry: Entry, input: ReceiptInput): Promise<Ledger> {
  const id = entry.receipt?.platformArticleId;
  if (!id || !JUEJIN_PUBLIC_ARTICLE_ID.test(id) || !receiptReady(entry)) return entry;
  input.signal?.throwIfAborted();
  const proof = await input.inspectArticle(id).catch(() => {
    input.signal?.throwIfAborted();
    return null;
  });
  const permalink = `https://juejin.cn/post/${id}`;
  if (!proof || ![permalink, permalink + '/'].includes(proof.url) || proof.articleId !== id ||
      proof.title !== entry.content.title || proof.authorId !== entry.authorId) return entry;
  return store.recordObservation(job, entry.id, { ...receiptScope(entry), observedAt: proof.observedAt, title: proof.title, url: proof.url,
    juejin: { kind: 'article', articleId: id } });
}

async function readAcceptance(browser: JuejinPublishingPort, entry: Entry, tabId: number, signal?: AbortSignal): Promise<PublicationObservation | null> {
  if (!receiptReady(entry)) return null;
  const href = `https://juejin.cn/editor/drafts/${entry.platformDraftId}/published`;
  const deadline = performance.now() + 12_000;
  do {
    signal?.throwIfAborted();
    const reading = await browser.inspect(tabId, signal).catch(() => {
      signal?.throwIfAborted();
      return null;
    });
    const proof = reading?.probe;
    if (proof?.kind === 'receipt' && proof.accepted && proof.authorId === entry.authorId && proof.draftId === entry.platformDraftId &&
      (proof.url === href || proof.url === href + '/')) {
      const articleId = proof.articleId && JUEJIN_PUBLIC_ARTICLE_ID.test(proof.articleId) && !entry.baseline.articleIds.includes(proof.articleId)
        ? proof.articleId : undefined;
      return { ...receiptScope(entry), observedAt: proof.observedAt, text: proof.text, url: proof.url,
        juejin: { kind: 'acceptance', draftId: proof.draftId, ...(articleId ? { articleId } : {}) } };
    }
    await delay(Math.max(0, Math.min(350, deadline - performance.now())), undefined, { signal });
  } while (performance.now() < deadline);
  return null;
}

/** Consume the original permit once, then use only the bound editor and work ID as evidence. */
export async function executeJuejinSubmission(store: Store, browser: JuejinPublishingPort, job: ClaimedJob, input: ReceiptInput & {
  submissionId: string; editorTabId: number; listTabId: number; editorTargetId: string; category: string; tags: readonly string[];
  beforeDispatch(): Promise<void>;
}): Promise<JuejinWorkflowResult> {
  const { editorTabId, listTabId, signal, category, tags, beforeDispatch } = input;
  const entry = await store.readForWorker(job, input.submissionId);
  if (job.kind !== 'publication' || job.task.purpose !== 'publication' || entry.taskId !== job.taskId || entry.platformId !== 'juejin' ||
      !entry.platformDraftId || entry.preparationTargetId !== input.editorTargetId || editorTabId === listTabId) {
    throw issue('publishing_task_unbound', '此任务未绑定掘金的原稿或编辑页。');
  }
  if (job.recovered || entry.accountArchived || entry.state !== 'authorized' || !(Date.parse(entry.expiresAt) > Date.now())) {
    throw issue('submission_permit_unavailable', '掘金的原提交授权已失效或使用。');
  }
  await beforeDispatch();
  const listUrl = juejinAuthorPostsUrl(entry.authorId);
  let list;
  for (let index = 0; index < 4; index++) {
    signal?.throwIfAborted();
    const reading = await browser.inspect(listTabId, signal).catch(() => {
      signal?.throwIfAborted();
      return null;
    });
    if (reading?.probe.kind === 'list' && reading.probe.ready) { list = reading.probe; break; }
    if (index < 3) await delay(350, undefined, { signal });
  }
  // A readable first page supplies IDs we must exclude. It can never prove
  // publication by itself; that still requires an authoritative acceptance link.
  if (!list || list.authorId !== entry.authorId || ![listUrl, listUrl + '/'].includes(list.url) ||
      list.items.length > 1000 || list.items.some(item => !JUEJIN_PUBLIC_ARTICLE_ID.test(item.articleId) || item.authorId !== entry.authorId ||
        item.url !== `https://juejin.cn/post/${item.articleId}`) || new Set(list.items.map(item => item.articleId)).size !== list.items.length) {
    throw issue('submission_evidence_unbound', '提交前无法核对掘金原账号的文章列表。');
  }
  const baseline = { authorId: entry.authorId, capturedAt: list.observedAt, articleIds: list.items.map(item => item.articleId) };
  const matches = (probe: JuejinEditorProbe) => probe.authorId === entry.authorId && probe.draftId === entry.platformDraftId &&
    juejinSavedEditorId(probe.url) === entry.platformDraftId && !probe.blocking && !probe.hasMedia &&
    probe.title === entry.content.title && probe.body === entry.content.body.replace(/\r\n/g, '\n') &&
    probe.panelReady && probe.finalConfirmationPresent && probe.categoryOptions.includes(category) && probe.selectedCategory === category &&
    sameJuejinTags(probe.selectedTags, tags);
  const { probe, finalRef } = await browser.inspect(editorTabId, signal);
  if (probe.kind !== 'editor' || !finalRef || !matches(probe)) {
    throw issue('submission_preflight_failed', '请在掘金原稿中核对正文、分类和标签，并保留发布设置。');
  }
  const observation: TrustedPreparation = { ...receiptScope(entry), tabId: editorTabId,
    observedAt: probe.observedAt, url: probe.url, title: probe.title, body: probe.body ?? undefined, fieldChecks: probe.fieldChecks,
    finalControl: { label: '确定并发布', verifiedInContext: true, ref: finalRef },
    juejin: { draftId: probe.draftId!, category: probe.selectedCategory!, tags: probe.selectedTags!, targetId: input.editorTargetId },
  };
  let claimed = false, claiming = false, dispatched: JuejinDispatchResult;
  try {
    await beforeDispatch();
    claiming = true;
    const permit = await store.claimSubmission(job, entry.id, observation, { baseline });
    claimed = true;
    if (permit.tabId !== editorTabId || permit.ref !== finalRef) return result(await store.markUnknown(job, entry.id), 'not_dispatched');
    await beforeDispatch();
    signal?.throwIfAborted();
    dispatched = await browser.dispatch(editorTabId, finalRef, matches, signal);
  } catch (error) {
    if (claimed) return result(await store.markUnknown(job, entry.id), 'not_dispatched');
    if (!claiming || error instanceof AppError) throw error;
    // A lost acknowledgement following COMMIT is never permission to click.
    const current = await store.readForWorker(job, entry.id);
    if (current.state !== 'dispatching') throw error;
    return result(await store.markUnknown(job, entry.id), 'not_dispatched');
  }
  if (dispatched === 'not_dispatched' || signal?.aborted) return result(await store.markUnknown(job, entry.id), dispatched);
  try {
    let current = await store.readForWorker(job, entry.id);
    const accepted = await readAcceptance(browser, current, editorTabId, signal);
    if (!accepted) return result(await store.markUnknown(job, entry.id), dispatched);
    const recorded = await store.recordObservation(job, entry.id, accepted);
    if (recorded.state !== 'submitted' || !recorded.receipt?.platformArticleId) return result(recorded, dispatched);
    current = await store.readForWorker(job, entry.id);
    return result(await inspectBoundArticle(store, job, current, input), dispatched);
  } catch (error) {
    try { return result(await store.markUnknown(job, entry.id), dispatched); }
    catch { throw error; }
  }
}

export async function verifyJuejinSubmission(store: Store, job: ClaimedJob, submissionId: string, input: ReceiptInput): Promise<JuejinWorkflowResult> {
  const entry = await store.readForWorker(job, submissionId);
  if (job.kind !== 'publication_verify' || job.task.purpose !== 'publication_receipt' ||
      entry.platformId !== 'juejin' || entry.verificationTaskId !== job.taskId) {
    throw issue('publishing_task_unbound', '此任务未绑定掘金原提交回执。');
  }
  if (entry.state === 'published' || entry.state === 'rejected') return result(entry, 'read_only');
  if (!['unknown', 'submitted'].includes(entry.state)) throw issue('submission_receipt_unavailable', '没有可供核对的掘金原提交。');
  return result(await inspectBoundArticle(store, job, entry, input), 'read_only');
}
