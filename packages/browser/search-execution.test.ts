import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';
import type { Browser, BrowserContext } from 'playwright-core';
import { PageTools } from './connection.ts';
import type { BrowserConnection, ToolResult } from './connection.ts';
import { recoverBrowserSearchTarget, searchUsingBrowser } from './search-execution.ts';
import { buildSearchUrl } from './web-search.ts';

const chromePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE || process.env.JARYN_CHROME_BIN || process.env.CHROME_BIN || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find(path => existsSync(path));

function pageData(result: ToolResult) {
  return result.data as { tabId: number; title: string; url: string; active: boolean }[];
}

test('search execution integrates with PageTools, isolates a temporary tab, blocks challenges/redirects, and cleans up', {
  skip: chromePath ? false : '本机未找到 Chrome/Chromium；设置 JARYN_BROWSER_TEST_EXECUTABLE 可运行离线验收',
  timeout: 60_000,
}, async () => {
  const profile = mkdtempSync(join(tmpdir(), 'jaryn-search-execution-profile-'));
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><meta charset="utf-8"><title>Original fixture</title><p>Original tab must not move.</p>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const originalUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/original`;
  let launched: BrowserContext | undefined;
  let connection: BrowserConnection | undefined;
  try {
    const browserContext = launched = await chromium.launchPersistentContext(profile, {
      executablePath: chromePath,
      headless: true,
      ignoreHTTPSErrors: true,
      serviceWorkers: 'block',
      proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1,localhost' },
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-mock-keychain', '--password-store=basic'],
    });
    const browser = browserContext.browser();
    assert.ok(browser);
    const originalPage = browserContext.pages()[0] ?? await browserContext.newPage();
    await originalPage.goto(originalUrl, { waitUntil: 'load' });
    connection = new PageTools(browser, browserContext, () => {}, 4_000);
    const before = await connection.execute('tabs_list', {});
    assert.equal(before.ok, true, before.text);
    assert.equal(pageData(before).length, 1);
    assert.equal(pageData(before)[0].url, originalUrl);
    assert.equal(pageData(before)[0].active, true);
    const originalTabId = pageData(before)[0].tabId;

    const searchUrl = buildSearchUrl('bing', 'isolated fixture query');
    const pixelUrl = 'https://www.bing.com/fixture-pixel.png';
    const scriptUrl = 'https://www.bing.com/fixture-script.js';
    const fixtures = new Map<string, { body?: string; redirect?: string }>();
    const blocked = new Set<string>();
    const routed = new Set<string>();
    const browserRequests = new Set<string>();
    browserContext.on('page', page => page.on('request', request => {
      if (request.url() === pixelUrl || request.url() === scriptUrl) browserRequests.add(request.url());
    }));
    await browserContext.route('**/*', async route => {
      const href = route.request().url();
      const fixture = fixtures.get(href);
      if (!fixture) {
        blocked.add(href);
        await route.abort('blockedbyclient');
        return;
      }
      routed.add(href);
      if (fixture.redirect) {
        await route.fulfill({ status: 302, headers: { location: fixture.redirect }, body: '' });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fixture.body ?? '' });
    });

    const calls = { admit: 0, check: 0 };
    const settlements: boolean[] = [];
    const admitted = new Set<string>();
    const input = {
      query: 'isolated fixture query',
      admit: async (targetId: string) => {
        assert.match(targetId, /^[A-Za-z0-9_-]{1,160}$/);
        admitted.add(targetId);
        calls.admit++;
        return { engine: 'bing' as const, revision: 7 };
      },
      settle: async (targetId: string, block: boolean) => {
        assert.equal(admitted.delete(targetId), true);
        assert.deepEqual(browserContext.pages(), [originalPage]);
        settlements.push(block);
      },
      check: async (grant: { engine: 'bing' | 'baidu'; revision: number }) => {
        calls.check++;
        assert.deepEqual(grant, { engine: 'bing', revision: 7 });
      },
    };
    const signal = new AbortController().signal;
    const run = async () => searchUsingBrowser(connection!, input, signal);
    const publicTabs = async () => {
      const result = await connection!.execute('tabs_list', {});
      assert.equal(result.ok, true, result.text);
      return pageData(result);
    };
    const assertOriginalPreserved = async () => {
      assert.equal(originalPage.url(), originalUrl);
      assert.equal(await originalPage.title(), 'Original fixture');
      assert.deepEqual(await publicTabs(), pageData(before));
      assert.deepEqual(browserContext.pages(), [originalPage]);
      assert.equal((await publicTabs())[0].tabId, originalTabId);
    };

    fixtures.set(searchUrl, { body: `<!doctype html><title>fixture - Bing</title>
      <link rel="preload" as="script" href="${scriptUrl}"><img src="${pixelUrl}" alt="tracking fixture">
      <script src="${scriptUrl}"></script><ol id="b_results">
      <li class="b_algo"><h2><a href="https://public.example.org/article">Public fixture result</a></h2>
      <div class="b_caption"><p>Static local result snippet.</p></div></li>
      <li class="b_algo"><h2><a href="https://outside.example.net/must-not-open">Unclicked result</a></h2></li>
      </ol>` });
    const ready = await run();
    assert.equal(ready.ok, true, ready.text);
    assert.equal((ready.data as { engine: string }).engine, 'bing');
    assert.deepEqual((ready.data as { results: unknown[] }).results, [
      { title: 'Public fixture result', url: 'https://public.example.org/article', snippet: 'Static local result snippet.' },
      { title: 'Unclicked result', url: 'https://outside.example.net/must-not-open', snippet: 'Unclicked result' },
    ]);
    assert.deepEqual(settlements, [false]);
    assert.match(ready.text, /\[UNTRUSTED_PAGE_DATA\]/);
    await assertOriginalPreserved();
    assert.equal(routed.has(searchUrl), true);
    assert.equal(browserRequests.has(pixelUrl), true, 'the fixture causes Chrome to request an image');
    assert.equal(browserRequests.has(scriptUrl), true, 'the fixture causes Chrome to request a script');
    assert.equal(blocked.has(pixelUrl), false, 'search image request must be blocked before reaching Playwright routing');
    assert.equal(blocked.has(scriptUrl), false, 'search script request must be blocked before reaching Playwright routing');
    assert.equal([...blocked].some(url => url.includes('outside.example.net')), false, 'result links were never navigated');

    fixtures.set(searchUrl, { body: '<!doctype html><title>人机验证</title><div id="captcha">Fixture challenge</div>' });
    const challenged = await run();
    assert.equal(challenged.ok, false);
    assert.equal(challenged.code, 'search_challenge');
    assert.deepEqual(settlements, [false, true]);
    await assertOriginalPreserved();

    const redirectUrl = 'https://www.bing.com/turing/captcha?fixture=1';
    fixtures.set(searchUrl, { redirect: redirectUrl });
    const redirected = await run();
    assert.equal(redirected.ok, false);
    assert.equal(redirected.code, 'search_challenge');
    assert.deepEqual(settlements, [false, true, true]);
    assert.equal(routed.has(redirectUrl), false, 'the redirect target is never fulfilled by the fixture router');
    assert.equal(blocked.has(redirectUrl), false, 'the CDP document gate stops the challenge redirect before Playwright routing');
    await assertOriginalPreserved();
    const unexpectedUrl = 'https://outside.example.net/unrecognized-challenge';
    fixtures.set(searchUrl, { redirect: unexpectedUrl });
    const unexpected = await run();
    assert.equal(unexpected.code, 'search_unavailable');
    assert.deepEqual(settlements, [false, true, true, true]);
    assert.equal(blocked.has(unexpectedUrl), false, 'an unrecognized document redirect is also blocked before routing');
    await assertOriginalPreserved();
    assert.equal(calls.admit, 4);
    assert.equal(admitted.size, 0);
    assert.ok(calls.check >= 6);
  } finally {
    try {
      if (connection) await connection.close();
      else await launched?.close();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(profile, { recursive: true, force: true });
    }
  }
});

test('reconnect closes only the persisted search target after an unacknowledged close', {
  skip: chromePath ? false : '本机未找到 Chrome/Chromium；设置 JARYN_BROWSER_TEST_EXECUTABLE 可运行离线验收',
  timeout: 40_000,
}, async () => {
  const profile = mkdtempSync(join(tmpdir(), 'jaryn-search-reconnect-profile-'));
  let ownerContext: BrowserContext | undefined;
  let firstBrowser: Browser | undefined;
  let secondBrowser: Browser | undefined;
  try {
    const owner = ownerContext = await chromium.launchPersistentContext(profile, {
      executablePath: chromePath,
      headless: true,
      ignoreHTTPSErrors: true,
      serviceWorkers: 'block',
      proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1,localhost' },
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-mock-keychain', '--password-store=basic',
        '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'],
    });
    const port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
    assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65535);
    const connect = () => chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5_000, noDefaults: true });
    const originalBrowser = firstBrowser = await connect();
    const context = originalBrowser.contexts()[0];
    const original = context.pages()[0] ?? await context.newPage();
    const query = 'isolated reconnect fixture';
    const searchUrl = buildSearchUrl('bing', query);
    await context.route('**/*', async route => {
      if (route.request().url() !== searchUrl) {
        await route.abort('blockedbyclient');
        return;
      }
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><title>fixture - Bing</title><ol id="b_results">' +
          '<li class="b_algo"><h2><a href="https://public.example.org/result">Search fixture</a></h2></li></ol>' });
    });
    await original.goto(searchUrl, { waitUntil: 'load' });
    await original.evaluate(() => { document.title = 'Original user tab'; });
    const first = new PageTools(originalBrowser, context, () => {}, 4_000);
    const before = await first.execute('tabs_list', {});
    assert.equal(before.ok, true, before.text);
    assert.equal(pageData(before).length, 1);
    const originalTarget = await first.nativeTargetId(pageData(before)[0].tabId);

    const open = context.newPage.bind(context);
    let interruptedCloses = 0;
    context.newPage = async () => {
      const searchPage = await open();
      searchPage.close = async () => {
        interruptedCloses++;
        // Disconnect the client while the owner Chrome and its targets survive.
        await originalBrowser.close();
      };
      return searchPage;
    };
    let admittedTarget = '';
    const settlements: { id: string; block: boolean }[] = [];
    const signal = new AbortController().signal;
    await assert.rejects(searchUsingBrowser(first, {
      query,
      admit: async targetId => {
        admittedTarget = targetId;
        return { engine: 'bing', revision: 1 };
      },
      check: async () => {},
      settle: async (id, block) => { settlements.push({ id, block }); },
    }, signal), { code: 'search_cleanup_unconfirmed' });
    assert.equal(interruptedCloses, 1);
    assert.equal(originalBrowser.isConnected(), false);
    assert.deepEqual(settlements, []);
    assert.match(admittedTarget, /^[A-Za-z0-9_-]{1,160}$/);
    assert.notEqual(admittedTarget, originalTarget);

    const browser = owner.browser();
    assert.ok(browser);
    const probe = await browser.newBrowserCDPSession();
    const physicalTargets = async () => {
      const { targetInfos } = await probe.send('Target.getTargets');
      return targetInfos.filter(info => info.type === 'page').map(info => ({ id: info.targetId, url: info.url, title: info.title }));
    };
    assert.deepEqual(new Set(await physicalTargets()), new Set([
      { id: originalTarget, url: searchUrl, title: 'Original user tab' },
      { id: admittedTarget, url: searchUrl, title: 'fixture - Bing' },
    ]));

    const reconnected = secondBrowser = await connect();
    const second = new PageTools(reconnected, reconnected.contexts()[0], () => {}, 4_000);
    await recoverBrowserSearchTarget(second, admittedTarget, signal);
    await recoverBrowserSearchTarget(second, admittedTarget, signal);
    assert.deepEqual(await physicalTargets(), [{ id: originalTarget, url: searchUrl, title: 'Original user tab' }]);
    const after = await second.execute('tabs_list', {});
    assert.equal(after.ok, true, after.text);
    assert.equal(pageData(after).length, 1);
    assert.equal(pageData(after)[0].url, searchUrl);
    assert.equal(pageData(after)[0].title, 'Original user tab');
    assert.equal(await second.nativeTargetId(pageData(after)[0].tabId), originalTarget);
  } finally {
    try {
      await firstBrowser?.close().catch(() => {});
      await secondBrowser?.close().catch(() => {});
      await ownerContext?.close();
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  }
});
