// SPDX-License-Identifier: AGPL-3.0-only
// Pinned source rules: ct-jaryn/jaryn-browser-agent @ d062bbeafb58609250ef8d6c083f1892ab9efadb,
// management/relay/lib/{publishing/browser-adapters.js,agent/site-packs.js}.
import { BROWSER_IDENTITY_PLATFORMS, PLATFORM_IDENTITY_EXTRACTOR } from './identity/extractors.ts';
import { JUEJIN_AUTHOR_ID } from '../contracts/publishing-settings.ts';

export const JUEJIN_EDITOR_URL = 'https://juejin.cn/editor/drafts/new?v=2';

export function juejinAuthorPostsUrl(authorId: string) {
  if (!JUEJIN_AUTHOR_ID.test(authorId)) throw new TypeError('Invalid Juejin author ID');
  return `https://juejin.cn/user/${authorId}/posts`;
}

type Base = { url: string; authorId: string; observedAt: number };
export type JuejinEditorProbe = Base & {
  kind: 'editor'; draftId: string | null; title: string; body: string | null;
  blocking: boolean; hasMedia: boolean; panelReady: boolean; categoryOptions: string[];
  selectedCategory: string | null; selectedTags: string[] | null;
  fieldChecks: readonly { field: string; required: boolean; state: 'present' | 'missing' | 'unreadable' }[];
  finalConfirmationPresent: boolean;
};
type ListItem = { articleId: string; title: string; titleComplete: boolean; status: string; authorId: string; url: string };
export type JuejinListProbe = Base & { kind: 'list'; ready: boolean; complete: boolean; items: ListItem[] };
export type JuejinReceiptProbe = Base & {
  kind: 'receipt'; draftId: string; title: string; text: string; accepted: boolean; articleId: string | null;
};
export type JuejinProbe = JuejinEditorProbe | JuejinListProbe | JuejinReceiptProbe;
export type JuejinArticleProof = Base & { articleId: string; title: string };

export const JUEJIN_MEDIA_PATTERN = /!\s*\[|<\s*(?:img|picture|source|video|audio|iframe|object|embed)\b/i;

const marker = BROWSER_IDENTITY_PLATFORMS.find(spec => spec.id === 'juejin');
const core = String.raw`
  const visible = element => {
    if (!element || !Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0)) return false;
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (node.hidden || node.inert || node.getAttribute('aria-hidden') === 'true' || style.display === 'none' ||
          style.visibility !== 'visible' || Number(style.opacity) === 0 || style.contentVisibility === 'hidden') return false;
    }
    return true;
  };
  const all = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(visible);
  const text = element => String(element?.innerText ?? '').trim();
  const siteUrl = value => {
    try {
      const url = new URL(value);
      return url.origin === 'https://juejin.cn' && !url.username && !url.password ? url : null;
    } catch { return null; }
  };
  const author = link => /^\/user\/([1-9]\d{0,23})\/?$/.exec(siteUrl(link.href)?.pathname || '')?.[1] || '';
  const post = link => /^\/post\/([1-9]\d{18})\/?$/.exec(siteUrl(link.href)?.pathname || '')?.[1] || '';
  const content = 'article,[contenteditable="true"],.CodeMirror,.bytemd-preview,.markdown-body,.article-content,.entry-list,.entry-card,.article-item';
  function currentAuthor() {
    const identity = (${PLATFORM_IDENTITY_EXTRACTOR})(${JSON.stringify(marker)});
    const ids = new Set(all(document, 'header a[href],nav a[href],[class*="header"] a[href],[class*="user-info"] a[href],'+
      '[class*="user-profile"] a[href],[class*="account-info"] a[href],[data-testid="userMenu"] a[href]')
      .filter(link => !link.closest(content+',aside,[role="dialog"],.category-list,.tag-input')).map(author).filter(Boolean));
    return !identity.code && ids.size === 1 && ids.has(identity.userId) ? identity.userId : '';
  }
  function model(element) {
    const cm = element?.CodeMirror;
    return cm && typeof cm.getValue === 'function' && typeof cm.setValue === 'function' &&
      typeof cm.getWrapperElement === 'function' && cm.getWrapperElement() === element &&
      typeof cm.getOption === 'function' && !cm.getOption('readOnly') ? cm : null;
  }
`;

const editorAndReceipts = String.raw`function observeJuejin(field) {
  ${core}
  const url = siteUrl(location.href);
  if (!url) return {data:null};
  const newDraft = url.pathname === '/editor/drafts/new' && url.search === '?v=2';
  const savedId = /^\/editor\/drafts\/([1-9]\d{5,24})\/?$/.exec(url.pathname)?.[1] || null;
  const receiptId = /^\/editor\/drafts\/([1-9]\d{5,24})\/published\/?$/.exec(url.pathname)?.[1] || null;
  const listOwner = /^\/user\/([1-9]\d{0,23})\/posts\/?$/.exec(url.pathname)?.[1] || '';
  if (url.hash || (!newDraft && url.search && !(savedId && url.search === '?v=2')) ||
      (!newDraft && !savedId && !receiptId && !listOwner)) return {data:null};

  const authorId = currentAuthor();
  const base = {url:url.href,authorId,observedAt:0};
  const blocked = /请先登录|登录已过期|登录后继续|人机验证|验证码|加载失败|请重新登录|发布失败|发文已达.{0,16}上限/;
  const blocking = document.readyState === 'loading' || all(document, '[aria-busy="true"],[role="alert"],[role="status"],'+
    '[class*="notice"],[class*="loading"],[class*="toast"],[class*="captcha"],[role="dialog"]')
    .some(element => !element.closest(content) && (element.getAttribute('aria-busy') === 'true' ||
      blocked.test(text(element).slice(0,400)) || /(?:^|[-_ ])(?:loading|captcha)(?:$|[-_ ])/.test(String(element.className || ''))));

  if (receiptId) {
    const headline = all(document, 'h1,h2,[role="heading"],.success-title,.publish-success-title')
      .filter(element => !element.closest(content+',header,nav,aside') && /^发布成功[！!。]?$/.test(text(element)));
    const accepted = Boolean(authorId && !blocking && headline.length === 1 &&
      /^发布成功(?:\s*[-–—|｜]\s*(?:稀土)?掘金)?$/.test(document.title.trim()));
    const panel = accepted ? headline[0].closest('.publish-success,.published,.success-content,[role="status"],main') : null;
    const candidates = new Set(panel ? all(panel, 'a[href]').filter(link => !link.closest(content+',aside,nav,[class*="recommend"]') &&
      /^(?:查看文章|查看已发布文章|查看原文|查看作品|浏览文章)$/.test(text(link))).map(post).filter(Boolean) : []);
    return {data:{...base,kind:'receipt',draftId:receiptId,title:accepted?'发布成功':'',text:accepted?'发布成功':'',
      accepted,articleId:candidates.size === 1 ? [...candidates][0] : null}};
  }

  if (listOwner) {
    const lists = all(document, '.entry-list,.profile-post-list,.author-post-list');
    const root = lists.length === 1 ? lists[0] : null;
    const cards = root ? all(root, 'article,.entry,.entry-card,.article-item,[data-article-id]') : [];
    const items = new Map();
    let inconsistent = false;
    for (const card of cards.slice(0, 400)) {
      if (cards.some(other => other !== card && card.contains(other))) continue;
      const links = all(card,'a[href]').filter(link => post(link));
      const ids = new Set(links.map(post));
      const titles = new Set(links.filter(link => link.matches('.title,.article-title,[class*="entry-title"]') ||
        link.closest('h1,h2,h3,.title,.article-title,[class*="entry-title"]')).map(text).filter(Boolean));
      const title = titles.size === 1 ? [...titles][0] : '';
      if (ids.size !== 1 || !title || title.length > 300) { inconsistent = true; continue; }
      const articleId = [...ids][0];
      const previous = items.get(articleId);
      if (previous && previous.title !== title) inconsistent = true;
      if (!previous) items.set(articleId,{articleId,title,titleComplete:!/(?:…|\.{3})$/.test(title),status:'已发布',authorId,
        url:'https://juejin.cn/post/'+articleId});
    }
    const empty = Boolean(root && all(root,'[role="status"],[class*="empty"]').some(element =>
      /^(?:暂无文章|暂无内容|还没有文章|没有文章)[。！!]?$/.test(text(element))));
    const ready = Boolean(root && authorId === listOwner && !blocking && !inconsistent && (items.size > 0 || empty) &&
      cards.length <= 400 && items.size <= 100);
    // Capture every visible entry on the loaded first page, even for accounts with more pages.
    // This baseline alone supplies no receipt. The original draft acceptance must supply its own permalink.
    const complete = Boolean(ready && (empty !== Boolean(items.size)) && [...items.values()].every(item => item.titleComplete));
    return {data:{...base,kind:'list',ready,complete,items:[...items.values()].slice(0,100)}};
  }

  const permitted = element => !element.closest('.bytemd-preview,.markdown-body,[contenteditable="true"],[role="dialog"]');
  const titles = all(document,'input.title-input').filter(element => permitted(element) && ['text','search'].includes(element.type) &&
    !element.disabled && !element.readOnly && /^输入文章标题(?:\.{3}|…)?$/.test(element.placeholder.trim()));
  const bodies = all(document,'.CodeMirror').filter(permitted);
  const title = titles.length === 1 ? titles[0] : null;
  const body = bodies.length === 1 ? bodies[0] : null;
  const rawSource = model(body)?.getValue();
  const source = typeof rawSource === 'string' && rawSource.length <= 50000 ? rawSource : null;

  const categories = all(document,'.category-list').filter(permitted);
  const categoryRoot = categories.length === 1 ? categories[0] : null;
  const optionSelector = 'button,li,label,[role="option"],[role="radio"],.category-item,.item';
  const options = categoryRoot ? all(categoryRoot,optionSelector).filter(element =>
    !element.disabled && element.getAttribute('aria-disabled') !== 'true' && !all(element,optionSelector).length &&
    text(element).length > 0 && text(element).length <= 32) : [];
  const labels = options.map(text);
  const selected = options.filter(element => {
    for (let node=element; node && node!==categoryRoot; node=node.parentElement) {
      if (node.getAttribute('aria-selected') === 'true' || node.getAttribute('aria-checked') === 'true' ||
          node.getAttribute('aria-pressed') === 'true' || node.matches('input:checked') ||
          node.querySelector('input[type="radio"]:checked') || /(?:^|\s)(?:active|selected|checked|is-active|is-selected|is-checked)(?:$|\s)/.test(node.className || '')) return true;
    }
    return false;
  }).map(text);
  const uniqueOptions = Boolean(labels.length && labels.length <= 32 && new Set(labels).size === labels.length);

  const confirms = all(document,'button').filter(element => permitted(element) && text(element) === '确定并发布');
  let panel = null, control = null;
  if (categoryRoot && confirms.length === 1 && confirms[0].matches('button.ui-btn.btn.primary.medium')) {
    let node = categoryRoot.parentElement;
    for (let depth=0; node && depth<8 && node !== document.body; depth++, node=node.parentElement) {
      if (!node.contains(confirms[0]) || node.querySelector('input.title-input,.CodeMirror') ||
          all(node,'.category-list').length !== 1 || all(node,'.tag-input').length !== 1 ||
          all(node,'button').filter(button => text(button) === '取消').length !== 1) continue;
      panel = node;
      control = confirms[0];
      break;
    }
  }
  const tagRoot = panel ? all(panel,'.tag-input .byte-select__wrap')[0] : null;
  const tagWraps = panel ? all(panel,'.tag-input .byte-select__wrap') : [];
  const tagSelector = '.byte-select__tag,.byte-select-view-tag,.byte-tag';
  const selectedNodes = tagRoot && tagWraps.length === 1 ? all(tagRoot,tagSelector).filter(element =>
    !element.closest('[role="listbox"],.byte-select__dropdown,[class*="option-list"]') && !all(element,tagSelector).length) : [];
  const tagValues = selectedNodes.map(element => text(element.querySelector('.byte-tag-content,.byte-tag__text,.tag-text') || element));
  const emptyTags = Boolean(tagWraps.length === 1 && (
    all(tagRoot,'input').some(element => /^(?:请选择标签|选择标签|添加标签|请输入标签)$/.test(element.placeholder.trim())) ||
    all(tagRoot,'.byte-select__placeholder,.byte-select-view-placeholder,[class*="placeholder"]').some(element =>
      /^(?:请选择标签|选择标签|添加标签|请输入标签)$/.test(text(element)))));
  // Selected tags must be visible chips. Suggestion rows outside the trigger never count.
  const selectedTags = tagValues.length ? tagValues.length <= 3 && new Set(tagValues).size === tagValues.length &&
    tagValues.every(value => value.length > 0 && value.length <= 32 && !/[\r\n]/.test(value)) ? tagValues : null : emptyTags ? [] : null;
  const selectedCategory = uniqueOptions && selected.length === 1 ? selected[0] : null;
  const hasMedia = ${JUEJIN_MEDIA_PATTERN}.test(source ?? '') || Boolean(panel && (
    all(panel,'.cover-preview img,.cover-image img,.cover-img img,[class*="cover"] img[src]').length ||
    Array.from(panel.querySelectorAll('input[type="file"]')).some(input => input.files?.length) ||
    all(panel,'.cover-preview,[class*="cover-img"],[class*="cover-image"]').some(item =>
      /url\(/.test(getComputedStyle(item).backgroundImage))));
  const verified = Boolean(authorId && savedId && !blocking && title && source !== null && !hasMedia && selectedCategory &&
    selectedTags !== null && control && !control.disabled && control.getAttribute('aria-disabled') !== 'true');
  return {data:{...base,kind:'editor',draftId:savedId,title:String(title?.value || '').slice(0,300),body:source,blocking,hasMedia,
    panelReady:Boolean(panel),categoryOptions:uniqueOptions ? labels : [],selectedCategory,selectedTags,
    fieldChecks:[{field:'category',required:true,state:selectedCategory?'present':uniqueOptions?'missing':'unreadable'}],
    finalConfirmationPresent:Boolean(control)},
    control:field === 'title' ? title : field === 'body' ? body : verified ? control : null,
    root:document.documentElement};
}`;

export const JUEJIN_PUBLISHING_PROBE = (field?: 'title' | 'body') => `(${editorAndReceipts})(${JSON.stringify(field ?? '')})`;

const markdownWriter = String.raw`(element, {url,authorId,title,source}) => {
  const read = (${editorAndReceipts})('body');
  if (read.control !== element || !element.isConnected || read.data?.kind !== 'editor' || read.data.url !== url ||
      read.data.authorId !== authorId || read.data.title !== title || read.data.body !== '' || read.data.blocking ||
      read.data.hasMedia || read.data.panelReady || read.data.finalConfirmationPresent) return false;
  const editor = element.CodeMirror;
  editor.setValue(source);
  return editor.getValue() === source;
}`;

// This compiles only the fixed driver. Original Markdown is passed as data.
export const JUEJIN_WRITE_MARKDOWN = new Function(`return (${markdownWriter});`)() as
  (element: Element, input: { url: string; authorId: string; title: string; source: string }) => boolean;

const finalClickGate = String.raw`(element, {expected,timeout}) => {
  const read = ${editorAndReceipts};
  const matches = () => {
    const snapshot = read();
    if (snapshot.control !== element || !element.isConnected || snapshot.data?.kind !== 'editor') return false;
    const {observedAt, ...proof} = snapshot.data;
    return JSON.stringify(proof) === expected;
  };
  if (!matches()) return null;
  let status = 'armed';
  const release = () => {
    clearTimeout(expiry);
    window.removeEventListener('click', gate, true);
  };
  function gate(event) {
    let passes = false;
    try { passes = event.isTrusted && event.composedPath().includes(element) && matches(); }
    finally {
      status = passes ? 'allowed' : 'blocked';
      if (!passes) { event.preventDefault(); event.stopImmediatePropagation(); }
      release();
    }
  }
  // Leave a cleanup deadline even if the controller disconnects before release.
  const expiry = setTimeout(release, timeout + 10000);
  window.addEventListener('click', gate, true);
  return { status:()=>status, release };
}`;

// A native click still comes from Playwright. This fixed listener rejects UI drift during its pointer sequence.
export const JUEJIN_ARM_FINAL_CLICK = new Function(`return (${finalClickGate});`)() as
  (element: Element, input: { expected: string; timeout: number }) => { status(): string; release(): void } | null;

export const JUEJIN_ARTICLE_PROBE = String.raw`(() => {
  ${core}
  const url = siteUrl(location.href);
  const articleId = /^\/post\/([1-9]\d{18})\/?$/.exec(url?.pathname || '')?.[1];
  if (!articleId || url.search || url.hash) return null;
  const roots = all(document, 'article').filter(element => all(element,'.markdown-body,.article-content').length === 1 &&
    !element.closest('[class*="recommend"],aside'));
  if (roots.length !== 1) return null;
  const root = roots[0];
  const titles = all(root,'h1').filter(element => !element.closest('.markdown-body,.article-content,[class*="recommend"]'));
  const links = all(root,'.author-info a[href],.author-info-block a[href],.article-author a[href]')
    .filter(link => !link.closest('.markdown-body,.article-content,[class*="recommend"],aside'));
  const ids = new Set(links.map(author).filter(Boolean));
  const title = titles.length === 1 ? text(titles[0]) : '';
  if (ids.size !== 1 || !title || title.length > 300) return null;
  return {url:url.href,articleId,authorId:[...ids][0],title,observedAt:0};
})()`;
