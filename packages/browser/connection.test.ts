import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';
import { PageTools, connectBrowser } from './connection.ts';

test('CDP control URL rejects non-provider endpoints before networking', async () => {
  for (const url of ['ws://capybrowser.app.baizhi.cloud/path', 'wss://127.0.0.1/cdp', 'wss://example.com/cdp', 'wss://x.baizhi.cloud:44/cdp']) {
    await assert.rejects(connectBrowser(url), { code: 'cloud_browser_invalid_control' });
  }
});

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
test('isolated Chrome fixture covers refs, cross-origin frame input, trusted click, and upload', {
  skip: !executablePath && 'set JARYN_BROWSER_TEST_EXECUTABLE to a local Chrome executable',
  timeout: 30_000,
}, async t => {
  const child = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<label>Frame text <input id="frame-input" name="comment" placeholder="留言" data-e2e="comment-input"></label>');
  });
  await new Promise<void>(resolve => child.listen(0, '127.0.0.1', resolve));
  t.after(() => child.close());
  const childUrl = `http://127.0.0.1:${(child.address() as AddressInfo).port}`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>Cloud Browser Fixture</title>
      <button id="action" data-e2e="comment-send" onclick="document.getElementById('out').textContent = String(event.isTrusted)">Run fixture</button>
      <div id="out"></div><input id="file" type="file"><input type="password" value="fixture-hidden-password">
      <div class="wait-target" hidden>待显示的控件</div>
      <div class="wait-target">另外一个控件</div>
      <div class="wait-target">待显示的控件</div>
      <div id="hidden-only" hidden>持续隐藏的控件</div>
      <iframe src="${childUrl}"></iframe>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'],
    env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.newPage();
  const session = new PageTools(browser, context, () => {}, 3000, async id => {
    assert.equal(id, 'fixture-file');
    return { name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') };
  });
  const opened = await session.execute('tabs_create', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  assert.equal(opened.ok, true, opened.text);
  const tabId = (opened.data as { tabId: number }).tabId;
  const wait = (locator: { selector?: string; text?: string }) =>
    session.execute('wait_for', { tabId, timeoutMs: 500, ...locator });
  for (const locator of [
    { selector: '.wait-target' },
    { text: '待显示的控件' },
    { selector: '.wait-target', text: '待显示的控件' },
  ]) {
    const visible = await wait(locator);
    assert.equal(visible.ok, true, visible.text);
  }
  assert.equal((await wait({ selector: '#hidden-only' })).code, 'wait_timeout');
  assert.equal((await wait({ selector: '.wait-target', text: '不存在的控件' })).code, 'wait_timeout');
  const read = await session.execute('read_page', { tabId });
  assert.equal(read.ok, true, read.text);
  assert.match(read.text, /Cloud Browser Fixture/);
  assert.doesNotMatch(read.text, /fixture-hidden-password/);
  const firstDocumentId = (read.data as { documentId: string }).documentId;
  assert.ok(firstDocumentId);
  const secondRead = await session.execute('read_page', { tabId });
  const data = secondRead.data as { documentId: string; elements: { tag: string; ref: string; dataE2e?: string }[]; iframes: { sessionId: string; elements: { tag: string; ref: string }[] }[] };
  assert.equal(data.documentId, firstDocumentId);
  const ref = data.elements.find(element => element.tag === 'button')?.ref;
  assert.ok(ref);
  assert.equal(data.elements.find(element => element.ref === ref)?.dataE2e, 'comment-send');
  const clicked = await session.execute('click', { tabId, ref });
  assert.equal(clicked.ok, true, clicked.text);
  const targetInfo = (clicked.evidence as { targetInfo?: Record<string, unknown> } | undefined)?.targetInfo;
  assert.equal(targetInfo?.tagName, 'button');
  assert.equal(targetInfo?.accessibleName, 'Run fixture');
  assert.equal(targetInfo?.url, `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  assert.ok(targetInfo?.documentId);
  assert.equal(Object.hasOwn(targetInfo ?? {}, 'value'), false);
  const query = await session.execute('query_elements', { tabId, selector: '#out' });
  assert.match(query.text, /true/);
  const queryData = query.data as { url: string; documentId: string; elements: unknown[] };
  assert.equal(queryData.url, `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  assert.equal(queryData.documentId, firstDocumentId);
  assert.ok(queryData.elements.length);
  const frame = data.iframes[0];
  assert.ok(frame?.elements.length);
  const typed = await session.execute('type_text', { tabId, frame: frame.sessionId, ref: frame.elements[0].ref, text: 'frame fixture' });
  assert.equal(typed.ok, true, typed.text);
  assert.match(JSON.stringify(typed.evidence), /frame fixture/);
  const inputTarget = (typed.evidence as { inputTarget?: Record<string, unknown> } | undefined)?.inputTarget;
  assert.equal(inputTarget?.tagName, 'input');
  assert.equal(inputTarget?.url, `${childUrl}/`);
  assert.ok(inputTarget?.documentId);
  assert.equal(inputTarget?.role, 'textbox');
  assert.equal(inputTarget?.placeholder, '留言');
  assert.equal(inputTarget?.ariaLabel, undefined);
  assert.equal(inputTarget?.name, 'comment');
  assert.equal(inputTarget?.dataE2e, 'comment-input');
  const modifiedEnter = await session.execute('press_key', { tabId, frame: frame.sessionId, key: 'Control+Enter' });
  assert.equal(modifiedEnter.ok, true, modifiedEnter.text);
  const enterTarget = (modifiedEnter.evidence as { inputTarget?: Record<string, unknown> } | undefined)?.inputTarget;
  assert.equal(enterTarget?.tagName, 'input');
  assert.equal(enterTarget?.dataE2e, 'comment-input');
  const keypadEnter = await session.execute('press_key', { tabId, frame: frame.sessionId, key: 'NumpadEnter' });
  assert.equal(keypadEnter.ok, true, keypadEnter.text);
  const keypadTarget = (keypadEnter.evidence as { inputTarget?: Record<string, unknown> } | undefined)?.inputTarget;
  assert.equal(keypadTarget?.tagName, 'input');
  assert.equal(keypadTarget?.dataE2e, 'comment-input');
  assert.equal(inputTarget?.isContentEditable, false);
  assert.equal(Object.hasOwn(inputTarget ?? {}, 'value'), false);
  const uploaded = await session.execute('upload_file', { tabId, selector: '#file', files: ['fixture-file'] });
  assert.equal(uploaded.ok, true, uploaded.text);
  assert.match(uploaded.text, /fixture\.txt/);
  await session.execute('navigate', { tabId, url: `${childUrl}/next` });
  const navigated = await session.execute('read_page', { tabId });
  const navigatedDocumentId = (navigated.data as { documentId: string }).documentId;
  assert.notEqual(navigatedDocumentId, data.documentId);
  const reconnected = new PageTools(browser, context, () => {}, 3000);
  const listed = await reconnected.execute('tabs_list', {});
  const reconnectedTabId = (listed.data as { tabId: number }[])[0].tabId;
  const reconnectedRead = await reconnected.execute('read_page', { tabId: reconnectedTabId, light: true });
  assert.equal((reconnectedRead.data as { documentId: string }).documentId, navigatedDocumentId);
  assert.equal((await session.execute('click', { tabId, ref })).code, 'stale_ref');
  await session.close();
});

test('read_page returns bounded Douyin comment observations and URL-scoped active video IDs', {
  skip: !executablePath && 'set JARYN_BROWSER_TEST_EXECUTABLE to a local Chrome executable',
  timeout: 30_000,
}, async t => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'],
    env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext();
  t.after(() => context.close());
  const longComment = '评论正文'.repeat(500);
  const rows = Array.from({ length: 52 }, (_, index) => `<div data-e2e="comment-item" id="row-${index}">
    ${index === 1 ? '<span>其他用户</span><span data-e2e="comment-content">完整评论正文</span><span>3 分钟前</span>' :
      `<span>评论 ${index} ${index === 0 ? longComment : '可见内容'}</span>`}
    ${index === 0 ? '<span style="display:none">CSS 隐藏内容不应混入评论</span><span style="visibility:hidden">不可见内容也不应混入评论</span>' : ''}
    ${index === 0 ? '<textarea>不应混入评论</textarea><div contenteditable="plaintext-only">编辑器内容不应混入评论</div>' : ''}
  </div>`).join('');
  const pages: Record<string, string> = {
    '/video/1234567890123456789': `<div data-e2e="comment-list">${rows}<div data-e2e="comment-item" style="display:none">隐藏评论不应出现</div></div>`,
    '/feed-modal': '<div data-e2e="comment-loading">正在加载</div><div data-e2e="comment-list"><div data-e2e="comment-item">旧回显</div></div>',
    '/feed-vid': '<div data-e2e="comment-list"><div data-e2e="comment-empty">暂无评论</div></div>',
    '/feed-active': '<div data-e2e-vid="444444444" style="width:100vw;height:100vh"><a href="/video/555555555">视频自身链接</a><div data-e2e="comment-list"></div></div>',
    '/feed-link': '<div data-e2e-vid="invalid" style="width:100vw;height:100vh"><a href="/video/555555555">视频自身链接</a></div>',
    '/feed-ambiguous': '<div data-e2e-vid="666666666" style="position:absolute;left:0;top:0;width:20px;height:20px"><a href="/video/666666666">非当前视频</a></div><div data-e2e-vid="777777777" style="position:absolute;left:30px;top:0;width:20px;height:20px"><a href="/video/777777777">非当前视频</a></div>',
    '/feed-unmarked': '<p>暂无评论</p><a href="/video/888888888">页面其他视频链接</a>',
    '/feed-multiple-lists': '<div data-e2e="comment-list"><div data-e2e="comment-item">相邻视频旧评论</div></div><div data-e2e="comment-list"><div data-e2e="comment-item">当前评论区</div></div>',
  };
  await context.route('https://www.douyin.com/**', async route => {
    const url = new URL(route.request().url());
    const body = `<!doctype html><meta charset="utf-8"><title>Fixture</title>${pages[url.pathname] ?? ''}`;
    await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body });
  });
  const session = new PageTools(browser, context, () => {}, 3000);
  t.after(() => session.close());
  const opened = await session.execute('tabs_create', { url: 'https://www.douyin.com/video/1234567890123456789?vid=999999999' });
  assert.equal(opened.ok, true, opened.text);
  const tabId = (opened.data as { tabId: number }).tabId;
  const read = await session.execute('read_page', { tabId });
  assert.equal(read.ok, true, read.text);
  const observation = (read.data as { douyinCommentObservation: { videoId?: string; commentsLoaded: boolean; comments: string[] } }).douyinCommentObservation;
  assert.deepEqual({ videoId: observation.videoId, commentsLoaded: observation.commentsLoaded, count: observation.comments.length },
    { videoId: '1234567890123456789', commentsLoaded: true, count: 50 });
  assert.ok(observation.comments[0].length > 1200 && observation.comments[0].length <= 2400);
  assert.match(observation.comments[0], /评论 0/);
  assert.doesNotMatch(observation.comments[0], /编辑器内容|不应混入评论|隐藏内容|不可见内容/);
  assert.equal(observation.comments[1], '完整评论正文');
  assert.doesNotMatch(observation.comments.join('\n'), /隐藏评论/);

  const readAt = async (path: string) => {
    await session.execute('navigate', { tabId, url: `https://www.douyin.com${path}` });
    const result = await session.execute('read_page', { tabId });
    assert.equal(result.ok, true, result.text);
    return (result.data as { douyinCommentObservation: typeof observation }).douyinCommentObservation;
  };
  const modal = await readAt('/feed-modal?modal_id=2222222&vid=3333333');
  assert.equal(modal.videoId, '2222222');
  assert.equal(modal.commentsLoaded, false);
  const vid = await readAt('/feed-vid?vid=3333333');
  assert.equal(vid.videoId, '3333333');
  assert.equal(vid.commentsLoaded, false, 'a feed video ID does not prove the visible comment list belongs to that video');
  assert.deepEqual(vid.comments, []);
  const active = await readAt('/feed-active');
  assert.equal(active.videoId, '444444444');
  assert.equal(active.commentsLoaded, false, 'a detached comment list cannot be tied to the active feed video');
  const link = await readAt('/feed-link');
  assert.equal(link.videoId, '555555555');
  const ambiguous = await readAt('/feed-ambiguous');
  assert.equal(ambiguous.videoId, undefined);
  const unmarked = await readAt('/feed-unmarked');
  assert.equal(unmarked.videoId, undefined);
  assert.equal(unmarked.commentsLoaded, false);
  const multipleLists = await readAt('/feed-multiple-lists?vid=123456789');
  assert.equal(multipleLists.commentsLoaded, false);
  assert.deepEqual(multipleLists.comments, []);
});

test('committed navigation returns a fresh document while a subresource is still loading', {
  skip: !executablePath && 'set JARYN_BROWSER_TEST_EXECUTABLE to a local Chrome executable',
  timeout: 20_000,
}, async t => {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/image')) return;
    const title = req.url === '/second' ? 'Second document' : 'First document';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>${title}</title><button>Read me</button><img src="/image?${req.url}">`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'],
    env: { PATH: process.env.PATH ?? '' } });
  const context = await browser.newContext();
  const session = new PageTools(browser, context, () => {}, 1000);
  t.after(() => session.close());
  const bounded = <T>(action: Promise<T>) => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('committed_navigation_waited_for_subresource')), 5000);
    void action.then(resolve, reject).finally(() => clearTimeout(timer));
  });

  const opened = await bounded(session.execute('tabs_create', { url: base + '/first' }));
  assert.equal(opened.ok, true, opened.text);
  const first = opened.data as { tabId: number; documentId: string; url: string; loading?: boolean };
  assert.equal(first.url, base + '/first');
  assert.equal(first.loading, true);
  assert.match((await session.execute('read_page', { tabId: first.tabId, light: true })).text, /First document/);
  const navigated = await bounded(session.execute('navigate', { tabId: first.tabId, url: base + '/second' }));
  assert.equal(navigated.ok, true, navigated.text);
  const second = navigated.data as typeof first;
  assert.equal(second.tabId, first.tabId);
  assert.equal(second.url, base + '/second');
  assert.notEqual(second.documentId, first.documentId);
  assert.equal(second.loading, true);
  assert.match((await session.execute('read_page', { tabId: first.tabId, light: true })).text, /Second document/);
});

test('navigation failures identify unconfirmed network and commit timeouts without echoing the URL', {
  skip: !executablePath && 'set JARYN_BROWSER_TEST_EXECUTABLE to a local Chrome executable',
  timeout: 25_000,
}, async t => {
  const browser = await chromium.launch({ executablePath, headless: true,
    args: ['--use-mock-keychain', '--disable-background-networking', '--no-proxy-server'],
    env: { PATH: process.env.PATH ?? '' } });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const stalled = Promise.withResolvers<void>();
  const pageOrigin = 'https://navigation-fixture.test';
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== pageOrigin) { await route.abort(); return; }
    if (url.pathname === '/dns') { await route.abort('namenotresolved'); return; }
    if (url.pathname === '/commit') {
      await stalled.promise;
      await route.abort().catch(() => {});
      return;
    }
    await route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Navigation fixture</title>' });
  });
  const session = new PageTools(browser, context, () => {}, 1000);
  t.after(async () => { stalled.resolve(); await session.close(); });

  const opened = await session.execute('tabs_create', { url: pageOrigin });
  assert.equal(opened.ok, true, opened.text);
  const { tabId } = opened.data as { tabId: number };
  const network = await session.execute('navigate', { tabId, url: pageOrigin + '/dns?secret=private-marker' });
  assert.equal(network.code, 'navigation_network_error');
  assert.deepEqual(network.effect, { dispatched: true, uncertain: true });
  const timedOut = await session.execute('navigate', { tabId, url: pageOrigin + '/commit?secret=private-marker' });
  assert.equal(timedOut.code, 'navigation_timeout');
  assert.deepEqual(timedOut.effect, { dispatched: true, uncertain: true });
  assert.doesNotMatch(JSON.stringify([network, timedOut]), /navigation-fixture\.test|private-marker|ERR_NAME_NOT_RESOLVED/);
});
