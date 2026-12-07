import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import type { Browser, BrowserContext, Page } from 'playwright-core';

const pageUrl = 'http://browser-recovery.fixture.test/form';
const pageHtml = `<!doctype html><meta charset="utf-8"><title>Worker recovery form</title>
  <form id="form">
    <label for="note">Recovery note</label><input id="note" name="note" type="text" autocomplete="off">
    <button id="apply" type="button">Apply note</button>
    <output id="result" data-count="0" aria-live="polite">Not saved</output>
  </form>
  <script>
    const note = document.getElementById('note');
    const result = document.getElementById('result');
    let count = 0;
    document.getElementById('apply').addEventListener('click', event => {
      count += 1;
      result.dataset.count = String(count);
      result.textContent = 'Saved ' + note.value + ' | trusted:' + event.isTrusted + ' | count:' + count;
    });
  </script>`;

/** Keep Chrome owned by the test, independently of either Worker CDP connection. */
export async function startRecoveryBrowser(chromePath: string) {
  const profile = await mkdtemp(join(tmpdir(), 'jaryn-recovery-chrome-'));
  // Chrome uses a loopback HTTP proxy that serves the fixture and never forwards requests.
  const server = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== pageUrl) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; form-action 'none'; base-uri 'none'",
    }).end(pageHtml);
  });
  server.on('connect', (_request, socket) => socket.destroy());
  let owner: BrowserContext | undefined;
  let observer: Browser | undefined;
  let closing: Promise<void> | undefined;

  async function shutdown() {
    try {
      try { await observer?.close(); }
      finally { await owner?.close(); }
    } finally {
      try {
        if (server.listening) {
          const stopped = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
          server.closeAllConnections();
          await stopped;
        }
      } finally {
        await rm(profile, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }

  function close() { return closing ??= shutdown(); }

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Recovery fixture proxy did not bind a TCP port.');
    owner = await chromium.launchPersistentContext(profile, {
      executablePath: chromePath, headless: true, serviceWorkers: 'block', timeout: 10_000, artifactsDir: profile,
      proxy: { server: `http://127.0.0.1:${address.port}`, bypass: '<-loopback>' },
      args: ['--use-mock-keychain', '--password-store=basic', '--disable-background-networking',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0'],
      env: { PATH: process.env.PATH ?? '', ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
    });
    const [portText, endpoint] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
    const port = Number(portText);
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535 || !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(endpoint)) {
      throw new Error('Chrome did not provide a valid loopback DevTools endpoint.');
    }
    const cdpUrl = `ws://127.0.0.1:${port}${endpoint}`;
    observer = await chromium.connectOverCDP(cdpUrl, { noDefaults: true, timeout: 5_000, artifactsDir: profile });
    const context = observer.contexts()[0];
    if (!context) throw new Error('The recovery fixture has no observable Chrome context.');
    let original: Page | undefined;

    function result() {
      if (!original) {
        const matches = context.pages().filter(page => page.url() === pageUrl);
        if (matches.length !== 1) throw new Error('Expected exactly one recovery fixture page after Worker navigation.');
        original = matches[0];
      }
      if (original.isClosed() || original.url() !== pageUrl) throw new Error('The original recovery fixture page is no longer open.');
      return original.locator('#result');
    }

    return {
      cdpUrl, pageUrl, close,
      pageCount: () => context.pages().filter(page => page.url() === pageUrl).length,
      async count() {
        const count = await result().getAttribute('data-count', { timeout: 4_000 });
        if (count === null || !/^\d{1,9}$/.test(count)) throw new Error('The recovery fixture count was unavailable.');
        return Number(count);
      },
      text: () => result().innerText({ timeout: 4_000 }),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
