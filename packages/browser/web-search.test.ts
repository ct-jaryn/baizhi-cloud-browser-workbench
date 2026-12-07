import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { runSearchPage } from './search-execution.ts';
import { buildSearchUrl, isSearchPage, readSearchPage } from './web-search.ts';

const query = 'fixture & q=override / 中文';
const chromePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE || process.env.JARYN_CHROME_BIN || process.env.CHROME_BIN || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find(path => existsSync(path));

test('search URLs use fixed HTTPS engines and require the exact query', () => {
  for (const [engine, host, path, param] of [
    ['bing', 'www.bing.com', '/search', 'q'],
    ['baidu', 'www.baidu.com', '/s', 'wd'],
  ] as const) {
    const href = buildSearchUrl(engine, query);
    const url = new URL(href);
    assert.equal(url.origin, `https://${host}`);
    assert.equal(url.pathname, path);
    assert.deepEqual(url.searchParams.getAll(param), [query]);
    assert.equal(url.searchParams.has('override'), false);
    assert.equal(isSearchPage(href, engine, query), true);
    assert.equal(isSearchPage(href, engine, 'different query'), false);
  }
  assert.equal(isSearchPage('https://www.bing.com.attacker.invalid/search?q=fixture', 'bing', 'fixture'), false);
  assert.equal(isSearchPage('http://www.bing.com/search?q=fixture', 'bing', 'fixture'), false);
  assert.equal(isSearchPage('https://www.bing.com/images/search?q=fixture', 'bing', 'fixture'), false);
  assert.equal(isSearchPage('https://www.bing.com/search?q=fixture&q=other', 'bing', 'fixture'), false);
  assert.throws(() => buildSearchUrl('invalid' as 'bing', query), TypeError);
});

test('search extraction reads isolated Chrome DOM fixtures without live search or link navigation', {
  skip: chromePath ? false : '本机未找到 Chrome/Chromium；设置 JARYN_BROWSER_TEST_EXECUTABLE 可运行离线 DOM 验收',
  timeout: 60_000,
}, async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromePath,
    proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1,localhost' },
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-mock-keychain', '--password-store=basic'],
  });
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    const fixtures = new Map<string, string>();
    const statuses = new Map<string, number>();
    const blocked = new Set<string>();
    await context.route('**/*', async route => {
      const url = route.request().url();
      const html = fixtures.get(url);
      if (html === undefined) {
        blocked.add(url);
        await route.abort();
      } else {
        await route.fulfill({ status: statuses.get(url) ?? 200, contentType: 'text/html; charset=utf-8', body: html });
      }
    });
    const page = await context.newPage();
    const load = async (href: string, html: string, engine: 'bing' | 'baidu' = 'bing', searchQuery = query) => {
      fixtures.set(href, `<!doctype html><meta charset="utf-8">${html}`);
      await page.goto(href, { waitUntil: 'load' });
      return readSearchPage(page.mainFrame(), engine, searchQuery);
    };
    const bingUrl = buildSearchUrl('bing', query);
    const bingRedirect = `https://www.bing.com/ck/a?u=a1${Buffer.from('https://docs.example.org/guide?ref=fixture', 'utf8').toString('base64url')}`;
    const bingRedirectAttribute = bingRedirect.replaceAll('&', '&amp;');
    const bingHtml = `<title>fixture - Bing</title><ol id="b_results">
      <li class="b_algo"><h2><a hidden href="https://hidden.example.org/tracker">隐藏链接</a><a href="https://docs.example.org/first">文档  标题</a></h2><div class="b_caption"><p>自然  摘要</p></div></li>
      <li class="b_algo"><h2><a href="${bingRedirectAttribute}">跳转结果</a></h2><div class="b_caption"><p>只解码，不跟随</p></div></li>
      <li class="b_ad"><h2><a href="https://ads.example.org/">广告</a></h2></li>
      <li class="b_algo ec-tuiguang"><h2><a href="https://ads.example.org/marked">推广</a></h2></li>
      <li class="b_algo"><h2><a href="http://127.0.0.1/private">私网 IP</a></h2></li>
      <li class="b_algo"><h2><a href="https://service.internal/private">内网域名</a></h2></li>
      <li class="b_algo"><h2><a href="javascript:alert(1)">无效协议</a></h2></li>
      <li class="b_algo" hidden><h2><a href="https://hidden.example.org/">隐藏项</a></h2></li>
      <li><h2><a href="https://other.example.org/">非结果区</a></h2></li>
    </ol>`;
    const bing = await load(bingUrl, bingHtml);
    assert.equal(bing.status, 'ready');
    assert.deepEqual(bing.results, [
      { title: '文档 标题', url: 'https://docs.example.org/first', snippet: '自然 摘要' },
      { title: '跳转结果', url: 'https://docs.example.org/guide?ref=fixture', snippet: '只解码，不跟随' },
    ]);

    const baiduUrl = buildSearchUrl('baidu', 'fixture');
    fixtures.set(baiduUrl, `<!doctype html><meta charset="utf-8"><title>fixture_百度搜索</title><div id="content_left">
      <section class="c-container"><h3><span aria-hidden="true"><a href="https://hidden.example.org/tracker">隐藏链接</a></span><a href="https://www.baidu.com/link?url=opaque" data-landurl="//public.example.org/article">资料一</a></h3><div class="c-abstract">百度 摘要</div></section>
      <section class="result" data-landurl="https://guide.example.net/manual"><h3><a href="https://www.baidu.com/link?url=opaque2" data-landurl="javascript:alert(1)">资料二</a></h3><div class="content-right-fixture">另一段摘要</div></section>
      <section class="c-container"><h3><a href="https://docs.example.org/fallback" data-landurl="https://docs.example.org/?token=fixture-only">资料三</a></h3><div class="c-abstract">保留公开链接</div></section>
      <section class="c-container ec-tuiguang"><h3><a href="https://ads.example.org/">广告</a></h3></section>
      <section class="c-container"><span data-tuiguang="yes"></span><h3><a href="https://ads.example.org/marked">推广</a></h3></section>
      <section class="c-container"><h3><a href="https://[::1]/private">IPv6 私网</a></h3></section>
    </div>`);
    await page.goto(baiduUrl, { waitUntil: 'load' });
    const baidu = await readSearchPage(page.mainFrame(), 'baidu', 'fixture');
    assert.equal(baidu.status, 'ready');
    assert.deepEqual(baidu.results, [
      { title: '资料一', url: 'https://public.example.org/article', snippet: '百度 摘要' },
      { title: '资料二', url: 'https://guide.example.net/manual', snippet: '另一段摘要' },
      { title: '资料三', url: 'https://docs.example.org/fallback', snippet: '保留公开链接' },
    ]);

    const challenged = await load(bingUrl, '<title>人机验证</title><div id="captcha">verify</div>');
    assert.deepEqual(challenged, { status: 'challenge', results: [] });

    const emptyUrl = buildSearchUrl('bing', 'no-match');
    const empty = await load(emptyUrl, '<title>no-match - Bing</title><ol id="b_results"><li class="b_no">没有结果</li></ol>', 'bing', 'no-match');
    assert.deepEqual(empty, { status: 'empty', results: [] });

    const loadingUrl = buildSearchUrl('bing', 'loading');
    const loading = await load(loadingUrl, '<title>loading - Bing</title><ol id="b_results"></ol>', 'bing', 'loading');
    assert.deepEqual(loading, { status: 'loading', results: [] });

    const wrongQueryUrl = buildSearchUrl('bing', 'other');
    const wrongQuery = await load(wrongQueryUrl, '<title>other - Bing</title><ol id="b_results"><li class="b_algo"><h2><a href="https://wrong.example.org/">不应返回</a></h2></li></ol>');
    assert.deepEqual(wrongQuery, { status: 'unexpected', results: [] });

    const wappass = 'https://wappass.baidu.com/static/captcha/tuxing.html';
    fixtures.set(wappass, '<!doctype html><title>安全验证</title>');
    await page.goto(wappass, { waitUntil: 'load' });
    assert.deepEqual(await readSearchPage(page.mainFrame(), 'baidu', 'fixture'), { status: 'challenge', results: [] });

    for (const [engine, status, body, code] of [
      ['bing', 403, '<title>Forbidden</title>', 'search_unavailable'],
      ['baidu', 429, '<title>Too Many Requests</title>', 'search_unavailable'],
      ['bing', 403, '<title>人机验证</title><div id="captcha">verify</div>', 'search_challenge'],
    ] as const) {
      const searchQuery = `fixture ${engine} ${status} ${code}`;
      const url = buildSearchUrl(engine, searchQuery);
      fixtures.set(url, `<!doctype html><meta charset="utf-8">${body}`);
      statuses.set(url, status);
      const settlements: boolean[] = [];
      const result = await runSearchPage(context, {
        query: searchQuery,
        admit: async () => ({ engine, revision: 1 }),
        check: async () => {},
        settle: async (_target, block) => { settlements.push(block); },
      }, new AbortController().signal, () => {}, async () => {});
      assert.equal(result.ok, false);
      assert.equal(result.code, code, result.text);
      assert.deepEqual(settlements, [true]);
      assert.deepEqual(context.pages(), [page]);
      assert.equal(page.url(), wappass);
    }

    assert.ok([...blocked].every(url => !fixtures.has(url)), 'all non-fixture requests are explicitly aborted');
    await context.close();
  } finally {
    await browser.close();
  }
});
