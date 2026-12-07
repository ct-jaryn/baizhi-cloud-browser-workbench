import { AppError } from '../../../contracts/index.ts';
import { publicationBodyFingerprint, validateSubmissionPreparation } from '../index.ts';
import type { PublicationObservation, SubmissionPreparation, SubmissionScope } from '../index.ts';
import type { PreSubmitBaseline, TrustedPreparation } from '../store/store.ts';
import { TOUTIAO_MANAGEMENT_LIST, TOUTIAO_PUBLISH_EDITOR } from './toutiao-probe.ts';
import type { ToutiaoArticleProof, ToutiaoEditorProbe, ToutiaoListProbe, ToutiaoProbe, ToutiaoWork } from './toutiao-probe.ts';

export type ToutiaoInspection = { probe: ToutiaoProbe; finalRef?: string };
/** Internal worker port. The page can return only fixed probe data and an exact private ref. */
export interface ToutiaoPublishingPort {
  inspect(tabId: number, signal?: AbortSignal): Promise<ToutiaoInspection>;
}

export type ToutiaoDispatchResult = 'verified_dispatch' | 'not_dispatched' | 'unknown';
export interface ToutiaoDispatchPort extends ToutiaoPublishingPort {
  /** Recheck the live probe and click only the same private element ref once. */
  dispatch(tabId: number, ref: string, verify: (probe: ToutiaoEditorProbe) => boolean, signal?: AbortSignal): Promise<ToutiaoDispatchResult>;
}

type Claim = (observation: TrustedPreparation, options: { baseline: PreSubmitBaseline }) => Promise<{ tabId: number; ref: string }>;
const completeList = Symbol('complete Toutiao works observation');
export type ToutiaoDispatchBaseline = {
  readonly tabId: number; readonly snapshot: PreSubmitBaseline; readonly works: readonly Readonly<ToutiaoWork>[];
  readonly [completeList]: true;
};
export type { ToutiaoArticleProof } from './toutiao-probe.ts';

const blocked = (code: string, message: string) => new AppError(code, message, 409);
const articleIdPattern = /^\d{19}$/;
const normalizeLines = (text: string) => text.replace(/\r\n/g, '\n');
const currentEnough = (observedAt: number, now = Date.now()) => Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= now && now - observedAt <= 300_000;
const exactPath = (value: string, canonical: string) => value === canonical || value === canonical + '/';

function owner(probe: ToutiaoProbe, expected: string) {
  if (!expected || probe.authorId !== expected) throw blocked('publishing_author_mismatch', '头条号当前页面无法核验原登录账号');
}

async function inspectList(browser: ToutiaoPublishingPort, tabId: number, authorId: string, signal?: AbortSignal): Promise<ToutiaoListProbe> {
  const { probe } = await browser.inspect(tabId, signal);
  owner(probe, authorId);
  if (probe.kind !== 'list' || !probe.ready || !exactPath(probe.url, TOUTIAO_MANAGEMENT_LIST)) {
    throw blocked('publishing_baseline_unreadable', '头条号本人全部作品列表尚未就绪');
  }
  return probe;
}

export async function readToutiaoBaseline(browser: ToutiaoPublishingPort, tabId: number, authorId: string, signal?: AbortSignal): Promise<PreSubmitBaseline> {
  const list = await inspectList(browser, tabId, authorId, signal);
  return { authorId, capturedAt: list.observedAt, articleIds: list.items.map(item => item.articleId) };
}

function requireSupportedDraft(attempt: SubmissionPreparation) {
  if (attempt.platformId !== 'toutiao' || attempt.intent !== 'publish' || !attempt.publishAuthorized ||
      attempt.draft.bodyFormat !== 'plain' || attempt.draft.coverRef || attempt.draft.imageRefs?.length || attempt.draft.imageRequirement === 'required') {
    throw blocked('publishing_driver_unsupported', '当前头条号只支持核对已授权的无附件纯文本稿件');
  }
}

function snapshot(attempt: SubmissionPreparation, tabId: number, finalRef: string, probe: ToutiaoEditorProbe): TrustedPreparation | null {
  if (probe.authorId !== attempt.authorId || !exactPath(probe.url, TOUTIAO_PUBLISH_EDITOR) || !currentEnough(probe.observedAt) ||
      probe.title !== attempt.draft.title || probe.body === null || normalizeLines(probe.body) !== normalizeLines(attempt.draft.body) ||
      probe.blocking || probe.hasInlineMedia || !probe.noCoverSelected ||
      !['absent', 'unchecked'].includes(probe.exclusivity) || probe.microPost !== 'unchecked' ||
      !probe.finalConfirmationPresent) return null;
  const observation: TrustedPreparation = { articleId: attempt.articleId, attemptId: attempt.attemptId, contentVersion: attempt.contentVersion,
    tabId, observedAt: probe.observedAt, origin: 'browser_probe', url: probe.url, authorId: probe.authorId,
    title: probe.title, body: attempt.draft.body, fieldChecks: [],
    finalControl: { label: '确认发布', verifiedInContext: true, ref: finalRef } };
  return validateSubmissionPreparation(attempt, observation).ok ? observation : null;
}

/** Only observe an already-open confirmation. Opening preview can itself publish on some accounts. */
export async function readToutiaoPreparation(browser: ToutiaoPublishingPort, input: {
  attempt: SubmissionPreparation; tabId: number; signal?: AbortSignal;
}): Promise<TrustedPreparation> {
  const { attempt, tabId, signal } = input;
  requireSupportedDraft(attempt);
  const { probe, finalRef } = await browser.inspect(tabId, signal);
  owner(probe, attempt.authorId);
  const observation = probe.kind === 'editor' && finalRef ? snapshot(attempt, tabId, finalRef, probe) : null;
  if (!observation) throw blocked('submission_preflight_failed', '头条号原稿、封面、首发声明、微头条选项或确认弹层尚未通过核验');
  return observation;
}

function requireComplete(list: ToutiaoListProbe) {
  if (!list.complete || !currentEnough(list.observedAt) ||
      new Set(list.items.map(item => item.articleId)).size !== list.items.length ||
      list.items.some(item => !articleIdPattern.test(item.articleId) || item.authorId !== list.authorId || !item.titleComplete || !item.status)) {
    throw blocked('publishing_baseline_incomplete', '头条号全部作品的完整标题、编号和总数暂时无法核对');
  }
}

/** Issue a new dispatch baseline only when the works list proves complete coverage. */
export async function readToutiaoDispatchBaseline(browser: ToutiaoPublishingPort, tabId: number, authorId: string, signal?: AbortSignal): Promise<ToutiaoDispatchBaseline> {
  const list = await inspectList(browser, tabId, authorId, signal);
  requireComplete(list);
  const works = Object.freeze(list.items.map(item => Object.freeze({ ...item })));
  const snapshot = Object.freeze({ authorId, capturedAt: list.observedAt, articleIds: Object.freeze(works.map(item => item.articleId)) });
  return Object.freeze({ tabId, snapshot, works, [completeList]: true as const });
}

/** Consume the durable claim before delivering the existing final action once. */
export async function dispatchToutiaoSubmission(browser: ToutiaoDispatchPort, input: {
  attempt: SubmissionPreparation; baseline: ToutiaoDispatchBaseline; editorTabId: number; claim: Claim; signal?: AbortSignal;
}): Promise<ToutiaoDispatchResult> {
  const { attempt, baseline, editorTabId, claim, signal } = input;
  signal?.throwIfAborted();
  requireSupportedDraft(attempt);
  if (baseline[completeList] !== true || baseline.tabId === editorTabId || baseline.snapshot.authorId !== attempt.authorId ||
      !currentEnough(baseline.snapshot.capturedAt)) {
    throw blocked('submission_evidence_unbound', '头条号发布前需要原账号近期完整作品基线');
  }
  const equivalentTitle = (title: string) => title.replace(/\s+/g, ' ').trim();
  if (baseline.works.some(item => equivalentTitle(item.title) === equivalentTitle(attempt.draft.title))) {
    throw blocked('publishing_duplicate_title', '头条号原账号已有同标题作品，须人工核对原稿');
  }
  const observation = await readToutiaoPreparation(browser, { attempt, tabId: editorTabId, signal });
  const ref = observation.finalControl!.ref!;
  if (baseline.snapshot.capturedAt > observation.observedAt) throw blocked('submission_evidence_unbound', '头条号作品基线与当前弹层核对顺序无效');
  signal?.throwIfAborted();
  const permit = await claim(observation, { baseline: baseline.snapshot });
  if (permit.tabId !== editorTabId || permit.ref !== ref || signal?.aborted) return 'not_dispatched';
  try {
    return await browser.dispatch(editorTabId, ref, fresh =>
      fresh.observedAt >= observation.observedAt && Boolean(snapshot(attempt, editorTabId, ref, fresh)), signal);
  } catch {
    return 'unknown';
  }
}

export async function readToutiaoReceipt(browser: ToutiaoPublishingPort, input: SubmissionScope & {
  authorId: string; tabId: number; signal?: AbortSignal;
}): Promise<PublicationObservation> {
  const list = await inspectList(browser, input.tabId, input.authorId, input.signal);
  return { articleId: input.articleId, attemptId: input.attemptId, contentVersion: input.contentVersion,
    origin: 'browser_probe', observedAt: list.observedAt, url: list.url, authorId: list.authorId, listItems: list.items };
}

/** Match one exact list item and independently read the same author's full article. */
export async function readToutiaoVerifiedReceipt(browser: ToutiaoPublishingPort, input: {
  attempt: SubmissionPreparation; tabId: number; baseline: PreSubmitBaseline; dispatchedAt: number; expectedPlatformArticleId?: string;
  inspectArticle(url: string, signal?: AbortSignal): Promise<ToutiaoArticleProof | null>; signal?: AbortSignal;
}): Promise<PublicationObservation | null> {
  const { attempt, tabId, baseline, dispatchedAt, expectedPlatformArticleId, inspectArticle, signal } = input;
  requireSupportedDraft(attempt);
  signal?.throwIfAborted();
  if (baseline.authorId !== attempt.authorId || !Number.isSafeInteger(dispatchedAt) || dispatchedAt <= 0 || dispatchedAt > Date.now() ||
      !Number.isSafeInteger(baseline.capturedAt) || baseline.capturedAt <= 0 || baseline.capturedAt > dispatchedAt ||
      baseline.articleIds.some(id => !articleIdPattern.test(id)) ||
      expectedPlatformArticleId && !articleIdPattern.test(expectedPlatformArticleId)) return null;
  const list = await inspectList(browser, tabId, attempt.authorId, signal);
  requireComplete(list);
  if (list.observedAt < dispatchedAt) return null;
  const earlierIds = new Set(baseline.articleIds);
  const candidates = list.items.filter(item => item.title === attempt.draft.title && !earlierIds.has(item.articleId) &&
    (!expectedPlatformArticleId || item.articleId === expectedPlatformArticleId));
  const item = candidates[0];
  if (candidates.length !== 1 || !['已发布', '审核中', '未通过', '已驳回'].includes(item.status)) return null;
  const canonical = 'https://www.toutiao.com/article/' + item.articleId + '/';
  const proof = await inspectArticle(canonical, signal);
  signal?.throwIfAborted();
  const addresses = [canonical, 'https://www.toutiao.com/item/' + item.articleId + '/'];
  if (!proof || !addresses.some(address => proof.url === address || proof.url === address.slice(0, -1)) ||
      proof.articleId !== item.articleId || proof.authorId !== attempt.authorId || proof.title !== attempt.draft.title ||
      !currentEnough(proof.observedAt) || proof.observedAt < list.observedAt ||
      normalizeLines(proof.body) !== normalizeLines(attempt.draft.body)) return null;
  return { articleId: attempt.articleId, attemptId: attempt.attemptId, contentVersion: attempt.contentVersion,
    origin: 'browser_probe', observedAt: list.observedAt, url: list.url, authorId: list.authorId,
    listItems: [{ ...item, url: canonical, bodyHash: publicationBodyFingerprint(proof.body) }] };
}
