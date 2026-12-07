import { AppError } from '../../../contracts/index.ts';
import { validateSubmissionPreparation } from '../index.ts';
import type { PublicationObservation, SubmissionPreparation } from '../index.ts';
import type { PreSubmitBaseline, TrustedPreparation } from '../store/store.ts';
import type { CsdnEditorProbe, CsdnProbe } from './csdn-probe.ts';
import type { CsdnPreparationStepRunner } from './csdn-prepare.ts';

export { CSDN_EDITOR_URL, CSDN_MANAGEMENT_LIST } from './csdn-probe.ts';
export { prepareCsdnEditor } from './csdn-prepare.ts';

export type CsdnDispatchResult = 'verified_dispatch' | 'not_dispatched' | 'unknown';
export type CsdnInspection = { probe: CsdnProbe; finalRef?: string };
export interface CsdnPublishingPort {
  inspect(tabId: number, signal?: AbortSignal): Promise<CsdnInspection>;
  prepareStep?: CsdnPreparationStepRunner;
  /** Re-read the exact claimed element and check current authorization immediately before clicking once. */
  dispatch(tabId: number, ref: string, verify: (probe: CsdnEditorProbe) => boolean,
    signal?: AbortSignal, assertWriteWindow?: () => void, beforeClick?: () => Promise<void>): Promise<CsdnDispatchResult>;
}

type Claim = (observation: TrustedPreparation, options: { baseline: PreSubmitBaseline }) => Promise<{ tabId: number; ref: string }>;
const problem = (code: string, message: string) => new AppError(code, message, 409);

function owner(probe: CsdnProbe, authorId: string) {
  if (!authorId || probe.authorId !== authorId) throw problem('publishing_author_mismatch', 'CSDN 当前页面无法核验原登录账号');
}

export async function readCsdnBaseline(browser: CsdnPublishingPort, tabId: number, authorId: string, signal?: AbortSignal): Promise<PreSubmitBaseline> {
  const { probe } = await browser.inspect(tabId, signal);
  owner(probe, authorId);
  if (probe.kind !== 'list' || !probe.ready) throw problem('publishing_baseline_unreadable', 'CSDN 本人作品列表尚未就绪');
  return { authorId, capturedAt: probe.observedAt, articleIds: probe.items.map(item => item.articleId) };
}

function snapshot(attempt: SubmissionPreparation, tabId: number, ref: string, probe: CsdnEditorProbe): TrustedPreparation | null {
  if (probe.blocking || !probe.editorModel || probe.body === null || probe.markdownHasMedia || !probe.selectedTags.length) return null;
  // This editor's authoritative model always provides one trailing LF. The
  // browser probe checks only this known normalization before passing the exact
  // original content to the shared gate. It leaves every other byte unchanged.
  const original = attempt.draft.body.replace(/\r\n/g, '\n');
  const actual = probe.body.replace(/\r\n/g, '\n');
  const canonical = probe.editorModel === 'cledit' && !original.endsWith('\n') ? `${original}\n` : original;
  if (actual !== canonical) return null;
  const observed: TrustedPreparation = { articleId: attempt.articleId, attemptId: attempt.attemptId,
    contentVersion: attempt.contentVersion, tabId, observedAt: probe.observedAt,
    origin: 'browser_probe', url: probe.url, authorId: probe.authorId, title: probe.title, body: attempt.draft.body,
    fieldChecks: probe.fieldChecks, finalControl: { label: '发布文章', verifiedInContext: true, ref } };
  return validateSubmissionPreparation(attempt, observed).ok ? observed : null;
}

/** Inspect and deliver the original CSDN draft. Callers own lease fencing and cleanup. */
export async function dispatchCsdnSubmission(browser: CsdnPublishingPort, input: {
  attempt: SubmissionPreparation; baseline: PreSubmitBaseline; editorTabId: number; claim: Claim; signal?: AbortSignal;
  beforeClick?: () => Promise<void>;
}): Promise<CsdnDispatchResult> {
  const { attempt, baseline, editorTabId, claim, signal } = input;
  if (attempt.platformId !== 'csdn' || attempt.intent !== 'publish' || !attempt.publishAuthorized ||
      attempt.draft.coverRef || attempt.draft.imageRefs?.length || attempt.draft.imageRequirement === 'required') {
    throw problem('publishing_driver_unsupported', '当前 CSDN 确定性提交仅支持已授权的无附件 Markdown 稿件');
  }
  const { probe, finalRef } = await browser.inspect(editorTabId, signal);
  owner(probe, attempt.authorId);
  const observation = probe.kind === 'editor' && finalRef ? snapshot(attempt, editorTabId, finalRef, probe) : null;
  if (!observation || !finalRef || probe.kind !== 'editor') throw problem('submission_preflight_failed', 'CSDN 正文、标签或最终按钮证据尚未通过核验');
  const initial = JSON.stringify([probe.selectedTags, probe.fieldChecks]);
  signal?.throwIfAborted();
  const permit = await claim(observation, { baseline });
  if (permit.tabId !== editorTabId || permit.ref !== finalRef || signal?.aborted) return 'not_dispatched';
  try {
    return await browser.dispatch(permit.tabId, permit.ref, fresh =>
      JSON.stringify([fresh.selectedTags, fresh.fieldChecks]) === initial && Boolean(snapshot(attempt, permit.tabId, permit.ref, fresh)),
    signal, undefined, input.beforeClick);
  } catch {
    return 'unknown';
  }
}

export async function readCsdnReceipt(browser: CsdnPublishingPort, input: {
  articleId: string; attemptId: string; contentVersion: number; authorId: string; tabId: number; signal?: AbortSignal;
}): Promise<PublicationObservation> {
  const { probe } = await browser.inspect(input.tabId, input.signal);
  owner(probe, input.authorId);
  if (probe.kind === 'editor' || probe.kind === 'list' && !probe.ready) throw problem('publishing_receipt_unreadable', '尚未读到 CSDN 原受理页或已就绪的作品列表');
  return { articleId: input.articleId, attemptId: input.attemptId, contentVersion: input.contentVersion,
    origin: 'browser_probe', url: probe.url, authorId: probe.authorId, observedAt: probe.observedAt,
    ...(probe.kind === 'list' ? { listItems: probe.items } : { title: probe.title, text: probe.text }) };
}
