// SPDX-License-Identifier: AGPL-3.0-only
// Platform contracts adapted from ct-jaryn/jaryn-browser-agent @ d062bbeafb58609250ef8d6c083f1892ab9efadb.
import { BAIJIAHAO_POST_ID, BILIBILI_EDITOR_FRAME_URL, BILIBILI_EDITOR_URL, BILIBILI_LIST_URL, BILIBILI_OPUS_ID, X_HOSTS, X_POST_ID,
  CNBLOGS_POST_ID, DAYU_EDITOR_URL, DAYU_LIST_URL, DAYU_POST_ID, MEDIUM_POST_ID, WEIBO_AUTHOR_ID, WEIBO_POST_ID,
  isBaijiahaoEditorUrl, isBilibiliEditorUrl, isDayuEditorUrl } from '../../contracts/publishing-settings.ts';

export type WritablePlatformId = 'toutiao' | 'csdn' | 'baijiahao' | 'juejin' | 'dayu' | 'bilibili' | 'medium' | 'cnblogs' | 'weibo' | 'x';
export type PublishingPlatformId = WritablePlatformId | 'maimai' | 'mock';
export type EditorKind = 'prosemirror' | 'codemirror6' | 'ueditor_iframe' | 'markdown' | 'iframe' | 'blocks' | 'textarea';
export type RequiredMetadata = 'cover' | 'tags' | 'category' | 'source';
export type AttachmentPolicy = 'cover_and_inline' | 'body_images' | 'markdown_inline' | 'cover_required' | 'cover_crop' | 'post_attachments' | 'unspecified';

export type EditorContract = Readonly<{
  kind: EditorKind;
  url: string;
  hosts: readonly string[];
  path: RegExp;
  sameOriginFrame?: RegExp;
  frameSelector?: string;
  title?: Readonly<{ selector: string; min: number; max?: number }>;
  bodySelector: string;
  bodyFormat: 'markdown' | 'plain';
  coverSelector?: string;
  metadataSelector?: string;
  preparationLabels: readonly string[];
  finalLabels: readonly string[];
  finalSelector?: string;
}>;

export type PlatformAdapter = Readonly<{
  id: WritablePlatformId;
  label: string;
  availability: 'browser_adapter';
  baseline: 'verified' | 'adapted';
  cloud: 'pending';
  content: 'article' | 'short_post';
  editor: EditorContract;
  listUrl: string;
  receiptId: RegExp;
  attachments: AttachmentPolicy;
  required: readonly RequiredMetadata[];
  baselineVersion: string;
}>;

type LimitedPlatform = Readonly<{
  id: 'maimai' | 'mock'; label: string; availability: 'identity_only' | 'pending' | 'fixture';
  baseline: 'experimental' | 'verified'; cloud: 'pending' | 'fixture_only';
}>;

export type PublishingPlatform = PlatformAdapter | LimitedPlatform;

const title = (selector: string, min: number, max: number) => ({ selector, min, max });
const browserAdapter = (definition: Omit<PlatformAdapter, 'availability' | 'cloud'>): PlatformAdapter => ({
  ...definition, availability: 'browser_adapter', cloud: 'pending',
});

const adapters = {
  toutiao: browserAdapter({
    id: 'toutiao', label: '今日头条', baseline: 'verified', baselineVersion: 'toutiao-1', content: 'article',
    editor: { kind: 'prosemirror', url: 'https://mp.toutiao.com/profile_v4/graphic/publish', hosts: ['mp.toutiao.com'], path: /^\/profile_v4\/graphic\/publish\/?$/,
      title: title('textarea[placeholder*="文章标题"]', 2, 30), bodySelector: '.ProseMirror,.syl-editor', bodyFormat: 'plain',
      preparationLabels: ['预览并发布'], finalLabels: ['确认发布'] },
    listUrl: 'https://mp.toutiao.com/profile_v4/graphic/articles', receiptId: /^\d{19}$/, attachments: 'cover_and_inline', required: [],
  }),
  csdn: browserAdapter({
    id: 'csdn', label: 'CSDN', baseline: 'adapted', baselineVersion: 'csdn-3', content: 'article',
    editor: { kind: 'codemirror6', url: 'https://editor.csdn.net/md/', hosts: ['editor.csdn.net'], path: /^\/md(?:\/|$)/,
      title: { selector: 'input.article-bar__title,input.article-bar__title-input', min: 1 }, bodySelector: 'pre.editor__inner,.cm-content', bodyFormat: 'markdown',
      preparationLabels: ['发布文章'], finalLabels: ['发布文章'], finalSelector: '.modal__publish-article button.btn-b-red,[role="dialog"] button' },
    listUrl: 'https://mp.csdn.net/mp_blog/manage/article', receiptId: /^[1-9]\d{5,19}$/, attachments: 'markdown_inline', required: ['tags'],
  }),
  baijiahao: browserAdapter({
    id: 'baijiahao', label: '百家号', baseline: 'adapted', baselineVersion: 'baijiahao-2', content: 'article',
    editor: { kind: 'ueditor_iframe', url: 'https://baijiahao.baidu.com/builder/rc/edit?type=news', hosts: ['baijiahao.baidu.com'], path: /^\/builder\/rc\/edit$/,
      sameOriginFrame: /.*/, frameSelector: 'iframe[id^="ueditor_"],.edui-editor iframe',
      title: title('[class*="FeEditorApp"] [contenteditable="true"],[class*="FeEditorApp"][contenteditable="true"],[contenteditable="true"][data-placeholder*="标题"]', 2, 64),
      bodySelector: 'body[contenteditable="true"]', bodyFormat: 'plain', coverSelector: '[class*="cover"] img',
      preparationLabels: ['确定(1)', '确定'], finalLabels: ['发布'] },
    listUrl: 'https://baijiahao.baidu.com/builder/rc/content', receiptId: BAIJIAHAO_POST_ID, attachments: 'cover_required', required: ['cover'],
  }),
  juejin: browserAdapter({
    id: 'juejin', label: '掘金', baseline: 'adapted', baselineVersion: 'juejin-2', content: 'article',
    editor: { kind: 'markdown', url: 'https://juejin.cn/editor/drafts/new?v=2', hosts: ['juejin.cn'], path: /^\/editor\/drafts\/(?:new|\d+)$/,
      title: title('input.title-input', 1, 100), bodySelector: '.CodeMirror,.cm-content', bodyFormat: 'markdown', metadataSelector: '.tag-input input',
      preparationLabels: ['发布'], finalLabels: ['确定并发布'] },
    listUrl: 'https://juejin.cn/editor/drafts', receiptId: /^[1-9]\d{18}$/, attachments: 'unspecified', required: ['category'],
  }),
  dayu: browserAdapter({
    id: 'dayu', label: '大鱼号', baseline: 'adapted', baselineVersion: 'dayu-2', content: 'article',
    editor: { kind: 'ueditor_iframe', url: DAYU_EDITOR_URL, hosts: ['mp.dayu.com'], path: /^\/dashboard\/article\/write\/?$/,
      sameOriginFrame: /^\//, frameSelector: '#ue_editor iframe#ueditor_0',
      title: title('input#title', 5, 50), bodySelector: 'body[contenteditable="true"]', bodyFormat: 'plain',
      coverSelector: '.article-write-article-cover_normal-item .article-write-article-cover-cover-item img',
      preparationLabels: ['发表'], finalLabels: ['确认发表'], finalSelector: '.widgets-pop button' },
    listUrl: DAYU_LIST_URL, receiptId: DAYU_POST_ID, attachments: 'cover_required', required: ['source', 'cover'],
  }),
  bilibili: browserAdapter({
    id: 'bilibili', label: 'B站专栏', baseline: 'adapted', baselineVersion: 'bilibili-2', content: 'article',
    editor: { kind: 'iframe', url: BILIBILI_EDITOR_URL, hosts: ['member.bilibili.com'], path: /^\/platform\/upload\/text\/new-edit\/?$/,
      sameOriginFrame: /^\/york\/read-editor\/?$/, frameSelector: 'iframe[src*="/york/read-editor"]',
      title: title('textarea.title-input__inner', 1, 100),
      bodySelector: '.tiptap.ProseMirror', bodyFormat: 'plain', coverSelector: '.selected-cover img',
      preparationLabels: ['发布设置', '确定'], finalLabels: ['发布'], finalSelector: 'button.vui_button--blue' },
    listUrl: BILIBILI_LIST_URL, receiptId: BILIBILI_OPUS_ID, attachments: 'cover_crop', required: [],
  }),
  medium: browserAdapter({
    id: 'medium', label: 'Medium', baseline: 'adapted', baselineVersion: 'medium-3', content: 'article',
    editor: { kind: 'blocks', url: 'https://medium.com/new-story', hosts: ['medium.com'], path: /^\/(?:new-story|p\/[0-9a-f]{8,24}\/edit)\/?$/i,
      title: title('h3.graf--title,h1.graf--title', 1, 200), bodySelector: '.section-inner .graf--p,.postArticle-content .graf--p', bodyFormat: 'plain',
      metadataSelector: 'input[placeholder*="topic"],input[placeholder*="tag"]',
      preparationLabels: ['Publish'], finalLabels: ['Publish', 'Publish now', 'Publish anyway'] },
    listUrl: 'https://medium.com/me/stories?tab=posts-published', receiptId: MEDIUM_POST_ID, attachments: 'body_images', required: [],
  }),
  cnblogs: browserAdapter({
    id: 'cnblogs', label: '博客园', baseline: 'adapted', baselineVersion: 'cnblogs-2', content: 'article',
    editor: { kind: 'markdown', url: 'https://i.cnblogs.com/posts/edit', hosts: ['i.cnblogs.com'], path: /^\/posts\/edit(?:\/\d+)?\/?$/,
      title: title('input[placeholder*="标题"],textarea[placeholder*="标题"]', 1, 100), bodySelector: '.CodeMirror,.cm-content,textarea[placeholder*="正文"]', bodyFormat: 'markdown',
      preparationLabels: ['保存为草稿'], finalLabels: ['发布', '发布草稿'] },
    listUrl: 'https://i.cnblogs.com/posts', receiptId: CNBLOGS_POST_ID, attachments: 'markdown_inline', required: [],
  }),
  x: browserAdapter({
    id: 'x', label: 'X', baseline: 'adapted', baselineVersion: 'x-1', content: 'short_post',
    editor: { kind: 'blocks', url: 'https://x.com/compose/post', hosts: [...X_HOSTS], path: /^\/compose\/post\/?$/,
      bodySelector: '[data-testid="tweetTextarea_0"]', bodyFormat: 'plain', preparationLabels: [], finalLabels: ['Post', '发布'] },
    listUrl: 'https://x.com/home', receiptId: X_POST_ID, attachments: 'unspecified', required: [],
  }),
  weibo: browserAdapter({
    id: 'weibo', label: '微博', baseline: 'adapted', baselineVersion: 'weibo-1', content: 'short_post',
    editor: { kind: 'textarea', url: 'https://weibo.com/', hosts: ['weibo.com', 'www.weibo.com'], path: /^(?:\/|\/mygroups\/?)$/,
      bodySelector: '.woo-panel-main[class*="_publishCard_"] textarea,[node-type="feed_list_publish"] textarea', bodyFormat: 'plain',
      preparationLabels: [], finalLabels: ['发送'] },
    listUrl: 'https://weibo.com/', receiptId: WEIBO_POST_ID, attachments: 'post_attachments', required: [],
  }),
} satisfies Record<WritablePlatformId, PlatformAdapter>;

const limited: readonly LimitedPlatform[] = [
  { id: 'maimai', label: '脉脉', availability: 'identity_only', baseline: 'experimental', cloud: 'pending' },
  { id: 'mock', label: '模拟平台', availability: 'fixture', baseline: 'verified', cloud: 'fixture_only' },
];

export function getPublishingAdapter(id: string): PlatformAdapter | null {
  return Object.hasOwn(adapters, id) ? adapters[id as WritablePlatformId] : null;
}

export function listPublishingPlatforms(): readonly PublishingPlatform[] { return [...Object.values(adapters), ...limited]; }

/** Every publishing URL predicate is an exact HTTPS host-and-path check. */
export function publishingUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url : null;
  } catch { return null; }
}

export function editorAllowed(adapter: PlatformAdapter, url: string, frame?: string, inheritedOriginVerified = false) {
  const page = publishingUrl(url);
  if (!page || !adapter.editor.hosts.includes(page.hostname) || !adapter.editor.path.test(page.pathname)) return false;
  if (adapter.id === 'baijiahao' && !isBaijiahaoEditorUrl(url)) return false;
  if (adapter.id === 'bilibili' && (!isBilibiliEditorUrl(url) ||
      frame && frame !== BILIBILI_EDITOR_FRAME_URL && frame !== BILIBILI_EDITOR_FRAME_URL + '/')) return false;
  if (adapter.id === 'dayu' && !isDayuEditorUrl(url)) return false;
  if (!frame) return true;
  if ((adapter.id === 'baijiahao' || adapter.id === 'dayu') && (frame === 'about:blank' || frame === 'about:srcdoc')) return inheritedOriginVerified;
  const nested = publishingUrl(frame);
  return Boolean(nested && nested.origin === page.origin && adapter.editor.sameOriginFrame?.test(nested.pathname));
}

export function profileListUrl(adapter: PlatformAdapter, authorId: string) {
  if (adapter.id === 'weibo') return WEIBO_AUTHOR_ID.test(authorId) ? `https://weibo.com/u/${authorId}` : null;
  if (adapter.id === 'juejin') return /^\d+$/.test(authorId) ? `https://juejin.cn/user/${authorId}/posts` : null;
  return adapter.listUrl;
}

export function csdnPublicArticleUrl(authorId: string, articleId: string) {
  return /^[A-Za-z0-9_-]{1,100}$/.test(authorId) && adapters.csdn.receiptId.test(articleId)
    ? `https://blog.csdn.net/${authorId}/article/details/${articleId}` : null;
}
