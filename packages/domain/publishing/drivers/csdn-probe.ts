import { CSDN_IDENTITY_EXTRACTOR } from '../../../browser/identity/extractors.ts';
import { CSDN_PROBE_HELPERS } from './csdn-dom-source.ts';

export const CSDN_EDITOR_URL = 'https://editor.csdn.net/md/';
export const CSDN_MANAGEMENT_LIST = 'https://mp.csdn.net/mp_blog/manage/article';
export const CSDN_MARKDOWN_MEDIA_PATTERN = /!\s*\[|<\s*(?:img|video|picture|source|iframe|audio|object|embed)\b/i;
export type CsdnPreparationAction = 'activate_title' | 'fill_title' | 'fill_markdown' | 'open_settings' | 'open_tag_picker' |
  'fill_tag' | 'commit_tag' | 'close_tag_picker';
type PreparationState = {
  documentKey: string | null; titleEditable: boolean; settingsOpen: boolean; tagPickerOpen: boolean;
  tagInputValue: string | null; tagPickerClose: 'button' | 'escape' | null;
  actions: readonly CsdnPreparationAction[];
};

type RequiredField = { field: string; required: boolean; state: 'present' | 'missing' | 'unreadable' };
type Work = { title: string; articleId: string; authorId: string; url: string; status: string };
type ObservationBase = { url: string; authorId: string; observedAt: number };
export type CsdnEditorProbe = ObservationBase & {
  kind: 'editor'; title: string; body: string | null; editorModel: 'cledit' | 'codemirror6' | null;
  selectedTags: string[]; fieldChecks: RequiredField[]; markdownHasMedia: boolean; blocking: boolean;
  preparation?: PreparationState;
};
export type CsdnListProbe = ObservationBase & { kind: 'list'; ready: boolean; items: Work[] };
export type CsdnReceiptProbe = ObservationBase & { kind: 'acceptance'; title: string; text: string };
export type CsdnProbe = CsdnEditorProbe | CsdnListProbe | CsdnReceiptProbe;

/** Evaluated only by the internal browser capability, with no caller code or selectors. */
export const CSDN_PUBLISHING_PROBE = String.raw`(() => {
  ${CSDN_PROBE_HELPERS}
  const url = new URL(location.href);
  const editor = url.protocol === 'https:' && url.host === 'editor.csdn.net' && /^\/md\/?$/.test(url.pathname);
  const list = url.protocol === 'https:' && url.host === 'mp.csdn.net' && /^\/mp_blog\/manage\/article\/?$/.test(url.pathname);
  const acceptance = url.protocol === 'https:' && url.host === 'mp.csdn.net' && /^\/mp_blog\/creation\/success\/[1-9]\d{5,19}\/?$/.test(url.pathname);
  if (!editor && !list && !acceptance) return { data: null, control: null };

  const visible = element => {
    if (!element?.getClientRects().length) return false;
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (node.hidden || node.getAttribute('aria-hidden') === 'true' || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
    }
    return true;
  };
  const text = element => String(element?.innerText || element?.textContent || '').trim();
  const identity = (${CSDN_IDENTITY_EXTRACTOR})();
  const base = { url: url.origin + url.pathname, authorId: typeof identity.userId === 'string' && !identity.code ? identity.userId : '', observedAt: Date.now() };
  const signals = publishingDomSignals([document], ARTICLE_CONTENT_SELECTOR);
  const blocking = /请先登录|登录已过期|人机验证|验证码|加载失败|额度不足|次数已用完|操作过于频繁|账号异常/.test(signals.blockingText);

  if (list) {
    const items = [];
    const ids = new Set();
    const cards = new Map();
    for (const link of Array.from(document.querySelectorAll('a[href]')).filter(visible).slice(0, 4000)) {
      let href;
      try { href = new URL(link.href); } catch { continue; }
      if (href.protocol !== 'https:' || href.host !== 'blog.csdn.net' || href.username || href.password) continue;
      const match = /^\/([A-Za-z0-9_-]{1,100})\/article\/details\/([1-9]\d{5,19})\/?$/.exec(href.pathname);
      if (!match || !base.authorId || match[1] !== base.authorId) continue;
      const card = link.closest('[class*="article-item"],[class*="article-list-item"],[class*="article-card"],tr,li');
      if (!card) continue;
      if (!cards.has(card)) cards.set(card, new Set());
      cards.get(card).add(match[2]);
      const title = text(card.querySelector('[class*="title"]')) || text(link);
      if (!title || title.length > 300 || ids.has(match[2])) continue;
      ids.add(match[2]);
      items.push({ title, articleId: match[2], authorId: match[1], url: href.origin + href.pathname, status: publicationCardStatus(card, title) });
    }
    const ambiguous = [...cards.values()].some(entries => entries.size > 1);
    const explicitEmpty = Array.from(document.querySelectorAll('[class*="empty"],[role="status"]')).filter(visible)
      .some(element => /^(?:暂无文章|暂无内容|暂无数据|还没有文章)[。！]?\s*$/.test(text(element)) && !element.closest(ARTICLE_CONTENT_SELECTOR));
    return { data: { ...base, kind: 'list', ready: Boolean(base.authorId && !blocking && !signals.busy && !ambiguous && (items.length || explicitEmpty)),
      items: items.slice(0, 100) }, control: null };
  }

  if (acceptance) {
    const headings = Array.from(document.querySelectorAll('h1,h2,[class*="success"] [class*="title"],[class*="result"] [class*="title"]'))
      .filter(element => visible(element) && !element.closest(ARTICLE_CONTENT_SELECTOR)).map(text).filter(Boolean);
    const titles = [...new Set(headings.filter(value => !/发布成功|正在审核|提交成功/.test(value) && value.length <= 300))];
    const messages = Array.from(document.querySelectorAll('[role="status"],[role="alert"],h1,h2,[class*="success"] [class*="desc"],[class*="result"] [class*="desc"]'))
      .filter(element => visible(element) && !element.closest(ARTICLE_CONTENT_SELECTOR)).map(text);
    const accepted = !blocking && messages.some(value => /发布成功[！!]?\s*正在审核中/.test(value));
    return { data: { ...base, kind: 'acceptance', title: titles.length === 1 ? titles[0] : '', text: accepted ? '发布成功！正在审核中' : '' }, control: null };
  }

  const titleInputs = Array.from(document.querySelectorAll('input.article-bar__title,input.article-bar__title-input')).filter(visible);
  const display = Array.from(document.querySelectorAll('.article-bar__title-display')).filter(visible);
  const title = titleInputs.length === 1 ? titleInputs[0].value.trim() : !titleInputs.length && display.length === 1 ? text(display[0]) : '';
  const editors = Array.from(document.querySelectorAll('.cm-content,pre.editor__inner')).filter(visible);
  let body = null, editorModel = null, documentKey = null, bodyTarget = null;
  if (editors.length === 1) {
    const element = editors[0];
    const model = findCsdnMarkdownModel(element);
    const view = model ? null : findCodeMirror6View(element);
    const candidate = model?.content.text ?? view?.state.doc.toString();
    if (typeof candidate === 'string' && candidate.length <= 50_001) {
      body = candidate;
      editorModel = model ? 'cledit' : 'codemirror6';
      documentKey = model ? model.content.id : null;
      if (model || typeof view?.dispatch === 'function' && view.contentDOM === element && element.isContentEditable && !view.state.readOnly) {
        bodyTarget = element;
      }
    }
  }
  const tags = csdnTagState(document);
  const fieldChecks = csdnRequiredFieldChecks(document, tags).map(check => ({ field: check.field, required: check.required,
    state: !check.observed ? 'unreadable' : check.missing ? 'missing' : 'present' }));
  const dialogs = [...new Set(Array.from(document.querySelectorAll('.modal__publish-article,[role="dialog"]'))
    .filter(element => visible(element) && element.querySelector('.tag__btn-tag') && /文章标签/.test(text(element))))];
  const root = dialogs.find(element => !dialogs.some(other => other !== element && element.contains(other)));
  const unrelated = root && dialogs.some(element => element !== root && !element.contains(root) && !root.contains(element));
  const targets = root && !unrelated && !tags.tagPickerOpen && !blocking && !signals.busy ?
    Array.from(root.querySelectorAll('button')).filter(element => visible(element) && !element.disabled && element.getAttribute('aria-disabled') !== 'true' &&
      text(element).replace(/\s+/g, '') === '发布文章' && !element.closest('[role="listbox"],[role="option"],.el-tag,[class*="suggestion"],[class*="autocomplete"]')) : [];
  const control = targets.length === 1 ? targets[0] : null;
  const markdownHasMedia = typeof body === 'string' && ${CSDN_MARKDOWN_MEDIA_PATTERN}.test(body);
  const preparationTargets = {};
  const unique = (selector, matches, scope = document) => {
    const candidates = Array.from(scope.querySelectorAll(selector)).filter(element => visible(element) && matches(element));
    return candidates.length === 1 ? candidates[0] : null;
  };
  const interactive = element => !element.closest('[inert],[aria-disabled="true"]') && !element.disabled;
  const opensUi = element => {
    const defaultControl = element.closest('button,input,a[href],label');
    return interactive(element) && (!defaultControl || defaultControl instanceof HTMLButtonElement &&
      interactive(defaultControl) && (!defaultControl.form || defaultControl.type === 'button'));
  };
  const titleInput = titleInputs.length === 1 && titleInputs[0].type === 'text' && interactive(titleInputs[0]) && !titleInputs[0].readOnly ? titleInputs[0] : null;
  const modal = element => element.closest('dialog,[role="dialog"],.modal__publish-article');
  const anyModal = Array.from(document.querySelectorAll('dialog[open],[role="dialog"],.modal__publish-article')).some(visible);
  let tagInputValue = null, tagPickerClose = null;
  if (!blocking && !signals.busy && base.authorId) {
    if (!anyModal) {
      if (!titleInputs.length && display.length === 1 && opensUi(display[0])) preparationTargets.activate_title = display[0];
      if (titleInput) preparationTargets.fill_title = titleInput;
      if (bodyTarget && interactive(bodyTarget)) preparationTargets.fill_markdown = bodyTarget;
      const settings = unique('button.btn-publish', element => opensUi(element) && !modal(element) &&
        !element.closest(ARTICLE_CONTENT_SELECTOR) && text(element).replace(/\s+/g, '') === '发布文章');
      if (settings) preparationTargets.open_settings = settings;
    } else if (root && !unrelated) {
      const add = unique('.tag__btn-tag', element => opensUi(element) && /^添加(?:文章)?标签$/.test(text(element).replace(/\s+/g, '')), root);
      if (add && !tags.tagPickerOpen) preparationTargets.open_tag_picker = add;
      const picker = tags.tagSearchElement;
      if (picker instanceof HTMLInputElement && ['text', 'search'].includes(picker.type) && root.contains(picker) &&
          interactive(picker) && !picker.form && !picker.closest('form') && !picker.readOnly) {
        tagInputValue = picker.value;
        preparationTargets.fill_tag = picker;
        if (document.activeElement === picker && picker.value.trim()) preparationTargets.commit_tag = picker;
      }
      if (tags.tagPickerOpen) {
        if (tags.tagCloseElement && root.contains(tags.tagCloseElement) && opensUi(tags.tagCloseElement)) {
          preparationTargets.close_tag_picker = tags.tagCloseElement;
          tagPickerClose = 'button';
        } else if (preparationTargets.fill_tag && document.activeElement === picker) {
          preparationTargets.close_tag_picker = picker;
          tagPickerClose = 'escape';
        }
      }
    }
  }
  return { data: { ...base, kind: 'editor', title, body, editorModel,
    selectedTags: tags.selectedTags || [], fieldChecks, markdownHasMedia, blocking: Boolean(blocking || signals.busy),
    preparation: { documentKey, titleEditable: Boolean(titleInput), settingsOpen: Boolean(root && !unrelated),
      tagPickerOpen: Boolean(tags.tagPickerOpen), tagInputValue, tagPickerClose, actions: Object.keys(preparationTargets) }
  }, control, preparationTargets };
})()`;
