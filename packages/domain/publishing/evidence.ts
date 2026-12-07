// SPDX-License-Identifier: AGPL-3.0-only
// Receipt rules adapted from ct-jaryn/jaryn-browser-agent @ d062bbeafb58609250ef8d6c083f1892ab9efadb.
import { createHash } from 'node:crypto';
import { BAIJIAHAO_AUTHOR_ID, BILIBILI_AUTHOR_ID, BILIBILI_LIST_FRAME_URL, BILIBILI_OPUS_ID,
  CNBLOGS_AUTHOR_ID, DAYU_AUTHOR_ID, JUEJIN_EDITOR_DRAFT_ID, JUEJIN_PUBLIC_ARTICLE_ID,
  MEDIUM_AUTHOR_ID, MEDIUM_POST_ID, WEIBO_AUTHOR_ID, bilibiliOpusId, cnblogsPublicPostUrl,
  isBaijiahaoListUrl, isBilibiliEditorUrl, isBilibiliListUrl, isDayuListUrl,
  isMediumPublishedListUrl, isXStatusUrl, mediumPersonalStoryUrl, xStatusId, X_POST_ID } from '../../contracts/publishing-settings.ts';
import { csdnPublicArticleUrl, getPublishingAdapter, publishingUrl } from './platforms.ts';
import type { PlatformAdapter, PublishingPlatformId } from './platforms.ts';

export type SubmissionScope = { articleId: string; attemptId: string; contentVersion: number };
export type PublicationBaseline = { authorId: string; capturedAt: number; articleIds: readonly string[];
  bilibili?: { editorTargetId: string; acceptanceAbsent: true } };
export type SubmissionBinding = SubmissionScope & {
  platformId: PublishingPlatformId;
  authorId: string;
  title: string;
  bodyHash?: string;
  imageCount?: number;
  dispatchedAt: number;
  expectedPlatformArticleId?: string;
  expectedPlatformDraftId?: string;
  baseline?: PublicationBaseline;
};
export type ObservedWork = { title?: string; status: string; articleId?: string; authorId?: string;
  url?: string; bodyHash?: string; bodyHashVariants?: readonly string[]; imageCount?: number; publishedAt?: number };
export type PublicationObservation = SubmissionScope & {
  origin: 'browser_probe' | 'fixture';
  observedAt: number;
  url: string;
  authorId: string;
  title?: string;
  text?: string;
  listItems?: readonly ObservedWork[];
  fixtureState?: 'submitted' | 'published';
  juejin?: { kind: 'acceptance'; draftId: string; articleId?: string } | { kind: 'article'; articleId: string };
  medium?: { kind: 'acceptance' | 'published_list' | 'article'; articleId: string };
  x?: { kind: 'status'; articleId: string; bodyHash: string };
  bilibili?: { kind: 'acceptance'; articleId: string; editorTargetId: string } &
    ({ receiptSource: 'modal_link'; articleUrl: string } | { receiptSource: 'native_create'; articleUrl?: never }) |
    { kind: 'list'; contentFrameUrl: string } | { kind: 'article'; articleId: string };
};
export type PublicationReceipt = {
  status: 'unknown' | 'submitted' | 'published' | 'rejected';
  reason: string;
  platformArticleId?: string;
  url?: string;
  evidence: readonly string[];
  simulated: boolean;
};

const normalizedTitle = (value?: string) => (value ?? '').replace(/\s+/g, ' ').trim();
const digestPattern = /^[a-f0-9]{64}$/;

export function publicationBodyFingerprint(body: string) {
  const text = body.normalize('NFKC').replace(/[\s\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '');
  return text ? createHash('sha256').update(text).digest('hex') : '';
}

export function weiboReceiptBodyFingerprint(body: string) {
  const text = body.normalize('NFC').replace(/\s+/gu, ' ').trim();
  return text ? createHash('sha256').update(text).digest('hex') : '';
}

export function sameSubmissionScope(binding: SubmissionScope, observation: SubmissionScope) {
  return Boolean(binding.articleId && binding.attemptId && binding.articleId === observation.articleId &&
    binding.attemptId === observation.attemptId && Number.isSafeInteger(binding.contentVersion) &&
    binding.contentVersion > 0 && binding.contentVersion === observation.contentVersion);
}

const unknown = (reason: string): PublicationReceipt => ({ status: 'unknown', reason, evidence: [], simulated: false });

function ownerList(adapter: PlatformAdapter, url: URL, author: string) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  switch (adapter.id) {
    case 'toutiao': return url.hostname === 'mp.toutiao.com' && path === '/profile_v4/graphic/articles';
    case 'csdn': return url.hostname === 'mp.csdn.net' && path === '/mp_blog/manage/article';
    case 'baijiahao': return BAIJIAHAO_AUTHOR_ID.test(author) && isBaijiahaoListUrl(url.href);
    case 'juejin': return url.hostname === 'juejin.cn' && /^\d+$/.test(author) && path === `/user/${author}/posts`;
    case 'dayu': return DAYU_AUTHOR_ID.test(author) && isDayuListUrl(url.href);
    case 'cnblogs': return url.hostname === 'i.cnblogs.com' && CNBLOGS_AUTHOR_ID.test(author) && /^\/posts\/?$/.test(url.pathname);
    case 'weibo': return ['weibo.com', 'www.weibo.com'].includes(url.hostname) && WEIBO_AUTHOR_ID.test(author) && path === `/u/${author}`;
  }
}

function listStatus(value: string): 'published' | 'submitted' | 'rejected' | null {
  const status = normalizedTitle(value).toLowerCase();
  if (status === 'published' || status === '已发布') return 'published';
  if (['审核中', 'submitted', 'pending_review', 'pending', 'pending review'].includes(status)) return 'submitted';
  if (['未通过', '已驳回', 'rejected'].includes(status)) return 'rejected';
  return null;
}

function boundWeiboPermalink(binding: SubmissionBinding, item: ObservedWork) {
  const url = item.url && publishingUrl(item.url);
  return url && !url.search && !url.hash && ['weibo.com', 'www.weibo.com'].includes(url.hostname) &&
    url.pathname === `/${binding.authorId}/${item.articleId}` ? url.href : null;
}

export function withinPublicationWindow(publishedAt: number | undefined, dispatchedAt: number, observedAt: number) {
  // The source timestamp can be rounded to seconds, and a later verification
  // must not claim a matching post published well after the original send.
  return publishedAt !== undefined && Number.isSafeInteger(publishedAt) && publishedAt > 0 &&
    publishedAt >= Math.floor(dispatchedAt / 1000) * 1000 && publishedAt <= Math.min(observedAt, dispatchedAt + 120_000);
}

function boundToutiaoPermalink(item: ObservedWork) {
  const canonical = `https://www.toutiao.com/article/${item.articleId}/`;
  return item.url === canonical ? canonical : null;
}

function observedListReceipt(adapter: PlatformAdapter, binding: SubmissionBinding, observation: PublicationObservation, url: URL) {
  const baseline = binding.baseline;
  const validBaseline = baseline && baseline.authorId === binding.authorId && Number.isFinite(baseline.capturedAt) &&
    baseline.capturedAt > 0 && baseline.capturedAt <= binding.dispatchedAt;
  if (['toutiao', 'weibo', 'cnblogs', 'baijiahao', 'dayu'].includes(adapter.id)) {
    if (!validBaseline || baseline.articleIds.some(id => !adapter.receiptId.test(id)) ||
        new Set(baseline.articleIds).size !== baseline.articleIds.length) return unknown('baseline_unbound');
    if (url.search || url.hash) return unknown('owner_list_unbound');
  }
  if (!validBaseline && !binding.expectedPlatformArticleId) return unknown('baseline_unbound');
  const previous = new Set(validBaseline ? baseline.articleIds : []);
  const expectedTitle = normalizedTitle(binding.title);
  const items = (observation.listItems ?? []).filter(item => {
    if (!item.articleId || !adapter.receiptId.test(item.articleId) || previous.has(item.articleId) ||
        item.authorId !== undefined && item.authorId !== binding.authorId ||
        binding.expectedPlatformArticleId && item.articleId !== binding.expectedPlatformArticleId) return false;
    if (adapter.id === 'toutiao') {
      return item.authorId === binding.authorId && Boolean(binding.title) && item.title === binding.title &&
        digestPattern.test(binding.bodyHash ?? '') && item.bodyHash === binding.bodyHash && Boolean(boundToutiaoPermalink(item));
    }
    if (adapter.id === 'cnblogs') {
      const permalink = cnblogsPublicPostUrl(binding.authorId, item.articleId);
      return item.authorId === binding.authorId && Boolean(expectedTitle) && item.title?.trim() === binding.title.trim() &&
        (!item.url || item.url === permalink) && Boolean(listStatus(item.status)) &&
        (Boolean(binding.expectedPlatformArticleId) || withinPublicationWindow(item.publishedAt, binding.dispatchedAt, observation.observedAt));
    }
    if (adapter.id === 'baijiahao' || adapter.id === 'dayu') {
      return item.authorId === binding.authorId && Boolean(expectedTitle) && item.title === binding.title &&
        Boolean(binding.expectedPlatformArticleId) && Boolean(listStatus(item.status)) &&
        (item.publishedAt === undefined || item.publishedAt >= Math.floor(binding.dispatchedAt / 1000) * 1000) &&
        (!item.bodyHash || item.bodyHash === binding.bodyHash);
    }
    if (adapter.id !== 'weibo') return Boolean(expectedTitle && normalizedTitle(item.title) === expectedTitle);
    return item.authorId === binding.authorId && digestPattern.test(binding.bodyHash ?? '') &&
      (item.bodyHash === binding.bodyHash || item.bodyHashVariants?.slice(0, 2).includes(binding.bodyHash!)) &&
      Number.isSafeInteger(binding.imageCount) && item.imageCount === binding.imageCount &&
      withinPublicationWindow(item.publishedAt, binding.dispatchedAt, observation.observedAt) &&
      Boolean(boundWeiboPermalink(binding, item));
  });
  if (items.length !== 1) return unknown(items.length > 1 ? 'receipt_ambiguous' : 'no_bound_list_item');
  const item = items[0], status = listStatus(item.status);
  if (!status || adapter.id === 'weibo' && status !== 'published') return unknown('list_status_unrecognized');
  const articleId = item.articleId!;
  const permalink = adapter.id === 'weibo' ? boundWeiboPermalink(binding, item) : adapter.id === 'toutiao' ? boundToutiaoPermalink(item) :
    adapter.id === 'csdn' ? csdnPublicArticleUrl(binding.authorId, articleId) :
      adapter.id === 'cnblogs' && status === 'published' ? item.url : null;
  const evidence = ['author', validBaseline ? 'new_list_item' : 'known_article_id', 'list_status', 'article_id',
    ...(adapter.id === 'weibo' ? ['full_body_hash', 'image_count', 'permalink', 'post_time'] :
      adapter.id === 'toutiao' ? ['list_title', 'full_body_hash', 'permalink'] :
        adapter.id === 'baijiahao' || adapter.id === 'dayu' ? ['list_title', 'original_post_id'] : adapter.id === 'cnblogs'
          ? ['list_title', binding.expectedPlatformArticleId ? 'original_post_id' : 'post_time', ...(permalink ? ['permalink'] : [])] : ['list_title'])];
  return { status, reason: `list_${status}`, platformArticleId: articleId, url: permalink ?? `${url.origin}${url.pathname}`, evidence, simulated: false } satisfies PublicationReceipt;
}

function xReceipt(binding: SubmissionBinding, observation: PublicationObservation, url: URL): PublicationReceipt {
  const status = observation.x;
  if (!status || status.kind !== 'status' || !X_POST_ID.test(status.articleId) ||
      xStatusId(url.href) !== status.articleId || !isXStatusUrl(url.href)) return unknown('x_status_unbound');
  if (!binding.bodyHash || status.bodyHash !== binding.bodyHash || !digestPattern.test(status.bodyHash)) {
    return unknown('x_body_unbound');
  }
  if (binding.baseline?.articleIds.includes(status.articleId)) return unknown('x_status_known_before_dispatch');
  return { status: 'published', reason: 'x_status', platformArticleId: status.articleId, url: url.href,
    evidence: ['author', 'status_url', 'full_body_hash'], simulated: false };
}

function acceptedReceipt(adapter: PlatformAdapter, binding: SubmissionBinding, observation: PublicationObservation, url: URL): PublicationReceipt | null {
  if (adapter.id !== 'csdn' || url.hostname !== 'mp.csdn.net') return null;
  const content = (observation.text ?? '').slice(0, 32_000);
  const title = normalizedTitle(binding.title);
  const articleId = /^\/mp_blog\/creation\/success\/([1-9]\d{5,19})\/?$/.exec(url.pathname)?.[1];
  if (!articleId || !title || title !== normalizedTitle(observation.title) || !/发布成功[！!]?\s*正在审核中/.test(content) ||
      binding.expectedPlatformArticleId && binding.expectedPlatformArticleId !== articleId) return null;
  return { status: 'submitted', reason: 'acceptance_page', platformArticleId: articleId,
    url: `${url.origin}${url.pathname}`, evidence: ['dispatched_attempt', 'author', 'acceptance_page', 'article_id'], simulated: false };
}

function bilibiliReceipt(binding: SubmissionBinding, observation: PublicationObservation, url: URL): PublicationReceipt {
  const { baseline, authorId, title } = binding;
  const original = baseline?.bilibili;
  if (!BILIBILI_AUTHOR_ID.test(authorId) || !title || !baseline || baseline.authorId !== authorId ||
      !Number.isSafeInteger(baseline.capturedAt) || baseline.capturedAt <= 0 || baseline.capturedAt > binding.dispatchedAt ||
      baseline.articleIds.length || !original || original.acceptanceAbsent !== true || !/^[A-Za-z0-9_-]{1,160}$/.test(original.editorTargetId)) {
    return unknown('baseline_unbound');
  }
  const proof = observation.bilibili;
  const expected = binding.expectedPlatformArticleId;
  if (proof?.kind === 'acceptance') {
    if (!isBilibiliEditorUrl(url.href) || proof.editorTargetId !== original.editorTargetId || observation.title !== title ||
        !BILIBILI_OPUS_ID.test(proof.articleId) ||
        (expected && expected !== proof.articleId)) return unknown('acceptance_unbound');
    if (proof.receiptSource === 'native_create') {
      return proof.articleUrl === undefined ? { status: 'submitted', reason: 'bilibili_native_acceptance', platformArticleId: proof.articleId,
        evidence: ['original_editor', 'acceptance_modal', 'native_create_response', 'author', 'article_id'], simulated: false } : unknown('acceptance_unbound');
    }
    if (proof.receiptSource !== 'modal_link' || bilibiliOpusId(proof.articleUrl) !== proof.articleId) return unknown('acceptance_unbound');
    return { status: 'submitted', reason: 'bilibili_acceptance_modal', platformArticleId: proof.articleId, url: proof.articleUrl,
      evidence: ['original_editor', 'acceptance_modal', 'author', 'article_id'], simulated: false };
  }
  if (!expected || !BILIBILI_OPUS_ID.test(expected)) return unknown('original_article_unbound');
  if (proof?.kind === 'article' && proof.articleId === expected && bilibiliOpusId(url.href) === expected && observation.title === title) {
    return { status: 'published', reason: 'bilibili_bound_public_article', platformArticleId: expected, url: url.href,
      evidence: ['original_post_id', 'public_url', 'article_id', 'author', 'title'], simulated: false };
  }
  if (proof?.kind !== 'list' || !isBilibiliListUrl(url.href) ||
      (proof.contentFrameUrl !== BILIBILI_LIST_FRAME_URL && proof.contentFrameUrl !== BILIBILI_LIST_FRAME_URL + '/')) return unknown('owner_list_unbound');
  const matches = (observation.listItems ?? []).filter(item => item.articleId === expected);
  if (matches.length !== 1) return unknown(matches.length ? 'receipt_ambiguous' : 'no_bound_list_item');
  const item = matches[0];
  const status = listStatus(item.status);
  if (!status || item.authorId !== authorId || item.title !== title || (item.url !== undefined && bilibiliOpusId(item.url) !== expected)) {
    return unknown('no_bound_list_item');
  }
  return { status, reason: `bilibili_list_${status}`, platformArticleId: expected,
    url: status === 'published' && item.url ? item.url : url.href,
    evidence: ['original_post_id', 'owner_list_frame', 'article_id', 'author', 'list_title', 'list_status'], simulated: false };
}

function mediumReceipt(binding: SubmissionBinding, observation: PublicationObservation, url: URL): PublicationReceipt {
  const proof = observation.medium, baseline = binding.baseline, articleId = binding.expectedPlatformArticleId;
  if (!proof || !articleId || !MEDIUM_POST_ID.test(articleId) || proof.articleId !== articleId ||
      !MEDIUM_AUTHOR_ID.test(binding.authorId) || !binding.title.trim() || !baseline || baseline.authorId !== binding.authorId ||
      !Number.isSafeInteger(baseline.capturedAt) || baseline.capturedAt <= 0 || baseline.capturedAt > binding.dispatchedAt ||
      baseline.articleIds.some(id => !MEDIUM_POST_ID.test(id)) || new Set(baseline.articleIds).size !== baseline.articleIds.length ||
      baseline.articleIds.includes(articleId) || url.origin !== 'https://medium.com') {
    return unknown('medium_receipt_unbound');
  }
  if (proof.kind === 'acceptance' && url.href === url.origin + url.pathname &&
      url.pathname.replace(/\/$/, '') === `/p/${articleId}/submission` &&
      (observation.title === undefined || observation.title === binding.title) &&
      /^(?:Your story has been published and sent!|Your story has been published[.!]?)$/i.test(observation.text?.trim() ?? '')) {
    return { status: 'submitted', reason: 'medium_original_draft_accepted', platformArticleId: articleId, url: url.href,
      evidence: ['author', 'original_story_id', 'acceptance_page'], simulated: false };
  }
  if (proof.kind === 'published_list' && isMediumPublishedListUrl(url.href)) {
    const rows = (observation.listItems ?? []).filter(item => item.articleId === articleId);
    const row = rows[0];
    if (rows.length === 1 && row.authorId === binding.authorId && row.title === binding.title && listStatus(row.status) === 'published') {
      const link = row.url && mediumPersonalStoryUrl(row.url, binding.authorId, articleId);
      if (link) return { status: 'published', reason: 'medium_original_story_listed', platformArticleId: articleId, url: link,
        evidence: ['author', 'original_story_id', 'list_title', 'published_listing', 'permalink'], simulated: false };
    }
  }
  return unknown('medium_receipt_unbound');
}

function juejinReceipt(binding: SubmissionBinding, observation: PublicationObservation, url: URL): PublicationReceipt {
  const proof = observation.juejin, draftId = binding.expectedPlatformDraftId, expected = binding.expectedPlatformArticleId;
  const baseline = binding.baseline;
  if (!proof || !draftId || !JUEJIN_EDITOR_DRAFT_ID.test(draftId) || !baseline || baseline.authorId !== binding.authorId ||
      !Number.isFinite(baseline.capturedAt) || baseline.capturedAt < 1 || baseline.capturedAt > binding.dispatchedAt ||
      baseline.articleIds.some(id => !JUEJIN_PUBLIC_ARTICLE_ID.test(id)) || new Set(baseline.articleIds).size !== baseline.articleIds.length ||
      url.origin !== 'https://juejin.cn' || url.search || url.hash || !binding.title) {
    return unknown('juejin_receipt_unbound');
  }
  const articleId = proof.articleId;
  if (articleId && (!JUEJIN_PUBLIC_ARTICLE_ID.test(articleId) || baseline.articleIds.includes(articleId) ||
    expected && expected !== articleId)) return unknown('juejin_article_unbound');
  if (proof.kind === 'acceptance' && proof.draftId === draftId &&
      url.pathname.replace(/\/$/, '') === `/editor/drafts/${draftId}/published` &&
      /^(?:文章)?发布成功[！!]?$/u.test(observation.text?.trim() ?? '')) {
    return { status: 'submitted', reason: 'juejin_original_draft_accepted', ...(articleId ? { platformArticleId: articleId } : {}),
      url: `https://juejin.cn/editor/drafts/${draftId}/published`,
      evidence: ['author', 'original_editor_draft', 'acceptance_page', ...(articleId ? ['acceptance_permalink'] : [])], simulated: false };
  }
  if (proof.kind === 'article' && expected && expected === articleId && observation.title === binding.title &&
      url.pathname.replace(/\/$/, '') === `/post/${articleId}`) {
    return { status: 'published', reason: 'juejin_bound_public_article', platformArticleId: articleId,
      url: `https://juejin.cn/post/${articleId}`, evidence: ['acceptance_permalink', 'author', 'title', 'public_url'], simulated: false };
  }
  return unknown('juejin_receipt_unbound');
}

/** Call only with worker-derived page observations and a persisted, dispatched attempt. */
export function classifyPublicationReceipt(binding: SubmissionBinding, observation: PublicationObservation): PublicationReceipt {
  if (!sameSubmissionScope(binding, observation) || !Number.isFinite(binding.dispatchedAt) || binding.dispatchedAt <= 0 ||
      !Number.isFinite(observation.observedAt) || observation.observedAt < binding.dispatchedAt) return unknown('attempt_unbound');
  if (binding.platformId === 'mock' && observation.origin === 'fixture' && observation.fixtureState) {
    return { status: observation.fixtureState, reason: 'fixture_only', evidence: ['fixture'], simulated: true };
  }
  const adapter = getPublishingAdapter(binding.platformId);
  if (!adapter || observation.origin !== 'browser_probe') return unknown('unsupported_platform_or_source');
  if (!binding.authorId || observation.authorId !== binding.authorId) return unknown('author_unbound');
  const url = publishingUrl(observation.url);
  if (!url) return unknown('host_mismatch');
  if (adapter.id === 'juejin') return juejinReceipt(binding, observation, url);
  if (adapter.id === 'medium') return mediumReceipt(binding, observation, url);
  if (adapter.id === 'bilibili') return bilibiliReceipt(binding, observation, url);
  if (adapter.id === 'x') return xReceipt(binding, observation, url);
  if (ownerList(adapter, url, binding.authorId)) return observedListReceipt(adapter, binding, observation, url);
  return acceptedReceipt(adapter, binding, observation, url) ?? unknown('formal_receipt_missing');
}

/** Reporting keeps platform acceptance, publication and simulator success separate. */
export function publicationCompletion(receipt: PublicationReceipt) {
  const accepted = receipt.status === 'submitted';
  const published = receipt.status === 'published';
  return { businessCompleted: !receipt.simulated && (accepted || published), published: !receipt.simulated && published,
    pendingReview: !receipt.simulated && accepted, receiptPending: receipt.status === 'unknown', simulated: receipt.simulated };
}
