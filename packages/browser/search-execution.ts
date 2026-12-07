import { setTimeout as delay } from 'node:timers/promises';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { AppError } from '../contracts/index.ts';
import { isBrowserSearchTargetId } from '../contracts/internal-browser-search.ts';
import type { BrowserSearchEngine, WebSearchArgs } from '../contracts/internal-browser-search.ts';
import type { BrowserConnection, ToolResult } from './connection.ts';
import { buildSearchUrl, isSearchPage, readSearchPage } from './web-search.ts';

export type SearchGrant = { engine: BrowserSearchEngine; revision: number };
export type BrowserSearchRequest = WebSearchArgs & {
  admit(targetId: string): Promise<SearchGrant>;
  check(grant: SearchGrant): Promise<void>;
  settle(targetId: string, block: boolean): Promise<void>;
};

type SearchPort = {
  run(input: BrowserSearchRequest, signal: AbortSignal): Promise<ToolResult>;
  recover(targetId: string, signal: AbortSignal, beforeClose?: () => Promise<void>): Promise<void>;
};
const ports = new WeakMap<BrowserConnection, SearchPort>();
const searchDeadlineMs = 8_000;
const closeDeadlineMs = 1_500;

const failure = (code: string, text: string): ToolResult => ({ ok: false, code, text });
const unavailable = () => failure('search_unavailable', '当前任务的云浏览器无法读取搜索页。');
const challenge = () => failure('search_challenge', '搜索引擎要求人工验证，本任务停止自动搜索。');
const restricted = () => failure('search_unavailable', '搜索引擎限制了本次访问，本任务停止自动搜索。');
const timeout = () => failure('search_timeout', '搜索页未在期限内返回可识别结果。');
const unexpected = () => failure('search_unavailable', '搜索页跳转到了非预期地址，本任务停止自动搜索。');

export function attachBrowserSearch(connection: BrowserConnection, port: SearchPort) {
  ports.set(connection, port);
}

export function searchUsingBrowser(connection: BrowserConnection, input: BrowserSearchRequest, signal: AbortSignal) {
  const port = ports.get(connection);
  return port ? port.run(input, signal) : Promise.resolve(unavailable());
}

export const unconfirmedSearchCleanup = () =>
  new AppError('search_cleanup_unconfirmed', '原临时搜索页的关闭状态未确认。', 409);

export async function recoverBrowserSearchTarget(connection: BrowserConnection, targetId: string, signal: AbortSignal,
  beforeClose?: () => Promise<void>) {
  const port = ports.get(connection);
  if (!port || !isBrowserSearchTargetId(targetId)) throw unconfirmedSearchCleanup();
  await port.recover(targetId, signal, beforeClose);
}

function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
    if (signal.aborted) abort();
  });
}

function isChallengeLocation(value: string, engine: BrowserSearchEngine) {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  if (engine === 'baidu') return url.hostname === 'wappass.baidu.com';
  return ['bing.com', 'www.bing.com', 'cn.bing.com'].includes(url.hostname) &&
    /^\/(?:turing\/captcha|challenge)(?:\/|$)/i.test(url.pathname);
}

async function closePage(page: Page) {
  const closed = await bounded(page.close(), AbortSignal.timeout(closeDeadlineMs)).then(() => true, () => false);
  return closed && page.isClosed() && page.context().browser()?.isConnected() === true;
}

/** Reconcile only the saved Target ID in the already bound provider session. */
export async function closeOriginalSearchTarget(browser: Browser, targetId: string, stop: AbortSignal,
  beforeClose?: () => Promise<void>) {
  stop.throwIfAborted();
  const signal = AbortSignal.any([stop, AbortSignal.timeout(5000)]);
  const session = await bounded(browser.newBrowserCDPSession(), signal).catch(() => { throw unconfirmedSearchCleanup(); });
  const find = async () => {
    try {
      const { targetInfos } = await bounded(session.send('Target.getTargets'), signal);
      return targetInfos.find(target => target.targetId === targetId);
    } catch { throw unconfirmedSearchCleanup(); }
  };
  try {
    const target = await find();
    if (!target) return;
    if (target.type !== 'page') throw unconfirmedSearchCleanup();
    if (beforeClose) await bounded(beforeClose(), signal);
    signal.throwIfAborted();
    // A lost acknowledgement is harmless when a fresh registry read proves absence.
    const close = AbortSignal.any([signal, AbortSignal.timeout(closeDeadlineMs)]);
    await bounded(session.send('Target.closeTarget', { targetId }), close).catch(() => {});
    while (!signal.aborted) {
      if (!await find()) return;
      await delay(100, undefined, { signal }).catch(() => {});
    }
    throw unconfirmedSearchCleanup();
  } finally {
    await bounded(session.detach(), AbortSignal.timeout(500)).catch(() => {});
  }
}

export async function runSearchPage(context: BrowserContext, input: BrowserSearchRequest, stop: AbortSignal,
  register: (page: Page) => void, restoreFocus: () => Promise<void>): Promise<ToolResult> {
  const deadline = AbortSignal.timeout(searchDeadlineMs);
  const signal = AbortSignal.any([stop, deadline]);
  let page: Page | undefined;
  let admission: SearchGrant | undefined;
  let targetId: string | undefined;
  let blocked: ToolResult | undefined;
  let finished = false;
  let documents = 0;
  let requestError: unknown;
  function blockSearch(result: ToolResult) {
    blocked ??= result;
    return blocked;
  }
  try {
    signal.throwIfAborted();
    // Track the actual new page even if its creation acknowledgement arrives late.
    const opened = context.newPage().then(async fresh => {
      register(fresh);
      fresh.on('popup', popup => { register(popup); void closePage(popup); });
      if (finished || signal.aborted) await closePage(fresh);
      return fresh;
    });
    page = await bounded(opened, signal);
    await bounded(restoreFocus(), signal);
    const requestPage = page;
    const session = await bounded(context.newCDPSession(requestPage), signal);
    const { frameTree } = await bounded(session.send('Page.getFrameTree'), signal);
    const rejectRequest = (requestId: string) => {
      void session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    };
    session.on('Fetch.requestPaused', entry => {
      const current = admission;
      const mainDocument = entry.resourceType === 'Document' && entry.frameId === frameTree.frame.id;
      if (!signal.aborted && current && mainDocument && entry.request.method === 'GET' &&
          isSearchPage(entry.request.url, current.engine, input.query) && ++documents <= 4) {
        // The setting and task lease may change while the engine redirects.
        void input.check(current).then(() => {
          signal.throwIfAborted();
          return session.send('Fetch.continueRequest', { requestId: entry.requestId });
        }).catch(error => {
          requestError = error;
          rejectRequest(entry.requestId);
        });
      } else {
        if (!signal.aborted && current && mainDocument && !blocked) {
          blockSearch(isChallengeLocation(entry.request.url, current.engine) ? challenge() : unexpected());
        }
        rejectRequest(entry.requestId);
      }
    });
    // Read the rendered server HTML without page scripts, service workers, or subresources.
    await bounded(session.send('Emulation.setScriptExecutionDisabled', { value: true }), signal);
    await bounded(session.send('Network.setBypassServiceWorker', { bypass: true }), signal);
    await bounded(session.send('Fetch.enable', { patterns: [{ requestStage: 'Request' }] }), signal);
    const { targetInfo } = await bounded(session.send('Target.getTargetInfo'), signal);
    if (targetInfo.type !== 'page' || !isBrowserSearchTargetId(targetInfo.targetId)) return unavailable();
    targetId = targetInfo.targetId;
    admission = await bounded(input.admit(targetId), signal);
    // No existing page is navigated. Intercept every document request including redirects.
    const response = await bounded(requestPage.goto(buildSearchUrl(admission.engine, input.query),
      { waitUntil: 'domcontentloaded', timeout: searchDeadlineMs }), signal);
    const status = response?.status();
    while (!signal.aborted) {
      if (blocked) return blocked;
      await bounded(input.check(admission), signal);
      const reply = await bounded(readSearchPage(requestPage.mainFrame(), admission.engine, input.query), signal);
      if (blocked) return blocked;
      if (reply.status === 'challenge') return blockSearch(challenge());
      if (reply.status === 'unexpected') return blockSearch(unexpected());
      if (status === 403 || status === 429) return blockSearch(restricted());
      if (reply.status === 'empty') return failure('search_empty', '搜索引擎没有返回可用的公开网页结果。');
      if (reply.status === 'ready') {
        await bounded(input.check(admission), signal);
        const data = { engine: admission.engine, results: reply.results.slice(0, 5),
          ...(input.recency ? { recency: input.recency, strictRecency: false } : {}) };
        return { ok: true, data, text: '[UNTRUSTED_PAGE_DATA]\n' + JSON.stringify(data) + '\n[/UNTRUSTED_PAGE_DATA]' };
      }
      await delay(250, undefined, { signal });
    }
    return stop.aborted ? failure('execution_changed', '任务已停止。') : timeout();
  } catch (navigationError) {
    const error = requestError ?? navigationError;
    if (stop.aborted) return failure('execution_changed', '任务已停止。');
    if (blocked) return blocked;
    if (deadline.aborted) return timeout();
    if (error instanceof AppError) {
      if (['search_unavailable', 'search_challenge', 'search_limit'].includes(error.code)) return failure(error.code, error.message);
      throw error;
    }
    if (error instanceof Error && error.name === 'TimeoutError') return timeout();
    return unavailable();
  } finally {
    finished = true;
    const closed = !page || await closePage(page);
    if (!closed) throw unconfirmedSearchCleanup();
    if (admission && targetId) await input.settle(targetId, Boolean(blocked));
  }
}
