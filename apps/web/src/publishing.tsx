import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { BAIJIAHAO_AUTHOR_ID, BAIJIAHAO_MAX_BODY_IMAGES, BAIJIAHAO_POST_ID, BILIBILI_AUTHOR_ID, BILIBILI_OPUS_ID, CNBLOGS_AUTHOR_ID, CNBLOGS_MAX_BODY_IMAGES, CNBLOGS_POST_ID, DAYU_AUTHOR_ID, DAYU_INFORMATION_SOURCES,
  BILIBILI_MAX_BODY_IMAGES, DAYU_MAX_BODY_IMAGES, DAYU_POST_ID, JUEJIN_AUTHOR_ID, JUEJIN_PUBLIC_ARTICLE_ID, JUEJIN_PUBLISHING_CATEGORIES,
  MEDIUM_AUTHOR_ID, MEDIUM_MAX_BODY_IMAGES, MEDIUM_POST_ID, WEIBO_AUTHOR_ID, WEIBO_POST_ID, xWeightedLength, cnblogsPublicPostUrl, containsMarkdownMedia,
  baijiahaoCoverRefs, bilibiliOpusId, isBaijiahaoImageSelection, isBaijiahaoMediaFile, isBilibiliBodyImageFile, isBilibiliBodyImageSelection, isBilibiliCoverFile, isDayuBodyImageSelection,
  isCnblogsImageFile, isCnblogsImageSelection, isDayuCoverFile, isDayuCoverSelection, isMediumImageFile, isMediumImageSelection,
  mediumPersonalStoryUrl, sameMediumTopics } from '../../../packages/contracts/publishing-settings';
import type { DayuCover } from '../../../packages/contracts/publishing-settings';
import type { AssetItem, AssetLibrary } from '../../../packages/domain/assets/index.js';
import type { PublicationDraft, PublicationReceipt } from '../../../packages/domain/publishing/index.js';
import type { DraftState, PlanStatus, SubmissionState } from '../../../packages/domain/publishing/store/store.js';
import { ApiError, errorText, request } from './api';
import { assetContent, assetLibrariesPath, assetLibraryPath } from './asset-requests';
import { BilibiliCoverCrop } from './bilibili-cover-crop';
import { PublicationAssets } from './publishing-dayu-assets';
import type { DraftRunContext } from './publishing-plan-runs';
import { Empty, PanelHeading, Tag, timeText } from './task-view';
import './publishing.css';

type Platform = { id: string; label: string; availability?: string; baseline?: string; cloud?: string };
type Account = { id: string; platformId: string; platformAccountId: string; platformHandle?: string; profileId: string; displayName: string; verifiedAt: string; archived: boolean; revision: number; mediumCooldownUntil?: string };
type Draft = { id: string; accountId: string; content: PublicationDraft; revision: number; state: DraftState; updatedAt: string };
type Plan = { id: string; accountId: string; label: string; draftIds: string[]; status: PlanStatus; revision: number };
type Attempt = { id: string; taskId: string; contentRevision: number; state: SubmissionState; authorizedAt: string;
  expiresAt: string; receipt?: PublicationReceipt | null; verificationTaskId?: string | null;
  manualReview?: { reviewedAt: string; note: string } | null;
  manualReviewSupported?: boolean;
  recovery: { action: 'verify_original'; canResubmit: false; verificationTaskId?: string | null; hasOriginalBaseline?: boolean;
    expectedPlatformArticleId?: string | null } | null };
type AttemptResponse = { submission: Attempt; created: boolean };
type Preparation = { taskId: string; contentRevision: number; status: 'opening' | 'ready' | 'closed' | 'submitted'; createdAt: string };
type PreparationResponse = { preparation: Preparation; created: boolean };
type AssistedPlatform = 'toutiao' | 'juejin' | 'medium' | 'baijiahao' | 'dayu' | 'bilibili';
type ManagedPlatform = 'csdn' | 'weibo' | 'x' | 'cnblogs' | AssistedPlatform;
type ManualReviewPlatform = 'csdn' | 'juejin' | 'medium' | 'baijiahao' | 'dayu' | 'bilibili';
type ManagedAccount = Account & { platformId: ManagedPlatform };
type AssistedAccount = Account & { platformId: AssistedPlatform };
type VerificationTarget = { platform: ManagedPlatform; articleId?: string };
type Receipt = { id: string; status: string; observedAt?: string; platformUrl?: string; platformArticleId?: string; url?: string;
  receipt?: { url?: string; publicUrl?: string; platformArticleId?: string; simulated?: boolean } };
type View = 'drafts' | 'accounts' | 'plans' | 'writing' | 'presets' | 'platforms' | 'backup';
type Dialog = { type: 'account'; account?: Account } | { type: 'draft'; draft?: Draft } | { type: 'plan'; plan?: Plan } |
  { type: 'archive'; item: Account | Draft; entity: 'accounts' | 'drafts'; active: boolean } |
  { type: 'prepare'; draft: Draft; account: AssistedAccount } |
  { type: 'publish'; draft: Draft; account: ManagedAccount; preparation?: Preparation } | { type: 'verify'; attempt: Attempt; target: VerificationTarget } |
  { type: 'review'; attempt: Attempt; platform: ManualReviewPlatform };
const navigation = [{ id: 'drafts', label: '发文草稿' }, { id: 'accounts', label: '发布账号' }, { id: 'plans', label: '稿件计划' }, { id: 'writing', label: '写作计划' }, { id: 'presets', label: '写作预设' }, { id: 'backup', label: '发文备份' }, { id: 'platforms', label: '平台能力' }] as const;
const PublishingBackup = lazy(() => import('./publishing-backup').then(module => ({ default: module.PublishingBackup })));
const PublishingBackupDownload = lazy(() => import('./publishing-backup').then(module => ({ default: module.PublishingBackupDownload })));
const PublishingPlanRuns = lazy(() => import('./publishing-plan-runs').then(module => ({ default: module.PublishingPlanRuns })));
const PublishingWriting = lazy(() => import('./publishing-writing').then(module => ({ default: module.PublishingWriting })));
const PublishingPresets = lazy(() => import('./publishing-presets').then(module => ({ default: module.PublishingPresets })));
const endpoint = (entity: View, id?: string) => `/api/publishing/${entity}${id ? '/' + encodeURIComponent(id) : ''}`;
const submissionPath = (id: string) => `/api/publishing/submissions/${encodeURIComponent(id)}`;
const taskHref = (id: string) => `#/tasks/${encodeURIComponent(id)}`;
const field = (form: FormData, key: string) => String(form.get(key) ?? '').trim();
const key = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), item => item.toString(16).padStart(2, '0')).join('');
const inputError = (message: string) => { throw new ApiError(message, 400, 'invalid_input'); };
const allowedLink = (value?: string) => { const url = value && URL.parse(value); return url && url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined; };

const stateBadge = {
  draft: { label: '草稿', tone: 'neutral' }, archived: { label: '已归档', tone: 'neutral' },
  authorized: { label: '已授权', tone: 'active' }, submitting: { label: '提交中', tone: 'active' },
  dispatching: { label: '提交中', tone: 'active' }, revoked: { label: '授权已撤销', tone: 'neutral' },
  unknown: { label: '结果待核验', tone: 'warn' }, submitted: { label: '已受理', tone: 'warn' },
  published: { label: '已发布', tone: 'ok' }, rejected: { label: '未通过', tone: 'error' },
  paused: { label: '已暂停', tone: 'neutral' },
} as const;
const badge = (value: string) => Object.hasOwn(stateBadge, value) ? stateBadge[value as keyof typeof stateBadge] : { label: '状态待核对', tone: 'neutral' as const };
const editable = (draft: Draft) => ['draft', 'authorized', 'archived'].includes(draft.state);
const bodyLength = (content: PublicationDraft) => Array.from(content.body.replace(/\s/g, '')).length;
const verificationId = (attempt: Attempt) => attempt.verificationTaskId || attempt.recovery?.verificationTaskId;
const managedLabels: Record<ManagedPlatform, string> = { csdn: 'CSDN', weibo: '微博', x: 'X', cnblogs: '博客园', toutiao: '今日头条',
  juejin: '掘金', medium: 'Medium', baijiahao: '百家号', dayu: '大鱼号', bilibili: 'B 站专栏' };
const managedAccount = (account?: Account): account is ManagedAccount => Boolean(account && Object.hasOwn(managedLabels, account.platformId));
const assistedAccount = (account?: ManagedAccount): account is AssistedAccount =>
  account?.platformId === 'toutiao' || account?.platformId === 'juejin' || account?.platformId === 'medium' ||
  account?.platformId === 'baijiahao' || account?.platformId === 'dayu' || account?.platformId === 'bilibili';
const needsSingleCover = (platform?: string) => platform === 'baijiahao' || platform === 'dayu';
const usesCoverPicker = (platform?: string) => needsSingleCover(platform) || platform === 'bilibili';
const manualPublicationEntry = (platform: AssistedPlatform, content?: PublicationDraft) => platform === 'dayu' || platform === 'bilibili' ||
  platform === 'baijiahao' && Boolean(content?.baijiahaoAdditionalCoverRefs || content?.imageRefs?.length);
const hasManualBaijiahaoAssets = (content: PublicationDraft) => Boolean(content.baijiahaoAdditionalCoverRefs || content.imageRefs?.length);
const baijiahaoCoverSetInstruction = (content: PublicationDraft) => content.baijiahaoAdditionalCoverRefs ?
  '按顺序设置第 1–3 张封面' : '设置本版必选封面';
const preparationGuide = (platform: AssistedPlatform, content?: PublicationDraft) => platform === 'baijiahao' && content && hasManualBaijiahaoAssets(content) ?
  `工作台会填写标题和正文并保留原图文编辑页。接管后按这里的顺序上传封面和正文原图到百家号，${baijiahaoCoverSetInstruction(content)}，再按列表顺序插入正文配图；核对 4:3 封面预览。不要点击发布，保留编辑页并交还浏览器，回到工作台后再授权一次性提交。` :
    platform === 'medium' && content?.imageRefs?.length ?
      '接管后，在同一个 Medium 草稿逐张上传并按列表顺序插入已下载的正文原图。图注留空，图片不加链接。再点顶部 Publish，核对发布目标、付费设置和主题，保留侧栏并交还浏览器。最终提交由工作台执行。' :
      preparationGuides[platform];
const assetIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const publicationImageBytes = 32 * 1024 * 1024;
const articleIdPatterns: Record<ManagedPlatform, RegExp> = { csdn: /^[1-9]\d{5,19}$/, toutiao: /^\d{19}$/,
  juejin: JUEJIN_PUBLIC_ARTICLE_ID, weibo: WEIBO_POST_ID, x: /^[1-9]\d{0,24}$/, cnblogs: CNBLOGS_POST_ID, medium: MEDIUM_POST_ID,
  baijiahao: BAIJIAHAO_POST_ID, dayu: DAYU_POST_ID, bilibili: BILIBILI_OPUS_ID };
const preparationGuides: Record<AssistedPlatform, string> = {
  toutiao: '在准备任务中接管浏览器，打开「确认发布」弹层，核对后保留弹层并交还浏览器。',
  juejin: '在准备任务中接管浏览器，点击顶栏「发布」展开设置，选定分类和标签。保留设置面板并交还浏览器，最终「确定并发布」留给工作台执行。',
  medium: '在准备任务中接管浏览器，点击顶部 Publish 打开设置，核对原稿，选择个人主页或出版物、按需开启付费墙并确认主题。保留侧栏并交还浏览器，最终的 Publish now 或 Publish anyway 由工作台执行。',
  baijiahao: '工作台会自动上传所选的唯一封面。接管后核对账号、原文和 4:3 预览。保留同一图文编辑页并交还浏览器，最终的「发布」由工作台执行。',
  dayu: '接管后核对账号和原稿，保留默认作者。编辑器为空时按本版原稿填写标题和纯文本正文。先将这里列出的封面原图和正文配图上传到原 UEditor 的个人素材库，再按顺序设置第 1 张必选横版封面、可选的第 2、3 张横版封面，以及可选的 3:4 竖版封面；按正文配图列表顺序插入正文。平台可能把各封面原图在正文保留一次，请核对并避免重复插入。选定信息来源后点「发表」打开「文章预览」，保留预览并交还浏览器。最终的「确认发表」由工作台执行。',
  bilibili: '接管后核对账号，按本版原稿填写标题和正文。下载正文配图，按本版顺序插入，并在需要的位置放到各段正文之间。有封面时上传本版已选定的 16:9 封面，确认站内预览保留整张图；无封面时保持「自定义封面」关闭。打开「发布设置」，选「所有人可见」并关闭定时发布。保留原编辑页和发布设置并交还浏览器。最终的蓝色「发布」由工作台执行。',
};

function managedBlock(draft: Draft, account: ManagedAccount) {
  const label = managedLabels[account.platformId];
  if (account.archived || !account.profileId || !account.platformAccountId) return `请先启用已绑定浏览器空间的 ${label} 账号。`;
  if (account.platformId === 'juejin' && !JUEJIN_AUTHOR_ID.test(account.platformAccountId)) return '请重新核验并绑定掘金账号。';
  if (account.platformId === 'weibo' && !WEIBO_AUTHOR_ID.test(account.platformAccountId)) return '请重新核验并绑定微博账号。';
  if (account.platformId === 'x' && (!account.platformHandle || !/^@?[A-Za-z0-9_]{1,15}$/.test(account.platformHandle))) {
    return '请重新核验并绑定带可见 @handle 的 X 账号。';
  }
  if (account.platformId === 'cnblogs' && !CNBLOGS_AUTHOR_ID.test(account.platformAccountId)) return '请重新核验并绑定博客园账号。';
  if (account.platformId === 'medium' && !MEDIUM_AUTHOR_ID.test(account.platformAccountId)) return '请重新核验并绑定 Medium 个人账号。';
  if (account.platformId === 'baijiahao' && !BAIJIAHAO_AUTHOR_ID.test(account.platformAccountId)) return '请重新核验并绑定百家号账号。';
  if (account.platformId === 'dayu' && !DAYU_AUTHOR_ID.test(account.platformAccountId)) return '请重新核验并绑定大鱼号账号。';
  if (account.platformId === 'bilibili' && !BILIBILI_AUTHOR_ID.test(account.platformAccountId)) return '请重新核验并绑定 B 站账号。';
  if (draft.state !== 'draft') return '可在提交记录跟踪当前稿件，或刷新以获取最新状态。';
  const { bodyFormat, title, body, coverRef, dayuCover, baijiahaoAdditionalCoverRefs, imageRefs, imageRequirement, wordMin, wordMax } = draft.content;
  const toutiao = account.platformId === 'toutiao';
  const weibo = account.platformId === 'weibo';
  const x = account.platformId === 'x';
  const cnblogs = account.platformId === 'cnblogs';
  const medium = account.platformId === 'medium';
  const baijiahao = account.platformId === 'baijiahao';
  const dayu = account.platformId === 'dayu';
  const singleCover = needsSingleCover(account.platformId);
  const bilibili = account.platformId === 'bilibili';
  const plain = toutiao || weibo || x || medium || singleCover || bilibili;
  if (bodyFormat !== (plain ? 'plain' : 'markdown')) return plain ? '请将正文格式设为纯文本。' : '请将正文格式设为 Markdown。';
  if (!body.trim() || (!weibo && !x && !title.trim())) return weibo ? '请填写微博正文。' : x ? '请填写 X 短帖正文。' : '请填写稿件标题和正文。';
  if (/[\u0000-\u001f\u007f]/.test(title) || /\u0000|\r(?!\n)/.test(body)) return '请清理稿件中的不可见控制字符。';
  if ((weibo || x || cnblogs || medium || singleCover || bilibili) && (!body.isWellFormed() || /[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body))) return '请清理正文中的无效字符。';
  if (x && (xWeightedLength(body) > 280 || coverRef || imageRefs?.length || imageRequirement === 'required')) {
    return 'X 受控发布仅支持不超过 280 个字符的纯文本短帖。';
  }
  if (weibo) {
    const refs = imageRefs ?? [];
    if (coverRef) return '微博支持普通短帖配图。请在草稿中移除原封面。';
    if (refs.length > 9 || new Set(refs.map(ref => ref.toLowerCase())).size !== refs.length || refs.some(ref => !assetIdPattern.test(ref))) {
      return '请从工作区素材库选择最多 9 张不同的图片。';
    }
    if (imageRequirement === 'required' && !refs.length) return '本稿需要配图，请添加至少一张工作区图片。';
    if (imageRequirement === 'absent' && refs.length) return '本稿设为无需图片，请移除配图或修改配图要求。';
  }
  if (cnblogs) {
    if (!title.isWellFormed()) return '请清理标题中的无效字符。';
    if (Array.from(title).length > 100) return '博客园随笔标题须为 1–100 字符。';
    const imageIssue = cnblogsImageIssue({ body, coverRef, imageRefs, imageRequirement });
    if (imageIssue) return imageIssue;
  }
  if (singleCover || bilibili) {
    const length = Array.from(title).length;
    const min = baijiahao ? 2 : bilibili ? 1 : 5, max = baijiahao ? 64 : bilibili ? 100 : 50;
    if (!title.isWellFormed() || title !== title.trim() || /[\u2028\u2029]/.test(title) || length < min || length > max) return `${label}标题须为 ${min}–${max} 个有效字符。`;
    if (/[\t\u2028\u2029]/.test(body)) return `请用普通空格和换行整理${label}正文。`;
    if (coverRef ? !assetIdPattern.test(coverRef) : singleCover || (imageRequirement === 'required' && !bilibili)) return `请从工作区素材库选择一张${label}封面。`;
    if (baijiahao) {
      if (!isBaijiahaoImageSelection(coverRef, baijiahaoAdditionalCoverRefs, imageRefs) || imageRefs?.some(ref => !assetIdPattern.test(ref))) {
        return `请从工作区素材库选择最多 ${BAIJIAHAO_MAX_BODY_IMAGES} 张不同的正文配图，并确保第 1–3 张封面和正文配图均不重复。`;
      }
      if (imageRequirement === 'absent' && imageRefs?.length) return '本稿设为正文不添加配图，请移除正文配图或修改配图要求；百家号封面仍为必选。';
      if (containsMarkdownMedia(body)) return '请移除正文中的媒体标记，通过素材库登记正文配图。';
    } else if (dayu) {
      if (!isDayuCoverSelection(coverRef, dayuCover, imageRefs) || imageRefs?.some(ref => !assetIdPattern.test(ref))) {
        return `请从工作区素材库选择最多 ${DAYU_MAX_BODY_IMAGES} 张不同的正文配图，并确保横版、竖版封面和正文配图均不重复。`;
      }
      if (containsMarkdownMedia(body)) return '请移除正文中的媒体标记，通过素材库登记正文配图。';
    } else if (bilibili) {
      if (!isBilibiliBodyImageSelection(coverRef, imageRefs) || imageRefs?.some(ref => !assetIdPattern.test(ref))) {
        return `请从工作区素材库选择最多 ${BILIBILI_MAX_BODY_IMAGES} 张不同的 B 站正文配图，并与封面使用不同素材。`;
      }
      if (imageRequirement === 'required' && !coverRef && !imageRefs?.length) return '本稿需要图片，请选择封面或至少一张正文配图。';
      if (imageRequirement === 'absent' && (coverRef || imageRefs?.length)) return '本稿设为无需图片，请移除封面和正文配图或修改配图要求。';
      if (containsMarkdownMedia(body)) return '请移除正文中的媒体标记，通过素材库登记正文配图。';
    } else if (imageRefs?.length || containsMarkdownMedia(body)) return `${label}支持单封面图文，请移除正文配图和媒体标记。`;
    if (imageRequirement === 'absent' && coverRef && !baijiahao) return bilibili ? '本稿设为无需图片，请移除自定义封面或修改配图要求。' :
      `${label}图文需要封面，请将配图要求改为「按平台要求」。`;
  }
  if (!weibo && !cnblogs && !medium && !singleCover && !bilibili && (coverRef || imageRefs?.length || imageRequirement === 'required' || containsMarkdownMedia(body))) {
    return plain ? `${label}当前支持无封面、无附件的纯文本稿件。` : '当前支持无配图的 Markdown。请检查封面、配图设置和正文中的媒体内容。';
  }
  const titleLength = Array.from(title.replace(/\s+/g, ' ').trim()).length;
  if (account.platformId === 'juejin' && titleLength > 100) return '掘金标题须为 1–100 字符。';
  if (medium) {
    if (!title.isWellFormed() || title !== title.trim() || /[\u2028\u2029]/.test(title) || Array.from(title).length > 200) {
      return 'Medium 标题须为 1–200 个有效字符。';
    }
    if (/[\t\u2028\u2029]/.test(body)) return '请用普通空格和换行整理 Medium 正文。';
    const imageIssue = mediumImageIssue({ body, coverRef, imageRefs, imageRequirement });
    if (imageIssue) return imageIssue;
  }
  if (toutiao && (titleLength < 2 || titleLength > 30)) return '今日头条标题须为 2–30 字符。';
  if (toutiao || medium || singleCover || bilibili) {
    if (/^[ \t]{0,3}(?:#{1,6}[ \t]+\S|`{3,}|~{3,}|>\s+\S)/m.test(body) || /(?:^|[^\\])!?\[[^\]\n]+\]\([^\n)]+\)/.test(body)) {
      return '请移除 Markdown 标记并保存纯文本正文。';
    }
  }
  const length = bodyLength(draft.content);
  if ((wordMin !== undefined && length < wordMin) || (wordMax !== undefined && length > wordMax)) return '请让正文字符数符合草稿设定的字数范围。';
  return '';
}

function verifiedArticleId(attempt: Attempt, platform: ManagedPlatform) {
  const id = attempt.receipt?.platformArticleId;
  return !attempt.receipt?.simulated && id && articleIdPatterns[platform].test(id) ? id : undefined;
}

function verificationTarget(account: ManagedAccount, attempt: Attempt): VerificationTarget | undefined {
  if (attempt.receipt?.simulated || !['unknown', 'submitted'].includes(attempt.state)) return undefined;
  const platform = account.platformId;
  const articleId = verifiedArticleId(attempt, platform);
  if (platform === 'bilibili') {
    return attempt.state === 'submitted' && articleId ? { platform, articleId } : undefined;
  }
  if (platform === 'medium') {
    const originalId = attempt.recovery?.expectedPlatformArticleId;
    const mediumId = originalId && MEDIUM_POST_ID.test(originalId) ? originalId : articleId;
    if (attempt.recovery?.hasOriginalBaseline && mediumId) return { platform, articleId: mediumId };
    return undefined;
  }
  if (platform === 'baijiahao' || platform === 'dayu') {
    const originalId = attempt.recovery?.expectedPlatformArticleId;
    if (attempt.recovery?.hasOriginalBaseline && originalId && articleIdPatterns[platform].test(originalId)) return { platform, articleId: originalId };
    return undefined;
  }
  if (platform === 'toutiao' || platform === 'weibo' || platform === 'cnblogs' ? attempt.recovery?.hasOriginalBaseline : articleId) {
    return { platform, articleId };
  }
}

function receiptLink(item: Receipt, account: Account) {
  if (item.receipt?.simulated || needsSingleCover(account.platformId)) return undefined;
  if (account.platformId === 'bilibili') {
    const { url, platformArticleId } = item.receipt ?? {};
    return item.status === 'published' && url && platformArticleId && bilibiliOpusId(url) === platformArticleId ? url : undefined;
  }
  const href = allowedLink(item.url || item.platformUrl || item.receipt?.url || item.receipt?.publicUrl);
  if (!href || !['juejin', 'weibo', 'cnblogs', 'medium'].includes(account.platformId)) return href;
  const id = item.receipt?.platformArticleId || item.platformArticleId;
  const url = new URL(href);
  if (account.platformId === 'weibo') {
    const uid = account.platformAccountId;
    const permalink = `/${uid}/${id}`;
    if (item.status === 'published' && id && WEIBO_POST_ID.test(id) && WEIBO_AUTHOR_ID.test(uid) &&
        ['https://weibo.com', 'https://www.weibo.com'].includes(url.origin) && url.href === url.origin + permalink) return url.href;
    return undefined;
  }
  if (account.platformId === 'cnblogs') {
    if (item.status === 'published' && id && url.href === cnblogsPublicPostUrl(account.platformAccountId, id)) return url.href;
    return undefined;
  }
  if (account.platformId === 'medium') {
    return item.status === 'published' && id && !/[?#]/.test(href) ? mediumPersonalStoryUrl(href, account.platformAccountId, id) ?? undefined : undefined;
  }
  if (item.status === 'published' && id && articleIdPatterns.juejin.test(id) && url.origin === 'https://juejin.cn' &&
      (url.pathname === `/post/${id}` || url.pathname === `/post/${id}/`)) return `https://juejin.cn/post/${id}`;
}

function displayError(error: unknown, unauthorized: () => void) {
  if (error instanceof ApiError && error.status === 401) { unauthorized(); return ''; }
  return errorText(error);
}

function useRead<T>(path: string | null, generation: number, unauthorized: () => void) {
  const [result, setResult] = useState<{ path: string; generation: number; value?: T; error?: string }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    void request<T>(path, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setResult({ path, generation, value });
    }).catch(failure => {
      if (controller.signal.aborted) return;
      const error = displayError(failure, unauthorized);
      setResult(previous => ({ path, generation, value: previous?.path === path ? previous.value : undefined, error }));
    });
    return () => controller.abort();
  }, [path, generation, unauthorized]);
  return result?.path === path ? result : undefined;
}

function Editor<Result>({ title, text, action = '保存', danger, onClose, onDone, unauthorized, submit, children }: {
  title: string; text?: string; action?: string; danger?: boolean; onClose: () => void; onDone: (result: Result) => void; unauthorized: () => void;
  submit: (data: FormData, key: (input: object) => string) => Promise<Result>; children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const retry = useRef<{ body: string; requestId: string }>(null);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const trigger = document.activeElement;
    node.showModal();
    node.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => { node.close(); if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true }); };
  }, []);
  function requestId(input: object) {
    const body = JSON.stringify(input);
    if (retry.current?.body !== body) retry.current = { body, requestId: key() };
    return retry.current.requestId;
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try { onDone(await submit(data, requestId)); }
    catch (failure) { setError(displayError(failure, unauthorized)); }
    finally { pending.current = false; setBusy(false); }
  }
  return <dialog ref={dialog} className="resource-dialog publishing-dialog" aria-labelledby="publish-editor-title" onCancel={event => {
    event.preventDefault();
    if (!busy) onClose();
  }}>
    <header className="panel-heading"><h2 id="publish-editor-title">{title}</h2>
      <button type="button" className="btn button-icon" onClick={onClose} disabled={busy} aria-label="关闭对话框">×</button></header>
    <form className="panel-body form" onSubmit={event => void save(event)}>
      {text ? <p className="quiet">{text}</p> : null}
      {children ? <fieldset className="resource-fields" disabled={busy}>{children}</fieldset> : null}
      {error ? <p className="alert failure" role="alert">{error}</p> : null}
      <div className="resource-actions">
        <button type="button" className="btn" disabled={busy} onClick={onClose} data-initial-focus={children ? undefined : true}>取消</button>
        <button type="submit" className={danger ? 'btn resource-danger' : 'btn primary'} disabled={busy}>{busy ? '正在处理…' : action}</button>
      </div>
    </form>
  </dialog>;
}

type EditorActions = { unauthorized: () => void; onClose: () => void; onDone: () => void };

function AccountEditor({ account, ...actions }: EditorActions & { account?: Account }) {
  return <Editor {...actions} title={account ? '编辑发布账号' : '绑定发布账号'} action={account ? '保存名称' : '绑定账号'}
    submit={async form => account ? request(endpoint('accounts', account.id), { method: 'PATCH', body: { displayName: field(form, 'name'), expectedRevision: account.revision } }) :
      request(endpoint('accounts'), { body: { identityJobId: field(form, 'identity') } })}>
    {account ? <label className="field"><span>显示名称</span><input name="name" defaultValue={account.displayName} maxLength={200} required data-initial-focus /></label> : <>
      <ol className="publishing-step-list">
        <li>用工作台管理员会话创建一项外部浏览器任务，并选择保存该站点登录状态的浏览器空间。</li>
        <li>打开目标站点，调用 <code>account_identity</code>。取得稳定账号身份后，复制该工具回执的 <code>jobId</code>。</li>
        <li>沿用原任务收尾并确认浏览器释放。下面粘贴该身份识别回执编号，同一工作区的管理员会话完成绑定。</li>
      </ol>
      <label className="field"><span>身份识别回执编号</span><input name="identity" required maxLength={36}
        pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" spellCheck={false} data-initial-focus /></label>
    </>}
  </Editor>;
}

export function PublicationImages({ refs, cover = false, downloadCover = false }: { refs?: readonly string[]; cover?: boolean; downloadCover?: boolean }) {
  const ids = refs?.filter(id => assetIdPattern.test(id));
  return ids?.length ? <>
    <ul className={cover ? 'publication-images publication-cover' : 'publication-images'} aria-label={cover ? '稿件封面' : '稿件配图'}>
      {ids.map((id, index) => <li key={`${id}:${index}`}><img src={assetContent(id)}
        alt={cover ? '稿件封面' : `第 ${index + 1} 张配图`} loading="lazy" decoding="async" /></li>)}
    </ul>
    {cover && downloadCover ? <a className="btn" href={assetContent(ids[0])} download>下载封面原图</a> : null}
  </> : null;
}

function cnblogsImageIssue({ body, coverRef, imageRefs, imageRequirement }: Pick<PublicationDraft, 'body' | 'coverRef' | 'imageRefs' | 'imageRequirement'>) {
  if (coverRef) return '请移除旧稿的封面。博客园配图会添加到随笔正文。';
  if (!isCnblogsImageSelection(imageRefs)) return `请从工作区素材库选择最多 ${CNBLOGS_MAX_BODY_IMAGES} 张不同的正文配图。`;
  if (imageRequirement === 'required' && !imageRefs?.length) return '本稿需要配图，请选择至少一张工作区图片。';
  if (imageRequirement === 'absent' && (imageRefs?.length || containsMarkdownMedia(body))) {
    return '本稿设为无需图片，请移除已选配图和正文中的媒体，或修改配图要求。';
  }
  return '';
}

function mediumImageIssue({ body, coverRef, imageRefs, imageRequirement }: Pick<PublicationDraft, 'body' | 'coverRef' | 'imageRefs' | 'imageRequirement'>) {
  if (coverRef) return '请移除旧稿的封面。Medium 受控发布使用正文配图。';
  if (!isMediumImageSelection(imageRefs)) {
    return `请从工作区素材库选择最多 ${MEDIUM_MAX_BODY_IMAGES} 张不同的正文配图。`;
  }
  if (containsMarkdownMedia(body)) return '请移除正文中的媒体标记，从工作区素材库选择配图。';
  if (imageRequirement === 'required' && !imageRefs?.length) return '本稿需要配图，请选择至少一张工作区图片。';
  if (imageRequirement === 'absent' && imageRefs?.length) return '本稿设为无需图片，请移除已选配图或修改配图要求。';
  return '';
}

type OrderedBodyPlatform = 'baijiahao' | 'dayu' | 'bilibili' | 'cnblogs' | 'medium';

function PublicationImagePicker({ refs, onChange, unauthorized, cover = false, coverGroup, coverSlot, bodyPlatform,
  allowedFile, excludedRefs = [], addingDisabled = false, bilibiliCrop = false }: {
  refs: readonly string[]; onChange: (refs: string[]) => void; unauthorized: () => void; cover?: boolean;
  coverGroup?: 'additionalHorizontal' | 'additionalBaijiahao'; coverSlot?: 'vertical'; bodyPlatform?: OrderedBodyPlatform;
  allowedFile?: (file: AssetItem) => boolean; excludedRefs?: readonly string[]; addingDisabled?: boolean; bilibiliCrop?: boolean;
}) {
  const [libraryId, setLibrary] = useState('');
  const [imageId, setImage] = useState('');
  const [known, setKnown] = useState<AssetItem[]>([]);
  const [cropSource, setCropSource] = useState<AssetItem>();
  const [generation, refresh] = useState(0);
  const libraries = useRead<{ libraries: AssetLibrary[] }>(assetLibrariesPath, generation, unauthorized);
  const library = libraries?.value?.libraries.find(item => item.id === libraryId);
  const files = useRead<{ items: AssetItem[] }>(library ? assetLibraryPath(library.id) + '/items' : null, generation, unauthorized);
  const used = new Set([...refs, ...excludedRefs].map(ref => ref.toLowerCase()));
  const available = files?.value?.items.filter(file => (!allowedFile || allowedFile(file)) && (bilibiliCrop || !used.has(file.id.toLowerCase()))) ?? [];
  const indexed = new Map([...known, ...(files?.value?.items ?? [])].map(item => [item.id.toLowerCase(), item]));
  const current = available.find(file => file.id === imageId);
  const total = refs.reduce((bytes, id) => bytes + (indexed.get(id.toLowerCase())?.size ?? 0), 0);
  const beyondLimit = Boolean(current && total + current.size > publicationImageBytes);
  const libraryLoading = libraries?.generation !== generation;
  const filesLoading = files?.generation !== generation;
  const ready = !libraryLoading && !filesLoading && !files?.error && !libraries?.error;
  const dayuBody = bodyPlatform === 'dayu';
  const bilibiliBody = bodyPlatform === 'bilibili';
  const baijiahaoBody = bodyPlatform === 'baijiahao';
  const cnblogsBody = bodyPlatform === 'cnblogs';
  const mediumBody = bodyPlatform === 'medium';
  const singleCover = cover || coverSlot === 'vertical';
  const additionalHorizontal = coverGroup === 'additionalHorizontal';
  const additionalBaijiahao = coverGroup === 'additionalBaijiahao';
  const bodyLabel = bilibiliBody ? 'B 站正文配图' : baijiahaoBody ? '百家号正文配图' :
    cnblogsBody ? '博客园正文配图' : mediumBody ? 'Medium 正文配图' : '正文配图';
  const coverLabel = coverSlot === 'vertical' ? '竖版封面' : additionalHorizontal ? '补充横版封面' : additionalBaijiahao ? '补充封面' : '封面';
  const maxImages = additionalHorizontal || additionalBaijiahao ? 2 : dayuBody ? DAYU_MAX_BODY_IMAGES :
    bilibiliBody ? BILIBILI_MAX_BODY_IMAGES : baijiahaoBody ? BAIJIAHAO_MAX_BODY_IMAGES :
      cnblogsBody ? CNBLOGS_MAX_BODY_IMAGES : mediumBody ? MEDIUM_MAX_BODY_IMAGES : 9;
  const canSelect = ready && !addingDisabled && (singleCover || refs.length < maxImages);
  const canAdd = canSelect && (singleCover || !beyondLimit) && Boolean(current && !used.has(current.id.toLowerCase()));
  function add() {
    if (!canAdd || !current) return;
    setKnown(previous => cover ? [current] : [...previous.filter(item => refs.includes(item.id)), current]);
    onChange(singleCover ? [current.id] : [...refs, current.id]);
    setImage('');
  }
  function useCroppedCover(item: AssetItem) {
    setKnown([item]);
    onChange([item.id]);
    setImage('');
    refresh(value => value + 1);
  }
  function move(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= refs.length) return;
    const next = [...refs];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  }
  const idPrefix = coverSlot === 'vertical' ? 'dayu-vertical-cover' : additionalHorizontal ? 'dayu-extra-horizontal-cover' : additionalBaijiahao ? 'baijiahao-extra-cover' :
    cover ? 'publication-cover' : bodyPlatform ? `${bodyPlatform}-body-image` : 'weibo-image';
  return <div className="field">
    <div className="resource-form-row">
      <div className="field"><label htmlFor={`${idPrefix}-library`}>{bodyPlatform ? `${bodyLabel}图库` : additionalHorizontal ? '横版封面图库' : additionalBaijiahao ? '补充封面图库' : coverSlot ? '竖版封面图库' : '图片素材库'}</label><select id={`${idPrefix}-library`}
        value={library?.id ?? ''} onChange={event => { setLibrary(event.target.value); setImage(''); }}>
        <option value="">{libraryLoading ? '正在读取素材库…' : '选择素材库'}</option>
        {libraries?.value?.libraries.map(item => <option key={item.id} value={item.id}>{item.name}（{item.itemCount} 张）</option>)}
      </select></div>
      <div className="field"><label htmlFor={`${idPrefix}-item`}>{singleCover ? `可选${coverLabel}` : additionalHorizontal ? '可选横版封面' : additionalBaijiahao ? '可选补充封面' : bodyPlatform ? '可选正文配图' : '可选图片'}</label><select id={`${idPrefix}-item`}
        value={current?.id ?? ''} disabled={!library || !canSelect}
        onChange={event => setImage(event.target.value)}>
        <option value="">{!library ? '先选择素材库' : filesLoading ? '正在读取图片…' : '选择一张图片'}</option>
        {available.map(file => <option key={file.id} value={file.id}>{file.filename}</option>)}
      </select></div>
    </div>
    <div className="actions">
      <button type="button" className="btn" disabled={!current || !canAdd} onClick={add}>{singleCover ? (refs.length ? `更换${coverLabel}` : `选为${coverLabel}`) : additionalHorizontal ? `添加第 ${refs.length + 2} 张横版封面` : additionalBaijiahao ? `添加第 ${refs.length + 2} 张封面` : bodyPlatform ? '添加正文配图' : '添加配图'}</button>
      {bilibiliCrop ? <button type="button" className="btn" disabled={!current || !canSelect}
        onClick={() => setCropSource(current)}>裁剪为 16:9</button> : null}
      <button type="button" className="btn" onClick={() => refresh(value => value + 1)}>刷新素材库</button>
    </div>
    <small className="field-note" role="status">{singleCover ? refs.length ? `已选${coverLabel}。` : `选择一张图片用作${coverLabel}。` :
      additionalHorizontal ? `已选 ${refs.length} / 2 张；分别对应第 2、3 张横版封面。两张需同时选择。` : additionalBaijiahao ? `已选 ${refs.length} / 2 张；分别对应第 2、3 张封面。两张需同时选择。` :
      bodyPlatform ? `已选 ${refs.length} / ${maxImages} 张${cnblogsBody ? '，按此顺序追加到正文末尾' : '，按原稿顺序登记'}。` :
        `已选 ${refs.length} / 9 张。合计最多 32 MiB，按添加顺序发送。`}</small>
    {!singleCover && beyondLimit ? <p className="alert failure" role="alert">添加此图片会超过 32 MiB 上限。</p> : null}
    {libraries?.error || files?.error ? <p className="alert failure" role="alert">{libraries?.error || files?.error}</p> : null}
    {libraries?.value?.libraries.length === 0 ? <p className="quiet">素材库暂无图片库，可在「资料库」上传图片。</p> : null}
    {library && files?.value && !available.length ? <p className="quiet">此素材库没有其他可选图片。</p> : null}
    {refs.length ? <ol className="publication-image-selection" aria-label={singleCover ? `已选${coverLabel}` : additionalHorizontal ? '已选补充横版封面' : additionalBaijiahao ? '已选补充封面' : bodyPlatform ? `已选${bodyLabel}` : '已选配图'}>{refs.map((id, index) => {
      const title = indexed.get(id.toLowerCase())?.filename || (singleCover ? `原${coverLabel}` : additionalHorizontal ? `第 ${index + 2} 张横版封面` : additionalBaijiahao ? `第 ${index + 2} 张封面` : `第 ${index + 1} 张原配图`);
      return <li key={refs.indexOf(id) === index ? id : `${id}:${index}`}>
        {assetIdPattern.test(id) ? <img src={assetContent(id)} alt="" loading="lazy" decoding="async" /> : null}
        <span>{title}</span>
        {bodyPlatform || additionalHorizontal || additionalBaijiahao ? <>
          <button type="button" className="btn text" disabled={index === 0} aria-label={additionalHorizontal ? `上移第 ${index + 2} 张横版封面` : additionalBaijiahao ? `上移第 ${index + 2} 张封面` : `上移第 ${index + 1} 张${bodyLabel}`}
            onClick={() => move(index, -1)}>上移</button>
          <button type="button" className="btn text" disabled={index === refs.length - 1} aria-label={additionalHorizontal ? `下移第 ${index + 2} 张横版封面` : additionalBaijiahao ? `下移第 ${index + 2} 张封面` : `下移第 ${index + 1} 张${bodyLabel}`}
            onClick={() => move(index, 1)}>下移</button>
        </> : null}
        <button className="btn" type="button" aria-label={singleCover ? `移除${coverLabel}` : additionalHorizontal ? `移除第 ${index + 2} 张横版封面` : additionalBaijiahao ? `移除第 ${index + 2} 张封面` : `移除第 ${index + 1} 张${bodyPlatform ? '正文' : ''}配图`}
          onClick={() => onChange(refs.filter((_, position) => position !== index))}>移除</button>
      </li>;
    })}</ol> : null}
    {cropSource ? <BilibiliCoverCrop source={cropSource} onSelect={useCroppedCover} onClose={() => setCropSource(undefined)} onUnauthorized={unauthorized} /> : null}
  </div>;
}

function DraftEditor({ accounts, platforms, draft, ...actions }: EditorActions & { draft?: Draft; accounts: Account[]; platforms: Platform[] }) {
  const [account, setAccount] = useState(draft?.accountId ?? '');
  const [imageRefs, setImages] = useState<readonly string[]>(draft?.content.imageRefs ?? []);
  const [dayuImages, setDayuImages] = useState<readonly string[]>(draft?.content.imageRefs ?? []);
  const [bilibiliImages, setBilibiliImages] = useState<readonly string[]>(draft?.content.imageRefs ?? []);
  const [baijiahaoImages, setBaijiahaoImages] = useState<readonly string[]>(draft?.content.imageRefs ?? []);
  const [bodyImageSelections, setBodyImageSelections] = useState<Record<string, { refs: readonly string[]; requirement: string }>>(
    draft ? { [draft.accountId]: { refs: draft.content.imageRefs ?? [], requirement: draft.content.imageRequirement ?? '' } } : {});
  const [dayuAdditionalHorizontalRefs, setDayuAdditionalHorizontalRefs] = useState<readonly string[]>(draft?.content.dayuCover?.additionalHorizontalRefs ?? []);
  const [baijiahaoAdditionalCoverRefs, setBaijiahaoAdditionalCoverRefs] = useState<readonly string[]>(draft?.content.baijiahaoAdditionalCoverRefs ?? []);
  const [dayuVerticalCoverRef, setDayuVerticalCoverRef] = useState(draft?.content.dayuCover?.verticalRef);
  const [imageRequirement, setImageRequirement] = useState(draft?.content.imageRequirement ?? '');
  const [coverRef, setCover] = useState(draft?.content.coverRef);
  const [articleCover, setArticleCover] = useState(draft?.content.coverRef);
  const [dayuCover, setDayuCover] = useState(draft?.content.coverRef);
  const [format, setFormat] = useState(draft?.content.bodyFormat);
  const [otherCover, setOtherCover] = useState(draft?.content.coverRef ?? '');
  const [otherImages, setOtherImages] = useState(draft?.content.imageRefs?.join('\n') ?? '');
  const accountList = accounts.filter(item => !item.archived);
  const platform = accounts.find(item => item.id === account)?.platformId;
  const weibo = platform === 'weibo';
  const x = platform === 'x';
  const cnblogs = platform === 'cnblogs';
  const medium = platform === 'medium';
  const bodyImagesOnly = cnblogs || medium;
  const baijiahao = platform === 'baijiahao';
  const dayu = platform === 'dayu';
  const bilibili = platform === 'bilibili';
  const singleCover = usesCoverPicker(platform);
  const selectedCover = dayu ? dayuCover : articleCover;
  const dayuAllCoverRefs = [dayuCover, ...dayuAdditionalHorizontalRefs, dayuVerticalCoverRef]
    .filter((ref): ref is string => Boolean(ref));
  const bodyFormat = cnblogs ? 'markdown' : medium ? 'plain' : format ?? 'plain';
  const label = (id: string) => platforms.find(item => item.id === id)?.label || id;
  const before = draft?.content;
  const supportsAttachments = !bodyImagesOnly && !singleCover && !x;
  const showAssetFields = !bodyImagesOnly && (supportsAttachments || !dayu && Boolean(before?.imageRefs?.length || !singleCover && before?.coverRef));
  const showImageRequirement = bodyImagesOnly || supportsAttachments || bilibili || baijiahao || Boolean(before?.imageRequirement);
  const bodyImageSelection = bodyImageSelections[account] ?? { refs: [], requirement: '' };
  function updateBodyImageSelection(patch: Partial<typeof bodyImageSelection>) {
    setBodyImageSelections(previous => ({ ...previous, [account]: { ...(previous[account] ?? { refs: [], requirement: '' }), ...patch } }));
  }
  return <Editor {...actions} title={draft ? '编辑发文草稿' : '新建发文草稿'} action="保存草稿" submit={async (form, requestId) => {
    const content: PublicationDraft = { title: field(form, 'title'), body: String(form.get('body') ?? ''), bodyFormat: weibo || x ? 'plain' : bodyFormat };
    if (!content.body.trim()) inputError('请输入需要保存的正文。');
    const cover = weibo || bodyImagesOnly ? coverRef : singleCover ? selectedCover : field(form, 'cover');
    const selectedImages = bodyImagesOnly ? bodyImageSelection.refs : dayu ? dayuImages : bilibili ? bilibiliImages : baijiahao ? baijiahaoImages : imageRefs;
    const images = weibo || bodyImagesOnly || dayu || bilibili || baijiahao ? selectedImages.map(id => id.toLowerCase()) : field(form, 'images').split(/\r?\n/).map(file => file.trim()).filter(Boolean);
    if ([cover, ...images].some(ref => ref && !/^[A-Za-z0-9_-]{1,160}$/.test(ref)) || images.length > 9) inputError('请使用有效的素材编号，配图最多 9 个。');
    if (weibo && (images.some(ref => !assetIdPattern.test(ref)) || new Set(images).size !== images.length)) inputError('请从工作区素材库选择不同图片，移除无效的原配图。');
    if (dayu && dayuAdditionalHorizontalRefs.length === 1) {
      inputError('补充横版封面需要成对选择两张；请添加另一张或移除已选图片。');
    }
    if (baijiahao && baijiahaoAdditionalCoverRefs.length === 1) {
      inputError('补充封面需要成对选择两张；请添加另一张或移除已选图片。');
    }
    let dayuCoverOptions: DayuCover | undefined;
    if (dayu && (dayuAdditionalHorizontalRefs.length === 2 || dayuVerticalCoverRef)) {
      dayuCoverOptions = {
        ...(dayuAdditionalHorizontalRefs.length === 2 ? { additionalHorizontalRefs: dayuAdditionalHorizontalRefs as readonly [string, string] } : {}),
        ...(dayuVerticalCoverRef ? { verticalRef: dayuVerticalCoverRef } : {}),
      };
    }
    if (dayu && (cover ? !isDayuCoverSelection(cover, dayuCoverOptions, images) :
      Boolean(dayuCoverOptions) || !isDayuBodyImageSelection(undefined, images) || images.some(ref => !assetIdPattern.test(ref)))) {
      inputError('请选择有效素材，确保第 1 张横版封面、补充封面、竖版封面和正文配图均不重复。');
    }
    const baijiahaoCoverOptions = baijiahaoAdditionalCoverRefs.length === 2 ?
      baijiahaoAdditionalCoverRefs as readonly [string, string] : undefined;
    if (baijiahao && (cover ? !isBaijiahaoImageSelection(cover, baijiahaoCoverOptions, images) :
      Boolean(baijiahaoCoverOptions) || images.length > 0)) {
      inputError('请选择百家号封面，并确保第 1–3 张封面与正文配图均来自不同素材。');
    }
    if (bilibili && (!isBilibiliBodyImageSelection(cover, images) || images.some(ref => !assetIdPattern.test(ref)))) {
      inputError(`请为 B 站专栏选择最多 ${BILIBILI_MAX_BODY_IMAGES} 张不同的正文配图，正文配图不能与封面使用同一素材。`);
    }
    if (singleCover && cover && !assetIdPattern.test(cover)) inputError('请从工作区素材库重新选择封面。');
    if (cover) content.coverRef = cover;
    if (dayuCoverOptions) content.dayuCover = dayuCoverOptions;
    if (baijiahaoCoverOptions) content.baijiahaoAdditionalCoverRefs = baijiahaoCoverOptions;
    if (images.length) content.imageRefs = images;
    const requirement = field(form, 'requirement');
    if (requirement === 'required' || requirement === 'absent') content.imageRequirement = requirement;
    if (bodyImagesOnly) {
      const imageIssue = cnblogs ? cnblogsImageIssue(content) : mediumImageIssue(content);
      if (imageIssue) inputError(imageIssue);
    }
    const minimum = field(form, 'minimum'), maximum = field(form, 'maximum');
    if (minimum) content.wordMin = Number(minimum);
    if (maximum) content.wordMax = Number(maximum);
    if (content.wordMin !== undefined && content.wordMax !== undefined && content.wordMin > content.wordMax) inputError('最低字数不得高于最高字数。');
    if (draft) return request(endpoint('drafts', draft.id), { method: 'PATCH', body: { expectedRevision: draft.revision, content } });
    if (!account) inputError('请选择已绑定的发布账号。');
    const input = { accountId: account, content };
    return request(endpoint('drafts'), { body: { ...input, idempotencyKey: requestId(input) } });
  }}>
    {!draft ? <label className="field"><span id="draft-account-label">发布账号</span>
      <select aria-labelledby="draft-account-label" value={account} onChange={event => setAccount(event.target.value)} required>
        <option value="" disabled>选择发布账号</option>{accountList.map(item => <option key={item.id} value={item.id}>{item.displayName} · {label(item.platformId)}</option>)}
      </select></label> : null}
    <label className="field"><span>{weibo || x ? '稿件标题（仅工作区可见）' : '稿件标题'}</span><input name="title" defaultValue={before?.title} maxLength={300} data-initial-focus /></label>
    <label className="field"><span>正文</span><textarea name="body" defaultValue={before?.body} maxLength={x ? 280 : 50_000} required /></label>
    {weibo ? <p className="quiet">普通微博发送纯文本正文和选定配图。站点会在发送前检查正文长度。</p> : x ? <p className="quiet">X 发送纯文本短帖，最多 280 个字符。受控流程不选择配图。</p> : bodyImagesOnly ? null :
      <label className="field"><span id="draft-format-label">正文格式</span><select name="format" aria-labelledby="draft-format-label" value={bodyFormat}
        onChange={event => setFormat(event.target.value === 'markdown' ? 'markdown' : 'plain')}>
        <option value="plain">纯文本</option><option value="markdown">Markdown</option></select></label>}
    {bodyImagesOnly ? <fieldset className="publishing-choices resource-fields">
      <legend>{cnblogs ? '博客园' : 'Medium '}正文配图（选填）</legend>
      <p className="quiet">{cnblogs ?
        '随笔使用 1–100 字符的标题和 Markdown 正文。' : 'Medium 使用 1–200 字符的标题和纯文本正文。'}
        最多选择 {cnblogs ? CNBLOGS_MAX_BODY_IMAGES : MEDIUM_MAX_BODY_IMAGES} 张 JPEG 或静态 PNG，每张不超过 8 MiB，合计不超过 32 MiB。
        {cnblogs ? '发布任务会保留原文，并将上传后的图片链接按选定顺序追加到正文末尾。' :
          '每边最多 8192 像素。在准备任务的原草稿中按此顺序逐张插入图片，图注留空，再打开发布设置。'}</p>
      <PublicationImagePicker key={account} refs={bodyImageSelection.refs} onChange={refs => updateBodyImageSelection({ refs })}
        unauthorized={actions.unauthorized} bodyPlatform={cnblogs ? 'cnblogs' : 'medium'}
        allowedFile={file => (cnblogs ? isCnblogsImageFile : isMediumImageFile)(file.mime, file.size)}
        addingDisabled={bodyImageSelection.requirement === 'absent'} />
      {coverRef ? <div className="actions"><p className="quiet">旧稿的封面须移除。</p>
        <button type="button" className="btn" onClick={() => setCover(undefined)}>移除原封面</button></div> : null}
    </fieldset> : null}
    {singleCover ? <fieldset className="publishing-choices resource-fields">
      <legend>{baijiahao ? '百家号封面' : dayu ? '大鱼号横版封面（第 1 张，必选）' : 'B 站专栏封面（选填）'}</legend>
      <p className="quiet">{bilibili ? 'B 站专栏使用 1–100 字符的标题与纯文本正文。封面可选，正文配图最多 9 张；均使用 JPEG 或静态 PNG，单张正文配图不超过 8 MiB，封面与正文配图合计不超过 32 MiB。可将所选图片裁成 16:9 后另存为本版封面。' :
      dayu ? '大鱼号图文使用 5–50 字符的标题、纯文本正文和第 1 张 16:9 横版封面。可补充两张横版封面和一张 3:4 竖版封面；补充横版封面需成对选择。每张图片不超过 5 MiB，全部封面与正文配图合计不超过 32 MiB。' :
        '百家号图文使用 2–64 字符的标题、纯文本正文和必选 4:3 封面。可补充第 2、3 张封面（需成对选择）并添加最多 9 张正文配图；所有素材须为 JPEG 或静态 PNG，单张不超过 8 MiB，全部不超过 32 MiB。'}</p>
      <PublicationImagePicker key={dayu ? 'dayu-cover' : 'article-cover'} refs={selectedCover ? [selectedCover] : []}
        onChange={refs => (dayu ? setDayuCover : setArticleCover)(refs[0])} unauthorized={actions.unauthorized}
        cover bilibiliCrop={bilibili} allowedFile={dayu ? file => isDayuCoverFile(file.mime, file.size) : baijiahao ? file => isBaijiahaoMediaFile(file.mime, file.size) : bilibili ? file => isBilibiliCoverFile(file.mime) : undefined}
        excludedRefs={dayu ? [...dayuImages, ...dayuAdditionalHorizontalRefs, ...(dayuVerticalCoverRef ? [dayuVerticalCoverRef] : [])] :
          baijiahao ? [...baijiahaoImages, ...baijiahaoAdditionalCoverRefs] : bilibili ? bilibiliImages : undefined} />
    </fieldset> : null}
    {baijiahao ? <fieldset className="publishing-choices resource-fields">
      <legend>百家号补充封面（选填）</legend>
      <p className="quiet">可补充第 2、3 张封面；如添加，需同时选择两张并按此顺序设置。封面按 4:3 比例裁剪。请先在百家号原编辑页上传素材，再按顺序设置封面。</p>
      <PublicationImagePicker refs={baijiahaoAdditionalCoverRefs} onChange={setBaijiahaoAdditionalCoverRefs} unauthorized={actions.unauthorized}
        coverGroup="additionalBaijiahao" allowedFile={file => isBaijiahaoMediaFile(file.mime, file.size)}
        excludedRefs={[selectedCover, ...baijiahaoImages].filter((ref): ref is string => Boolean(ref))} />
    </fieldset> : null}
    {dayu ? <fieldset className="publishing-choices resource-fields">
      <legend>大鱼号补充横版封面（选填）</legend>
      <p className="quiet">可增加两张，分别作为第 2、3 张 16:9 横版封面。若添加，需同时选择两张并按展示顺序使用；封面原图先上传到原 UEditor 的个人素材库。</p>
      <PublicationImagePicker refs={dayuAdditionalHorizontalRefs} onChange={setDayuAdditionalHorizontalRefs} unauthorized={actions.unauthorized}
        coverGroup="additionalHorizontal" allowedFile={file => isDayuCoverFile(file.mime, file.size)}
        excludedRefs={[dayuCover, ...dayuImages, ...(dayuVerticalCoverRef ? [dayuVerticalCoverRef] : [])].filter((ref): ref is string => Boolean(ref))} />
    </fieldset> : null}
    {dayu ? <fieldset className="publishing-choices resource-fields">
      <legend>大鱼号竖版封面（选填）</legend>
      <p className="quiet">竖版封面按 3:4 比例准备，单图不超过 5 MiB。请在原编辑器上传到个人素材库后，选择对应的竖版封面槽。</p>
      <PublicationImagePicker refs={dayuVerticalCoverRef ? [dayuVerticalCoverRef] : []}
        onChange={refs => setDayuVerticalCoverRef(refs[0])} unauthorized={actions.unauthorized}
        cover coverSlot="vertical" allowedFile={file => isDayuCoverFile(file.mime, file.size)}
        excludedRefs={[dayuCover, ...dayuImages, ...dayuAdditionalHorizontalRefs].filter((ref): ref is string => Boolean(ref))} />
    </fieldset> : null}
    {dayu ? <fieldset className="publishing-choices resource-fields">
      <legend>大鱼号正文配图（选填）</legend>
      <p className="quiet">最多 {DAYU_MAX_BODY_IMAGES} 张 JPEG 或静态 PNG，每张最多 5 MiB。正文配图不能与任何横版或竖版封面使用同一素材；全部封面和正文配图合计最多 32 MiB。准备发布时按这里的顺序插入正文。</p>
      <PublicationImagePicker refs={dayuImages} onChange={setDayuImages} unauthorized={actions.unauthorized} bodyPlatform="dayu"
        allowedFile={file => isDayuCoverFile(file.mime, file.size)} excludedRefs={dayuAllCoverRefs} />
    </fieldset> : null}
    {bilibili ? <fieldset className="publishing-choices resource-fields">
      <legend>B 站专栏正文配图（选填）</legend>
      <p className="quiet">最多 {BILIBILI_MAX_BODY_IMAGES} 张 JPEG 或静态 PNG，每张最多 8 MiB；正文配图与可选封面合计最多 32 MiB。发布准备时按此顺序下载并插入，可放在各段正文之间。</p>
      <PublicationImagePicker refs={bilibiliImages} onChange={setBilibiliImages} unauthorized={actions.unauthorized} bodyPlatform="bilibili"
        allowedFile={file => isBilibiliBodyImageFile(file.mime, file.size)} excludedRefs={articleCover ? [articleCover] : undefined} />
    </fieldset> : null}
    {baijiahao ? <fieldset className="publishing-choices resource-fields">
      <legend>百家号正文配图（选填）</legend>
      <p className="quiet">最多 {BAIJIAHAO_MAX_BODY_IMAGES} 张 JPEG 或静态 PNG，单张不超过 8 MiB；正文图不能与任一封面使用同一素材，全部封面和正文配图合计不超过 32 MiB。创建准备任务后，按这里的顺序上传并插入正文。</p>
      <PublicationImagePicker refs={baijiahaoImages} onChange={setBaijiahaoImages} unauthorized={actions.unauthorized} bodyPlatform="baijiahao"
        allowedFile={file => isBaijiahaoMediaFile(file.mime, file.size)} excludedRefs={[selectedCover, ...baijiahaoAdditionalCoverRefs].filter((ref): ref is string => Boolean(ref))}
        addingDisabled={imageRequirement === 'absent'} />
    </fieldset> : null}
    <details className="publishing-options"><summary>{showAssetFields || showImageRequirement ? '配图和字数' : '字数设置'}</summary>
      <div className="resource-fields">
        {weibo ? <>
          <PublicationImagePicker refs={imageRefs} onChange={setImages} unauthorized={actions.unauthorized} />
          {coverRef ? <div className="actions"><p className="quiet">当前草稿保有旧封面，发布前须移除。</p>
            <button type="button" className="btn" onClick={() => setCover(undefined)}>移除原封面</button></div> : null}
        </> : singleCover ? !dayu && !bilibili && !baijiahao && before?.imageRefs?.length ? <>
          <p className="quiet">发布前需移除旧稿中的正文配图。</p>
          <label className="field"><span>正文配图素材编号</span><textarea name="images" value={otherImages}
            onChange={event => setOtherImages(event.target.value)} /></label>
        </> : null : showAssetFields ? <>
          {!supportsAttachments ? <p className="quiet">旧稿中的封面及独立配图需在发布前移除。</p> : null}
          <label className="field"><span>封面素材编号</span><input name="cover" value={otherCover} onChange={event => setOtherCover(event.target.value)} maxLength={160} /></label>
          <label className="field"><span>配图素材编号</span><textarea name="images" value={otherImages}
            onChange={event => setOtherImages(event.target.value)} placeholder="每行一个素材编号" /></label>
        </> : null}
        {showImageRequirement ? <label className="field"><span id="draft-image-label">{baijiahao ? '百家号配图要求' : '配图要求'}</span>
          <select name="requirement" aria-labelledby="draft-image-label" value={bodyImagesOnly ? bodyImageSelection.requirement : imageRequirement}
            onChange={event => bodyImagesOnly ? updateBodyImageSelection({ requirement: event.target.value }) : setImageRequirement(event.target.value)}>
            <option value="">按平台要求</option>
            <option value="required">{baijiahao ? '需要图片（必选封面已满足）' : bodyImagesOnly ? '需要工作区图片' : '需要图片'}</option>
            <option value="absent">{baijiahao ? '正文不添加配图（封面仍必选）' : '无需图片'}</option>
          </select>
          {baijiahao ? <small className="field-note">百家号封面始终必选；“正文不添加配图”只限制正文图。</small> : null}
        </label> : null}
        <div className="resource-form-row">
          <label className="field"><span>最低字数</span><input name="minimum" type="number" min={1} max={50_000} defaultValue={before?.wordMin} /></label>
          <label className="field"><span>最高字数</span><input name="maximum" type="number" min={1} max={50_000} defaultValue={before?.wordMax} /></label>
        </div>
      </div>
    </details>
  </Editor>;
}

function PlanEditor({ plan, drafts, accounts, ...actions }: EditorActions & { plan?: Plan; accounts: Account[]; drafts: Draft[] }) {
  const [accountId, setAccountId] = useState(plan?.accountId ?? '');
  const [draftIds, setDraftIds] = useState(plan?.draftIds ?? []);
  const accountList = accounts.filter(item => !item.archived);
  const eligible = drafts.filter(draft => draft.accountId === accountId);
  const draftTitles = new Map(eligible.map(draft => [draft.id, draft.content.title || '无标题稿件']));
  function move(index: number, delta: -1 | 1) {
    setDraftIds(previous => {
      const next = [...previous];
      const destination = index + delta;
      if (destination < 0 || destination >= next.length) return previous;
      [next[index], next[destination]] = [next[destination], next[index]];
      return next;
    });
  }
  return <Editor {...actions} title={plan ? '编辑稿件计划' : '新建稿件计划'} action="保存计划" submit={async (form, requestId) => {
    const label = field(form, 'label');
    if (!label || !draftIds.length || !accountId) inputError('请填写计划名称、选择账号和至少一份稿件。');
    if (draftIds.length > 100) inputError('每份计划最多包含 100 篇稿件。');
    if (plan) return request(endpoint('plans', plan.id), { method: 'PATCH', body: { label, draftIds, expectedRevision: plan.revision, status: field(form, 'status') } });
    const data = { accountId, label, draftIds };
    return request(endpoint('plans'), { body: { ...data, idempotencyKey: requestId(data) } });
  }}>
    <label className="field"><span>计划名称</span><input name="label" defaultValue={plan?.label} maxLength={200} required data-initial-focus /></label>
    {!plan ? <label className="field"><span id="plan-account-label">发布账号</span>
      <select aria-labelledby="plan-account-label" value={accountId} onChange={event => { setAccountId(event.target.value); setDraftIds([]); }} required>
        <option value="" disabled>选择发布账号</option>{accountList.filter(item => item.platformId !== 'x').map(item => <option key={item.id} value={item.id}>{item.displayName}</option>)}
      </select></label> : <label className="field"><span id="plan-status-label">计划状态</span><select name="status" aria-labelledby="plan-status-label" defaultValue={plan.status}>
      <option value="draft">草稿</option><option value="paused">暂停</option><option value="archived">归档</option>
    </select></label>}
    <fieldset className="publishing-choices" key={accountId}>
      <legend>计划稿件</legend>
      {eligible.length ? eligible.map(draft => <label key={draft.id} className="collection-checkbox">
        <input type="checkbox" checked={draftIds.includes(draft.id)} onChange={event => {
          const checked = event.target.checked;
          setDraftIds(previous => checked ? [...previous, draft.id] : previous.filter(id => id !== draft.id));
        }} />{draft.content.title || '无标题草稿'}
      </label>) : <p className="quiet">该账号近期没有可添加的稿件。</p>}
    </fieldset>
    {draftIds.length ? <fieldset className="publishing-choices"><legend>执行顺序</legend>
      <ol className="publication-plan-order">{draftIds.map((id, index) => <li key={id}>
        <div className="publication-plan-order-row"><span>{draftTitles.get(id) ?? '原计划稿件（不在近期列表）'}</span>
          <div className="actions"><button className="btn text" type="button" disabled={index === 0} aria-label={`上移第 ${index + 1} 篇稿件`} onClick={() => move(index, -1)}>上移</button>
            <button className="btn text" type="button" disabled={index === draftIds.length - 1} aria-label={`下移第 ${index + 1} 篇稿件`} onClick={() => move(index, 1)}>下移</button>
          </div>
        </div>
      </li>)}</ol>
    </fieldset> : null}
  </Editor>;
}

type ManagedPost = <Result = AttemptResponse>(path: string, body: object) => Promise<Result>;
type Completed = (message: string, task?: { id: string; label: string }) => void;
type ManagedEditor = { onClose: () => void; onDone: Completed; unauthorized: () => void; post: ManagedPost };

function readyPreparationId(preparation: Preparation | undefined, revision: number) {
  if (preparation?.status !== 'ready' || preparation.contentRevision !== revision) {
    throw new ApiError('请先完成本版稿件的发布准备。', 409, 'publication_preparation_unavailable');
  }
  return preparation.taskId;
}

function DraftIntent({ draft, account }: { draft: Draft; account: ManagedAccount }) {
  return <>
    <dl className="publication-intent-facts">
      <div><dt>站点</dt><dd>{managedLabels[account.platformId]}</dd></div>
      <div><dt>作者</dt><dd>{account.displayName}<small>平台账号 {account.platformAccountId}</small></dd></div>
      <div><dt>{account.platformId === 'weibo' ? '工作区稿件标题' : '稿件'}</dt><dd>{draft.content.title || '无标题稿件'}</dd></div>
      <div><dt>当前稿件版本</dt><dd>第 {draft.revision} 版 · {bodyLength(draft.content)} 字符（不含空白）</dd></div>
    </dl>
    {account.platformId === 'dayu' || account.platformId === 'bilibili' || account.platformId === 'baijiahao' || account.platformId === 'medium' ?
      <PublicationAssets platformId={account.platformId} coverRef={draft.content.coverRef} dayuCover={draft.content.dayuCover}
        baijiahaoAdditionalCoverRefs={draft.content.baijiahaoAdditionalCoverRefs} imageRefs={draft.content.imageRefs} /> :
      usesCoverPicker(account.platformId) && draft.content.coverRef ?
        <PublicationImages refs={[draft.content.coverRef]} cover /> : null}
    {account.platformId === 'bilibili' && !draft.content.coverRef ? <p className="quiet">本版未选封面。请保持「自定义封面」关闭。</p> : null}
  </>;
}

function PrepareEditor({ draft, account, onDone, post, ...actions }: ManagedEditor & { draft: Draft; account: AssistedAccount }) {
  const label = managedLabels[account.platformId];
  const enterManually = manualPublicationEntry(account.platformId, draft.content);
  return <Editor {...actions} title={`创建${label}准备任务`} action="创建准备任务"
    text={`任务会在绑定的云浏览器空间打开${label}编辑器${enterManually ? '。' : '并填入这一版稿件。'}${preparationGuide(account.platformId, draft.content)}`}
    submit={() => post<PreparationResponse>(endpoint('drafts', draft.id) + '/preparations', { expectedRevision: draft.revision })}
    onDone={({ preparation, created }) => onDone(created ? `已登记${label}准备任务。` : '已找到原准备任务。', {
      id: preparation.taskId, label: '查看准备任务',
    })}>
    <DraftIntent draft={draft} account={account} />
    {enterManually ? <PublicationBodyPreview body={draft.content.body} /> : null}
  </Editor>;
}

function PublicationBodyPreview({ body }: { body: string }) {
  return <details className="publishing-options"><summary>查看本版正文</summary>
    <p className="text-block publishing-body publication-intent-body">{body}</p>
  </details>;
}

function PublishEditor({ draft, account, preparation, onDone, post, ...actions }: ManagedEditor & {
  draft: Draft; account: ManagedAccount; preparation?: Preparation;
}) {
  const label = managedLabels[account.platformId];
  const toutiao = account.platformId === 'toutiao';
  const juejin = account.platformId === 'juejin';
  const weibo = account.platformId === 'weibo';
  const x = account.platformId === 'x';
  const cnblogs = account.platformId === 'cnblogs';
  const medium = account.platformId === 'medium';
  const baijiahao = account.platformId === 'baijiahao';
  const dayu = account.platformId === 'dayu';
  const bilibili = account.platformId === 'bilibili';
  const [settingsAuthorized, setSettingsAuthorized] = useState(false);
  const maxTags = juejin ? 3 : 5;
  return <Editor {...actions} title={`确认发布到 ${label}`} action="确认并提交发布任务" danger
    text={`任务将使用下列账号向 ${label} 提交这版稿件。提交到站点后无法在工作台撤回。`}
    submit={async form => {
      if (form.get('publish-authorized') !== 'on') inputError('请确认授权发布此稿件版本。');
      const path = endpoint('drafts', draft.id) + '/submit';
      const input = { expectedRevision: draft.revision, publishAuthorized: true };
      if (weibo || x || cnblogs) return post(path, input);
      if (toutiao || baijiahao || bilibili) return post(path, { ...input, preparationTaskId: readyPreparationId(preparation, draft.revision) });
      if (dayu) {
        const informationSource = DAYU_INFORMATION_SOURCES.find(source => source === field(form, 'informationSource'));
        if (!informationSource) inputError('请选择与大鱼号原预览一致的信息来源。');
        return post(path, { ...input, preparationTaskId: readyPreparationId(preparation, draft.revision), informationSource });
      }
      if (medium) {
        const tags = String(form.get('medium-topics') ?? '').split(/\r?\n/).map(item => item.trim()).filter(Boolean);
        if (!sameMediumTopics(tags, tags)) {
          inputError('请填写最多 5 个互不重复的 Medium 主题，每个最多 32 字符。');
        }
        const mediumPublication = String(form.get('medium-publication') ?? '').trim();
        if (mediumPublication.length > 120 || /[\u0000-\u001f\u007f]/.test(mediumPublication)) {
          inputError('请填写原设置中的出版物名称，最多 120 个字符。');
        }
        return post(path, { ...input, preparationTaskId: readyPreparationId(preparation, draft.revision), tags,
          ...(mediumPublication ? { mediumPublication } : {}),
          ...(form.get('medium-paywall') === 'on' ? { mediumPaywall: true } : {}) });
      }
      const tags = String(form.get('tags') ?? '').split(/\r?\n/).map(item => item.trim()).filter(Boolean);
      if ((!juejin && tags.length < 1) || tags.length > maxTags || tags.some(tag => tag.length > 32)) {
        inputError(juejin ? '请填写最多 3 个标签，每个标签最多 32 字符。' : '请填写 1–5 个标签，每个标签最多 32 字符。');
      }
      if (new Set(tags).size !== tags.length) inputError('请删除重复标签。');
      if (tags.some(tag => /[\u0000-\u001f\u007f]/.test(tag))) inputError('请清理标签中的不可见控制字符。');
      if (juejin) {
        const category = JUEJIN_PUBLISHING_CATEGORIES.find(item => item === field(form, 'category'));
        if (!category) inputError('请选择在掘金面板选中的分类。');
        return post(path, { ...input, preparationTaskId: readyPreparationId(preparation, draft.revision), category, tags });
      }
      return post(path, { ...input, tags });
    }}
    onDone={({ submission, created }) => onDone(created ? '已登记发布任务。可在提交记录查看平台回执。' : '已找到原发布任务。', { id: submission.taskId, label: '查看发布任务' })}>
    <DraftIntent draft={draft} account={account} />
    <PublicationBodyPreview body={draft.content.body} />
    {weibo ? <><p className="quiet">本次发送普通微博，包含本版纯文本正文和 {draft.content.imageRefs?.length ?? 0} 张配图。稿件标题仅供工作区管理使用。</p>
      <PublicationImages refs={draft.content.imageRefs} /></> :
      x ? <p className="quiet">本次发送纯文本 X 短帖，最多 280 个字符。稿件标题仅供工作区管理使用，受控流程不附加图片。</p> :
      cnblogs ? <><p className="quiet">请先将博客园后台的默认编辑器设为 Markdown。任务会用本版标题和正文新建一篇随笔{draft.content.imageRefs?.length ?
        `，上传 ${draft.content.imageRefs.length} 张工作区图片并按下列顺序将链接追加到正文末尾` : ''}。</p>
        <PublicationImages refs={draft.content.imageRefs} /></> :
      baijiahao ? hasManualBaijiahaoAssets(draft.content) ?
        <p className="quiet">请在原编辑页{baijiahaoCoverSetInstruction(draft.content)}，并按顺序插入正文配图；核对 4:3 预览。不要点击发布，保留编辑页并交还浏览器。</p> :
        <p className="quiet">封面预览为本版选定的原图。请确认已在原图文编辑页核对标题、正文和封面裁剪预览，并交还浏览器。</p> :
      bilibili ? <p className="quiet">请在原专栏编辑页核对本版标题、正文、封面与正文配图顺序。按上方原图下载并插入正文配图，位置可在各段正文之间调整。设置为立即公开发布，保留原页并交还浏览器。</p> :
      dayu ? <>
        <p className="quiet">请在原「文章预览」中核对标题、正文、正文配图顺序、本版的一张或三张横版封面和可选 3:4 竖版封面，以及默认作者。保留预览并交还浏览器后，选择同一信息来源。</p>
        <div className="field"><label htmlFor="publication-dayu-source">大鱼号信息来源</label>
          <select id="publication-dayu-source" name="informationSource" required defaultValue="" data-initial-focus
            onChange={() => setSettingsAuthorized(false)}>
            <option value="" disabled>选择原预览使用的信息来源</option>
            {DAYU_INFORMATION_SOURCES.map(source => <option key={source} value={source}>{source}</option>)}
          </select>
        </div>
      </> :
      medium ? <>
        <p className="quiet">{draft.content.imageRefs?.length ? '请核对原草稿已按本版顺序逐张插入上列正文原图。' : ''}
          请在原设置侧栏选择本版的发布目标（个人主页或出版物），按需开启付费墙，确认主题后交还浏览器。</p>
        <div className="field"><label htmlFor="publication-medium-target">Medium 发布目标</label>
          <input id="publication-medium-target" name="medium-publication" maxLength={120} placeholder="留空发布到个人主页"
            aria-describedby="publication-medium-target-hint" onChange={() => setSettingsAuthorized(false)} />
          <small className="field-note" id="publication-medium-target-hint">发布到出版物时，填写原设置侧栏显示的出版物名称，与页面完全一致。</small></div>
        <label className="collection-checkbox"><input type="checkbox" name="medium-paywall" onChange={() => setSettingsAuthorized(false)} />
          原设置已开启付费墙（会员专享或计量付费）</label>
        <div className="field"><label htmlFor="publication-medium-topics">Medium 主题</label>
          <textarea id="publication-medium-topics" name="medium-topics" data-initial-focus aria-describedby="publication-medium-topics-hint"
            onChange={() => setSettingsAuthorized(false)} />
          <small className="field-note" id="publication-medium-topics-hint">按原设置中显示的主题填写，每行一个。最多 5 个，每个最多 32 字符。原设置没有主题时留空。</small></div>
      </> :
      toutiao ? <p className="quiet">先在原准备任务中人工打开「确认发布」弹层，核对后保留弹层并交还浏览器。</p> : <>
      {juejin ? <>
        <p className="quiet">请按原掘金设置面板填写分类与标签。工作台将核对选择，确认后才会执行「确定并发布」。</p>
        <div className="field"><label htmlFor="publication-category">掘金分类</label><select id="publication-category" name="category" required defaultValue="" data-initial-focus>
          <option value="" disabled>选择设置面板中的分类</option>
          {JUEJIN_PUBLISHING_CATEGORIES.map(category => <option key={category} value={category}>{category}</option>)}
        </select></div>
      </> : null}
      <div className="field"><label htmlFor="publication-tags">{juejin ? '掘金标签' : 'CSDN 标签'}</label><textarea id="publication-tags" name="tags" required={!juejin}
        aria-describedby="publication-tags-hint" data-initial-focus={juejin ? undefined : true} />
        <small className="field-note" id="publication-tags-hint">{juejin ?
          '填写与面板一致的标签，每行一个，每个最多 32 字符，最多 3 个。若面板未选择标签，此处留空。' :
          '填写 1–5 个不同的标签，每行一个，每个最多 32 字符。'}</small></div>
    </>}
    <label className="collection-checkbox publication-authorize"><input type="checkbox" name="publish-authorized" required
      checked={medium || dayu ? settingsAuthorized : undefined} onChange={medium || dayu ? event => setSettingsAuthorized(event.target.checked) : undefined} />
      {toutiao ? '我已打开确认弹层并交还浏览器，授权工作台以此账号提交这一版稿件。' : baijiahao ? hasManualBaijiahaoAssets(draft.content) ?
        `我已${baijiahaoCoverSetInstruction(draft.content)}并按冻结顺序插入百家号正文配图，保留原编辑页并交还浏览器。我授权工作台以此账号提交这一版稿件。` :
        '我已核对原图文和单图封面并交还浏览器。我授权以此百家号账号发布这一版稿件。' : bilibili ?
          '我已核对本版原稿、封面及正文配图顺序和位置，并交还浏览器。我授权以此 B 站账号立即公开发布这一版专栏。' : dayu ?
          '我已核对本版正文与配图顺序、一张或三张横版封面、可选 3:4 竖版封面、默认作者和信息来源，保留原预览并交还浏览器。我授权工作台以此大鱼号账号确认发表。' : juejin ?
        '我已核对掘金分类与标签、保留设置面板并交还浏览器。我授权以此账号提交这一版稿件。' : x ?
          '我授权以此 X 账号发送上述纯文本短帖。' : weibo ?
          '我授权以此账号发送上述版本的微博正文和配图。' : cnblogs ? '我已核对本版原文和配图顺序，授权以此博客园账号发布一次。' : medium ?
            `我已核对原稿${draft.content.imageRefs?.length ? '、正文配图顺序' : ''}、Medium 发布目标、付费设置和主题，保留设置侧栏并交还浏览器。我授权以此账号立即公开发布这一版稿件。` :
            '我授权以此账号向 CSDN 提交上述稿件版本。'}
    </label>
  </Editor>;
}

function VerifyEditor({ attempt, target, onDone, post, ...actions }: ManagedEditor & { attempt: Attempt; target: VerificationTarget }) {
  const label = managedLabels[target.platform];
  const evidence = target.platform === 'weibo' ? '提交前保存的原作者微博主页记录' :
    target.platform === 'x' ? '提交前保存的原账号时间线记录' :
    target.platform === 'cnblogs' ? '提交前保存的原账号随笔列表' : '原提交前保存的作品列表';
  const usesBaseline = !target.articleId || target.platform === 'toutiao' || target.platform === 'cnblogs' || target.platform === 'x';
  return <Editor {...actions} title={`核验 ${label} 原提交`} action="创建只读核验任务"
    text={target.platform === 'x' ? '任务会按原账号时间线查找提交后的新作品，并只读核对正文。' :
      target.platform === 'medium' ? '任务会按原文章编号查询原作者的 Published 列表和发布回执。' :
      target.platform === 'bilibili' ? '任务会在原账号的图文管理中按原专栏编号只读核验发布状态。' :
      needsSingleCover(target.platform) ? `任务会按原作品编号对照提交前保存的${label}作品列表，只读核验发布状态。` :
        usesBaseline ? `任务会对照${evidence}，仅查询发布结果。` : `任务只查询原作品在 ${label} 的状态。`}
    submit={() => post(submissionPath(attempt.id) + '/verify', {})}
    onDone={({ submission, created }) => {
      const id = verificationId(submission);
      onDone(created ? '已登记只读核验任务。' : '已找到原只读核验任务。', id ? { id, label: '查看核验任务' } : undefined);
    }}>
    <dl className="publication-intent-facts">
      <div><dt>{target.articleId ? '平台作品编号' : '核验依据'}</dt><dd>{target.articleId ?? evidence}</dd></div>
      <div><dt>原稿件版本</dt><dd>第 {attempt.contentRevision} 版</dd></div>
    </dl>
  </Editor>;
}

function ReviewEditor({ attempt, platform, onDone, ...actions }: Omit<ManagedEditor, 'post'> & { attempt: Attempt; platform: ManualReviewPlatform }) {
  return <Editor {...actions} title={`人工核对${managedLabels[platform]}原提交`} action="保存核对记录"
    text="原任务结束且原云浏览器释放后可保存。记录保留原提交的未知状态和防重复提交限制，并解除本次提交对同账号其他稿件的限制。"
    submit={async form => {
      const note = field(form, 'note');
      if (!note || note.length > 500) inputError('请填写 1–500 字的核对说明。');
      if (form.get('confirmed') !== 'on') inputError('请确认已核对原提交。');
      return request<{ submission: Attempt }>(submissionPath(attempt.id) + '/review', { body: { confirmed: true, note } });
    }}
    onDone={() => onDone('已保存人工核对记录，原提交结果仍待核验。')}>
    <p className="quiet">原稿件第 {attempt.contentRevision} 版 · <a href={taskHref(attempt.taskId)}>查看原执行任务</a></p>
    <div className="field"><label htmlFor="publication-review-note">核对说明</label>
      <textarea id="publication-review-note" name="note" maxLength={500} required data-initial-focus aria-describedby="publication-review-hint" />
      <small id="publication-review-hint" className="field-note">填写 1–500 字，记录你核对的页面、看到的结果及仍待确认的内容。</small>
    </div>
    <label className="collection-checkbox publication-authorize"><input type="checkbox" name="confirmed" required />
      我确认已核对原提交，结果仍未知，同意保存本次记录。
    </label>
  </Editor>;
}

const preparationBadges = {
  opening: { label: '正在准备编辑器', tone: 'active' }, ready: { label: '等待人工确认', tone: 'warn' },
  closed: { label: '准备任务已结束', tone: 'neutral' }, submitted: { label: '已交给发布任务', tone: 'ok' },
} as const;

function DraftDetails({ draft, account, generation, available, unauthorized, batch, onPrepare, onPublish, onVerify, onReview }: {
  draft: Draft; account?: Account; generation: number; available: boolean; unauthorized: () => void;
  batch?: { run?: DraftRunContext };
  onPrepare: (draft: Draft, account: AssistedAccount) => void;
  onPublish: (draft: Draft, account: ManagedAccount, preparation?: Preparation) => void;
  onVerify: (attempt: Attempt, target: VerificationTarget) => void;
  onReview: (attempt: Attempt, platform: ManualReviewPlatform) => void;
}) {
  const path = endpoint('drafts', draft.id);
  const platformAccount = managedAccount(account) ? account : undefined;
  const originalAccount = assistedAccount(platformAccount) ? platformAccount : undefined;
  const weibo = platformAccount?.platformId === 'weibo';
  const cnblogs = platformAccount?.platformId === 'cnblogs';
  const medium = platformAccount?.platformId === 'medium';
  const dayu = platformAccount?.platformId === 'dayu';
  const bilibili = platformAccount?.platformId === 'bilibili';
  const baijiahao = platformAccount?.platformId === 'baijiahao';
  const singleCover = needsSingleCover(platformAccount?.platformId);
  const enterManually = originalAccount && manualPublicationEntry(originalAccount.platformId, draft.content);
  const baijiahaoManualAssets = baijiahao && hasManualBaijiahaoAssets(draft.content);
  const preparationLabel = originalAccount ? managedLabels[originalAccount.platformId] : undefined;
  const attempts = useRead<{ submissions: Attempt[] }>(path + '/submissions', generation, unauthorized);
  const receipts = useRead<{ receipts: Receipt[] }>(path + '/receipts', generation, unauthorized);
  const preparations = useRead<{ preparations: Preparation[] }>(originalAccount ? path + '/preparations' : null, generation, unauthorized);
  const preparationList = preparations?.value?.preparations ?? [];
  const activePreparations = preparationList.filter(item => item.status === 'opening' || item.status === 'ready');
  const currentPreparation = activePreparations.find(item => item.contentRevision === draft.revision);
  const olderPreparation = activePreparations.find(item => item.contentRevision < draft.revision);
  const preparationAvailable = available && preparations?.generation === generation && !preparations.error;
  const attemptAvailable = available && attempts?.generation === generation && !attempts.error;
  const block = platformAccount ? managedBlock(draft, platformAccount) : '';
  const currentBatchItem = batch?.run?.items.find(item => item.draftId === draft.id);
  const awaitingBatch = Boolean(batch && !batch.run);
  const batchPaused = batch?.run?.status === 'paused';
  const batchScheduled = batch?.run?.status === 'scheduled';
  const inBatch = batch?.run?.status === 'running' || batchPaused || batchScheduled || batch?.run?.status === 'stopping';
  const batchCurrent = batch?.run?.status === 'running' && currentBatchItem?.status === 'active' && currentPreparation &&
    currentBatchItem.taskId === currentPreparation.taskId && currentBatchItem.draftRevision === draft.revision;
  const standalone = !inBatch && !awaitingBatch;
  return <section className="panel">
    <PanelHeading title={draft.content.title || '无标题草稿'}><Tag badge={badge(draft.state)} /></PanelHeading>
    <div className="panel-body">
      <p className="quiet">稿件版本 {draft.revision} · 更新于 {timeText(draft.updatedAt)}</p>
      <p className="text-block publishing-body">{draft.content.body}</p>
      {weibo || cnblogs ? <PublicationImages refs={draft.content.imageRefs} /> : null}
      {dayu || bilibili || baijiahao || medium ? <PublicationAssets platformId={dayu ? 'dayu' : bilibili ? 'bilibili' : medium ? 'medium' : 'baijiahao'} coverRef={draft.content.coverRef}
        dayuCover={draft.content.dayuCover} baijiahaoAdditionalCoverRefs={draft.content.baijiahaoAdditionalCoverRefs} imageRefs={draft.content.imageRefs} /> :
        usesCoverPicker(platformAccount?.platformId) && draft.content.coverRef ?
          <PublicationImages refs={[draft.content.coverRef]} cover downloadCover={bilibili} /> : null}
      {platformAccount ? <div className="detail-block"><h3>受控发布</h3>
        {block ? <p className="quiet">{block}</p> : null}
        {!block && batchPaused ? <p className="quiet">{originalAccount ? '本批次已暂停，继续批次后可授权当前稿件。' : '本批次已暂停，继续批次后将按原授权处理。'}</p> : null}
        {!block && batchScheduled ? <p className="quiet">本稿已列入待启动批次，可返回执行批次查看安排。</p> : null}
        {!block && awaitingBatch ? <p className="quiet">正在核对执行批次，请刷新或返回批次查看状态。</p> : null}
        {!block && inBatch && !batchPaused && !batchScheduled && !batchCurrent ? <p className="quiet">请在执行批次中查看本稿的处理顺序与状态。</p> : null}
        {!block && !originalAccount && standalone ? <button className="btn primary publication-start" type="button" disabled={!available}
          onClick={() => onPublish(draft, platformAccount)}>发布到 {managedLabels[platformAccount.platformId]}</button> : null}
        {originalAccount ? <>
          {!block ? <ol className="publishing-step-list publication-preparation-guide">
            <li>{enterManually ? `创建准备任务，等绑定的浏览器打开编辑器。核对时可对照这里的标题、正文和封面原图${(dayu || bilibili || baijiahaoManualAssets) && draft.content.imageRefs?.length ? '，并下载按顺序列出的正文配图' : ''}。${dayu ? '大鱼号封面按横版 1–3 张、可选 3:4 竖版显示。' : baijiahaoManualAssets ? `百家号${baijiahaoCoverSetInstruction(draft.content)}。` : ''}` :
              '创建准备任务，等绑定的浏览器打开编辑器并填入本版稿件。'}</li>
            <li>{preparationGuide(originalAccount.platformId, draft.content)}</li>
            <li>回到这份草稿，确认授权提交当前版本。</li>
          </ol> : null}
          {preparations?.error ? <p className="alert failure" role="alert">{preparations.error}</p> : null}
          {!block && !preparations ? <p className="quiet">正在读取准备任务…</p> : null}
          {!block && olderPreparation && !currentPreparation ? <p className="alert">第 {olderPreparation.contentRevision} 版的准备任务仍使用同一浏览器空间。
            请<a href={taskHref(olderPreparation.taskId)}>打开并停止原准备任务</a>，释放后刷新记录再准备当前版本。</p> : null}
          {!block && standalone && !currentPreparation && preparations?.value ? <button className="btn primary publication-start" type="button" disabled={!preparationAvailable || Boolean(olderPreparation)}
            onClick={() => onPrepare(draft, originalAccount)}>准备{medium || bilibili ? ` ${preparationLabel} ` : preparationLabel}发布</button> : null}
          {preparationList.length ? <ul aria-label={`${preparationLabel}准备记录`} className="publishing-receipts publication-preparation-list">{preparationList.map(item => <li key={item.taskId}>
            <Tag badge={preparationBadges[item.status]} /> 第 {item.contentRevision} 版 · {timeText(item.createdAt)}
            <div className="publication-attempt-actions"><a href={taskHref(item.taskId)}>{item.status === 'submitted' ? '查看发布任务' : '查看准备任务'}</a>
              {!block && item === currentPreparation && item.status === 'ready' && (standalone || batchCurrent) ? <button className="btn primary" type="button" disabled={!preparationAvailable}
                onClick={() => onPublish(draft, originalAccount, item)}>发布到{medium || bilibili ? ` ${preparationLabel}` : preparationLabel}</button> : null}
            </div>
          </li>)}</ul> : null}
        </> : null}
      </div> : null}
      <div className="detail-block"><h3>授权与提交记录</h3>
        {attempts?.error ? <p className="alert failure" role="alert">{attempts.error}</p> : null}
        {attempts?.value?.submissions.length ? <ul className="publishing-receipts">{attempts.value.submissions.map(item => {
          const canVerify = platformAccount && (item.state === 'unknown' || item.state === 'submitted');
          const target = canVerify ? verificationTarget(platformAccount, item) : undefined;
          const reviewPlatform = platformAccount?.platformId;
          const reviewSupported = reviewPlatform === 'juejin' ||
            (reviewPlatform === 'csdn' || reviewPlatform === 'medium' || reviewPlatform === 'baijiahao' || reviewPlatform === 'dayu' || reviewPlatform === 'bilibili') &&
              item.manualReviewSupported === true;
          const canReview = reviewSupported &&
            item.state === 'unknown' && !item.manualReview && !item.receipt?.simulated;
          const taskId = verificationId(item);
          return <li key={item.id}>
            <Tag badge={badge(item.state)} /> 版本 {item.contentRevision} · {timeText(item.authorizedAt)}
            <div className="publication-attempt-actions"><a href={taskHref(item.taskId)}>原执行任务</a>
              {taskId ? <a href={taskHref(taskId)}>查看核验任务</a> : null}
              {target ? <button className="btn" type="button" disabled={!attemptAvailable} onClick={() => onVerify(item, target)}>核验原提交</button> : null}
              {canReview ? <button className="btn" type="button" disabled={!attemptAvailable} onClick={() => onReview(item, reviewPlatform)}>人工核对</button> : null}
            </div>
            {target?.articleId ? <p className="quiet">{singleCover ? '原作品编号' : '作品编号'} {target.articleId}</p> : target?.platform === 'weibo' ?
              <p className="quiet">可对照提交前保存的原作者微博主页记录，只读核验结果。</p> :
              target?.platform === 'cnblogs' ? <p className="quiet">可对照提交前保存的原账号随笔列表，只读核验结果。</p> :
                target?.platform === 'toutiao' ? <p className="quiet">可用提交前保存的作品列表核验结果。</p> :
              canVerify ? <p className="quiet">{platformAccount.platformId === 'juejin' ? '未确认原作品编号，请核对原提交页面。' :
                `${weibo ? '原微博编号和可用核验记录待确认。' : medium ? '原文编号和提交前的作品列表待确认。' :
                  singleCover ? '原作品编号和提交前的作品列表待确认。' : bilibili ? '原专栏编号待确认。' :
                    cnblogs || platformAccount.platformId === 'toutiao' ? '原提交前的作品列表待确认。' :
                  '作品编号待确认。'}可查看原执行任务，或刷新以获取最新回执。`}</p> : null}
            {item.manualReview ? <><p className="quiet">已人工核对 · {timeText(item.manualReview.reviewedAt)}</p>
              <p className="text-block">{item.manualReview.note}</p></> : null}
          </li>;
        })}</ul> : attempts?.error ? null : <p className="quiet">{attempts ? '没有提交记录。' : '正在读取提交记录…'}</p>}
      </div>
      <div className="detail-block"><h3>平台回执</h3>
        {receipts?.error ? <p className="alert failure" role="alert">{receipts.error}</p> : null}
        {receipts?.value?.receipts.length ? <ul className="publishing-receipts">{receipts.value.receipts.map((item, index) => {
          const href = account ? receiptLink(item, account) : undefined;
          const articleId = item.receipt?.platformArticleId || item.platformArticleId;
          const showCoverArticleId = (singleCover || bilibili) && platformAccount && !item.receipt?.simulated && articleId &&
            articleIdPatterns[platformAccount.platformId].test(articleId) &&
            ['submitted', 'published', 'rejected'].includes(item.status);
          return <li key={item.id || index}><Tag badge={item.receipt?.simulated ? { label: '模拟回执', tone: 'neutral' } : badge(item.status)} /> {item.observedAt ? timeText(item.observedAt) : ''}
            {showCoverArticleId ? <> · 作品编号 {articleId}</> : null}
            {href ? <> · <a href={href} target="_blank" rel="noreferrer">{weibo ? '查看原微博' : cnblogs ? '查看原随笔' : medium ? '查看 Medium 原文' :
              bilibili ? '查看 B 站原文' : '查看平台作品'}</a></> : null}</li>;
        })}</ul> : <p className="quiet">{receipts ? '没有平台回执。' : '正在读取平台回执…'}</p>}
      </div>
    </div>
  </section>;
}

export function Publishing({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [view, setView] = useState<View>('drafts');
  const [generation, refresh] = useState(0);
  const [dialog, setDialog] = useState<Dialog>();
  const [selected, select] = useState<string>();
  const [planSelection, selectPlan] = useState<{ id: string; runId?: string; openedDraft?: string }>();
  const [writingSelection, selectWriting] = useState<{ id: string; draft?: string }>();
  const [notice, setNotice] = useState<{ message: string; task?: { id: string; label: string } }>();
  const managedKeys = useRef(new Map<string, string>());
  const accounts = useRead<{ accounts: Account[] }>(endpoint('accounts'), generation, onUnauthorized);
  const platforms = useRead<{ platforms: Platform[] }>(endpoint('platforms'), generation, onUnauthorized);
  const drafts = useRead<{ drafts: Draft[] }>(view === 'drafts' || view === 'plans' ? endpoint('drafts') : null, generation, onUnauthorized);
  const plans = useRead<{ plans: Plan[] }>(view === 'plans' ? endpoint('plans') : null, generation, onUnauthorized);
  const accountList = accounts?.value?.accounts ?? [], platformList = platforms?.value?.platforms ?? [], draftList = drafts?.value?.drafts ?? [];
  const listedDraft = draftList.find(item => item.id === selected);
  const selectedDraft = useRead<{ draft: Draft }>(view === 'drafts' && selected && !listedDraft ? endpoint('drafts', selected) : null, generation, onUnauthorized);
  const picked = listedDraft ?? selectedDraft?.value?.draft;
  const pickedAccount = accountList.find(account => account.id === picked?.accountId);
  const pickedPlan = plans?.value?.plans.find(plan => plan.id === planSelection?.id);
  const planAccount = accountList.find(account => account.id === pickedPlan?.accountId);
  const planAvailable = plans?.generation === generation && accounts?.generation === generation && !plans.error && !accounts.error;
  const batchRunId = view === 'drafts' && planSelection?.openedDraft === selected ? planSelection?.runId : undefined;
  const batchRun = useRead<{ run: DraftRunContext }>(batchRunId ? `/api/publishing/plan-runs/${encodeURIComponent(batchRunId)}` : null, generation, onUnauthorized);
  const pickedRead = listedDraft ? drafts : selectedDraft;
  const managedAvailable = pickedRead?.generation === generation && accounts?.generation === generation && !pickedRead.error && !accounts.error;
  const accountLabel = (id: string) => accountList.find(item => item.id === id)?.displayName || '发布账号';
  const platformLabel = (id: string) => platformList.find(item => item.id === id)?.label || id;
  const close = () => setDialog(undefined);
  const actions = { unauthorized: onUnauthorized, onClose: close };
  const done: Completed = (message, task) => { close(); setNotice({ message, task }); refresh(value => value + 1); };
  const result = view === 'drafts' ? drafts : view === 'plans' ? plans : view === 'platforms' ? platforms : accounts;
  const hasAccounts = accountList.some(account => !account.archived);
  const hasPlanAccounts = accountList.some(account => !account.archived && account.platformId !== 'x');
  const fromWriting = view === 'drafts' && writingSelection?.draft === selected && Boolean(writingSelection?.draft);
  function openDraft(id: string) { select(id); setView('drafts'); }
  async function post<Result = AttemptResponse>(path: string, input: object, method: 'POST' | 'PATCH' = 'POST', signal?: AbortSignal): Promise<Result> {
    const fingerprint = JSON.stringify([method, path, input]);
    const idempotencyKey = managedKeys.current.get(fingerprint) ?? key();
    managedKeys.current.set(fingerprint, idempotencyKey);
    const result = await request<Result>(path, { method, signal, body: { ...input, idempotencyKey } });
    managedKeys.current.delete(fingerprint);
    return result;
  }
  return <div className="detail">
    <nav className="cloud-navigation" aria-label="内容与发布功能">{navigation.map(item => <button type="button" key={item.id} aria-pressed={item.id === view}
      onClick={() => { setView(item.id); setNotice(undefined); }}>{item.label}</button>)}</nav>
    {view === 'backup' ? <Suspense fallback={<section className="panel"><Empty title="正在加载发文备份…" /></section>}>
      <PublishingBackup accounts={accounts?.generation === generation && !accounts.error ? accountList : []}
        platformLabel={platformLabel} refreshAccounts={() => refresh(value => value + 1)} onUnauthorized={onUnauthorized}
        onRestored={() => refresh(value => value + 1)} onOpenDraft={openDraft} />
    </Suspense> : view === 'writing' ? <Suspense fallback={<section className="panel"><Empty title="正在加载写作计划…" /></section>}>
      <PublishingWriting accounts={accounts?.generation === generation && !accounts.error ? accountList : []}
        accountsLoading={accounts?.generation !== generation} accountsError={accounts?.error}
        selectedId={writingSelection?.id} onSelect={id => selectWriting({ id })} onOpenDraft={(draft, id) => { selectWriting({ id, draft }); openDraft(draft); }}
        onUnauthorized={onUnauthorized} write={post} />
    </Suspense> : view === 'presets' ? <Suspense fallback={<section className="panel"><Empty title="正在加载写作预设…" /></section>}>
      <PublishingPresets accounts={accountList} onUnauthorized={onUnauthorized} />
    </Suspense> : <section className="panel">
      <PanelHeading title={navigation.find(item => item.id === view)!.label}><div className="actions">
        <button className="btn button-icon" type="button" aria-label="刷新发布记录" title="刷新发布记录" onClick={() => refresh(value => value + 1)}>⟳</button>
        {view === 'accounts' ? <button className="btn primary" type="button" onClick={() => setDialog({ type: 'account' })}>绑定账号</button> : null}
        {view === 'drafts' ? <button className="btn primary" type="button" disabled={!hasAccounts} onClick={() => setDialog({ type: 'draft' })}>新建草稿</button> : null}
        {view === 'plans' ? <button className="btn primary" type="button" disabled={!hasPlanAccounts || !draftList.length} onClick={() => setDialog({ type: 'plan' })}>新建稿件计划</button> : null}
      </div></PanelHeading>
      {result?.error || accounts?.error || notice ? <div className="panel-body resources-feedback">
        {result?.error || accounts?.error ? <p role="alert" className="alert failure">{result?.error || accounts?.error}</p> : null}
        {notice ? <p className="quiet" role="status"><span>{notice.message}</span>{notice.task ? <> <a href={taskHref(notice.task.id)}>{notice.task.label}</a></> : null}</p> : null}
      </div> : null}
      {view === 'accounts' ? accountList.length ? <ul className="resource-list">{accountList.map(item => <li className="resource-row publishing-row" key={item.id}>
        <div className="resource-summary"><h3>{item.displayName}</h3><p>{platformLabel(item.platformId)} · 核验于 {timeText(item.verifiedAt)}</p>
          <p>平台账号 {item.platformAccountId} · 绑定空间 {item.profileId}</p>
          {item.mediumCooldownUntil && Date.parse(item.mediumCooldownUntil) > Date.now() ?
            <p>发布冷却至 <time dateTime={item.mediumCooldownUntil}>{timeText(item.mediumCooldownUntil)}</time></p> : null}
        </div>
        <Tag badge={item.archived ? { label: '已停用', tone: 'neutral' } : { label: '身份已核验', tone: 'ok' }} />
        <div className="actions">
          <button type="button" className="btn" onClick={() => setDialog({ type: 'account', account: item })}>编辑名称</button>
          <button type="button" className="btn" onClick={() => setDialog({ type: 'archive', item, entity: 'accounts', active: !item.archived })}>{item.archived ? '恢复账号' : '停用账号'}</button>
          <Suspense fallback={null}><PublishingBackupDownload accountId={item.id} onUnauthorized={onUnauthorized} /></Suspense>
        </div>
      </li>)}</ul> : <Empty title={result ? '暂无发布账号' : '正在读取发布账号…'} /> : null}
      {view === 'drafts' ? draftList.length ? <ul className="resource-list">{draftList.map(item => <li className="resource-row publishing-row" key={item.id}>
        <div className="resource-summary"><h3>{item.content.title || '无标题草稿'}</h3><p>{accountLabel(item.accountId)} · 版本 {item.revision}</p></div>
        <Tag badge={badge(item.state)} />
        <div className="actions">
          <button type="button" className="btn" onClick={() => select(item.id)}>详情与回执</button>
          {editable(item) ? <>
            <button type="button" className="btn" onClick={() => setDialog({ type: 'draft', draft: item })}>编辑</button>
            <button type="button" className="btn" onClick={() => setDialog({ type: 'archive', item, entity: 'drafts', active: item.state !== 'archived' })}>{item.state === 'archived' ? '恢复草稿' : '归档'}</button>
          </> : null}
        </div>
      </li>)}</ul> : <Empty title={result ? '暂无发文草稿' : '正在读取草稿…'}>{result && !hasAccounts ? '先在「发布账号」绑定账号，再创建草稿。' : null}</Empty> : null}
      {view === 'plans' ? plans?.value?.plans.length ? <ul className="resource-list">{plans.value.plans.map(item => <li className="resource-row publishing-row" key={item.id}>
        <div className="resource-summary"><h3>{item.label}</h3><p>{accountLabel(item.accountId)} · {item.draftIds.length} 份稿件</p></div>
        <Tag badge={badge(item.status)} /><div className="actions">
          <button type="button" className="btn" aria-pressed={item.id === planSelection?.id} onClick={() => selectPlan(previous => previous?.id === item.id ? previous : { id: item.id })}>执行批次</button>
          <button type="button" className="btn" onClick={() => setDialog({ type: 'plan', plan: item })}>编辑计划</button>
        </div>
      </li>)}</ul> : <Empty title={result ? '暂无稿件计划' : '正在读取稿件计划…'} /> : null}
      {view === 'platforms' ? platformList.length ? <ul className="resource-list">{platformList.map(item => <li className="resource-row publishing-platform" key={item.id}>
        <div className="resource-summary"><h3>{item.label}</h3><p>{item.availability === 'browser_adapter' ? '已有页面适配' :
          item.availability === 'identity_only' ? '仅身份识别' : item.availability === 'fixture' ? '离线夹具平台' : '待适配'}</p></div>
        <Tag badge={item.cloud === 'fixture_only' ? { label: '夹具', tone: 'neutral' } : { label: '云端待验收', tone: 'warn' }} />
      </li>)}</ul> : <Empty title={result ? '平台目录暂无数据' : '正在读取平台目录…'} /> : null}
    </section>}
    {view === 'plans' && pickedPlan ? <Suspense fallback={<section className="panel"><Empty title="正在加载执行批次…" /></section>}>
      <PublishingPlanRuns key={pickedPlan.id} plan={pickedPlan} account={planAccount} available={planAvailable} version={generation}
        selectedRunId={planSelection?.runId} onUnauthorized={onUnauthorized} write={post}
        blockDraft={draft => managedAccount(planAccount) ? managedBlock(draft, planAccount) : '请核对绑定的发布账号。'}
        onSelectRun={runId => selectPlan({ id: pickedPlan.id, runId })}
        onOpenDraft={(draftId, runId) => { selectPlan({ id: pickedPlan.id, runId, openedDraft: draftId }); select(draftId); setView('drafts'); }} />
    </Suspense> : null}
    {view === 'drafts' && planSelection?.openedDraft && planSelection.openedDraft === selected ? <div className="actions">
      <button type="button" className="btn" onClick={() => setView('plans')}>返回执行批次</button>
    </div> : null}
    {fromWriting ? <div className="actions">
      <button type="button" className="btn" onClick={() => setView('writing')}>返回写作计划</button>
      {picked && managedAvailable && editable(picked) && !listedDraft ? <button className="btn" type="button" onClick={() => setDialog({ type: 'draft', draft: picked })}>编辑生成的草稿</button> : null}
    </div> : null}
    {view === 'drafts' && selected && (!picked || selectedDraft?.error) ? <section className="panel">
      {selectedDraft?.error ? <div className="panel-body"><p role="alert" className="alert failure">无法读取所选草稿。请刷新发布记录。</p></div> :
        <Empty title="正在读取所选草稿…" />}
    </section> : null}
    {view === 'drafts' && picked ? <DraftDetails key={picked.id} draft={picked} account={pickedAccount} generation={generation} available={managedAvailable}
      batch={batchRunId ? { run: batchRun?.generation === generation && !batchRun.error ? batchRun.value?.run : undefined } : undefined}
      unauthorized={onUnauthorized} onPrepare={(draft, account) => setDialog({ type: 'prepare', draft, account })}
      onPublish={(draft, account, preparation) => setDialog({ type: 'publish', draft, account, preparation })}
      onVerify={(attempt, target) => setDialog({ type: 'verify', attempt, target })}
      onReview={(attempt, platform) => setDialog({ type: 'review', attempt, platform })} /> : null}
    {dialog?.type === 'account' ? <AccountEditor {...actions} account={dialog.account} onDone={() => done(dialog.account ? '已保存账号名称。' : '发布账号已绑定。')} /> : null}
    {dialog?.type === 'draft' ? <DraftEditor {...actions} accounts={accountList} platforms={platformList} draft={dialog.draft} onDone={() => done('已保存发文草稿。')} /> : null}
    {dialog?.type === 'plan' ? <PlanEditor {...actions} accounts={accountList} drafts={draftList} plan={dialog.plan} onDone={() => done('已保存稿件计划。')} /> : null}
    {dialog?.type === 'prepare' ? <PrepareEditor {...actions} draft={dialog.draft} account={dialog.account} post={post} onDone={done} /> : null}
    {dialog?.type === 'publish' ? <PublishEditor {...actions} draft={dialog.draft} account={dialog.account} preparation={dialog.preparation} post={post} onDone={done} /> : null}
    {dialog?.type === 'verify' ? <VerifyEditor {...actions} attempt={dialog.attempt} target={dialog.target} post={post} onDone={done} /> : null}
    {dialog?.type === 'review' ? <ReviewEditor {...actions} attempt={dialog.attempt} platform={dialog.platform} onDone={done} /> : null}
    {dialog?.type === 'archive' ? <Editor {...actions} title={dialog.active ? (dialog.entity === 'accounts' ? '停用发布账号' : '归档发文草稿') : '确认恢复'} action="确认"
      text={dialog.entity === 'accounts' ? '该操作更新当前工作区的发布账号绑定状态。' : '修改或归档稿件会撤销该稿件未使用的发布授权。'}
      submit={() => request(endpoint(dialog.entity, dialog.item.id), { method: 'PATCH', body: { archived: dialog.active, expectedRevision: dialog.item.revision } })}
      onDone={() => done(dialog.active ? '已更新为停用或归档。' : '已恢复。')} /> : null}
  </div>;
}
