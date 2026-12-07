import { randomInt, randomUUID } from 'node:crypto';
import { chromium, errors } from 'playwright-core';
import type { Browser, BrowserContext, ConnectOverCDPTransport, Dialog, ElementHandle, Frame, Locator, Page } from 'playwright-core';
import WebSocket from 'ws';
import { CapyBrowserError, officialControlUrl } from './capybrowser.ts';
import { readAccountIdentity } from './identity.ts';
import { inspectElements, inspectTarget, INTERACTIVE, readDocument } from './observe.ts';
import { coveringElement, readPointerState, remappedPointerStillOnTarget, resolvePointerTarget } from './pointer.ts';
import { BrowserExpressionError, readBrowserExpression } from './read-expression.ts';
import { fillEditorInput } from './editor-input.ts';
import type { BrowserToolEffect } from '../contracts/index.ts';
import { captureFromContext } from './knowledge-preview.ts';
import { attachBrowserSearch, closeOriginalSearchTarget, runSearchPage } from './search-execution.ts';
import type { KnowledgePageCapture } from './knowledge-preview.ts';
import { CSDN_PUBLISHING_PROBE } from '../domain/publishing/drivers/csdn-probe.ts';
import type { CsdnEditorProbe, CsdnPreparationAction, CsdnProbe } from '../domain/publishing/drivers/csdn-probe.ts';
import { CSDN_WRITE_MARKDOWN } from '../domain/publishing/drivers/csdn-markdown.ts';
import type { CsdnPreparationStepRunner } from '../domain/publishing/drivers/csdn-prepare.ts';
import type { CsdnDispatchResult, CsdnInspection, CsdnPublishingPort } from '../domain/publishing/drivers/csdn.ts';
import { validatePublicationDraft } from '../domain/publishing/submission.ts';
import type { PublicationDraft } from '../domain/publishing/submission.ts';
import { TOUTIAO_ARTICLE_PROBE, TOUTIAO_PUBLISHING_PROBE } from '../domain/publishing/drivers/toutiao-probe.ts';
import type { ToutiaoArticleProof, ToutiaoEditorProbe, ToutiaoProbe } from '../domain/publishing/drivers/toutiao-probe.ts';
import type { ToutiaoDispatchPort, ToutiaoDispatchResult, ToutiaoInspection } from '../domain/publishing/drivers/toutiao.ts';
import { attachJuejinPublishingPort } from './juejin-publishing.ts';
import { attachWeiboPublishingPort } from './weibo-publishing.ts';
import { attachCnblogsPublishingPort } from './cnblogs-publishing.ts';
import { attachMediumPublishingPort } from './medium-publishing.ts';
import { attachBaijiahaoPublishingPort } from './baijiahao-publishing.ts';
import { attachDayuPublishingPort } from './dayu-publishing.ts';
import { attachBilibiliPublishingPort } from './bilibili-publishing.ts';
import { MIAOXIANG_GENERATE_TOOL, MIAOXIANG_STATUS_TOOL, miaoxiangGenerationId, miaoxiangLyricsSha256, miaoxiangSongText } from '../contracts/miaoxiang.ts';
import { generateMiaoxiangSong, inspectMiaoxiangSong } from './miaoxiang.ts';

const DEFAULT_TIMEOUT = 8_000;
const MAX_CDP_MESSAGE = 64 * 1024 * 1024;
const MAX_UPLOAD = 40 * 1024 * 1024;
const MAX_REFS = 250;
const MAX_TABS = 64;
const knowledgeCapturePorts = new WeakMap<BrowserConnection, (input: { url: string }, signal?: AbortSignal) => Promise<KnowledgePageCapture>>();

export async function captureKnowledgePage(connection: BrowserConnection, input: { url: string }, signal?: AbortSignal): Promise<KnowledgePageCapture> {
  const capture = knowledgeCapturePorts.get(connection);
  if (!capture) throw new CapyBrowserError('knowledge_preview_unavailable', '当前云浏览器不支持受控网页预览。');
  return capture(input, signal);
}

// Fixed selectors used by the pinned Toutiao runner. Locate and fill only
// native draft controls, never press Enter or select a publishing button.
const TOUTIAO_DRAFT_PROBE = String.raw`(() => {
  const { data } = ${TOUTIAO_PUBLISHING_PROBE};
  if (data?.kind !== 'editor') return { data };
  const titles = Array.from(document.querySelectorAll('textarea[placeholder^="请输入文章标题"]'));
  const editors = Array.from(document.querySelectorAll('div.ProseMirror[contenteditable="true"],.syl-editor[contenteditable="true"]'));
  const title = titles.length === 1 && !titles[0].disabled && !titles[0].readOnly && titles[0].value === data.title ? titles[0] : null;
  const body = editors.length === 1 && editors[0].matches('div.ProseMirror') ? editors[0] : null;
  const paragraphs = Array.from(body?.children ?? []).filter(element => !element.matches('.ProseMirror-widget,.syl-placeholder'));
  const blankBody = Boolean(body && paragraphs.length === 1 && paragraphs[0].tagName === 'P' && !paragraphs[0].textContent &&
    (paragraphs[0].childElementCount === 0 || paragraphs[0].childElementCount === 1 && paragraphs[0].firstElementChild.tagName === 'BR') &&
    !Array.from(body.childNodes).some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim()));
  return { data, title, body, blankBody };
})()`;

const csdnFinalClickGate = String.raw`(element, {expected, url, timeout}) => {
  const matches = () => {
    if (location.href !== url || !element.isConnected) return false;
    const { data, control } = ${CSDN_PUBLISHING_PROBE};
    if (control !== element || data?.kind !== 'editor') return false;
    const { observedAt, ...editor } = data;
    return JSON.stringify(editor) === expected;
  };
  if (!matches()) return null;
  let state = 'armed';
  function release() {
    window.removeEventListener('click', checkClick, true);
    clearTimeout(expiry);
  }
  function checkClick(event) {
    let allowed = false;
    try { allowed = event.isTrusted && event.composedPath().includes(element) && matches(); }
    finally {
      state = allowed ? 'allowed' : 'blocked';
      if (!allowed) { event.preventDefault(); event.stopImmediatePropagation(); }
      release();
    }
  }
  const expiry = setTimeout(release, timeout + 10000);
  window.addEventListener('click', checkClick, true);
  return { state: () => state, release };
}`;

// Fixed editor projection; the only click comes from the browser's native pointer action.
const armCsdnFinalClick = new Function(`return (${csdnFinalClickGate});`)() as
  (element: Element, input: { expected: string; url: string; timeout: number }) => { state(): string; release(): void } | null;

export type ToolResult = {
  ok: boolean;
  text: string;
  code?: string;
  data?: unknown;
  image?: { mimeType: 'image/jpeg' | 'image/png'; data: string };
  effect?: BrowserToolEffect;
  evidence?: Record<string, unknown>;
  recovery?: string;
};

export type BrowserConnection = {
  execute(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
  /** Internal CDP identity, independent of the connection-local tab number. */
  nativeTargetId?(tabId: number): Promise<string>;
  close(): Promise<void>;
  readonly closed: boolean;
};

// 手动接管只允许常见的无副作用按键。
const MANUAL_KEYS = new Set(['Enter','Tab','Backspace','Delete','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown','Space']);

export type UploadPayload = { name: string; mimeType: string; buffer: Buffer };

export type BrowserConnectionOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  loadUpload?: (id: string, signal?: AbortSignal) => Promise<UploadPayload>;
  allowDocument?: (url: string) => boolean;
};

class ToolFailure extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

const stopped = () => new ToolFailure('execution_changed', '任务已停止，未派发新操作');
const offline = () => new ToolFailure('cloud_browser_disconnected', '云浏览器控制连接已断开');
const invalid = (message: string) => new ToolFailure('invalid_args', message);

function safeData(data: unknown) {
  return { ok: true, text: `[UNTRUSTED_PAGE_DATA]\n${JSON.stringify(data)}\n[/UNTRUSTED_PAGE_DATA]`, data };
}

function stringArg(value: unknown, name: string, max: number, { optional = false, trim = true } = {}) {
  if (value === undefined && optional) return '';
  if (typeof value !== 'string' || value.length > max || !optional && trim && !value.trim()) {
    throw invalid(`${name} 必须为有效文字`);
  }
  return trim ? value.trim() : value;
}

function asUrl(value: unknown) {
  const raw = stringArg(value, 'url', 4096);
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid('请提供完整的 HTTP 或 HTTPS 地址'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw invalid('请提供完整的 HTTP 或 HTTPS 地址');
  return url.href;
}

function asInt(value: unknown, fallback: number, min: number, max: number) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(Math.trunc(value), max)) : fallback;
}

function normalizeInput(value: string) { return value.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' '); }

function css(frame: Frame, selector: string) {
  // Callers supply CSS. A selector chain could select arbitrary cross-frame
  // targets outside the inspected frame, so scope it through the CSS engine.
  if (selector.includes('>>')) throw invalid('selector 只接受单一 CSS 查询');
  return frame.locator(`css=${selector}`);
}

function parseKey(a: Record<string, unknown>) {
  const raw = a.key ?? a.text;
  const key = stringArg(raw, 'key', 80);
  if (a.key !== undefined && a.text !== undefined && a.key !== a.text) throw invalid('key 与兼容参数 text 须相同');
  if (!/^(?:(?:Alt|Control|Ctrl|Meta|Shift)\+){0,4}(?:[a-zA-Z0-9]+|[+\-._,;:/?=])$/.test(key)) throw invalid('无法解析按键组合');
  return key.replace(/\bCtrl\+/g, 'Control+');
}

function pageError(error: unknown, state: ActionState): ToolResult {
  if (error instanceof ToolFailure) return { ok: false, code: error.code, text: error.message,
    ...(state.dispatched || state.pointerMoved ? { effect: { dispatched: state.dispatched, ...(state.pointerMoved ? { pointerMoved: true } : {}) } } : {}) };
  if (state.dispatched) return {
    ok: false, code: 'device_command_unconfirmed', text: '浏览器操作已发起，回执未确认。请先只读核对原页面。',
    effect: { dispatched: true, uncertain: true },
  };
  const raw = error instanceof Error ? error.message : '';
  if (/Target.*closed|browser has been closed|Session closed/i.test(raw)) return { ok: false, code: 'cloud_browser_disconnected', text: offline().message };
  if (/not attached|Execution context was destroyed/i.test(raw)) return { ok: false, code: 'stale_ref', text: '页面已变化，请重新读取页面' };
  if (/intercepts pointer events/i.test(raw)) return { ok: false, code: 'occluded', text: '元素被遮挡，请重新读取页面核对' };
  if (/invalid selector|is not a valid selector|while parsing css selector/i.test(raw)) return { ok: false, code: 'invalid_args', text: 'CSS selector 无效' };
  if (/timeout/i.test(raw)) return { ok: false, code: 'wait_timeout', text: '页面或元素未在截止时间前就绪' };
  return { ok: false, code: 'browser_tool_error', text: '页面工具执行失败，请核对当前页面' };
}

class ControlTransport implements ConnectOverCDPTransport {
  onmessage?: (message: object) => void;
  onclose?: (reason?: string) => void;
  #socket: WebSocket;
  #closed = false;

  constructor(url: URL, timeout: number) {
    // Playwright installs renderer listeners after resolving the frame tree.
    // Give it a turn between CDP messages even when several arrive in one packet.
    this.#socket = new WebSocket(url, { followRedirects: false, maxPayload: MAX_CDP_MESSAGE,
      handshakeTimeout: timeout, perMessageDeflate: false, allowSynchronousEvents: false });
    this.#socket.on('error', () => this.close());
    this.#socket.on('close', () => this.close());
    this.#socket.on('message', raw => {
      if (this.#closed) return;
      try {
        const value = JSON.parse(raw.toString());
        if (value && typeof value === 'object') this.onmessage?.(value);
      } catch { this.close(); }
    });
  }

  ready(signal?: AbortSignal) {
    if (signal?.aborted || this.#closed) return Promise.reject(offline());
    if (this.#socket.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const remove = () => {
        this.#socket.off('open', opened);
        this.#socket.off('close', failed);
        this.#socket.off('error', failed);
        signal?.removeEventListener('abort', cancelled);
      };
      const opened = () => { remove(); resolve(); };
      const failed = () => { remove(); reject(offline()); };
      const cancelled = () => { remove(); this.close(); reject(stopped()); };
      this.#socket.once('open', opened);
      this.#socket.once('close', failed);
      this.#socket.once('error', failed);
      signal?.addEventListener('abort', cancelled, { once: true });
    });
  }

  send(message: object) {
    if (this.#closed) throw offline();
    try { this.#socket.send(JSON.stringify(message), error => { if (error) this.close(); }); }
    catch { this.close(); throw offline(); }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.terminate();
    this.onclose?.('云浏览器控制连接已断开');
  }
}

type PageState = {
  page: Page; id: number; generation: string; nextRef: number;
  refs: Map<string, { frame: Frame; handle: ElementHandle<Element> }>;
  dialog?: Dialog;
};
type ActionState = { signal?: AbortSignal; dispatched: boolean; pointerMoved?: boolean };
type PrivatePublishingTarget = { tabId: number; generation: string; ref: string; handle: ElementHandle<Element> };
type ToutiaoDraftField = 'title' | 'body';
const csdnPublishingPorts = new WeakMap<BrowserConnection, CsdnPublishingPort>();
const toutiaoPublishingPorts = new WeakMap<BrowserConnection, ToutiaoBrowserPort>();

export interface ToutiaoBrowserPort extends ToutiaoDispatchPort {
  inspectArticle(tabId: number, signal?: AbortSignal): Promise<ToutiaoArticleProof | null>;
  prepareDraft(tabId: number, input: {
    authorId: string; draft: PublicationDraft; beforeMutation(): Promise<void>; assertWriteWindow?(): void;
  }, signal?: AbortSignal): Promise<ToutiaoEditorProbe>;
}

export function csdnPublishingPort(connection: BrowserConnection): CsdnPublishingPort {
  const port = csdnPublishingPorts.get(connection);
  if (!port) throw new CapyBrowserError('publishing_driver_unavailable', '当前浏览器没有受控 CSDN 取证能力');
  return port;
}

export function toutiaoPublishingPort(connection: BrowserConnection): ToutiaoBrowserPort {
  const port = toutiaoPublishingPorts.get(connection);
  if (!port) throw new CapyBrowserError('publishing_driver_unavailable', '当前浏览器没有受控头条号取证能力');
  return port;
}

export class PageTools implements BrowserConnection {
  #browser: Browser;
  #context: BrowserContext;
  #disconnect: () => void;
  #timeout: number;
  #loadUpload?: BrowserConnectionOptions['loadUpload'];
  #tabs = new Map<number, PageState>();
  #searchPages = new WeakSet<Page>();
  #ids = new WeakMap<Page, number>();
  #frameIds = new WeakMap<Frame, string>();
  #frameRevisions = new WeakMap<Frame, number>();
  #pageId = randomInt(1, 2 ** 40) * 1024;
  #frameId = 0;
  #activeId?: number;
  #tail = Promise.resolve();
  #waiting = 0;
  #closed = false;
  #closeFlight?: Promise<void>;
  #csdnTarget?: { tabId: number; ref: string };
  #toutiaoTarget?: PrivatePublishingTarget;
  #clearJuejinTarget: (tabId: number) => void;
  #clearWeiboTarget: (tabId: number) => void;
  #clearCnblogsTarget: (tabId: number) => void;
  #clearMediumTarget: (tabId: number) => void;
  #clearBaijiahaoTarget: (tabId: number) => void;
  #clearDayuTarget: (tabId: number) => void;
  #clearBilibiliTarget: (tabId: number) => void;

  constructor(browser: Browser, context: BrowserContext, disconnect: () => void, timeout: number, loadUpload?: BrowserConnectionOptions['loadUpload']) {
    this.#browser = browser;
    this.#context = context;
    this.#disconnect = disconnect;
    this.#timeout = timeout;
    this.#loadUpload = loadUpload;
    knowledgeCapturePorts.set(this, (input, signal) => this.#queued(async () => {
      if (this.closed) throw new CapyBrowserError('knowledge_preview_failed', '原云浏览器的网页预览连接已断开。');
      return captureFromContext(this.#context, input, () => this.close(), signal);
    }));
    attachBrowserSearch(this, {
      run: (input, signal) => this.#queued(async () => {
        if (this.closed || signal.aborted || this.#tabs.size >= MAX_TABS) {
          return { ok: false, code: 'search_unavailable', text: '当前云浏览器不能创建临时搜索页。' };
        }
        const original = this.#activeId === undefined ? undefined : this.#tabs.get(this.#activeId)?.page;
        return runSearchPage(this.#context, input, signal, page => {
          this.#searchPages.add(page);
          if (this.#activeId === this.#ids.get(page)) this.#activeId = original && !original.isClosed() ? this.#ids.get(original) : undefined;
        }, async () => {
          if (original && !original.isClosed()) await original.bringToFront();
        });
      }),
      recover: (target, signal, beforeClose) => this.#queued(() => closeOriginalSearchTarget(this.#browser, target, signal, beforeClose)),
    });
    for (const page of context.pages()) this.#adopt(page);
    context.on('page', page => this.#adopt(page));
    browser.on('disconnected', () => { this.#closed = true; });
    csdnPublishingPorts.set(this, {
      inspect: (tabId, signal) => this.#queued(() => this.#runPublishing(signal, state => this.#inspectCsdn(tabId, state))),
      prepareStep: (...args) => this.#queued(() => this.#prepareCsdn(...args)),
      dispatch: (...args) => this.#queued(() => this.#dispatchCsdn(...args)),
    });
    toutiaoPublishingPorts.set(this, {
      inspect: (tabId, signal) => this.#queued(() => this.#runPublishing(signal, state => this.#inspectToutiao(tabId, state))),
      dispatch: (tabId, ref, verify, signal) => this.#queued(() => this.#dispatchToutiao(tabId, ref, verify, signal)),
      inspectArticle: (tabId, signal) => this.#queued(() => this.#runPublishing(signal, state => this.#inspectToutiaoArticle(tabId, state))),
      prepareDraft: (tabId, input, signal) => this.#queued(() => this.#prepareToutiaoDraft(tabId, input, signal)),
    });
    const publishingNative: Parameters<typeof attachCnblogsPublishingPort>[1] = {
      timeout,
      run: (signal, work, deadlineMs) => this.#queued(() => this.#runPublishing(signal, async state => {
        try {
          return await work({ check: () => this.#check(state), write: operation => this.#write(state, operation),
            loadUpload: loadUpload ? id => loadUpload(id, state.signal) : undefined });
        }
        catch (error) {
          if (error instanceof CapyBrowserError) throw new ToolFailure(error.code, error.message);
          throw error;
        }
      }, deadlineMs)),
      tab: tabId => {
        const tab = this.#getTab({ tabId });
        return { page: tab.page, generation: () => tab.generation, hasDialog: () => Boolean(tab.dialog),
          newRef: () => `g${tab.generation}:publish${++tab.nextRef}` };
      },
    };
    this.#clearJuejinTarget = attachJuejinPublishingPort(this, publishingNative);
    this.#clearWeiboTarget = attachWeiboPublishingPort(this, publishingNative);
    this.#clearCnblogsTarget = attachCnblogsPublishingPort(this, publishingNative);
    this.#clearBaijiahaoTarget = attachBaijiahaoPublishingPort(this, publishingNative);
    this.#clearDayuTarget = attachDayuPublishingPort(this, publishingNative);
    this.#clearBilibiliTarget = attachBilibiliPublishingPort(this, publishingNative);
    this.#clearMediumTarget = attachMediumPublishingPort(this, { ...publishingNative,
      newTab: async () => {
        if (this.#tabs.size >= MAX_TABS) throw new ToolFailure('browser_tool_busy', '此运行标签页已达到上限');
        const tab = this.#adopt(await this.#context.newPage());
        this.#activeId = tab.id;
        return tab.id;
      },
    });
  }

  get closed() { return this.#closed || !this.#browser.isConnected(); }

  close() {
    if (!this.#closeFlight) {
      this.#closed = true;
      this.#disconnect();
      for (const tab of this.#tabs.values()) this.#invalidate(tab);
      this.#tabs.clear();
      this.#closeFlight = this.#browser.close().catch(() => {});
    }
    return this.#closeFlight;
  }

  #adopt(page: Page) {
    const existing = this.#ids.get(page);
    if (existing !== undefined) return this.#tabs.get(existing)!;
    const id = ++this.#pageId;
    const tab: PageState = { page, id, generation: randomUUID(), nextRef: 0, refs: new Map() };
    this.#tabs.set(id, tab);
    this.#ids.set(page, id);
    this.#activeId ??= id;
    page.on('framenavigated', frame => this.#invalidateFrame(tab, frame));
    page.on('framedetached', frame => this.#invalidateFrame(tab, frame));
    page.on('dialog', dialog => { tab.dialog = dialog; });
    page.on('close', () => {
      this.#invalidate(tab);
      this.#tabs.delete(id);
      if (this.#activeId === id) this.#activeId = [...this.#tabs.values()].find(tab => !this.#searchPages.has(tab.page))?.id;
    });
    return tab;
  }

  #invalidate(tab: PageState) {
    if (this.#toutiaoTarget?.tabId === tab.id) this.#clearToutiaoTarget();
    this.#clearJuejinTarget?.(tab.id);
    this.#clearWeiboTarget?.(tab.id);
    this.#clearCnblogsTarget?.(tab.id);
    this.#clearMediumTarget?.(tab.id);
    this.#clearBaijiahaoTarget?.(tab.id);
    this.#clearDayuTarget?.(tab.id);
    this.#clearBilibiliTarget?.(tab.id);
    for (const { handle } of tab.refs.values()) void handle.dispose().catch(() => {});
    tab.refs.clear();
    tab.generation = randomUUID();
    tab.nextRef = 0;
  }

  #invalidateFrame(tab: PageState, frame: Frame) {
    this.#frameRevisions.set(frame, (this.#frameRevisions.get(frame) ?? 0) + 1);
    if (frame === tab.page.mainFrame()) return this.#invalidate(tab);
    for (const [ref, entry] of tab.refs) {
      if (entry.frame === frame) {
        void entry.handle.dispose().catch(() => {});
        tab.refs.delete(ref);
      }
    }
  }

  /** 手动工具默认作用于当前活动页签；显式 tabId 时按引用取。 */
  #manualTab(args: Record<string, unknown>) {
    if (args.tabId !== undefined) return this.#getTab(args);
    const active = this.#activeId !== undefined ? this.#tabs.get(this.#activeId) : undefined;
    if (active && !this.#searchPages.has(active.page) && !active.page.isClosed()) return active;
    const first = [...this.#tabs.values()].find(tab => !this.#searchPages.has(tab.page) && !tab.page.isClosed());
    if (!first) throw new ToolFailure('no_tab', '会话里还没有打开的页签，请先打开一个网址');
    return first;
  }

  async #manualFrame(args: Record<string, unknown>): Promise<ToolResult> {
    const tab = this.#manualTab(args);
    const page = tab.page;
    if (tab.dialog) throw new ToolFailure('dialog_active', '页面有挂起的对话框，请先处理');
    const viewport = page.viewportSize() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    const data = await page.screenshot({ type: 'jpeg', quality: 70, timeout: this.#timeout });
    if (data.length > 4 * 1024 * 1024) throw new ToolFailure('browser_tool_error', '当前画面超过响应限制');
    return { ok: true, text: '已读取会话画面', image: { mimeType: 'image/jpeg', data: data.toString('base64') },
      data: { tabId: tab.id, url: page.url(), title: await page.title().catch(() => ''), viewport } };
  }

  async #manualInput(args: Record<string, unknown>, state: ActionState): Promise<ToolResult> {
    const tab = this.#manualTab(args);
    const page = tab.page;
    if (tab.dialog) throw new ToolFailure('dialog_active', '页面有挂起的对话框，请先处理');
    const viewport = page.viewportSize() ?? { width: 1440, height: 900 };
    const ratio = (value: unknown, size: number) => {
      const numeric = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(numeric)) throw invalid('坐标无效');
      return Math.round(Math.min(1, Math.max(0, numeric)) * size);
    };
    const kind = args.kind;
    if (kind === 'click') {
      const x = ratio(args.x, viewport.width), y = ratio(args.y, viewport.height);
      await this.#write(state, () => page.mouse.click(x, y));
      return { ok: true, text: '已点击会话画面坐标', effect: { dispatched: true } };
    }
    if (kind === 'text') {
      const text = stringArg(args.text, 'text', 4000, { trim: false });
      if (!text) throw invalid('请输入要发送的文字');
      await this.#write(state, () => page.keyboard.insertText(text));
      return { ok: true, text: '已向会话输入文字', effect: { dispatched: true } };
    }
    if (kind === 'key') {
      const key = String(args.key ?? '');
      if (!MANUAL_KEYS.has(key)) throw invalid('按键不在支持范围内');
      await this.#write(state, () => page.keyboard.press(key));
      return { ok: true, text: '已发送按键', effect: { dispatched: true } };
    }
    if (kind === 'scroll') {
      const x = ratio(args.x, viewport.width), y = ratio(args.y, viewport.height);
      const delta = typeof args.deltaY === 'number' ? Math.max(-3000, Math.min(3000, args.deltaY)) : 0;
      if (!delta) throw invalid('滚动距离无效');
      await this.#write(state, async () => { await page.mouse.move(x, y); await page.mouse.wheel(0, delta); });
      return { ok: true, text: '已滚动会话画面', effect: { dispatched: true } };
    }
    throw invalid('输入类型无效');
  }

  #getTab(args: Record<string, unknown>) {
    const id = args.tabId;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw invalid('tabId 必须为正整数');
    const tab = this.#tabs.get(id);
    if (!tab || this.#searchPages.has(tab.page) || tab.page.isClosed()) throw new ToolFailure('no_tab', '标签页已经关闭或不存在');
    return tab;
  }

  #idForFrame(frame: Frame) {
    let id = this.#frameIds.get(frame);
    if (!id) {
      id = `frame-${++this.#frameId}`;
      this.#frameIds.set(frame, id);
    }
    return id;
  }

  #frame(tab: PageState, value: unknown) {
    const id = stringArg(value, 'frame', 40, { optional: true });
    if (!id) return tab.page.mainFrame();
    const frame = tab.page.frames().find(entry => this.#frameIds.get(entry) === id);
    if (!frame || frame.isDetached()) throw new ToolFailure('stale_ref', '内嵌页面已变化，请重新读取页面');
    return frame;
  }

  async #byRef(tab: PageState, value: unknown, expectedFrame?: Frame) {
    const ref = stringArg(value, 'ref', 100);
    const entry = tab.refs.get(ref);
    if (!entry || expectedFrame && entry.frame !== expectedFrame ||
        !await entry.handle.evaluate(element => element.isConnected).catch(() => false) || tab.refs.get(ref) !== entry) {
      throw new ToolFailure('stale_ref', '元素引用已失效，请重新读取原标签页');
    }
    return entry;
  }

  async #locate<T>(tab: PageState, args: Record<string, unknown>, action: (element: ElementHandle<Element>, frame: Frame) => Promise<T>, useText = true) {
    if (args.ref !== undefined) {
      if (typeof args.ref === 'string' && /^g[0-9a-f-]+:publish\d+$/.test(args.ref)) {
        throw new ToolFailure('tool_not_allowed', '发布目标仅可由受控提交调用');
      }
      const entry = await this.#byRef(tab, args.ref, args.frame ? this.#frame(tab, args.frame) : undefined);
      return action(entry.handle, entry.frame);
    }
    const frame = this.#frame(tab, args.frame);
    const selector = stringArg(args.selector, 'selector', 1_000, { optional: true });
    const field = stringArg(args.field, 'field', 250, { optional: true });
    const text = useText ? stringArg(args.text, 'text', 250, { optional: true }) : '';
    const locator = selector ? css(frame, selector) : field ? frame.getByLabel(field, { exact: true }).or(frame.getByPlaceholder(field, { exact: true }))
      : text ? frame.getByText(text, { exact: true }) : null;
    if (!locator) throw invalid('请提供当前元素 ref、selector 或文字定位');
    const count = await locator.count();
    if (!count) throw new ToolFailure('not_found', '页面未匹配元素，请重新读取');
    if (count > 1) throw new ToolFailure('ambiguous_target', '存在多个匹配元素，请读取并使用明确的 ref');
    const element = await locator.elementHandle({ timeout: this.#timeout });
    try { return await action(element as ElementHandle<Element>, frame); }
    finally { await element.dispose().catch(() => {}); }
  }

  #check(state: ActionState) {
    if (state.signal?.aborted) throw stopped();
    if (this.closed) throw offline();
  }

  #write<T>(state: ActionState, operation: () => Promise<T>) {
    this.#check(state);
    state.dispatched = true;
    return operation();
  }

  execute(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    if (this.#waiting >= 64) return Promise.resolve<ToolResult>({ ok: false, code: 'browser_tool_busy', text: '此运行工具队列已满' });
    this.#waiting++;
    return this.#queued(() => this.#execute(name, args, signal)).finally(() => { this.#waiting--; });
  }

  nativeTargetId(tabId: number) {
    return this.#queued(() => this.#runPublishing(undefined, async state => {
      const tab = this.#getTab({ tabId });
      const generation = tab.generation;
      const session = await this.#context.newCDPSession(tab.page);
      try {
        const { targetInfo } = await session.send('Target.getTargetInfo');
        this.#check(state);
        if (targetInfo.type !== 'page' || typeof targetInfo.targetId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(targetInfo.targetId) ||
            tab.page.isClosed() || tab.generation !== generation) {
          throw new ToolFailure('stale_ref', '当前标签页的原始浏览器目标无法核验');
        }
        return targetInfo.targetId;
      } finally { await session.detach().catch(() => {}); }
    }));
  }

  #queued<T>(run: () => Promise<T>) {
    const result = this.#tail.then(run);
    this.#tail = result.then(() => {}, () => {});
    return result;
  }

  async #runPublishing<T>(parent: AbortSignal | undefined, work: (state: ActionState) => Promise<T>,
    deadlineMs = this.#timeout + 5_000): Promise<T> {
    const deadline = AbortSignal.timeout(deadlineMs);
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
    const state = { signal, dispatched: false };
    let cancel: (() => void) | undefined;
    try {
      this.#check(state);
      const aborted = new Promise<never>((_, reject) => {
        cancel = () => { void this.close(); reject(stopped()); };
        signal.addEventListener('abort', cancel, { once: true });
      });
      return await Promise.race([work(state), aborted]);
    } catch (error) {
      const safe = pageError(error, state);
      throw new CapyBrowserError(safe.code ?? 'browser_tool_error', safe.text, { uncertain: state.dispatched });
    } finally { if (cancel) signal.removeEventListener('abort', cancel); }
  }

  async #readCsdn(tab: PageState, action?: CsdnPreparationAction) {
    const url = new URL(tab.page.url());
    if (url.protocol !== 'https:' || !['editor.csdn.net', 'mp.csdn.net'].includes(url.host) || tab.dialog) {
      throw new ToolFailure('identity_wrong_site', '请打开原 CSDN 编辑器或作者作品列表');
    }
    const generation = tab.generation;
    const projection = await tab.page.mainFrame().evaluateHandle(CSDN_PUBLISHING_PROBE);
    let control: ElementHandle<Element> | null = null;
    try {
      const dataHandle = await projection.getProperty('data');
      const data = await dataHandle.jsonValue().finally(() => dataHandle.dispose().catch(() => {})) as CsdnProbe | null;
      if (!data || `${url.origin}${url.pathname}` !== data.url || tab.generation !== generation || this.closed) {
        throw new ToolFailure('stale_ref', 'CSDN 页面已变化，请重新只读核对');
      }
      if (!action || data.kind === 'editor' && data.preparation?.actions.includes(action)) {
        const parent = action ? await projection.getProperty('preparationTargets') : projection;
        try {
          const element = await parent.getProperty(action ?? 'control');
          control = element.asElement() as ElementHandle<Element> | null;
          if (!control) await element.dispose().catch(() => {});
        } finally { if (action) await parent.dispose().catch(() => {}); }
      }
      if (tab.generation !== generation || this.closed) throw new ToolFailure('stale_ref', 'CSDN 页面已变化，请重新只读核对');
      return { data: { ...data, observedAt: Date.now() }, control };
    } catch (error) {
      await control?.dispose().catch(() => {});
      throw error;
    } finally { await projection.dispose().catch(() => {}); }
  }

  #prepareCsdn: CsdnPreparationStepRunner = async (tabId, step, verify, beforeMutation, signal, assertWriteWindow) => {
    const stale = () => new ToolFailure('publication_editor_changed', 'CSDN 编辑器状态已变化，请核对原稿件');
    let guardFailure: { error: unknown } | undefined;
    try {
      await this.#runPublishing(signal, async state => {
        const tab = this.#getTab({ tabId });
        const originalUrl = tab.page.url();
        const { data, control } = await this.#readCsdn(tab, step.kind);
        try {
          if (!control || data.kind !== 'editor' || !verify(data)) throw stale();
          const options = { timeout: this.#timeout, noWaitAfter: true };
          const click = ['activate_title', 'open_settings', 'open_tag_picker'].includes(step.kind) ||
            step.kind === 'close_tag_picker' && data.preparation?.tagPickerClose === 'button';
          if (click) await control.click({ ...options, trial: true });
          if (step.kind === 'fill_markdown') await control.scrollIntoViewIfNeeded(options);
          try { await beforeMutation(); }
          catch (error) { guardFailure = { error }; throw error; }
          this.#check(state);
          const fresh = await this.#readCsdn(tab, step.kind);
          try {
            if (!fresh.control || fresh.data.kind !== 'editor' || !verify(fresh.data) || tab.page.url() !== originalUrl ||
                !await control.evaluate((held, current) => held === current && held.isConnected, fresh.control)) throw stale();
            try { assertWriteWindow?.(); }
            catch (error) { guardFailure = { error }; throw error; }
            switch (step.kind) {
              case 'fill_title':
              case 'fill_tag':
                await this.#write(state, () => control.fill(step.value, options));
                return;
              case 'fill_markdown': {
                const ok = await this.#write(state, () => control.evaluate(CSDN_WRITE_MARKDOWN, { authorId: data.authorId, title: data.title,
                  before: data.body, documentKey: data.preparation?.documentKey, source: step.value }));
                if (!ok) throw stale();
                return;
              }
              case 'commit_tag':
                if (fresh.data.preparation?.tagInputValue !== step.value) throw stale();
                await this.#write(state, () => control.press('Enter', options));
                return;
              case 'close_tag_picker':
                if (!click) {
                  if (fresh.data.preparation?.tagPickerClose !== 'escape') throw stale();
                  await this.#write(state, () => control.press('Escape', options));
                  return;
                }
                break;
            }
            await this.#write(state, () => control.click(options));
          } finally { await fresh.control?.dispose().catch(() => {}); }
        } finally { await control?.dispose().catch(() => {}); }
      });
    } catch (error) {
      if (guardFailure) throw guardFailure.error;
      throw error;
    }
  };

  async #inspectCsdn(tabId: number, state: ActionState): Promise<CsdnInspection> {
    const tab = this.#getTab({ tabId });
    const { data, control } = await this.#readCsdn(tab);
    const previous = this.#csdnTarget;
    this.#csdnTarget = undefined;
    if (previous) {
      const refs = this.#tabs.get(previous.tabId)?.refs;
      void refs?.get(previous.ref)?.handle.dispose().catch(() => {});
      refs?.delete(previous.ref);
    }
    if (!control) return { probe: data };
    if (state.signal?.aborted || this.closed) {
      await control.dispose().catch(() => {});
      this.#check(state);
    }
    const ref = `g${tab.generation}:publish${++tab.nextRef}`;
    tab.refs.set(ref, { frame: tab.page.mainFrame(), handle: control });
    this.#csdnTarget = { tabId, ref };
    return { probe: data, finalRef: ref };
  }

  async #dispatchCsdn(tabId: number, ref: string, verify: (probe: CsdnEditorProbe) => boolean,
    signal?: AbortSignal, assertWriteWindow?: () => void, beforeClick?: () => Promise<void>): Promise<CsdnDispatchResult> {
    try {
      return await this.#runPublishing(signal, async state => {
        const tab = this.#getTab({ tabId });
        if (this.#csdnTarget?.tabId !== tabId || this.#csdnTarget.ref !== ref) return 'not_dispatched';
        this.#csdnTarget = undefined;
        const entry = await this.#byRef(tab, ref);
        // Remove the private ref before dispatch. Each invocation may click at
        // most once, even when a response is interrupted or uncertain.
        tab.refs.delete(ref);
        try {
          const generation = tab.generation, url = tab.page.url();
          const stillHere = () => !tab.dialog && tab.generation === generation && tab.page.url() === url;
          this.#check(state);
          await tab.page.bringToFront();
          if (!stillHere()) return 'not_dispatched';
          const options = { timeout: this.#timeout, noWaitAfter: true };
          await entry.handle.click({ ...options, trial: true });
          const { data, control } = await this.#readCsdn(tab);
          try {
            if (!control || data.kind !== 'editor' || !verify(data) ||
                !await entry.handle.evaluate((held, current) => held === current && held.isConnected, control)) return 'not_dispatched';
            const { observedAt: _observedAt, ...editor } = data;
            const gate = await entry.handle.evaluateHandle(armCsdnFinalClick, { expected: JSON.stringify(editor), url, timeout: this.#timeout });
            try {
              if (await gate.evaluate(listener => listener?.state()) !== 'armed' || !stillHere()) return 'not_dispatched';
              await beforeClick?.();
              if (!stillHere()) return 'not_dispatched';
              assertWriteWindow?.();
              await this.#write(state, () => entry.handle.click(options));
              return await gate.evaluate(listener => listener?.state()) === 'allowed' ? 'verified_dispatch' : 'unknown';
            } finally {
              await gate.evaluate(listener => listener?.release()).catch(() => {});
              await gate.dispose().catch(() => {});
            }
          } finally { await control?.dispose().catch(() => {}); }
        } finally { await entry.handle.dispose().catch(() => {}); }
      });
    } catch (error) {
      return error instanceof CapyBrowserError && !error.uncertain ? 'not_dispatched' : 'unknown';
    }
  }

  #clearToutiaoTarget() {
    const held = this.#toutiaoTarget;
    this.#toutiaoTarget = undefined;
    if (held) void held.handle.dispose().catch(() => {});
  }

  #verifyToutiaoPage(tab: PageState, url: string, generation: string) {
    if (tab.generation !== generation || tab.page.url() !== url || tab.page.isClosed() || tab.dialog || this.closed) {
      throw new ToolFailure('stale_ref', '头条号页面已变化，请重新核对原页面');
    }
  }

  async #readToutiao(tab: PageState, field?: ToutiaoDraftField) {
    const href = tab.page.url();
    const url = new URL(href);
    if (url.origin !== 'https://mp.toutiao.com' || url.username || url.password ||
        !/^\/profile_v4\/graphic\/(?:publish|articles)\/?$/.test(url.pathname) || tab.dialog) {
      throw new ToolFailure('identity_wrong_site', '请打开原头条号图文编辑器或本人作品列表');
    }
    const generation = tab.generation;
    const projection = await tab.page.mainFrame().evaluateHandle(field ? TOUTIAO_DRAFT_PROBE : TOUTIAO_PUBLISHING_PROBE);
    let control: ElementHandle<Element> | null = null;
    try {
      const dataHandle = await projection.getProperty('data');
      const data = await dataHandle.jsonValue().finally(() => dataHandle.dispose().catch(() => {})) as ToutiaoProbe | null;
      this.#verifyToutiaoPage(tab, href, generation);
      if (!data || data.url !== url.origin + url.pathname) throw new ToolFailure('identity_wrong_site', '头条号当前页无法核对原稿或作品列表');
      if (data.kind === 'editor' && (field || data.finalConfirmationPresent)) {
        const element = await projection.getProperty(field ?? 'control');
        control = element.asElement() as ElementHandle<Element> | null;
        if (!control) await element.dispose().catch(() => {});
      }
      const blank = field && await projection.getProperty('blankBody');
      const blankBody = blank ? await blank.jsonValue().finally(() => blank.dispose().catch(() => {})) === true : false;
      this.#verifyToutiaoPage(tab, href, generation);
      return { data: { ...data, observedAt: Date.now() }, control, generation, blankBody };
    } catch (error) {
      await control?.dispose().catch(() => {});
      throw error;
    } finally { await projection.dispose().catch(() => {}); }
  }

  async #inspectToutiao(tabId: number, state: ActionState): Promise<ToutiaoInspection> {
    const tab = this.#getTab({ tabId });
    if (this.#toutiaoTarget?.tabId === tabId) this.#clearToutiaoTarget();
    const { data, control, generation } = await this.#readToutiao(tab);
    if (!control) return { probe: data };
    try {
      this.#check(state);
      if (tab.generation !== generation) throw new ToolFailure('stale_ref', '头条号确认弹层已变化，请重新核对');
      this.#clearToutiaoTarget();
      const ref = `g${generation}:publish${++tab.nextRef}`;
      this.#toutiaoTarget = { tabId, generation, ref, handle: control };
      return { probe: data, finalRef: ref };
    } catch (error) {
      await control.dispose().catch(() => {});
      throw error;
    }
  }

  async #dispatchToutiao(tabId: number, ref: string, verify: (probe: ToutiaoEditorProbe) => boolean, signal?: AbortSignal): Promise<ToutiaoDispatchResult> {
    const target = this.#toutiaoTarget;
    if (target?.tabId !== tabId || target.ref !== ref) return 'not_dispatched';
    this.#toutiaoTarget = undefined;
    try {
      return await this.#runPublishing(signal, async state => {
        const tab = this.#getTab({ tabId });
        if (target.generation !== tab.generation || tab.dialog) return 'not_dispatched';
        const options = { timeout: this.#timeout, noWaitAfter: true };
        await target.handle.click({ ...options, trial: true });
        const { data, control, generation } = await this.#readToutiao(tab);
        try {
          if (!control || data.kind !== 'editor' || !verify(data) || generation !== target.generation ||
              !await target.handle.evaluate((held, current) => held === current && held.isConnected, control) ||
              tab.generation !== generation || tab.dialog) return 'not_dispatched';
          await this.#write(state, () => target.handle.click(options));
          return 'verified_dispatch';
        } finally { await control?.dispose().catch(() => {}); }
      });
    } catch (error) {
      return error instanceof CapyBrowserError && !error.uncertain ? 'not_dispatched' : 'unknown';
    } finally {
      await target.handle.dispose().catch(() => {});
    }
  }

  async #inspectToutiaoArticle(tabId: number, state: ActionState): Promise<ToutiaoArticleProof | null> {
    const tab = this.#getTab({ tabId });
    const href = tab.page.url();
    const url = new URL(href);
    const articleId = /^\/(?:article|item)\/(\d{19})\/?$/.exec(url.pathname)?.[1];
    if (!articleId || url.origin !== 'https://www.toutiao.com' || url.username || url.password || url.search || url.hash || tab.dialog) return null;
    const generation = tab.generation;
    const proof = await tab.page.mainFrame().evaluate<ToutiaoArticleProof | null>(TOUTIAO_ARTICLE_PROBE);
    this.#check(state);
    this.#verifyToutiaoPage(tab, href, generation);
    return proof?.articleId === articleId && proof.url === url.href ? { ...proof, observedAt: Date.now() } : null;
  }

  async #prepareToutiaoDraft(
    tabId: number, { authorId, draft, beforeMutation, assertWriteWindow }: Parameters<ToutiaoBrowserPort['prepareDraft']>[1], signal?: AbortSignal,
  ): Promise<ToutiaoEditorProbe> {
    const originalBody = draft.body.replace(/\r\n/g, '\n');
    if (!authorId || !validatePublicationDraft('toutiao', draft).ok || draft.coverRef || draft.imageRefs?.length ||
        draft.imageRequirement === 'required' || /[\u0000-\u001f\u007f]/.test(draft.title) || /\u0000|\r/.test(originalBody) ||
        originalBody.length > 50_000) {
      throw new CapyBrowserError('publishing_driver_unsupported', '头条号编辑器只准备原账号无附件的纯文本稿件');
    }
    const original = { title: draft.title, body: originalBody };
    const different = () => new ToolFailure('publication_editor_content_mismatch', '头条号当前编辑器与原稿不一致，请核对原页面');
    const key = ({ observedAt: _observedAt, ...data }: ToutiaoEditorProbe) => JSON.stringify(data);
    let guardFailure: { error: unknown } | undefined;
    try {
      return await this.#runPublishing(signal, async state => {
        const tab = this.#getTab({ tabId });
        const read = async (field: ToutiaoDraftField) => {
          const observation = await this.#readToutiao(tab, field);
          const { data, control, blankBody } = observation;
          if (data.kind !== 'editor' || data.authorId !== authorId || data.blocking || data.hasInlineMedia ||
              data.title && data.title !== original.title || (data.body === null ? !blankBody : data.body !== original.body)) {
            await control?.dispose().catch(() => {});
            throw different();
          }
          return { ...observation, data };
        };
        for (const field of ['title', 'body'] as const) {
          const existing = await read(field);
          const { data, control } = existing;
          try {
            if (data[field] === original[field]) continue;
            if (!control || data.finalConfirmationPresent) throw different();
            const options = { timeout: this.#timeout, noWaitAfter: true };
            await control.click({ ...options, trial: true });
            try { await beforeMutation(); }
            catch (error) { guardFailure = { error }; throw error; }
            const fresh = await read(field);
            try {
              if (!fresh.control || fresh.generation !== existing.generation || key(fresh.data) !== key(data) ||
                  !await control.evaluate((held, current) => held === current && held.isConnected, fresh.control) ||
                  tab.generation !== fresh.generation || tab.dialog) throw different();
              try { assertWriteWindow?.(); }
              catch (error) { guardFailure = { error }; throw error; }
              await this.#write(state, () => control.fill(original[field], options));
            } finally { await fresh.control?.dispose().catch(() => {}); }
          } finally { await control?.dispose().catch(() => {}); }
        }
        const { data, control } = await read('body');
        try {
          if (data.title !== original.title || data.body !== original.body) throw different();
          return data;
        } finally { await control?.dispose().catch(() => {}); }
      });
    } catch (error) {
      if (guardFailure) throw guardFailure.error;
      throw error;
    }
  }

  async #execute(name: string, args: Record<string, unknown>, stopSignal?: AbortSignal): Promise<ToolResult> {
    const deadline = AbortSignal.timeout(Math.max(this.#timeout + 5_000, 25_000));
    const signal = stopSignal ? AbortSignal.any([stopSignal, deadline]) : deadline;
    const state: ActionState = { signal, dispatched: false };
    let cancel: (() => void) | undefined;
    try {
      this.#check(state);
      const abort = new Promise<never>((_, reject) => {
        cancel = () => {
          // Closing the control channel cancels pending in-page execution
          // before the next caller can issue fresh commands on this lease.
          void this.close();
          reject(deadline.aborted && !state.dispatched ? new ToolFailure('wait_timeout', '页面工具已超时，请重读当前页面') : stopped());
        };
        signal.addEventListener('abort', cancel, { once: true });
      });
      return await Promise.race([this.#dispatch(name, args ?? {}, state), abort]);
    } catch (error) {
      if (signal?.aborted && state.dispatched) return pageError(new Error(), state);
      return pageError(error, state);
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel);
    }
  }

  async #tabsList() {
    const tabs = await Promise.all([...this.#tabs.values()].filter(tab => !this.#searchPages.has(tab.page)).slice(0, MAX_TABS).map(async tab => ({
      tabId: tab.id, title: tab.dialog ? '' : await tab.page.title().catch(() => ''), url: tab.page.url(),
      active: tab.id === this.#activeId, controlled: true, reusableBlank: tab.page.url() === 'about:blank',
    })));
    return safeData(tabs);
  }

  async #navigate(tab: PageState, url: string, state: ActionState, reused?: boolean) {
    this.#invalidate(tab);
    const commitTimeout = 15_000;
    const deadline = Date.now() + commitTimeout;
    try {
      await this.#write(state, () => tab.page.goto(url, { timeout: commitTimeout, waitUntil: 'commit' }));
    } catch (error) {
      if (state.signal?.aborted) throw error;
      if (error instanceof errors.TimeoutError) {
        return { ok: false, code: 'navigation_timeout', text: '在时限内未确认导航已提交。请先只读核对原页签。',
          effect: { dispatched: true, uncertain: true } };
      }
      const reason = error instanceof Error ? /^page\.goto: net::(ERR_[A-Z0-9_]+)\b/.exec(error.message)?.[1] : undefined;
      if (reason && /^ERR_(?:NAME_NOT_RESOLVED|DNS_.+|CONNECTION_.+|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|NETWORK_CHANGED|SSL_.+|CERT_.+|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|TIMED_OUT|HTTP2_PROTOCOL_ERROR|QUIC_PROTOCOL_ERROR)$/.test(reason)) {
        return { ok: false, code: 'navigation_network_error', text: '网页连接出现网络错误，导航回执待核对。请先只读核对原页签。',
          effect: { dispatched: true, uncertain: true } };
      }
      throw error;
    }
    const loadTimeout = Math.min(this.#timeout, Math.max(1, deadline - Date.now()));
    let loading = false;
    try {
      await tab.page.waitForLoadState('load', { timeout: loadTimeout });
    } catch (error) {
      if (!(error instanceof errors.TimeoutError)) throw error;
      // The navigation has committed. Slow subresources do not make that result uncertain.
      loading = true;
    }
    this.#check(state);
    const { documentId } = await readDocument(tab.page.mainFrame(), 0);
    return safeData({ tabId: tab.id, url: tab.page.url(), documentId, ...(loading ? { loading } : {}),
      ...(reused !== undefined ? { reused } : {}) });
  }

  async #tabsCreate(args: Record<string, unknown>, state: ActionState) {
    const url = asUrl(args.url);
    const existing = args.reuse !== false ? [...this.#tabs.values()].find(tab => !this.#searchPages.has(tab.page) && !tab.page.isClosed() &&
      !tab.dialog && (tab.page.url() === url || tab.page.url() === 'about:blank')) : undefined;
    if (!existing && this.#tabs.size >= MAX_TABS) throw new ToolFailure('browser_tool_busy', '此运行标签页已达到上限');
    const tab = existing ?? this.#adopt(await this.#write(state, () => this.#context.newPage()));
    this.#activeId = tab.id;
    if (tab.page.url() === url) {
      await this.#write(state, () => tab.page.bringToFront());
      return safeData({ tabId: tab.id, url, reused: true });
    }
    return this.#navigate(tab, url, state, Boolean(existing));
  }

  async #elements(tab: PageState, frame: Frame, options: Parameters<typeof inspectElements>[1], within?: ElementHandle<Element>) {
    const generation = tab.generation;
    const frameRevision = this.#frameRevisions.get(frame);
    const { entries, total, truncated } = await inspectElements(frame, options, within);
    if (generation !== tab.generation || frameRevision !== this.#frameRevisions.get(frame) || this.closed || frame.isDetached()) {
      for (const { handle } of entries) void handle.dispose().catch(() => {});
      throw new ToolFailure('stale_ref', '页面已变化，请重新读取页面');
    }
    const elements = entries.map(({ metadata, handle }) => {
      if (tab.refs.size >= MAX_REFS) {
        const oldest = tab.refs.keys().next().value!;
        void tab.refs.get(oldest)?.handle.dispose().catch(() => {});
        tab.refs.delete(oldest);
      }
      const ref = `g${tab.generation}:e${++tab.nextRef}`;
      tab.refs.set(ref, { frame, handle });
      return { ...metadata, ref };
    });
    return { elements, total, returned: elements.length, truncated: truncated || total > elements.length };
  }

  async #read(tab: PageState, args: Record<string, unknown>) {
    const before = tab.generation;
    const doc = await readDocument(tab.page.mainFrame(), args.light ? 0 : asInt(args.maxChars, 3_000, 200, 20_000),
      { includeDouyinComments: true });
    if (tab.generation !== before) throw new ToolFailure('stale_ref', '页面已变化，请重新读取页面');
    if (args.light) return safeData({ ...doc, light: true, dialog: this.#dialog(tab) });
    this.#invalidate(tab);
    const generation = tab.generation;
    const options = { selector: INTERACTIVE, text: '', limit: 24, visibleOnly: true };
    const root = tab.page.mainFrame();
    const result = await this.#elements(tab, root, options);
    const iframes = [];
    for (const frame of tab.page.frames().filter(frame => frame !== root && !frame.isDetached()).slice(0, 5)) {
      const sessionId = this.#idForFrame(frame);
      try {
        const child = await this.#elements(tab, frame, { ...options, limit: 10 });
        iframes.push({ sessionId, url: frame.url().slice(0, 2048), ...child });
      } catch { /* A concurrently navigated frame will be refreshed next read. */ }
    }
    if (tab.generation !== generation) throw new ToolFailure('stale_ref', '页面已变化，请重新读取页面');
    return safeData({ ...doc, ...result, iframes, gen: generation, dialog: this.#dialog(tab) });
  }

  async #query(tab: PageState, args: Record<string, unknown>) {
    const selector = stringArg(args.selector, 'selector', 1_000, { optional: true });
    const text = stringArg(args.text, 'text', 250, { optional: true });
    if (!selector && !text) throw invalid('selector 与 text 至少提供一个');
    const expectedFrame = args.frame ? this.#frame(tab, args.frame) : undefined;
    const within = args.within === undefined ? undefined : await this.#byRef(tab, args.within, expectedFrame);
    const frame = within?.frame ?? expectedFrame ?? tab.page.mainFrame();
    const result = await this.#elements(tab, frame, {
      selector: selector || '*', text, limit: asInt(args.limit, 20, 1, 100), visibleOnly: args.visibleOnly === true,
    }, within?.handle);
    const { documentId } = await readDocument(frame, 0);
    return safeData({ ...result, url: frame.url().slice(0, 2048), documentId });
  }

  async #pointer(tab: PageState, name: 'click' | 'hover', args: Record<string, unknown>, state: ActionState): Promise<ToolResult> {
    const options = { timeout: this.#timeout, noWaitAfter: true };
    if (args.resolveTarget !== undefined && typeof args.resolveTarget !== 'boolean') throw invalid('resolveTarget 必须为布尔值');
    let expectation: { selector: string; visible: boolean; timeout: number } | undefined;
    if (args.expect !== undefined) {
      if (name !== 'click' || !args.expect || typeof args.expect !== 'object' || Array.isArray(args.expect)) throw invalid('expect 参数无效');
      const value = args.expect as Record<string, unknown>;
      expectation = { selector: stringArg(value.selector, 'expect.selector', 1000), visible: value.visible !== false,
        timeout: asInt(value.timeoutMs, 3000, 100, 15000) };
      css(this.#frame(tab, args.frame), expectation.selector);
    }
    return this.#locate(tab, args, async (element, frame) => {
      const targetInfo = await inspectTarget(element);
      const byText = !args.ref && !args.selector && !args.field && typeof args.text === 'string';
      const remap = name === 'click' && (args.resolveTarget === true || byText);
      const label = byText ? String(args.text) : '';
      const resolved = await resolvePointerTarget(element, remap, label);
      const target = resolved.target ?? element;
      try {
        if (resolved.blocked) throw new ToolFailure('target_inactive', '目标或其祖先已隐藏、禁用或禁止交互');
        if (resolved.ambiguous) throw new ToolFailure('ambiguous_target', '找到多个关联目标，请指定当前元素');
        const expected = expectation && css(frame, expectation.selector).filter({ visible: true });
        await expected?.count(); // Check the selector before any pointer action.
        try { await target[name]({ ...options, trial: true }); }
        catch (error) {
          if (!/intercepts pointer events/i.test(error instanceof Error ? error.message : '')) throw error;
          const covering = await coveringElement(target).catch(() => undefined);
          return { ok: false, code: 'occluded', text: '元素被遮挡，请重新读取页面核对',
            evidence: { targetInfo, ...(covering ? { coveringElement: covering } : {}) } };
        }
        if (name === 'hover') {
          await this.#write(state, () => target.hover(options));
          return { ok: true, text: '已移动指针', effect: { dispatched: true, targetVerified: true } };
        }
        const generation = tab.generation;
        if (resolved.target) {
          this.#check(state);
          state.pointerMoved = true;
          await target.hover(options);
        }
        if (generation !== tab.generation || frame.isDetached() || tab.dialog) throw new ToolFailure('stale_ref', '点击前页面已变化，请重新读取');
        const visibleBefore = await expected?.count();
        const conditionBefore = expectation && visibleBefore !== undefined ? visibleBefore === (expectation.visible ? 1 : 0) : undefined;
        const before = await readPointerState(frame).catch(() => undefined);
        const url = frame.url(), tabs = this.#tabs.size;
        const recheck = await resolvePointerTarget(element, remap, label);
        try {
          const same = !resolved.target && !recheck.target || resolved.target && recheck.target &&
            await resolved.target.evaluate((node, latest) => node === latest, recheck.target);
          if (!same || recheck.blocked || recheck.ambiguous || recheck.resolution !== resolved.resolution) {
            throw new ToolFailure('stale_ref', '点击目标已变化，请重新读取页面');
          }
        } finally { await recheck.target?.dispose().catch(() => {}); }
        if (generation !== tab.generation || frame.isDetached() || tab.dialog ||
            resolved.target && !await remappedPointerStillOnTarget(target)) {
          throw new ToolFailure('stale_ref', '点击前页面已变化，请重新读取');
        }
        await this.#write(state, async () => {
          if (!resolved.target) { await target.click(options); return; }
          // Current trusted pointer position was verified after the hover. A
          // second move could retarget the associated label via a page handler.
          await tab.page.mouse.down();
          await tab.page.mouse.up();
        });

        let condition: boolean | undefined;
        if (expectation && expected) {
          const target = expectation.visible ? expected : expected.first();
          condition = !tab.dialog && await target.waitFor({ state: expectation.visible ? 'visible' : 'hidden', timeout: expectation.timeout })
            .then(() => true, () => false);
        }
        this.#check(state);
        const after = tab.dialog || frame.isDetached() || tab.page.isClosed() ? undefined : await readPointerState(frame).catch(() => undefined);
        const pageChanged = url !== frame.url() || tabs !== this.#tabs.size || generation !== tab.generation;
        const domChanged = !!before && !!after && JSON.stringify(before.content) !== JSON.stringify(after.content);
        const focusChanged = !!before && !!after && before.focus !== after.focus;
        const promptAppeared = !!tab.dialog || !!before && !!after && after.alerts.some(alert => !before.alerts.includes(alert));
        const observed = pageChanged || domChanged || focusChanged || promptAppeared;
        const effect: BrowserToolEffect = { dispatched: true, targetVerified: true,
          verified: condition !== false && (observed || condition === true && conditionBefore === false), verifiedScope: 'page_effect',
          pageChanged, domChanged, focusChanged, promptAppeared, ...(state.pointerMoved ? { pointerMoved: true } : {}),
          ...(condition === undefined ? {} : { postconditionSatisfied: condition }) };
        const evidence = { targetInfo, ...(resolved.resolution ? { targetResolution: resolved.resolution } : {}) };
        if (condition === false) return { ok: false, code: 'no_effect', text: '已派发点击，未观察到指定页面状态。请先核对原页面。', effect, evidence };
        const text = condition ? '已观察到指定页面条件，请核对实际业务结果' : effect.verified
          ? '已观察到页面变化，请核对实际业务结果' : '已派发点击，请读取原页面核对效果';
        return { ok: true, text, effect, evidence };
      } finally { await resolved.target?.dispose().catch(() => {}); }
    });
  }

  async #input(tab: PageState, args: Record<string, unknown>, state: ActionState): Promise<ToolResult> {
    const text = stringArg(args.text, 'text', 50_000, { trim: false });
    if (args.mode !== undefined && args.mode !== 'replace' && args.mode !== 'append') throw invalid('mode 必须为 replace 或 append');
    if (args.html !== undefined || args.method === 'paste') throw new ToolFailure('unsupported_capability', '此编辑器工具当前支持可核验的纯文本输入');
    const read = (element: ElementHandle<Element>) => element.evaluate(node => ({
      text: node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement ? node.value : node instanceof HTMLElement && node.isContentEditable ? node.innerText : null,
      password: node instanceof HTMLInputElement && node.type === 'password',
      max: node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement ? node.maxLength : -1,
    }));
    return this.#locate(tab, args, async element => {
      const { accessibleName: _accessibleName, ...inputTarget } = await inspectTarget(element);
      const prior = await read(element);
      if (prior.text === null) throw invalid('目标元素不支持文本输入');
      const expected = (args.mode === 'append' ? prior.text : '') + text;
      if (prior.max >= 0 && expected.length > prior.max) throw new ToolFailure('max_length_exceeded', '目标输入框的字数上限不足');
      const options = { timeout: this.#timeout };
      if (args.charByChar === true) {
        if (expected.length > 500) throw invalid('逐字输入一次最多 500 个字符');
        await this.#write(state, () => element.fill('', options));
        await this.#write(state, () => element.type(expected, options));
      } else {
        await this.#write(state, () => element.fill(expected, options));
      }
      const actual = await read(element);
      const verified = actual.text !== null && normalizeInput(actual.text) === normalizeInput(expected);
      const evidence = { inputTarget, inputReadback: { verified, valueLength: actual.text?.length, expectedLength: expected.length,
        ...(!prior.password && !actual.password ? { value: actual.text?.slice(0, 120), previewOnly: true, previewTruncated: (actual.text?.length || 0) > 120 } : {}) } };
      if (!verified) return { ok: false, code: 'verify_failed', text: '输入读回与原文不一致，请核对当前内容', evidence, effect: { dispatched: true } };
      if (args.submit === true) {
        await this.#write(state, () => element.press('Enter', options));
        return { ok: true, text: '输入已读回，已按回车，请核对网页提交结果', evidence, effect: { dispatched: true } };
      }
      return { ok: true, text: '完整文本已读回核验', evidence, effect: { dispatched: true, verified: true, verifiedScope: 'page_effect' } };
    }, false);
  }

  async #fillEditor(tab: PageState, args: Record<string, unknown>, state: ActionState): Promise<ToolResult> {
    const { mode = 'replace', method = 'auto', html, text } = args;
    if (mode !== 'replace' && mode !== 'append' || method !== 'auto' && method !== 'paste' && method !== 'insert_text' ||
      typeof text !== 'string' || html !== undefined && typeof html !== 'string') throw invalid('编辑器正文或输入方式无效');
    if (args.charByChar === true) {
      if (method === 'paste' || html !== undefined) throw invalid('逐字输入只支持纯文本');
      return this.#input(tab, { ...args, submit: false }, state);
    }
    return this.#locate(tab, args, async element => {
      const inputTarget = await inspectTarget(element);
      const result = await fillEditorInput(tab.page, element, {
        text, mode, method, html, timeoutMs: this.#timeout, write: operation => this.#write(state, operation),
        check: () => this.#check(state),
      });
      return { ...result, evidence: { ...result.evidence, inputTarget } };
    }, false);
  }

  async #wait(tab: PageState, args: Record<string, unknown>) {
    const selector = stringArg(args.selector, 'selector', 1000, { optional: true });
    const text = stringArg(args.text, 'text', 250, { optional: true });
    if (!selector && !text) throw invalid('selector 与 text 至少提供一个');
    const frame = this.#frame(tab, args.frame);
    let locator: Locator = selector ? css(frame, selector) : frame.getByText(text);
    if (selector && text) locator = locator.filter({ hasText: text });
    await locator.filter({ visible: true }).first().waitFor({ state: 'visible', timeout: asInt(args.timeoutMs, 8000, 500, 15000) });
    return { ok: true, text: '元素已可见' };
  }

  async #upload(tab: PageState, args: Record<string, unknown>, state: ActionState): Promise<ToolResult> {
    if (!this.#loadUpload) throw new ToolFailure('unsupported_capability', '此工作进程尚未配置已授权文件来源');
    if (!Array.isArray(args.files) || !args.files.length || args.files.length > 9 ||
        !args.files.every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id))) {
      throw invalid('请提供 1 至 9 个本任务授权的文件标识');
    }
    const payloads: UploadPayload[] = [];
    let size = 0;
    for (const id of args.files as string[]) {
      this.#check(state);
      const payload = await this.#loadUpload(id, state.signal);
      if (!payload || typeof payload.name !== 'string' || !payload.name || /[\\/\u0000]/.test(payload.name) || !Buffer.isBuffer(payload.buffer)) {
        throw invalid('授权文件内容无效');
      }
      size += payload.buffer.length;
      if (size > MAX_UPLOAD) throw invalid('本次文件总大小超过 40 MiB');
      payloads.push(payload);
    }
    const target = args.ref || args.selector || args.text || args.field ? args : { ...args, selector: 'input[type=file]' };
    return this.#locate(tab, target, async element => {
      const input = await element.evaluate(node => node instanceof HTMLInputElement && node.type === 'file' ? { multiple: node.multiple } : null);
      if (!input || payloads.length > 1 && !input.multiple) throw invalid('请使用能接受这些文件的上传输入框');
      await this.#write(state, () => element.setInputFiles(payloads, { timeout: this.#timeout }));
      const actual = await element.evaluate(node => node instanceof HTMLInputElement ? [...(node.files || [])].map(file => ({ name: file.name, size: file.size })) : []);
      if (actual.length !== payloads.length || actual.some((file, index) => file.name !== payloads[index].name || file.size !== payloads[index].buffer.length)) {
        return { ok: false, code: 'verify_failed', text: '上传控件中的文件与所选文件不一致', effect: { dispatched: true } };
      }
      return { ...safeData({ files: actual }), effect: { dispatched: true, verified: true, verifiedScope: 'page_effect' } };
    });
  }

  #dialog(tab: PageState) {
    const dialog = tab.dialog;
    return dialog ? { active: true, type: dialog.type(), message: dialog.message().slice(0, 800) } : { active: false };
  }

  async #dispatch(name: string, args: Record<string, unknown>, state: ActionState): Promise<ToolResult> {
    if (name === 'tabs_list') return this.#tabsList();
    if (name === 'tabs_create') return this.#tabsCreate(args, state);
    // 手动会话内嵌接管：画面与坐标/键盘输入。不作为公开工具暴露，仅由工作台管理员使用。
    if (name === 'manual_frame') return this.#manualFrame(args);
    if (name === 'manual_input') return this.#manualInput(args, state);
    const tab = this.#getTab(args);
    const page = tab.page;
    if (tab.dialog && !['dialog_status', 'handle_dialog', 'tabs_close'].includes(name)) {
      throw new ToolFailure('dialog_active', '页面有挂起的对话框，请先查询并处理');
    }
    switch (name) {
      case 'tabs_activate':
        await this.#write(state, () => page.bringToFront()); this.#activeId = tab.id;
        return { ok: true, text: '标签页已激活' };
      case 'tabs_close':
        await this.#write(state, () => page.close());
        return { ok: true, text: '标签页已关闭' };
      case 'navigate': return this.#navigate(tab, asUrl(args.url), state);
      case 'account_identity': {
        const result = await readAccountIdentity(page, tab.id, args.platformId);
        return result.ok ? safeData(result.identity) : result;
      }
      case MIAOXIANG_GENERATE_TOOL: {
        const lyrics = miaoxiangSongText.lyrics.safeParse(args.lyrics), style = miaoxiangSongText.style.safeParse(args.style);
        if (!lyrics.success || !style.success) throw invalid('歌词或风格参数无效');
        return generateMiaoxiangSong(page, { lyrics: lyrics.data, style: style.data },
          { check: () => this.#check(state), write: operation => this.#write(state, operation) }, this.#timeout);
      }
      case MIAOXIANG_STATUS_TOOL: {
        const group = miaoxiangGenerationId.safeParse(args.generationId), hash = miaoxiangLyricsSha256.safeParse(args.lyricsSha256);
        if (!group.success || !hash.success) throw invalid('请提供原生成组与歌词摘要');
        return inspectMiaoxiangSong(page, { generationId: group.data, lyricsSha256: hash.data });
      }
      case 'read_page': return this.#read(tab, args);
      case 'query_elements': return this.#query(tab, args);
      case 'click':
      case 'hover': return this.#pointer(tab, name, args, state);
      case 'type_text': return this.#input(tab, args, state);
      case 'fill_editor': return this.#fillEditor(tab, args, state);
      case 'press_key': {
        const key = parseKey(args);
        const frame = this.#frame(tab, args.frame);
        if (args.frame && !await frame.evaluate(() => document.hasFocus())) throw invalid('该内嵌页面当前没有输入焦点');
        let inputTarget: Awaited<ReturnType<typeof inspectTarget>> | undefined;
        if (['enter', 'numpadenter'].includes(key.split('+').at(-1)?.toLowerCase() ?? '')) {
          const frames = args.frame ? [frame] : tab.page.frames();
          for (const candidate of frames.slice(0, 8)) {
            const focused = await candidate.locator(':focus').elementHandle().catch(() => null);
            if (!focused) continue;
            try {
              const target = await inspectTarget(focused);
              if (target.tagName === 'input' || target.tagName === 'textarea' || target.role === 'textbox' || target.isContentEditable) {
                inputTarget = target;
                break;
              }
            } finally { await focused.dispose().catch(() => {}); }
          }
        }
        await this.#write(state, () => page.keyboard.press(key));
        return { ok: true, text: '已派发按键，请核对当前页面', effect: { dispatched: true },
          ...(inputTarget ? { evidence: { inputTarget } } : {}) };
      }
      case 'wait_for': return this.#wait(tab, args);
      case 'screenshot': {
        const data = await page.screenshot({ type: 'jpeg', quality: 75, timeout: this.#timeout });
        if (data.length > 4 * 1024 * 1024) throw new ToolFailure('browser_tool_error', '当前截图超过响应限制');
        return { ok: true, text: '已截取当前页面', image: { mimeType: 'image/jpeg', data: data.toString('base64') } };
      }
      case 'dialog_status': return safeData(this.#dialog(tab));
      case 'handle_dialog': {
        const dialog = tab.dialog;
        if (!dialog) throw new ToolFailure('not_found', '页面当前没有挂起的对话框');
        const prompt = stringArg(args.promptText, 'promptText', 2000, { trim: false, optional: true });
        await this.#write(state, () => args.accept === false ? dialog.dismiss() : dialog.accept(args.promptText === undefined ? undefined : prompt));
        if (tab.dialog === dialog) tab.dialog = undefined;
        return { ok: true, text: '对话框已处理', effect: { dispatched: true } };
      }
      case 'upload_file': return this.#upload(tab, args, state);
      case 'evaluate_js': {
        const expression = stringArg(args.expression ?? args.script, 'expression', 4096);
        if (args.expression !== undefined && args.script !== undefined && args.expression !== args.script) throw invalid('expression 与 script 须相同');
        const frame = this.#frame(tab, args.frame);
        try { return safeData(await readBrowserExpression(frame, expression, state.signal)); }
        catch (error) {
          if (error instanceof BrowserExpressionError) throw new ToolFailure(error.code, error.message);
          throw error;
        }
      }
      default: throw new ToolFailure('tool_not_allowed', '当前云浏览器工具不可用');
    }
  }
}

export async function connectBrowser(cdpUrl: string, { timeoutMs = DEFAULT_TIMEOUT, signal, loadUpload, allowDocument }: BrowserConnectionOptions = {}): Promise<BrowserConnection> {
  const url = officialControlUrl(cdpUrl);
  const timeout = asInt(timeoutMs, DEFAULT_TIMEOUT, 500, 30_000);
  if (signal?.aborted) throw new CapyBrowserError('cancelled', '浏览器连接已取消');
  let transport: ControlTransport | undefined;
  let browser: Browser | undefined;
  const abort = () => transport?.close();
  try {
    const control = new ControlTransport(url, timeout);
    transport = control;
    await control.ready(signal);
    if (signal?.aborted) throw stopped();
    signal?.addEventListener('abort', abort, { once: true });
    browser = await chromium.connectOverCDP(control, { timeout, noDefaults: true });
    const context = browser.contexts()[0];
    if (signal?.aborted || !context) throw offline();
    if (allowDocument) {
      // Block top-level navigation and redirects to unapproved origins
      // before the document content can enter the collection context.
      await context.route('**/*', async route => {
        const request = route.request();
        if (request.isNavigationRequest() && request.resourceType() === 'document' && !allowDocument(request.url())) {
          await route.abort('blockedbyclient').catch(() => {});
          return;
        }
        await route.continue().catch(() => {});
      });
    }
    return new PageTools(browser, context, () => control.close(), timeout, loadUpload);
  } catch {
    transport?.close();
    await browser?.close().catch(() => {});
    throw new CapyBrowserError(signal?.aborted ? 'cancelled' : 'cloud_browser_connection_failed',
      signal?.aborted ? '浏览器连接已取消' : '云浏览器控制连接建立失败');
  } finally { signal?.removeEventListener('abort', abort); }
}
