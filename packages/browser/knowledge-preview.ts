import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import { AppError } from '../contracts/index.ts';
import { KNOWLEDGE_PREVIEW_MAX_TEXT, KNOWLEDGE_PREVIEW_MAX_TITLE, KNOWLEDGE_PREVIEW_MAX_URL, knowledgePreviewUrl } from '../domain/knowledge/web-preview-policy.ts';
import { CapyBrowserError } from './capybrowser.ts';

export type KnowledgePageCapture = { title: string; text: string; sourceUrl: string; truncated: boolean };

const timeoutMs = 15_000;
const settleMs = 4_000;
const observeIntervalMs = 200;
const maxRequests = 120;
const maxRedirects = 4;
const maxResponse = 4 * 1024 * 1024;
const maxTransfer = 20 * 1024 * 1024;
const reads = new Set(['GET', 'HEAD', 'OPTIONS']);
const assets = new Set(['Stylesheet', 'Script', 'Image', 'Font', 'XHR', 'Fetch', 'Preflight']);
const documentTypes = new Set(['text/html', 'application/xhtml+xml', 'text/plain']);
const documentPolicy = "sandbox allow-scripts allow-same-origin; frame-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'";
const world = 'jaryn_knowledge_preview';

function error(code: string, message: string) { return new CapyBrowserError('knowledge_preview_' + code, message); }
const failed = () => error('failed', '未能读取云浏览器中的网页正文。');
const denied = () => error('navigation_denied', '网页导航超出本次安全预览的范围。');
const limited = () => error('limit', '网页请求或响应过大，已停止本次预览。');
const unsupported = () => error('content_unsupported', '网页预览支持 HTML 和纯文本。');

function navigationUrl(raw: string) {
  const value = knowledgePreviewUrl(raw);
  value.hash = '';
  return value;
}

function requestUrl(raw: string) {
  try { return navigationUrl(raw); } catch { return undefined; }
}

// The deployment's checked forward proxy provides destination/DNS isolation.
// This additional page policy limits the requests and navigation we dispatch.
async function guardPage(cdp: CDPSession, frameId: string, initialUrl: URL, abort: AbortController) {
  const documents = new Set<string>();
  const responseBytes = new Map<string, number>();
  let requestCount = 0, redirects = 0, transfer = 0;
  cdp.on('Network.dataReceived', ({ requestId, dataLength, encodedDataLength }) => {
    const length = Math.max(dataLength, encodedDataLength, 0);
    const received = (responseBytes.get(requestId) ?? 0) + length;
    responseBytes.set(requestId, received);
    transfer += length;
    if (received > maxResponse || transfer > maxTransfer) abort.abort(limited());
  });
  cdp.on('Network.loadingFinished', ({ requestId }) => { responseBytes.delete(requestId); });
  cdp.on('Network.loadingFailed', ({ requestId }) => { responseBytes.delete(requestId); });
  cdp.on('Fetch.requestPaused', event => {
    void (async () => {
      const { requestId, request, resourceType, redirectedRequestId, responseStatusCode, responseErrorReason } = event;
      const main = resourceType === 'Document' && event.frameId === frameId;
      const block = () => cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      if (abort.signal.aborted) { await block(); return; }
      if (responseStatusCode !== undefined || responseErrorReason !== undefined) {
        const headers = event.responseHeaders ?? [];
        const header = (name: string) => headers.find(item => item.name.toLowerCase() === name)?.value;
        const size = header('content-length');
        if (size && /^\d+$/.test(size) && Number(size) > maxResponse) { abort.abort(limited()); return; }
        if (main && (responseStatusCode === undefined || responseStatusCode < 200 || responseStatusCode >= 400)) {
          abort.abort(error('http_error', '目标网页未返回可读取的响应。'));
          return;
        }
        if (main && responseStatusCode !== undefined && responseStatusCode < 300) {
          if (/\battachment\b/i.test(header('content-disposition') ?? '') ||
              !documentTypes.has(header('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '')) {
            abort.abort(unsupported());
            return;
          }
          await cdp.send('Fetch.continueResponse', {
            requestId, responseCode: responseStatusCode, responsePhrase: event.responseStatusText,
            responseHeaders: [...headers, { name: 'Content-Security-Policy', value: documentPolicy }],
          });
          return;
        }
        await cdp.send('Fetch.continueResponse', { requestId });
        return;
      }
      if (++requestCount > maxRequests) { abort.abort(limited()); return; }
      const next = requestUrl(request.url);
      if (main) {
        const first = documents.size === 0 && redirectedRequestId === undefined && next?.href === initialUrl.href;
        const redirect = redirectedRequestId !== undefined && documents.has(redirectedRequestId);
        if (!next || request.method !== 'GET' || !(first || redirect) || redirect && ++redirects > maxRedirects) {
          abort.abort(denied());
          return;
        }
        documents.add(requestId);
      } else if (!next || !reads.has(request.method) || !assets.has(resourceType)) {
        await block();
        return;
      }
      await cdp.send('Fetch.continueRequest', { requestId });
    })().catch(() => { if (!abort.signal.aborted) abort.abort(failed()); });
  });
  await cdp.send('Page.enable');
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.setBypassServiceWorker', { bypass: true });
  await cdp.send('Network.setBlockedURLs', { urls: ['ws://*', 'wss://*'] });
  await cdp.send('Page.setDownloadBehavior', { behavior: 'deny' });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + removeSideChannels.toString() + ')()' });
  await cdp.send('Fetch.enable', { patterns: [
    { urlPattern: '*', requestStage: 'Request' },
    { urlPattern: '*', requestStage: 'Response' },
  ] });
}

function removeSideChannels() {
  const prevent = (target: object, name: string, value: unknown = undefined) => {
    try { Object.defineProperty(target, name, { value, configurable: false, writable: false }); } catch { /* The browser may already disable it. */ }
  };
  for (const name of ['WebSocket', 'WebTransport', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'Worker', 'SharedWorker']) {
    prevent(window, name);
  }
  prevent(window, 'open', () => null);
  prevent(navigator, 'serviceWorker');
  prevent(navigator, 'sendBeacon', () => false);
}

function readVisibleDocument(maxText: number, maxTitle: number, maxUrl: number, allowFallback: boolean) {
  // Run in an isolated CDP world so the page cannot replace DOM accessors used here.
  const skipped = 'script,style,noscript,template,svg,canvas,iframe,object,embed,form,input,textarea,select,button,[hidden],[aria-hidden="true"],[contenteditable="true"]';
  const separator = 'p,div,br,li,article,section,blockquote,pre,h1,h2,h3,h4,h5,h6,tr,dt,dd';
  const elementVisible = (element: Element) => {
    if (element.matches(skipped)) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.opacity !== '0';
  };
  const clean = (value: string) => value.replaceAll('\0', '').toWellFormed();
  let remaining = 25_000;
  function collect(root: HTMLElement | null) {
    let text = '', truncated = false;
    if (!root || !elementVisible(root)) return { text, truncated };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, node => {
      if (--remaining <= 0) throw new RangeError();
      if (node instanceof Element && !elementVisible(node)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    });
    try {
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node instanceof Element) {
          if (node.matches(separator) && text && !text.endsWith('\n')) text += '\n';
        } else if (node instanceof Text) {
          const room = maxText - text.length;
          const line = clean(node.data.slice(0, room + 1)).replace(/\s+/g, ' ');
          text += line.slice(0, room);
          if (node.data.length > room || line.length > room) { truncated = true; break; }
        }
        if (text.length >= maxText) { truncated = true; break; }
      }
    } catch (err) {
      if (!(err instanceof RangeError) || remaining > 0) throw err;
      truncated = true;
    }
    return { text: text.replace(/[ \t]+\n/g, '\n').replace(/\n +/g, '\n').trim().toWellFormed(), truncated };
  }
  const main = document.querySelector<HTMLElement>('main,[role=main],article');
  const title = clean(document.title.slice(0, maxTitle)).trim();
  const url = location.href.slice(0, maxUrl + 1);
  const busy = (main ?? document.body)?.closest('[aria-busy="true" i]');
  if (busy) return { text: '', title, url, truncated: false, loading: true };
  const primary = collect(main ?? document.body);
  const extracted = allowFallback && main && !primary.text && !primary.truncated ? collect(document.body) : primary;
  const loading = /^(?:loading(?: (?:page|content))?|please wait|加载中|正在加载|请稍候)[\s.…。!！]*$/i.test(extracted.text);
  return { ...extracted, title, url, loading };
}

export async function captureFromContext(
  context: BrowserContext, input: { url: string }, disconnect: () => Promise<unknown>, parent?: AbortSignal,
): Promise<KnowledgePageCapture> {
  const original = knowledgePreviewUrl(input.url);
  const initialUrl = navigationUrl(original.href);
  const deadline = AbortSignal.timeout(timeoutMs);
  const policy = new AbortController();
  const signal = AbortSignal.any(parent ? [parent, deadline, policy.signal] : [deadline, policy.signal]);
  const abortedError = () => policy.signal.aborted ? policy.signal.reason as CapyBrowserError
    : deadline.aborted ? error('timeout', '网页预览已超时。') : error('cancelled', '网页预览已取消。');
  if (signal.aborted) throw abortedError();
  if (context.serviceWorkers().length || context.pages().some(page => page.url() !== 'about:blank')) {
    throw error('unavailable', '网页预览需要独立的空白云浏览器。');
  }
  const interrupted = Promise.withResolvers<never>();
  const abortListener = () => { void disconnect().catch(() => {}); interrupted.reject(abortedError()); };
  signal.addEventListener('abort', abortListener, { once: true });
  const capture = async (): Promise<KnowledgePageCapture> => {
    const page = await context.newPage();
    const stopPopups = (candidate: Page) => { if (candidate !== page) void candidate.close().catch(() => {}); };
    try {
      signal.throwIfAborted();
      context.on('page', stopPopups);
      page.on('dialog', dialog => { void dialog.dismiss().catch(() => {}); });
      page.on('download', download => { void download.cancel().catch(() => {}); policy.abort(unsupported()); });
      await page.routeWebSocket(/.*/, route => route.close({ code: 1008 }));
      const cdp = await context.newCDPSession(page);
      const { frameTree: { frame: { id: frameId } } } = await cdp.send('Page.getFrameTree');
      await guardPage(cdp, frameId, initialUrl, policy);
      signal.throwIfAborted();
      const response = await page.goto(original.href, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      const responseUrl = response && requestUrl(response.url());
      if (!response || !responseUrl || !response.ok()) throw failed();
      const settleUntil = performance.now() + settleMs;
      const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId, worldName: world });
      const expression = '(' + readVisibleDocument.toString() + ')';
      while (true) {
        signal.throwIfAborted();
        const lastObservation = performance.now() >= settleUntil;
        const args = [KNOWLEDGE_PREVIEW_MAX_TEXT, KNOWLEDGE_PREVIEW_MAX_TITLE, KNOWLEDGE_PREVIEW_MAX_URL, lastObservation];
        const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
          expression: expression + '(' + args.join(',') + ')',
          contextId: executionContextId, returnByValue: true,
        });
        signal.throwIfAborted();
        if (exceptionDetails || !result.value || typeof result.value !== 'object') throw failed();
        const { title, text, url, truncated, loading } = result.value as Partial<KnowledgePageCapture & { url: string; loading: boolean }>;
        if (typeof title !== 'string' || title.length > KNOWLEDGE_PREVIEW_MAX_TITLE || typeof text !== 'string' ||
            text.length > KNOWLEDGE_PREVIEW_MAX_TEXT || typeof truncated !== 'boolean' || typeof url !== 'string' ||
            typeof loading !== 'boolean') throw failed();
        const final = navigationUrl(url);
        if (final.origin !== responseUrl.origin || page.url() !== url) throw denied();
        if (text.trim() && !loading) {
          final.search = '';
          return { title: title || final.hostname.slice(0, KNOWLEDGE_PREVIEW_MAX_TITLE), text, sourceUrl: final.href, truncated };
        }
        if (lastObservation) throw error('empty', loading ? '网页正文仍在加载。' : '网页没有可导入的可见正文。');
        const nextObservation = Math.max(1, Math.min(observeIntervalMs, settleUntil - performance.now()));
        await delay(nextObservation, undefined, { signal });
      }
    } finally {
      context.off('page', stopPopups);
      await page.close({ runBeforeUnload: false }).catch(() => {});
    }
  };
  try { return await Promise.race([capture(), interrupted.promise]); }
  catch (exception) {
    if (signal.aborted) throw abortedError();
    if (exception instanceof CapyBrowserError || exception instanceof AppError) throw exception;
    throw failed();
  } finally {
    signal.removeEventListener('abort', abortListener);
  }
}
