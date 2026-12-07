import type { CDPSession, Frame } from 'playwright-core';

type ErrorCode = 'invalid_args' | 'policy_denied' | 'browser_script_unsupported';

export class BrowserExpressionError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'BrowserExpressionError';
    this.code = code;
  }
}

const invalid = () => new BrowserExpressionError('invalid_args', '表达式或 CSS 选择器格式无效。');
const denied = () => new BrowserExpressionError('policy_denied', '当前表达式涉及受保护的页面数据。');
const unsupported = () => new BrowserExpressionError('browser_script_unsupported', '当前仅支持固定的只读表达式，请使用 read_page 或 query_elements。');

const fixed = {
  'document.title': 'title',
  'location.href': 'location',
  'window.location.href': 'location',
  'innerWidth': 'width',
  'window.innerWidth': 'width',
  'innerHeight': 'height',
  'window.innerHeight': 'height',
  'scrollX': 'scrollX',
  'window.scrollX': 'scrollX',
  'pageXOffset': 'scrollX',
  'window.pageXOffset': 'scrollX',
  'scrollY': 'scrollY',
  'window.scrollY': 'scrollY',
  'pageYOffset': 'scrollY',
  'window.pageYOffset': 'scrollY',
  'document.documentElement.scrollHeight': 'scrollHeight',
  'document.body.scrollHeight': 'bodyHeight',
  'document.documentElement.scrollWidth': 'scrollWidth',
  'document.body.scrollWidth': 'bodyWidth',
  'document.body.innerText': 'bodyText',
  'document.body.textContent': 'bodyContent',
} as const;

type ElementProperty = 'innerText' | 'textContent' | 'href' | 'checked' | 'disabled' | 'value';
type RectProperty = 'x' | 'y' | 'width' | 'height' | 'top' | 'left' | 'right' | 'bottom';
type Operation = { kind: (typeof fixed)[keyof typeof fixed] }
  | { kind: 'count'; selector: string }
  | { kind: 'property'; selector: string; property: ElementProperty }
  | { kind: 'attribute'; selector: string; attribute: string }
  | { kind: 'rect'; selector: string; field?: RectProperty };

const publicAttributes = new Set([
  'alt', 'aria-checked', 'aria-current', 'aria-describedby', 'aria-disabled', 'aria-expanded', 'aria-hidden', 'aria-label',
  'aria-labelledby', 'aria-pressed', 'aria-readonly', 'aria-required', 'aria-selected', 'checked', 'class', 'disabled',
  'for', 'hidden', 'href', 'id', 'name', 'placeholder', 'readonly', 'rel', 'required', 'role', 'title', 'type',
]);
const publicPseudos = new Set([
  'checked', 'disabled', 'empty', 'enabled', 'first-child', 'first-of-type', 'focus', 'focus-visible', 'focus-within',
  'hover', 'is', 'last-child', 'last-of-type', 'not', 'nth-child', 'nth-last-child', 'nth-last-of-type',
  'nth-of-type', 'only-child', 'only-of-type', 'optional', 'read-only', 'read-write', 'required', 'root', 'scope', 'where',
]);
const structuralValues = new Map([
  ['role', new Set(['alert', 'alertdialog', 'article', 'button', 'checkbox', 'combobox', 'dialog', 'form', 'heading',
    'img', 'link', 'list', 'listbox', 'listitem', 'main', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'navigation',
    'option', 'progressbar', 'radio', 'radiogroup', 'row', 'search', 'slider', 'spinbutton', 'status', 'switch',
    'tab', 'table', 'tablist', 'tabpanel', 'textbox', 'toolbar', 'tooltip', 'tree', 'treeitem'])],
  ['type', new Set(['button', 'checkbox', 'color', 'date', 'datetime-local', 'email', 'file', 'hidden', 'image', 'month',
    'number', 'password', 'radio', 'range', 'reset', 'search', 'submit', 'tel', 'text', 'time', 'url', 'week'])],
  ['aria-checked', new Set(['true', 'false', 'mixed'])],
  ['aria-pressed', new Set(['true', 'false', 'mixed'])],
  ...['aria-disabled', 'aria-expanded', 'aria-hidden', 'aria-readonly', 'aria-required', 'aria-selected']
    .map(name => [name, new Set(['true', 'false'])] as const),
] as const);
const quoted = String.raw`("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*')`;
const query = new RegExp(String.raw`^document\s*\.\s*(querySelectorAll|querySelector)\s*\(\s*${quoted}\s*\)\s*(?:\?\.|\.)\s*(.+)$`, 's');
const attributeRead = new RegExp(String.raw`^getAttribute\s*\(\s*${quoted}\s*\)$`);

function parseLiteral(quotedText: string): string {
  try {
    if (quotedText.startsWith('"')) return JSON.parse(quotedText);
    const content = quotedText.slice(1, -1).replace(/\\.|"/g, value => value === "\\'" ? "'" : value === '"' ? '\\"' : value);
    return JSON.parse('"' + content + '"');
  } catch { throw invalid(); }
}

function validateSelector(selector: string): void {
  if (!selector.trim() || selector.length > 2_000 || !selector.isWellFormed() || /[\u0000-\u001f\u007f]/.test(selector)) throw invalid();
  // CSS selectors are read capabilities. Exact enumerated state predicates
  // cannot be used to recover hidden arbitrary attribute values by guessing prefixes.
  if (selector.includes('\\') || selector.includes('/*')) throw denied();
  const remainder = selector.replace(/\[\s*([a-z][a-z0-9-]*)\s*(?:([~|^$*]?=)\s*("[^"]*"|'[^']*'|[-\w]+)\s*[is]?\s*)?\]/gi,
    (_clause, name: string, comparator: string | undefined, value: string | undefined) => {
      const attribute = name.toLowerCase();
      if (!publicAttributes.has(attribute)) throw denied();
      if (comparator && (comparator !== '=' || !structuralValues.get(attribute)?.has((value ?? '').replace(/^['"]|['"]$/g, '').toLowerCase()))) {
        throw denied();
      }
      return '';
    });
  if (/[\[\]]|::/.test(remainder)) throw denied();
  // Ordinary positional arithmetic is safe. Sibling combinators and filtered
  // positions could let a visible match expose a protected neighbor.
  const simplePositions = remainder.replace(/:nth-(?:last-)?(?:child|of-type)\(\s*(?:odd|even|[+-]?\d+|[+-]?\d*n(?:\s*[+-]\s*\d+)?)\s*\)/gi, '');
  if (/[+~|]|:nth-(?:last-)?(?:child|of-type)\s*\(/i.test(simplePositions)) throw denied();
  for (const match of remainder.matchAll(/:([a-z-][a-z0-9-]*)/gi)) {
    if (!publicPseudos.has(match[1].toLowerCase())) throw denied();
  }
}

export function parseBrowserExpression(expression: string): Operation {
  if (typeof expression !== 'string' || expression.length > 4_096 || !expression.trim()) throw invalid();
  const text = expression.trim().replace(/;$/, '').trim();
  if (!text) throw invalid();
  const constant = text.replace(/\s*\.\s*/g, '.');
  if (Object.hasOwn(fixed, constant)) return { kind: fixed[constant as keyof typeof fixed] };
  const call = query.exec(text);
  if (call) {
    const [, method, literal, member] = call;
    const selector = parseLiteral(literal);
    validateSelector(selector);
    if (method === 'querySelectorAll') {
      if (member === 'length') return { kind: 'count', selector };
      throw unsupported();
    }
    if (/^(innerText|textContent|href|checked|disabled|value)$/.test(member)) {
      return { kind: 'property', selector, property: member as ElementProperty };
    }
    const attribute = attributeRead.exec(member);
    if (attribute) {
      const key = parseLiteral(attribute[1]).toLowerCase();
      if (!publicAttributes.has(key)) throw denied();
      return { kind: 'attribute', selector, attribute: key };
    }
    const rect = /^getBoundingClientRect\s*\(\s*\)(?:\s*\.\s*(x|y|width|height|top|left|right|bottom))?$/.exec(member);
    if (rect) return { kind: 'rect', selector, ...(rect[1] ? { field: rect[1] as RectProperty } : {}) };
  }
  if (/\b(cookie|localStorage|sessionStorage|indexedDB|fetch|XMLHttpRequest|WebSocket)\b/.test(text)) throw denied();
  throw unsupported();
}

type Projection = { status: 'ok'; value: unknown } | { status: 'blocked' | 'bad-selector' | 'frame-changed' };

// Sent as fixed source to an isolated Chromium world. The caller's input is
// only a recognized operation and its data, never executable source.
function project(operation: Operation, expectedUrl: string): Projection {
  const output = (value: unknown): Projection => ({ status: 'ok', value });
  const blocked: Projection = { status: 'blocked' };
  const maxText = 12_000;
  const maxUrl = 4_096;
  const clip = (value: string, limit = maxText) => value.slice(0, limit).toWellFormed();
  const privateParameter = /^(?:access[-_]?token|refresh[-_]?token|id[-_]?token|token|api[-_]?key|auth[-_]?token|authorization|session[-_]?id|oauth[-_]?code|code|signature|sig|password|credential|x-amz-signature)$/i;
  const safeUrl = (raw: string, preserveRelative = false) => {
    try {
      const url = new URL(raw, document.baseURI);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
      const fragmentParams = new URLSearchParams(url.hash.slice(1).split('?').pop());
      if ([...url.searchParams.keys(), ...fragmentParams.keys()].some(key => privateParameter.test(key))) return null;
      return clip(preserveRelative ? raw : url.href, maxUrl);
    } catch { return null; }
  };
  if (location.href !== expectedUrl) return { status: 'frame-changed' };
  if (operation.kind === 'title') return output(clip(document.title, 512));
  if (operation.kind === 'location') return output(location.href === 'about:blank' || location.href === 'about:srcdoc'
    ? location.href : safeUrl(location.href));
  if (operation.kind === 'width') return output(innerWidth);
  if (operation.kind === 'height') return output(innerHeight);
  if (operation.kind === 'scrollX') return output(scrollX);
  if (operation.kind === 'scrollY') return output(scrollY);
  if (operation.kind === 'scrollWidth') return output(document.documentElement?.scrollWidth ?? 0);
  if (operation.kind === 'scrollHeight') return output(document.documentElement?.scrollHeight ?? 0);
  if (operation.kind === 'bodyWidth') return output(document.body?.scrollWidth ?? 0);
  if (operation.kind === 'bodyHeight') return output(document.body?.scrollHeight ?? 0);

  const hidden = new WeakMap<Element, boolean>();
  const privateMarker = '[data-private],[data-sensitive],[data-secret],[data-redact]';
  const privateHint = /pass(?:word|phrase|code|wd)|credential|secret|token|api[-_ ]?key|access[-_ ]?key|authorization|one[-_ ]?time|verification|验证码|密码|一次性|user[-_ ]?name|otp|(?:^|[\W_])(?:pin|cvv|cvc|ssn|cc|mfa|2fa)(?:[\W_]|$)|card[-_ ]?(?:num|number)|social[-_ ]?security/i;
  const sensitiveLabel = (text: string | null | undefined) => !!text && (text.length > 512 || privateHint.test(text));
  const privateInput = (element: Element) => {
    const native = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement;
    if (!native && !element.matches('[contenteditable]:not([contenteditable="false" i]),[role="textbox"]')) return false;
    if (element instanceof HTMLInputElement && ['password', 'hidden', 'file', 'email', 'tel'].includes(element.type) ||
        ['id', 'name', 'autocomplete', 'placeholder', 'aria-label'].some(name => sensitiveLabel(element.getAttribute(name)))) return true;
    const labels = native ? element.labels : null;
    if (labels && (labels.length > 8 || Array.from(labels).some(label => sensitiveLabel(label.textContent)))) return true;
    const labelIds = element.getAttribute('aria-labelledby');
    if (!labelIds) return false;
    if (labelIds.length > 512) return true;
    const ids = labelIds.trim().split(/\s+/);
    const scope = element.getRootNode();
    return ids.length > 8 || (scope instanceof Document || scope instanceof ShadowRoot) &&
      ids.some(id => sensitiveLabel(scope.getElementById(id)?.textContent));
  };
  const invisible = (element: Element): boolean => {
    const cached = hidden.get(element);
    if (cached !== undefined) return cached;
    const checked: Element[] = [];
    let result = false;
    for (let node: Element | null = element; node; node = node.parentElement) {
      const prior = hidden.get(node);
      if (prior !== undefined) { result = prior; break; }
      checked.push(node);
      if (node.matches('script,style,template,noscript,[hidden],[aria-hidden="true" i],' + privateMarker) ||
          privateInput(node)) { result = true; break; }
      const style = getComputedStyle(node);
      const clipped = /^rect\(([-\d.]+)px,\s*([-\d.]+)px,\s*([-\d.]+)px,\s*([-\d.]+)px\)$/.exec(style.clip);
      if (style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none' ||
          style.opacity === '0' || style.contentVisibility === 'hidden' || style.clipPath === 'inset(50%)' ||
          clipped && (Number(clipped[2]) <= Number(clipped[4]) || Number(clipped[3]) <= Number(clipped[1])) ||
          checked.length >= 128) { result = true; break; }
    }
    for (const node of checked) hidden.set(node, result);
    return result;
  };
  const painted = (element: Element) => {
    if (invisible(element)) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  function visibleText(root: Element, rendered: boolean): string {
    const walker = document.createTreeWalker(root, rendered ? NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT : NodeFilter.SHOW_TEXT);
    let text = '';
    let previousBlock: Element | null = null;
    const range = document.createRange();
    for (let count = 0; count < 20_000 && text.length < maxText && walker.nextNode(); count++) {
      const node = walker.currentNode;
      if (node instanceof HTMLBRElement && !invisible(node)) text += '\n';
      if (!(node instanceof Text)) continue;
      const parent = node.parentElement;
      if (!parent || !node.length || invisible(parent) || parent.closest('textarea,select,input')) continue;
      range.setStart(node, 0);
      range.setEnd(node, Math.min(node.length, maxText - text.length));
      if (!Array.from(range.getClientRects()).some(rect => rect.width > 0 && rect.height > 0)) continue;
      if (rendered) {
        let block = parent;
        while (block !== root && block.parentElement && getComputedStyle(block).display.startsWith('inline')) block = block.parentElement;
        if (previousBlock && previousBlock !== block && !text.endsWith('\n')) text += '\n';
        previousBlock = block;
      }
      text += node.data.slice(0, maxText - text.length);
    }
    return clip(text);
  }
  if (operation.kind === 'bodyText' || operation.kind === 'bodyContent') {
    return output(document.body ? visibleText(document.body, operation.kind === 'bodyText') : '');
  }
  if (!('selector' in operation)) return { status: 'frame-changed' };
  let element: Element | null;
  try {
    if (operation.kind === 'count') {
      const candidates = document.querySelectorAll(operation.selector);
      let visibleCount = 0;
      for (let index = 0; index < Math.min(candidates.length, 20_000); index++) {
        if (painted(candidates[index])) visibleCount++;
      }
      return output(visibleCount);
    }
    element = document.querySelector(operation.selector);
  } catch { return { status: 'bad-selector' }; }
  if (!element) return output(null);

  if (operation.kind === 'rect') {
    if (!painted(element)) return output(null);
    const { x, y, width, height, top, left, right, bottom } = element.getBoundingClientRect();
    const rect = { x, y, width, height, top, left, right, bottom };
    return output(operation.field ? rect[operation.field] : rect);
  }
  if (privateInput(element) || element.closest(privateMarker)) return blocked;
  if (operation.kind === 'attribute') {
    if (!painted(element)) return output(null);
    const value = element.getAttribute(operation.attribute);
    return output(value === null ? null : operation.attribute === 'href' ? safeUrl(value, true) : clip(value, 1024));
  }
  if (operation.kind !== 'property') return { status: 'frame-changed' };
  const field = operation.property;
  if (!painted(element)) return output(null);
  if (field === 'innerText' || field === 'textContent') return output(visibleText(element, field === 'innerText'));
  if (field === 'href') return output(element instanceof HTMLAnchorElement || element instanceof HTMLAreaElement ? safeUrl(element.href) : null);
  if (field === 'checked') return output(element instanceof HTMLInputElement ? element.checked : null);
  if (field === 'disabled') {
    return output(element instanceof HTMLButtonElement || element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement || element instanceof HTMLOptionElement || element instanceof HTMLOptGroupElement ||
      element instanceof HTMLFieldSetElement ? element.disabled : null);
  }
  if (element instanceof HTMLInputElement && !['text', 'search', 'number', 'range', 'date', 'datetime-local', 'time', 'month',
    'week', 'color', 'url'].includes(element.type)) return blocked;
  return output(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement
    ? clip(element.value, 2048) : null);
}

const worldName = 'jaryn-read-expression';

async function isolate(frame: Frame, operation: Operation, expectedUrl: string, signal?: AbortSignal): Promise<unknown> {
  const context = frame.page().context();
  const ancestry: Frame[] = [];
  let anchor = frame;
  let session: CDPSession | undefined;
  while (!session) {
    signal?.throwIfAborted();
    const parent = anchor.parentFrame();
    if (!parent) {
      session = await context.newCDPSession(anchor.page());
    } else {
      try { session = await context.newCDPSession(anchor); }
      catch (error) {
        if (!(error instanceof Error) || !error.message.includes('a part of the parent frame') || ancestry.length >= 32) throw unsupported();
        ancestry.unshift(anchor);
        anchor = parent;
      }
    }
  }
  try {
    signal?.throwIfAborted();
    const options = { timeout: 4_000, signal };
    let { frameTree } = await session.send('Page.getFrameTree', {}, options);
    for (const child of ancestry) {
      const url = child.url(), name = child.name();
      const matches = (frameTree.childFrames ?? []).filter(({ frame: known }) =>
        known.url + (known.urlFragment ?? '') === url && (known.name ?? '') === name);
      const matchingFrames = child.parentFrame()?.childFrames().filter(known => known.url() === url && known.name() === name);
      if (matches.length !== 1 || matchingFrames?.length !== 1 || matchingFrames[0] !== child) throw unsupported();
      frameTree = matches[0];
    }
    const { id, url, urlFragment } = frameTree.frame;
    if (frame.isDetached() || url + (urlFragment ?? '') !== expectedUrl || frame.url() !== expectedUrl) throw unsupported();
    const contexts = new Map<number, string>();
    session.on('Runtime.executionContextCreated', ({ context: created }) => {
      if (created.name === worldName && created.auxData?.frameId === id) contexts.set(created.id, created.uniqueId);
    });
    await session.send('Runtime.enable', {}, options);
    const { executionContextId } = await session.send('Page.createIsolatedWorld',
      { frameId: id, worldName, grantUniveralAccess: false }, options);
    const uniqueContextId = contexts.get(executionContextId);
    if (!uniqueContextId) throw unsupported();
    const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
      functionDeclaration: String(project), uniqueContextId,
      arguments: [{ value: operation }, { value: expectedUrl }], returnByValue: true, silent: true,
    }, options);
    if (exceptionDetails || frame.isDetached() || frame.url() !== expectedUrl) throw unsupported();
    const projection = result.value as Projection | undefined;
    if (projection?.status === 'ok') return projection.value;
    if (projection?.status === 'blocked') throw denied();
    if (projection?.status === 'bad-selector') throw invalid();
    throw unsupported();
  } finally {
    await session.detach().catch(() => {});
  }
}

export async function readBrowserExpression(frame: Frame, expression: string, signal?: AbortSignal): Promise<unknown> {
  const operation = parseBrowserExpression(expression);
  signal?.throwIfAborted();
  try { return await isolate(frame, operation, frame.url(), signal); }
  catch (error) {
    signal?.throwIfAborted();
    if (error instanceof BrowserExpressionError) throw error;
    throw unsupported();
  }
}
