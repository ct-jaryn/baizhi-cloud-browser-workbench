import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import { PageTools } from './connection.ts';
import type { BrowserConnection } from './connection.ts';
import { captureKnowledgePage } from './index.ts';

// Self-signed loopback fixture. The browser process maps its public-looking names
// to the ephemeral local listener and cannot resolve other names.
const key = '-----BEGIN PRIVATE KEY-----\n'
  + 'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgkfUrKgDKRzHgmcoa\n'
  + 'vpdkEdq1ffgGOJSgqRfAMjBZdCGhRANCAARdGokDU9TyRnV7t+CYVlOfZFMhgFmx\n'
  + 'm8Sx4CrBQxZEeNY4HJ0q05D5ooMtJFlUo8hquViKobbRiPDj8Zf0AcZ1\n'
  + '-----END PRIVATE KEY-----\n';
const cert = '-----BEGIN CERTIFICATE-----\n'
  + 'MIIBdjCCARygAwIBAgIUEEE+IGvPrgnkaatT3JGOkfQcdXIwCgYIKoZIzj0EAwIw\n'
  + 'ITEfMB0GA1UEAwwWa25vd2xlZGdlLmV4YW1wbGUudGVzdDAeFw0yNjExMTcxNzM5\n'
  + 'MDlaFw0zNTAyMDMxNzM5MDlaMCExHzAdBgNVBAMMFmtub3dsZWRnZS5leGFtcGxl\n'
  + 'LnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARdGokDU9TyRnV7t+CYVlOf\n'
  + 'ZFMhgFmxm8Sx4CrBQxZEeNY4HJ0q05D5ooMtJFlUo8hquViKobbRiPDj8Zf0AcZ1\n'
  + 'ozIwMDAdBgNVHQ4EFgQUizvpZn3freywfwdckk6xI0+E9YowDwYDVR0TAQH/BAUw\n'
  + 'AwEB/zAKBggqhkjOPQQDAgNIADBFAiEAxGGsKG91LT+9ByvmaMjOf3viak6NFdCO\n'
  + '9p1jo9AnfYICIFBAKV6VWIvgs0T7KtFfsyA/1W8sk3c45kRwJop6XuPM\n'
  + '-----END CERTIFICATE-----\n';
const initialOrigin = 'https://knowledge.example.com';
const finalOrigin = 'https://content.example.com';
const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const native = { skip: !executablePath && 'set JARYN_BROWSER_TEST_EXECUTABLE to local Chromium', timeout: 25_000 };

async function fixture(t: TestContext, serve: (req: IncomingMessage, res: ServerResponse, port: number) => void) {
  const requests: Array<{ method: string | undefined; path: string | undefined }> = [];
  const server = createServer({ cert, key }, (req, res) => {
    requests.push({ method: req.method, path: req.url });
    serve(req, res, port);
  });
  server.on('upgrade', (req, socket) => {
    requests.push({ method: req.method, path: req.url });
    socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  const context = await chromium.launchPersistentContext('', { executablePath, headless: true, ignoreHTTPSErrors: true, args: [
    '--use-mock-keychain', '--no-proxy-server', '--disable-background-networking',
    '--host-resolver-rules=MAP knowledge.example.com 127.0.0.1:' + port + ', MAP content.example.com 127.0.0.1:' + port + ', MAP * ~NOTFOUND',
  ], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => context.close());
  const browser = context.browser();
  assert.ok(browser);
  assert.deepEqual(context.pages().map(page => page.url()), ['about:blank']);
  return { session: new PageTools(browser, context, () => {}, 3000), context, requests };
}

function html(res: ServerResponse, content: string) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(content);
}

test('capture uses a registered native port', async () => {
  const other: BrowserConnection = {
    closed: false, async close() {}, async execute() { return assert.fail('generic tools were invoked'); },
  };
  await assert.rejects(captureKnowledgePage(other, { url: initialOrigin }), { code: 'knowledge_preview_unavailable' });
});

test('native Chromium follows validated redirect chains and reads SPA text while blocking other side lanes', native, async t => {
  const { session, context, requests } = await fixture(t, (req, res, port) => {
    if (req.url?.startsWith('/start')) return res.writeHead(302, { location: finalOrigin + '/render?ticket=hidden-query#route' }).end();
    if (req.url === '/body') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"article":"动态加载的知识库正文"}');
    if (!req.url?.startsWith('/render')) return res.writeHead(204).end();
    html(res, '<title>云预览测试</title><main><p hidden>隐藏内容</p><p style="display:none">不可见节点</p><form><textarea>不应读取表单</textarea></form><p id="target"></p></main>'
      + '<iframe src="https://127.0.0.1:' + port + '/iframe"></iframe>'
      + '<script>'
      + 'window.open("/popup");try { new WebSocket("wss://content.example.com/ws"); } catch {}'
      + 'fetch("/write",{method:"POST",body:"x"}).catch(()=>{});'
      + 'navigator.serviceWorker?.register("/sw.js");'
      + 'fetch("/body").then(r=>r.json()).then(data=>{setTimeout(()=>{document.querySelector("#target").textContent=data.article;},40);});'
      + '</script>');
  });
  const result = await captureKnowledgePage(session, { url: initialOrigin + '/start?private=query' });
  assert.deepEqual(result, { title: '云预览测试', text: '动态加载的知识库正文', sourceUrl: finalOrigin + '/render', truncated: false });
  assert.equal(context.pages().length, 1);
  assert.ok(requests.some(req => req.path === '/body' && req.method === 'GET'));
  assert.deepEqual(requests.filter(req => /\/(iframe|popup|write|ws|sw\.js)/.test(req.path ?? '')), []);
  await session.close();
});

test('native Chromium waits through busy and loading placeholders before capturing delayed SPA content', native, async t => {
  const { session } = await fixture(t, (_req, res) => {
    html(res, '<title>慢速预览</title><main aria-busy="true">等待接口响应</main>'
      + '<script>const region = document.querySelector("main");'
      + 'setTimeout(()=>{ region.removeAttribute("aria-busy"); region.textContent = "Loading…"; }, 1050);'
      + 'setTimeout(()=>{ region.textContent = "稍后出现的正文"; }, 1550);</script>');
  });
  assert.deepEqual(await captureKnowledgePage(session, { url: initialOrigin + '/slow-spa' }), {
    title: '慢速预览', text: '稍后出现的正文', sourceUrl: initialOrigin + '/slow-spa', truncated: false,
  });
  await session.close();
});

test('native capture rejects placeholders that remain after the bounded observation period', native, async t => {
  const { session } = await fixture(t, (_req, res) => html(res, '<main>正在加载…</main>'));
  await assert.rejects(captureKnowledgePage(session, { url: initialOrigin + '/waiting' }), {
    code: 'knowledge_preview_empty', message: '网页正文仍在加载。',
  });
  await session.close();
});

test('native Chromium denies a redirect before the private target sees a request', native, async t => {
  const { session, requests } = await fixture(t, (req, res, port) => {
    if (req.url === '/redirect') return res.writeHead(302, { location: 'https://127.0.0.1:' + port + '/denied?private=secret' }).end();
    html(res, '<p>unexpected</p>');
  });
  await assert.rejects(captureKnowledgePage(session, { url: initialOrigin + '/redirect' }), {
    code: 'knowledge_preview_navigation_denied',
    message: '网页导航超出本次安全预览的范围。',
  });
  assert.deepEqual(requests.map(req => req.path), ['/redirect']);
});

test('native Chromium refuses non-presentational attachments before extracting text', native, async t => {
  const { session } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename=secret-name.txt' });
    res.end('secret data');
  });
  await assert.rejects(captureKnowledgePage(session, { url: initialOrigin + '/download' }), { code: 'knowledge_preview_content_unsupported' });
});

test('native capture bounds request count and stops admitting subresources at the limit', native, async t => {
  const { session, requests } = await fixture(t, (req, res) => {
    if (req.url !== '/many') return res.writeHead(204).end();
    html(res, '<title>Fixture</title><main aria-busy="true">body</main><script>'
      + 'for(let i=0;i<150;i++) fetch("/asset?i="+i).catch(()=>{});'
      + '</script>');
  });
  await assert.rejects(captureKnowledgePage(session, { url: initialOrigin + '/many' }), { code: 'knowledge_preview_limit' });
  assert.ok(requests.filter(req => req.path?.startsWith('/asset?')).length <= 119);
});

test('native capture refuses declared oversize content even if its body is missing', native, async t => {
  const { session } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'content-length': 8 * 1024 * 1024 });
    res.flushHeaders();
  });
  await assert.rejects(captureKnowledgePage(session, { url: initialOrigin + '/oversize' }), { code: 'knowledge_preview_limit' });
});

test('native capture truncates visible text and title without exposing query or control characters', native, async t => {
  const { session } = await fixture(t, (_req, res) => {
    html(res, '<title>' + '甲'.repeat(161) + '</title><main><p>' + 'A'.repeat(99_999) + '😀tail</p></main>');
  });
  const result = await captureKnowledgePage(session, { url: initialOrigin + '/long?hidden=private#discard' });
  assert.equal(result.title.length, 160);
  assert.equal(result.text.length, 100_000);
  assert.ok(result.text.isWellFormed());
  assert.equal(result.sourceUrl, initialOrigin + '/long');
  assert.equal(result.truncated, true);
});

test('native capture disconnects on cancellation without surfacing transport details', native, async t => {
  const admitted = Promise.withResolvers<void>();
  const { session } = await fixture(t, () => admitted.resolve());
  const abort = new AbortController();
  const capturing = captureKnowledgePage(session, { url: initialOrigin + '/wait?secret=hidden' }, abort.signal);
  const rejected = assert.rejects(capturing, { code: 'knowledge_preview_cancelled', message: '网页预览已取消。' });
  await admitted.promise;
  abort.abort(new Error('internal secret'));
  await rejected;
  assert.equal(session.closed, true);
});
