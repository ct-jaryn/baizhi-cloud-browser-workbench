import { isIP } from 'node:net';
import type { Frame } from 'playwright-core';

export type SearchEngine = 'bing' | 'baidu';
export type SearchResult = { title: string; url: string; snippet: string };
export type SearchPage = { status: 'ready' | 'empty' | 'challenge' | 'unexpected' | 'loading'; results: SearchResult[] };

const bingHosts = new Set(['www.bing.com', 'cn.bing.com', 'bing.com']);
const baiduHosts = new Set(['www.baidu.com', 'baidu.com']);
const maxResults = 8;
const maxTitleLength = 160;
const maxSnippetLength = 480;
const maxUrlLength = 2_048;

function requireEngine(engine: string): asserts engine is SearchEngine {
  if (engine !== 'bing' && engine !== 'baidu') throw new TypeError('Unsupported search engine.');
}

export function buildSearchUrl(engine: SearchEngine, query: string): string {
  requireEngine(engine);
  if (typeof query !== 'string') throw new TypeError('Search query must be a string.');
  const url = new URL(engine === 'baidu' ? 'https://www.baidu.com/s' : 'https://www.bing.com/search');
  url.searchParams.set(engine === 'baidu' ? 'wd' : 'q', query);
  if (engine === 'bing') url.searchParams.set('setlang', 'zh-CN');
  return url.href;
}

export function isSearchPage(href: string, engine: SearchEngine, query: string): boolean {
  if (engine !== 'bing' && engine !== 'baidu' || typeof query !== 'string') return false;
  try {
    const url = new URL(href);
    const param = engine === 'baidu' ? 'wd' : 'q';
    const hosts = engine === 'baidu' ? baiduHosts : bingHosts;
    return url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443') &&
      hosts.has(url.hostname.toLowerCase()) && url.pathname === (engine === 'baidu' ? '/s' : '/search') &&
      url.searchParams.getAll(param).length === 1 && url.searchParams.get(param) === query;
  } catch { return false; }
}

function isBaiduChallengeUrl(href: string): boolean {
  try { return new URL(href).hostname.toLowerCase() === 'wappass.baidu.com'; }
  catch { return false; }
}

type ExtractedResult = Omit<SearchResult, 'url'> & { links: string[] };
type ExtractedPage = { href: string; challenge: boolean; ready: boolean; empty: boolean; rows: ExtractedResult[] };

// This function is serialized by Playwright and runs only in the supplied frame.
// It is deliberately self-contained and performs DOM reads only.
function extractSearchPage(engine: SearchEngine): ExtractedPage {
  const href = location.href;
  const host = location.hostname.toLowerCase();
  const title = String(document.title || '').slice(0, 512);
  const visible = (element: Element | null | undefined): element is Element => {
    if (!element || !element.isConnected || !element.getClientRects().length) return false;
    const view = element.ownerDocument.defaultView;
    if (!view) return false;
    let depth = 0;
    for (let current: Element | null = element; current; current = current.parentElement) {
      if (++depth > 64) return false;
      const style = view.getComputedStyle(current);
      if (current.hasAttribute('hidden') || current.getAttribute('aria-hidden')?.toLowerCase() === 'true' ||
          style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          style.opacity === '0' || style.contentVisibility === 'hidden') return false;
    }
    return true;
  };
  const firstVisible = <T extends Element>(elements: NodeListOf<T>) => {
    for (let index = 0; index < Math.min(elements.length, 8); index++) {
      if (visible(elements[index])) return elements[index];
    }
  };
  const searchTitle = /(?:\s-\s(?:搜索|Search|Bing)|_百度搜索)$/i.test(title);
  const challenge = (!searchTitle && /安全验证|人机验证|captcha|verify (?:you are|your identity)|just a moment/i.test(title)) ||
    host === 'wappass.baidu.com' ||
    Boolean(firstVisible(document.querySelectorAll('#b_captcha, #captcha, #captcha-container, iframe[src*="captcha"], iframe[src*="challenge"]')));
  if (challenge) return { href, challenge: true, ready: document.readyState === 'complete', empty: false, rows: [] };

  const hosts = engine === 'baidu' ? ['www.baidu.com', 'baidu.com'] : ['www.bing.com', 'cn.bing.com', 'bing.com'];
  if (!hosts.includes(host)) return { href, challenge: false, ready: false, empty: false, rows: [] };

  const compact = (value: unknown, limit: number) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const scannedLimit = 120;
  const root = document.querySelector(engine === 'baidu' ? '#content_left' : '#b_results');
  const rowSelector = engine === 'baidu' ? '.c-container, .result' : 'li.b_algo';
  const rows: ExtractedResult[] = [];
  if (root) {
    const childCount = Math.min(root.children.length, 1_000);
    let scanned = 0;
    for (let index = 0; index < childCount && rows.length < 30 && scanned < scannedLimit; index++) {
      const node = root.children[index];
      if (!node.matches(rowSelector)) continue;
      scanned++;
      if (!visible(node) || node.matches('.b_ad, .ec-tuiguang, .ec_tuiguang_pplink, [data-tuiguang]') ||
          node.querySelector('.b_ad, .ec-tuiguang, .ec_tuiguang_pplink, [data-tuiguang]')) continue;
      const anchor = firstVisible(node.querySelectorAll<HTMLAnchorElement>(engine === 'baidu' ? 'h3 a' : 'h2 a'));
      if (!anchor) continue;
      const snippetNode = node.querySelector<HTMLElement>(engine === 'baidu' ? '.c-abstract, [class*="content-right"]' : '.b_caption p');
      const snippet = compact(visible(snippetNode) ? snippetNode.innerText : (node as HTMLElement).innerText, 480);
      rows.push({
        title: compact(anchor.innerText || anchor.textContent, 160),
        links: [anchor.getAttribute('data-landurl'), node.getAttribute('data-landurl'), anchor.href]
          .filter((value): value is string => Boolean(value)),
        snippet,
      });
    }
  }
  const emptySelector = engine === 'baidu' ? '#content_left .nors, #content_left .norsSuggest' : '#b_results .b_no, #b_results .b_noResults';
  const empty = Boolean(firstVisible(document.querySelectorAll(emptySelector)));
  return { href, challenge: false, ready: document.readyState === 'complete', empty, rows };
}

function decodeBingRedirect(raw: string): string | undefined {
  try {
    const redirect = new URL(raw);
    if (!bingHosts.has(redirect.hostname.toLowerCase()) || redirect.pathname !== '/ck/a') return raw;
    if (redirect.protocol !== 'https:' || redirect.username || redirect.password || (redirect.port && redirect.port !== '443')) return undefined;
    const values = redirect.searchParams.getAll('u');
    if (values.length !== 1 || !values[0].startsWith('a1')) return undefined;
    const encoded = values[0].slice(2);
    if (!encoded || encoded.length > maxUrlLength * 2) return undefined;
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(encoded, 'base64url'));
  } catch { return undefined; }
}

function publicResultUrl(raw: string): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > maxUrlLength * 2) return undefined;
  const candidate = decodeBingRedirect(raw);
  if (!candidate || candidate.length > maxUrlLength) return undefined;
  try {
    const url = new URL(candidate);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (isIP(host) || !host.includes('.') || host.endsWith('.') ||
        /(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion)$/.test(host) ||
        /(?:^|\.)home\.arpa$/.test(host)) return undefined;
    const privateParameter = /^(?:access[-_]?token|refresh[-_]?token|id[-_]?token|token|api[-_]?key|auth[-_]?token|authorization|session[-_]?id|oauth[-_]?code|code|signature|sig|password|credential|x-amz-signature)$/i;
    const fragmentParams = new URLSearchParams(url.hash.slice(1).split('?').pop());
    if ([...url.searchParams.keys(), ...fragmentParams.keys()].some(key => privateParameter.test(key))) return undefined;
    url.hash = '';
    const result = url.href;
    return result.length <= maxUrlLength ? result : undefined;
  } catch { return undefined; }
}

function normalizeResults(rows: ExtractedResult[]): SearchResult[] {
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (const row of rows.slice(0, 30)) {
    let url: string | undefined;
    for (const link of row.links) {
      url = publicResultUrl(link.startsWith('//') ? 'https:' + link : link);
      if (url) break;
    }
    const title = String(row.title || '').replace(/\s+/g, ' ').trim().slice(0, maxTitleLength);
    const snippet = String(row.snippet || '').replace(/\s+/g, ' ').trim().slice(0, maxSnippetLength);
    if (!url || (!title && !snippet) || seen.has(url)) continue;
    results.push({ title: title || url, url, snippet });
    seen.add(url);
    if (results.length >= maxResults) break;
  }
  return results;
}

export async function readSearchPage(frame: Frame, engine: SearchEngine, query: string): Promise<SearchPage> {
  requireEngine(engine);
  try {
    const startUrl = frame.url();
    if (isBaiduChallengeUrl(startUrl)) return { status: 'challenge', results: [] };
    const page = await frame.evaluate(extractSearchPage, engine);
    const finalUrl = frame.url();
    if (isBaiduChallengeUrl(finalUrl)) return { status: 'challenge', results: [] };
    if (page.href !== finalUrl) return { status: isSearchPage(finalUrl, engine, query) ? 'loading' : 'unexpected', results: [] };
    if (page.challenge) return { status: 'challenge', results: [] };
    if (!isSearchPage(finalUrl, engine, query)) return { status: 'unexpected', results: [] };
    const results = normalizeResults(page.rows);
    if (!page.ready) return { status: 'loading', results: [] };
    if (results.length) return { status: 'ready', results };
    if (page.empty) return { status: 'empty', results: [] };
    return { status: 'loading', results: [] };
  } catch {
    return { status: 'loading', results: [] };
  }
}
