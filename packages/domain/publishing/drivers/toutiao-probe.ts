// SPDX-License-Identifier: AGPL-3.0-only
// Fixed Toutiao observations adapted from ct-jaryn/jaryn-browser-agent @ d062bbeafb58609250ef8d6c083f1892ab9efadb.
// See management/relay/lib/agent/{publishing-runtime,site-packs,account-identity}.js in that revision.
import { TOUTIAO_IDENTITY_EXTRACTOR } from '../../../browser/identity/extractors.ts';
import { CSDN_PROBE_HELPERS } from './csdn-dom-source.ts';

export const TOUTIAO_MANAGEMENT_LIST = 'https://mp.toutiao.com/profile_v4/graphic/articles';
export const TOUTIAO_PUBLISH_EDITOR = 'https://mp.toutiao.com/profile_v4/graphic/publish';

type ObservationBase = { url: string; authorId: string; observedAt: number };
export type ToutiaoWork = { title: string; titleComplete: boolean; articleId: string; status: string; authorId: string };
type CheckboxState = 'absent' | 'checked' | 'unchecked' | 'ambiguous';
export type ToutiaoEditorProbe = ObservationBase & {
  kind: 'editor'; title: string; body: string | null; hasInlineMedia: boolean; noCoverSelected: boolean;
  exclusivity: CheckboxState; microPost: CheckboxState; blocking: boolean;
  previewMaySubmit: true; finalConfirmationPresent: boolean;
};
export type ToutiaoListProbe = ObservationBase & { kind: 'list'; ready: boolean; complete: boolean; items: ToutiaoWork[] };
export type ToutiaoProbe = ToutiaoEditorProbe | ToutiaoListProbe;
export type ToutiaoArticleProof = ObservationBase & { articleId: string; title: string; body: string };

// The generic signal and status helpers have no platform-specific effects.
const genericHelpers = CSDN_PROBE_HELPERS.slice(CSDN_PROBE_HELPERS.indexOf('function publishingDomSignals'));
const paragraphHelpers = String.raw`
  const visible = element => {
    if (!element?.getClientRects().length) return false;
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (node.hidden || node.inert || node.getAttribute('aria-hidden') === 'true' || style.display === 'none' ||
          style.visibility !== 'visible' || style.opacity === '0') return false;
    }
    return true;
  };
  const bodyText = (root, widgets = '') => {
    if (!root || Array.from(root.childNodes).some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim())) return null;
    const blocks = Array.from(root.children).filter(element => !widgets || !element.matches(widgets));
    if (!blocks.length || blocks.some(element => !visible(element) || element.tagName !== 'P' ||
        element.childElementCount > 0 && (element.childElementCount !== 1 || element.firstElementChild.tagName !== 'BR' || element.textContent))) return null;
    const body = blocks.map(element => String(element.textContent || '')).join('\n');
    return body && body.length <= 50_000 ? body : null;
  };
`;

/** Read-only capability source. The fixed browser port accepts no caller expressions or selectors. */
export const TOUTIAO_PUBLISHING_PROBE = String.raw`(() => {
  ${genericHelpers}
  ${paragraphHelpers}
  const url = new URL(location.href);
  if (url.protocol !== 'https:' || url.host !== 'mp.toutiao.com' || url.username || url.password) return { data: null, control: null };
  const list = /^\/profile_v4\/graphic\/articles\/?$/.test(url.pathname);
  const editor = /^\/profile_v4\/graphic\/publish\/?$/.test(url.pathname) && !url.search && !url.hash;
  if (!list && !editor) return { data: null, control: null };

  const text = element => String(element?.innerText || element?.textContent || '').trim();
  const identity = (${TOUTIAO_IDENTITY_EXTRACTOR})();
  const trustedIdentityLinks = new Set(Array.from(document.querySelectorAll('a[href]')).filter(link =>
    visible(link) && !!link.closest('header,nav,[class*="header"],[class*="user-info"],[class*="account"]') &&
    !link.closest('article,[data-article-id],[class*="article-item"],[class*="article-card"],[contenteditable="true"],.ProseMirror,[role="dialog"]'))
    .flatMap(link => {
      let href;
      try { href = new URL(link.href); } catch { return []; }
      if (href.protocol !== 'https:' || !['www.toutiao.com', 'toutiao.com'].includes(href.host) || href.username || href.password) return [];
      return /^\/c\/user\/(\d+|token\/[A-Za-z0-9_-]+)\/?$/.exec(href.pathname)?.slice(1) || [];
    }));
  const authorId = !identity.code && trustedIdentityLinks.size === 1 && trustedIdentityLinks.has(identity.userId) ? identity.userId : '';
  const base = { url: url.origin + url.pathname, authorId, observedAt: Date.now() };
  const signals = publishingDomSignals([document], ARTICLE_CONTENT_SELECTOR);
  const errorPattern = /请先登录|登录已过期|登录后继续|人机验证|验证码|加载失败|今日发文已达.{0,24}上限|请完成封面图设置/;
  const blocking = signals.busy || errorPattern.test(signals.blockingText) || Array.from(document.querySelectorAll('[class*="notice"],[class*="limit"],[class*="tip"]'))
    .filter(element => visible(element) && !element.closest(ARTICLE_CONTENT_SELECTOR)).some(element => errorPattern.test(text(element).slice(0, 300)));

  if (list) {
    const items = new Map();
    const cards = new Map();
    let inconsistent = false;
    const cardSelector = '[class*="article-item"],[class*="content-item"],[class*="article-card"],tr,li';
    const links = Array.from(document.querySelectorAll('a[href]')).filter(visible);
    const allTabs = Array.from(document.querySelectorAll('[role="tab"],[class*="tab-item"],[class*="tabs-header"] button'))
      .filter(element => visible(element) && /^(?:全部|已发布|审核中|未通过)$/.test(text(element)));
    const selected = allTabs.filter(element => element.getAttribute('aria-selected') === 'true' || /(?:^|[-_ ])active(?:$|[-_ ])/.test(String(element.className || '')));
    const filtered = selected.length > 1 || selected.some(element => text(element) !== '全部') || (allTabs.length > 0 && selected.length === 0) ||
      ['status', 'publish_status', 'filter'].some(key => url.searchParams.has(key) && !['', 'all'].includes(url.searchParams.get(key)));
    for (const link of links.slice(0, 4000)) {
      let href;
      try { href = new URL(link.href); } catch { continue; }
      if (href.protocol !== 'https:' || href.username || href.password) continue;
      let id = '';
      if (href.host === 'mp.toutiao.com' && /^\/profile_v4\/graphic\/(?:preview|publish)\/?$/.test(href.pathname)) {
        const ids = href.searchParams.getAll('pgc_id');
        if (ids.length === 1 && /^\d{19}$/.test(ids[0])) id = ids[0];
      } else if (['toutiao.com', 'www.toutiao.com'].includes(href.host)) {
        id = /^\/(?:article|item)\/(\d{19})\/?$/.exec(href.pathname)?.[1] || '';
      }
      if (!id) continue;
      const card = link.closest(cardSelector);
      if (!card || card.closest('header,nav,aside,[role="dialog"]')) continue;
      const titleNodes = Array.from(card.querySelectorAll('[class*="title"]')).filter(visible);
      const titles = titleNodes.map(element => {
        const display = text(element);
        const full = element.getAttribute('title')?.trim();
        return full && /(?:…|\.{3})$/.test(display) && full.startsWith(display.replace(/(?:…|\.{3})+$/, '')) ? full : display;
      }).filter(Boolean);
      const uniqueTitles = [...new Set(titles)];
      const title = uniqueTitles.length === 1 ? uniqueTitles[0] : uniqueTitles.length ? '' : text(link);
      if (!title || title.length > 300) { inconsistent = true; continue; }
      const titleComplete = uniqueTitles.length === 1 && !/(?:…|\.{3})$/.test(title);
      if (!cards.has(card)) cards.set(card, new Set());
      cards.get(card).add(id);
      const status = publicationCardStatus(card, title);
      const previous = items.get(id);
      if (previous && (previous.title !== title || previous.status !== status || previous.titleComplete !== titleComplete)) inconsistent = true;
      if (!previous) items.set(id, { title, titleComplete, articleId: id, status, authorId });
    }
    const explicitEmpty = Array.from(document.querySelectorAll('[class*="empty"],[role="status"]')).filter(visible)
      .some(element => /^(?:暂无作品|暂无内容|暂无文章|还没有发布过作品)[。！]?\s*$/.test(text(element)) && !element.closest(ARTICLE_CONTENT_SELECTOR));
    const ambiguousCards = [...cards.values()].some(ids => ids.size > 1);
    const ready = Boolean(authorId && !blocking && !filtered && !inconsistent && !ambiguousCards && links.length <= 4000 && items.size <= 100 && (items.size || explicitEmpty));
    const totals = new Set(Array.from(document.querySelectorAll('[class*="pagination"],[class*="list-total"],[class*="article-total"]'))
      .filter(element => visible(element) && !element.closest(ARTICLE_CONTENT_SELECTOR)).flatMap(element =>
        Array.from(text(element).matchAll(/(?:^|\n)\s*共\s*(\d{1,6})\s*(?:条|篇)(?:作品|内容|文章)?(?=\s|$)/g), match => Number(match[1]))));
    const rows = [...items.values()];
    const selectedAll = selected.length === 1 && text(selected[0]) === '全部';
    const listCards = Array.from(document.querySelectorAll('[class*="article-item"],[class*="content-item"],[class*="article-card"]'))
      .filter(card => visible(card) && !card.closest('header,nav,aside,[role="dialog"]') &&
        card.querySelector('[class*="title"]'));
    const morePages = Array.from(document.querySelectorAll('[class*="pagination"] button,[class*="pagination"] a,[class*="pagination"] [role="button"]'))
      .some(element => visible(element) && !element.disabled && element.getAttribute('aria-disabled') !== 'true' &&
        !element.closest('[aria-disabled="true"],[class*="disabled"]') &&
        (/^(?:下一页|加载更多|[2-9]|[1-9]\d+)$/.test(text(element)) || element.getAttribute('aria-label') === '下一页' || element.getAttribute('rel') === 'next'));
    const complete = Boolean(ready && !url.search && !url.hash && selectedAll && !morePages && listCards.every(card => cards.has(card)) && (
      items.size === 0 && explicitEmpty && (!totals.size || totals.size === 1 && totals.has(0)) ||
      !explicitEmpty && totals.size === 1 && totals.has(items.size) && rows.every(item => item.titleComplete && item.status)));
    return { data: { ...base, kind: 'list', ready, complete, items: rows.slice(0, 100) }, control: null };
  }

  const inputs = Array.from(document.querySelectorAll('textarea,input[type="text"],input:not([type])'))
    .filter(element => visible(element) && /文章标题/.test(element.getAttribute('placeholder') || element.getAttribute('aria-label') || '') && !element.closest('[role="dialog"]'));
  const title = inputs.length === 1 ? String(inputs[0].value || '') : '';
  const editors = Array.from(document.querySelectorAll('.ProseMirror[contenteditable="true"],.syl-editor[contenteditable="true"]'))
    .filter(element => visible(element) && !element.closest('[role="dialog"]'));
  const roots = editors.filter(element => !editors.some(other => other !== element && element.contains(other)));
  const bodyRoot = roots.length === 1 ? roots[0] : null;
  const hasInlineMedia = Boolean(bodyRoot?.querySelector('img,video,picture,iframe,embed,figure'));
  const body = bodyText(bodyRoot, '.ProseMirror-widget,.syl-placeholder');
  const settings = 'label,.byte-checkbox-inner-text,.exclusive-checkbox-wraper';
  const noCover = Array.from(document.querySelectorAll('label')).filter(element => visible(element) && text(element).replace(/\s+/g, '') === '无封面')
    .flatMap(element => {
      const input = element.control || element.querySelector('input[type="radio"]');
      return input?.type === 'radio' ? [input] : [];
    });
  const noCoverSelected = noCover.length === 1 && noCover[0].checked === true;
  const checkboxState = (labels, wrapper) => {
    const matches = Array.from(document.querySelectorAll(settings)).filter(element => visible(element) &&
      !element.closest(ARTICLE_CONTENT_SELECTOR) && (labels.includes(text(element).replace(/\s+/g, '')) || wrapper && element.matches(wrapper)));
    if (!matches.length) return 'absent';
    const controls = new Set();
    for (const match of matches) {
      const label = match.closest('label');
      const inputs = match.querySelectorAll('input[type="checkbox"]');
      const input = label?.control || (inputs.length === 1 ? inputs[0] : null);
      if (!input || input.tagName !== 'INPUT' || input.type !== 'checkbox') return 'ambiguous';
      controls.add(input);
    }
    return controls.size === 1 ? ([...controls][0].checked ? 'checked' : 'unchecked') : 'ambiguous';
  };
  const exclusivity = checkboxState(['声明首发', '头条首发'], '.exclusive-checkbox-wraper');
  const microPost = checkboxState(['同时发微头条']);

  const confirm = Array.from(document.querySelectorAll('button,[role="button"]'))
    .filter(element => visible(element) && !element.disabled && element.getAttribute('aria-disabled') !== 'true' &&
      text(element).replace(/\s+/g, '') === '确认发布' && !!element.closest('[role="dialog"],.byte-modal,.byte-modal-content') &&
      !element.closest(ARTICLE_CONTENT_SELECTOR));
  const finalConfirmationPresent = confirm.length === 1 && !blocking;
  return { data: { ...base, kind: 'editor', title, body, hasInlineMedia, noCoverSelected, exclusivity, microPost, blocking,
    previewMaySubmit: true, finalConfirmationPresent }, control: finalConfirmationPresent ? confirm[0] : null };
})()`;

/** The article must independently expose its own author and full plain paragraphs. */
export const TOUTIAO_ARTICLE_PROBE = String.raw`(() => {
  ${paragraphHelpers}
  const url = new URL(location.href);
  const articleId = /^\/(?:article|item)\/(\d{19})\/?$/.exec(url.pathname)?.[1];
  if (url.origin !== 'https://www.toutiao.com' || url.username || url.password || url.search || url.hash || !articleId) return null;
  const articles = Array.from(document.querySelectorAll('article')).filter(visible);
  if (articles.length !== 1) return null;
  const article = articles[0];
  const titles = Array.from(article.querySelectorAll('h1')).filter(visible);
  const bodies = Array.from(article.querySelectorAll('.article-content,[class*="article-content"],[class*="article-body"]'))
    .filter(element => visible(element) && Array.from(element.children).some(child => child.tagName === 'P'));
  if (titles.length !== 1 || bodies.length !== 1) return null;
  const bodyRoot = bodies[0];
  if (Array.from(article.querySelectorAll('button,[role="button"],[role="alert"]')).filter(visible).some(element =>
    /展开全文|阅读全文|打开.{0,12}看全文|登录后查看/.test(String(element.innerText || '').trim()))) return null;
  const authorLinks = Array.from(article.querySelectorAll('a[href]')).filter(link => visible(link) && !bodyRoot.contains(link) &&
    !!link.closest('header,[class*="article-meta"],[class*="article-author"],[class*="author-info"],[class*="author-name"]'));
  const authors = new Set(authorLinks.flatMap(link => {
    const href = new URL(link.href);
    if (href.origin !== 'https://www.toutiao.com' || href.username || href.password) return [];
    return /^\/c\/user\/(\d+|token\/[A-Za-z0-9_-]+)\/?$/.exec(href.pathname)?.slice(1) || [];
  }));
  const title = String(titles[0].textContent || '').trim();
  const body = bodyText(bodyRoot);
  if (authors.size !== 1 || !title || title.length > 300 || body === null) return null;
  return { url: url.href, articleId, authorId: [...authors][0], title, body, observedAt: Date.now() };
})()`;
