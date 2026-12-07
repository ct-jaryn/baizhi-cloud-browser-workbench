import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright-core';
import type { Browser, Route } from 'playwright-core';
import { build } from 'vite';

export const browserControlExecutable = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
export const controlTaskId = '0964ad5b-e68f-475b-a793-0364c590db1a';
export const controlRevision = 12;
const fixtureEntry = fileURLToPath(new URL('./browser-controls.fixture.tsx', import.meta.url));
let bundle: ReturnType<typeof buildFixture> | undefined;

async function buildFixture() {
  const result = await build({
    configFile: false,
    envFile: false,
    root: fileURLToPath(new URL('../../..', import.meta.url)),
    plugins: [react()],
    define: { 'process.env.NODE_ENV': JSON.stringify('development') },
    logLevel: 'error',
    build: {
      write: false, minify: false,
      lib: { entry: fixtureEntry, formats: ['es'] },
    },
  });
  assert.ok(Array.isArray(result) && result.length === 1);
  const [script, stylesheet] = result[0].output;
  assert.ok(script.type === 'chunk' && script.isEntry && script.imports.length === 0);
  assert.ok(result[0].output.length <= 2 && (!stylesheet || stylesheet.type === 'asset' && stylesheet.fileName.endsWith('.css')));
  return { script: script.code, css: stylesheet?.source ?? '' };
}

export async function browserControlFixture(t: TestContext, mode: 'handoff' | 'egress' | 'task' | 'release' | 'report' | 'access',
  api: (route: Route, url: URL) => Promise<void>) {
  assert.ok(browserControlExecutable, 'Set JARYN_BROWSER_TEST_EXECUTABLE to a local Chrome executable.');
  const { script, css } = await (bundle ??= buildFixture());
  const server = createServer((req, res) => {
    switch (req.url?.split('?')[0]) {
      case '/':
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"></head><body>' +
          '<div id="root"></div><script type="module" src="/fixture.js"></script></body></html>');
        break;
      case '/fixture.js':
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        res.end(script);
        break;
      case '/fixture.css':
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
        res.end(css);
        break;
      default:
        res.writeHead(404).end();
    }
  });
  let browser: Browser | undefined;
  const failures: unknown[] = [];
  t.after(async () => {
    try { await browser?.close(); }
    finally { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); }
    assert.deepEqual(failures, []);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({
    executablePath: browserControlExecutable,
    headless: true,
    args: ['--use-mock-keychain', '--disable-background-networking', '--no-proxy-server'],
    env: { PATH: process.env.PATH ?? '', ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
  });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) {
      if (!url.pathname.startsWith('/api/')) return route.continue();
      try { return await api(route, url); }
      catch (error) {
        failures.push(error);
        return route.fulfill({ status: 500, json: { error: { message: 'Unexpected fixture request.' } } });
      }
    }
    if (mode === 'handoff' && url.origin === 'https://capybrowser.app.baizhi.cloud' && route.request().isNavigationRequest()) {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>接管联调夹具</title>' });
    }
    failures.push(new Error(`Unexpected browser fixture origin: ${url.origin}`));
    return route.abort('blockedbyclient');
  });
  const page = await context.newPage();
  page.on('pageerror', error => failures.push(error));
  const query = new URLSearchParams({ mode, taskId: controlTaskId, revision: String(controlRevision) });
  await page.goto(origin + '/?' + query, { waitUntil: 'domcontentloaded', timeout: 8000 });
  try { await page.locator('#root > *').first().waitFor({ timeout: 8000 }); }
  catch (error) {
    if (failures.length) throw new AggregateError(failures, 'The React fixture failed to render.');
    throw error;
  }
  return { page, context };
}
