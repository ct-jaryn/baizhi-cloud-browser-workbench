export const JUEJIN_PUBLISHING_CATEGORIES = [
  '后端', '前端', 'Android', 'iOS', '人工智能', '开发工具', '代码人生', '阅读',
] as const;

export const JUEJIN_EDITOR_DRAFT_ID = /^[1-9][0-9]{0,24}$/;
export const JUEJIN_PUBLIC_ARTICLE_ID = /^[1-9][0-9]{18}$/;
export const JUEJIN_AUTHOR_ID = /^[1-9][0-9]{0,24}$/;
export const WEIBO_AUTHOR_ID = /^[1-9][0-9]{4,19}$/;
export const WEIBO_POST_ID = /^[A-Za-z0-9]{6,16}$/;
export const X_AUTHOR_ID = /^@?[A-Za-z0-9_]{1,15}$/;
export const X_POST_ID = /^[1-9][0-9]{0,24}$/;
export const X_MAX_BODY_LENGTH = 280;
/** X counts CJK, emoji and links heavier than plain Latin text. */
export function xWeightedLength(body: string) {
  const links = body.match(/https?:\/\/[^\s]+/g)?.length ?? 0;
  const text = body.replace(/https?:\/\/[^\s]+/g, '');
  let weight = links * 23;
  for (const char of text) {
    weight += /[\u1100-\u11FF\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\u{1F000}-\u{1FAFF}]/u.test(char) ? 2 : 1;
  }
  return weight;
}
export const X_EDITOR_URL = 'https://x.com/compose/post';
export const X_HOSTS = ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'] as const;
export const xAuthorPostsUrl = (handle: string) => `https://x.com/${handle.replace(/^@/, '')}`;
export function isXAuthorPostsUrl(value: string, handle: string) {
  try {
    const url = new URL(value);
    return (X_HOSTS as readonly string[]).includes(url.hostname) && !url.search && !url.hash &&
      url.pathname.replace(/\/+$/, '') === `/${handle.replace(/^@/, '')}`;
  } catch { return false; }
}
export function isXStatusUrl(value: string) {
  try {
    const url = new URL(value);
    const match = /^\/([A-Za-z0-9_]{1,15})\/status\/([1-9][0-9]{0,24})\/?$/.exec(url.pathname);
    return Boolean(match && (X_HOSTS as readonly string[]).includes(url.hostname) && !url.search && !url.hash);
  } catch { return false; }
}
export function xStatusId(value: string) {
  try {
    const match = /^\/[A-Za-z0-9_]{1,15}\/status\/([1-9][0-9]{0,24})\/?$/.exec(new URL(value).pathname);
    return match?.[1] ?? null;
  } catch { return null; }
}
export const CNBLOGS_AUTHOR_ID = /^[A-Za-z][A-Za-z0-9_-]{0,50}$/;
export const CNBLOGS_POST_ID = /^[1-9][0-9]{4,12}$/;
export const CNBLOGS_MAX_BODY_IMAGES = 9;

function isUniqueWorkspaceImageSelection(limit: number, imageRefs?: readonly string[]) {
  if (imageRefs === undefined) return true;
  return Array.isArray(imageRefs) && imageRefs.length <= limit &&
    imageRefs.every(ref => typeof ref === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ref)) &&
    new Set(imageRefs.map(ref => ref.toLowerCase())).size === imageRefs.length;
}

export function isCnblogsImageSelection(imageRefs?: readonly string[]) {
  return isUniqueWorkspaceImageSelection(CNBLOGS_MAX_BODY_IMAGES, imageRefs);
}

function isWorkspaceStaticImageFile(mime: string, size: number) {
  return (mime === 'image/jpeg' || mime === 'image/png') && Number.isSafeInteger(size) && size > 0 && size <= 8 * 1024 * 1024;
}

export const isCnblogsImageFile = isWorkspaceStaticImageFile;

export type CnblogsUploadedImage = { ref: string; markdown: string };

// The first-party editor emits an HTTPS image link and optionally its Retina dimensions.
export function cnblogsUploadedImageUrl(markdown: string) {
  const image = /^!\[[^\[\]\\\x00-\x1f\x7f]{0,160}\]\(([^\s()]{1,400})(?: =[1-9][0-9]{0,4}x[1-9][0-9]{0,4})?\)$/.exec(markdown);
  const hosted = /^https:\/\/img(?:[0-9]{4})?\.cnblogs\.com\/blog\/[0-9]+\/[0-9]{6}\/[A-Za-z0-9_-]+\.(?:jpe?g|png)$/i;
  return image?.[0] === markdown && hosted.test(image[1]) ? image[1] : null;
}

export function cnblogsPublicationBody(body: string, imageRefs?: readonly string[], uploaded?: readonly CnblogsUploadedImage[]) {
  const source = body.replace(/\r\n/g, '\n');
  const refs = imageRefs ?? [], images = uploaded ?? [];
  if (!isCnblogsImageSelection(refs) || refs.length !== images.length) return null;
  if (!refs.length) return source;
  const urls = images.map(image => cnblogsUploadedImageUrl(image.markdown));
  if (urls.some(url => !url) || new Set(urls).size !== urls.length || refs.some((ref, index) => ref !== images[index].ref)) return null;
  const combined = source + '\n\n' + images.map(image => image.markdown).join('\n\n');
  return combined.length <= 50_000 ? combined : null;
}

export const MEDIUM_AUTHOR_ID = /^[A-Za-z0-9_.-]{1,100}$/;
export const MEDIUM_POST_ID = /^[a-f0-9]{8,24}$/;
export const MEDIUM_MAX_BODY_IMAGES = 9;
export const mediumSiteIssueLabels = {
  medium_rate_limited: 'Medium 显示该账号已达到发布频率上限。',
  medium_save_failed: 'Medium 显示原草稿保存失败。',
} as const;
export type MediumSiteIssue = keyof typeof mediumSiteIssueLabels;
export function isMediumSiteIssue(code: unknown): code is MediumSiteIssue {
  return typeof code === 'string' && Object.hasOwn(mediumSiteIssueLabels, code);
}

export function isMediumImageSelection(imageRefs?: readonly string[]) {
  return isUniqueWorkspaceImageSelection(MEDIUM_MAX_BODY_IMAGES, imageRefs);
}

export const isMediumImageFile = isWorkspaceStaticImageFile;
export const BAIJIAHAO_AUTHOR_ID = /^[1-9][0-9]{5,24}$/;
export const BAIJIAHAO_POST_ID = /^[1-9][0-9]{5,24}$/;
// Baijiahao always requires a cover. The absent requirement only excludes body images.
export const BAIJIAHAO_MAX_BODY_IMAGES = 9;

export function baijiahaoCoverRefs(coverRef: string, additional?: readonly [string, string]): readonly string[] {
  return [coverRef, ...(additional ?? [])];
}

export function isBaijiahaoImageSelection(coverRef: string | undefined, additional: readonly [string, string] | undefined,
  imageRefs: readonly string[] | undefined) {
  if (!coverRef || additional !== undefined && (!Array.isArray(additional) || additional.length !== 2) ||
      imageRefs !== undefined && !Array.isArray(imageRefs) || (imageRefs?.length ?? 0) > BAIJIAHAO_MAX_BODY_IMAGES) return false;
  const refs = [...baijiahaoCoverRefs(coverRef, additional), ...(imageRefs ?? [])];
  return refs.every(ref => typeof ref === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(ref)) &&
    new Set(refs.map(ref => ref.toLowerCase())).size === refs.length;
}

export function isBaijiahaoMediaFile(mime: string, size: number) {
  return (mime === 'image/jpeg' || mime === 'image/png') && Number.isSafeInteger(size) && size > 0 && size <= 8 * 1024 * 1024;
}

export const BILIBILI_AUTHOR_ID = /^[1-9][0-9]{0,24}$/;
export const BILIBILI_OPUS_ID = /^[1-9][0-9]{5,24}$/;
export const BILIBILI_MAX_BODY_IMAGES = 9;
export const BILIBILI_EDITOR_URL = 'https://member.bilibili.com/platform/upload/text/new-edit';
export const BILIBILI_EDITOR_FRAME_URL = 'https://member.bilibili.com/york/read-editor';
export const BILIBILI_LIST_URL = 'https://member.bilibili.com/platform/upload-manager/opus';
export const BILIBILI_LIST_FRAME_URL = 'https://member.bilibili.com/opus/management';

export function isBilibiliEditorUrl(value: string) {
  return value === BILIBILI_EDITOR_URL || value === BILIBILI_EDITOR_URL + '/';
}

export function isBilibiliListUrl(value: string) {
  return value === BILIBILI_LIST_URL || value === BILIBILI_LIST_URL + '/';
}

export function bilibiliOpusId(value: string) {
  const articleId = /^https:\/\/www\.bilibili\.com\/opus\/([0-9]+)\/?$/.exec(value)?.[1];
  if (!articleId || !BILIBILI_OPUS_ID.test(articleId)) return null;
  const canonical = 'https://www.bilibili.com/opus/' + articleId;
  return value === canonical || value === canonical + '/' ? articleId : null;
}

export function isBilibiliCoverFile(mime: string) {
  return mime === 'image/jpeg' || mime === 'image/png';
}

export function isBilibiliBodyImageFile(mime: string, size: number) {
  return isBilibiliCoverFile(mime) && Number.isSafeInteger(size) && size > 0 && size <= 8 * 1024 * 1024;
}

export function isBilibiliBodyImageSelection(coverRef: string | undefined, imageRefs: readonly string[] | undefined) {
  return isBodyImageSelection(coverRef, imageRefs, BILIBILI_MAX_BODY_IMAGES);
}

export const DAYU_AUTHOR_ID = /^[1-9][0-9]{4,24}$/;
export const DAYU_POST_ID = /^[1-9][0-9]{5,24}$/;
export const DAYU_MAX_BODY_IMAGES = 9;
export const DAYU_INFORMATION_SOURCES = ['无需标注', 'AI生成', '虚构演绎', '营销信息', '转载', '个人观点', '不适宜未成年人'] as const;
export type DayuInformationSource = typeof DAYU_INFORMATION_SOURCES[number];
export type DayuCover = { additionalHorizontalRefs?: readonly [string, string]; verticalRef?: string };

export function dayuCoverRefs(coverRef: string, dayuCover?: DayuCover): readonly string[] {
  return [coverRef, ...(dayuCover?.additionalHorizontalRefs ?? []), ...(dayuCover?.verticalRef ? [dayuCover.verticalRef] : [])];
}

export function isDayuCoverSelection(coverRef: string | undefined, dayuCover: DayuCover | undefined,
  imageRefs: readonly string[] | undefined) {
  if (!coverRef || !isDayuBodyImageSelection(coverRef, imageRefs)) return false;
  if (dayuCover !== undefined) {
    if (!dayuCover || typeof dayuCover !== 'object' || Array.isArray(dayuCover) ||
        Object.keys(dayuCover).some(key => key !== 'additionalHorizontalRefs' && key !== 'verticalRef') ||
        (dayuCover.additionalHorizontalRefs === undefined && dayuCover.verticalRef === undefined)) return false;
    const additional = dayuCover.additionalHorizontalRefs;
    if (additional !== undefined && (!Array.isArray(additional) || additional.length !== 2) ||
        dayuCover.verticalRef !== undefined && !dayuCover.verticalRef) return false;
  }
  const refs = [...dayuCoverRefs(coverRef, dayuCover), ...(imageRefs ?? [])];
  return refs.every(ref => typeof ref === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(ref)) &&
    new Set(refs.map(ref => ref.toLowerCase())).size === refs.length;
}

export function sameDayuCover(expected?: DayuCover, observed?: DayuCover) {
  if (!expected || !observed) return expected === observed;
  const left = expected.additionalHorizontalRefs, right = observed.additionalHorizontalRefs;
  return expected.verticalRef === observed.verticalRef &&
    (left && right ? left.length === right.length && left.every((ref, index) => ref === right[index]) : left === right);
}

export function isDayuCoverFile(mime: string, size: number) {
  return (mime === 'image/jpeg' || mime === 'image/png') && Number.isSafeInteger(size) && size > 0 && size <= 5 * 1024 * 1024;
}

export function isDayuBodyImageSelection(coverRef: string | undefined, imageRefs: readonly string[] | undefined) {
  return isBodyImageSelection(coverRef, imageRefs, DAYU_MAX_BODY_IMAGES);
}

function isBodyImageSelection(coverRef: string | undefined, imageRefs: readonly string[] | undefined, maxImages: number) {
  const refs = imageRefs ?? [];
  if (refs.length > maxImages || refs.some(ref => !/^[A-Za-z0-9_-]{1,160}$/.test(ref))) return false;
  const keys = refs.map(ref => ref.toLowerCase());
  return new Set(keys).size === keys.length && (coverRef === undefined || !keys.includes(coverRef.toLowerCase()));
}

export const DAYU_EDITOR_URL = 'https://mp.dayu.com/dashboard/article/write';
export const DAYU_LIST_URL = 'https://mp.dayu.com/dashboard/contents';

function isDayuUrl(value: string, expected: string) {
  try {
    const { href } = new URL(value);
    return href === expected || href === expected + '/';
  } catch { return false; }
}

export const isDayuEditorUrl = (value: string) => isDayuUrl(value, DAYU_EDITOR_URL);
export const isDayuListUrl = (value: string) => isDayuUrl(value, DAYU_LIST_URL);

export function isBaijiahaoEditorUrl(value: string) {
  try {
    const url = new URL(value);
    return url.href === 'https://baijiahao.baidu.com/builder/rc/edit?type=news';
  } catch { return false; }
}

export function isBaijiahaoListUrl(value: string) {
  try {
    const url = new URL(value);
    return url.href === 'https://baijiahao.baidu.com/builder/rc/content' ||
      url.href === 'https://baijiahao.baidu.com/builder/rc/content/';
  } catch { return false; }
}

export function baijiahaoDispatchArticleId(value: string) {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://baijiahao.baidu.com' || url.pathname !== '/builder/rc/clue' ||
        url.href !== url.origin + url.pathname + url.search || url.searchParams.getAll('from').length !== 1 ||
        url.searchParams.get('from') !== 'news') return null;
    const ids = [...url.searchParams.getAll('article_id'), ...url.searchParams.getAll('articleId')];
    return ids.length === 1 && BAIJIAHAO_POST_ID.test(ids[0]) ? ids[0] : null;
  } catch { return null; }
}

export function mediumSavedEditorId(value: string) {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://medium.com' || url.href !== url.origin + url.pathname) return null;
    const id = /^\/p\/([a-f0-9]{8,24})\/edit\/?$/.exec(url.pathname)?.[1];
    return id ?? null;
  } catch { return null; }
}

export function mediumPersonalStoryUrl(value: string, authorId: string, articleId: string) {
  if (!MEDIUM_AUTHOR_ID.test(authorId) || !MEDIUM_POST_ID.test(articleId)) return null;
  try {
    const url = new URL(value);
    if (url.origin !== 'https://medium.com' || url.href !== url.origin + url.pathname ||
        /%(?:00|2f|5c)/i.test(url.pathname)) return null;
    const match = /^\/@([A-Za-z0-9_.-]{1,100})\/[^/]+-([a-f0-9]{8,24})\/?$/.exec(url.pathname);
    return match?.[1].toLowerCase() === authorId.toLowerCase() && match[2] === articleId ? url.href : null;
  } catch { return null; }
}

export function isMediumPublishedListUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://medium.com' || url.href !== url.origin + url.pathname + url.search) return false;
    const path = url.pathname.replace(/\/$/, '');
    return !url.search && (path === '/me/stories' || path === '/me/stories/public') ||
      path === '/me/stories' && url.search === '?tab=posts-published';
  } catch { return false; }
}

export function sameMediumTopics(left: unknown, right: unknown) {
  const keys = (values: unknown) => {
    if (!Array.isArray(values) || values.length > 5 || !values.every(value => typeof value === 'string' &&
      value.isWellFormed() && value === value.trim() && value.length > 0 && value.length <= 32 &&
      !/[\x00-\x1f\x7f\u2028\u2029]/.test(value))) return null;
    const normalized = new Set(values.map((value: string) => value.normalize('NFKC').toLowerCase()));
    return normalized.size === values.length ? normalized : null;
  };
  const a = keys(left), b = keys(right);
  return Boolean(a && b && a.size === b.size && [...a].every(value => b.has(value)));
}

export function cnblogsPublicPostUrl(authorId: string, articleId: string) {
  return CNBLOGS_AUTHOR_ID.test(authorId) && CNBLOGS_POST_ID.test(articleId)
    ? `https://www.cnblogs.com/${authorId}/p/${articleId}.html` : null;
}

export function cnblogsNewEditorPostId(value: string) {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://i.cnblogs.com' || url.username || url.password || url.search || url.hash) return null;
    const id = /^\/posts\/edit\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    return id && CNBLOGS_POST_ID.test(id) ? id : null;
  } catch { return null; }
}

export function containsMarkdownMedia(body: string) {
  return /!\s*\[|<\s*(?:img|video|picture|source|iframe|audio|object|embed)\b/i.test(body);
}

export function sameJuejinTags(left: unknown, right: unknown) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length || left.length > 3) return false;
  return new Set(left).size === left.length && new Set(right).size === right.length &&
    left.every(tag => typeof tag === 'string' && right.includes(tag));
}

export function juejinSavedEditorId(value: string) {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://juejin.cn' || url.username || url.password || url.hash || url.search && url.search !== '?v=2') return null;
    const id = /^\/editor\/drafts\/([0-9]+)\/?$/.exec(url.pathname)?.[1];
    return id && JUEJIN_EDITOR_DRAFT_ID.test(id) ? id : null;
  } catch { return null; }
}
