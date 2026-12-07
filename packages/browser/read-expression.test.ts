import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { parseBrowserExpression, readBrowserExpression } from './read-expression.ts';

test('read-only expressions parse into fixed operations with quoted CSS data', () => {
  assert.deepEqual(parseBrowserExpression(' window . location . href ; '), { kind: 'location' });
  assert.deepEqual(parseBrowserExpression('document.body.innerText'), { kind: 'bodyText' });
  assert.deepEqual(parseBrowserExpression("document.querySelector('input[type=\"search\"]')?.value"),
    { kind: 'property', selector: 'input[type="search"]', property: 'value' });
  assert.deepEqual(parseBrowserExpression('document.querySelectorAll("a[href]:not([hidden])").length'),
    { kind: 'count', selector: 'a[href]:not([hidden])' });
  assert.deepEqual(parseBrowserExpression('document.querySelectorAll("section > p:nth-of-type(2n + 1)").length'),
    { kind: 'count', selector: 'section > p:nth-of-type(2n + 1)' });
  assert.deepEqual(parseBrowserExpression('document.querySelector("#note").getAttribute("TITLE")'),
    { kind: 'attribute', selector: '#note', attribute: 'title' });
  assert.deepEqual(parseBrowserExpression('document.querySelector("#note")?.getBoundingClientRect().top'),
    { kind: 'rect', selector: '#note', field: 'top' });
});

test('read-only expressions reject execution and selectors that would expose unapproved attributes', () => {
  for (const value of [
    'document.title = "changed"', 'document.title;alert(1)', 'document.body.innerHTML', 'process.env',
    'document.querySelector("#note").click()', 'document.querySelector("#note").value = "write"',
    'document.querySelector("#note").constructor', 'document.querySelectorAll("#note")[0].textContent',
    'document.querySelector("x" + "y")?.textContent', 'document.querySelector("#note")?.getAttribute("title").slice(0)',
  ]) assert.throws(() => parseBrowserExpression(value), { code: 'browser_script_unsupported' });
  for (const value of [
    'document.cookie', 'localStorage.getItem("x")', 'fetch("/x")',
    'document.querySelector("#note").getAttribute("data-secret")',
    'document.querySelector("#note").getAttribute("value")',
    'document.querySelectorAll("input[value^=x]").length',
    'document.querySelectorAll("div:has(input[data-token])").length',
    'document.querySelectorAll("div:has(button)").length',
    'document.querySelectorAll("[role^=button]").length',
    'document.querySelectorAll("[type=unlisted]").length',
    'document.querySelectorAll("[title=hidden]").length',
    'document.querySelectorAll("[id=hidden]").length',
    'document.querySelectorAll("[class=hidden]").length',
    'document.querySelectorAll("[aria-label=hidden]").length',
    'document.querySelectorAll("#private.secretGuess + h1").length',
    'document.querySelectorAll("#private.secretGuess ~ h1").length',
    'document.querySelectorAll(":nth-child(1 of .secretGuess)").length',
    'document.querySelectorAll(":nth-last-child(2n+1 of .secretGuess)").length',
    'document.querySelectorAll("a[href*=token]").length',
    'document.querySelectorAll("input:autofill").length',
    'document.querySelectorAll("input[va\\\\6cue=x]").length',
  ]) assert.throws(() => parseBrowserExpression(value), { code: 'policy_denied' });
  for (const value of [' ', ';', 'x'.repeat(4097), 'document.querySelector("").innerText']) {
    assert.throws(() => parseBrowserExpression(value), { code: 'invalid_args' });
  }
});

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
test('Chromium projections use an isolated world and return bounded, visible browser data', {
  skip: !executablePath && 'set JARYN_BROWSER_TEST_EXECUTABLE to a local Chrome executable',
  timeout: 30_000,
}, async t => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/child') {
      res.end('<title>Remote frame</title><p id="label">Cross-site fixture</p>');
      return;
    }
    const port = (server.address() as AddressInfo).port;
    res.end(`<!doctype html><title>Fixture title</title>
      <p id="summary" title="Visible heading">Alpha <span>beta</span><span hidden>HIDDEN_VALUE</span></p>
      <p aria-hidden="true">ARIA_HIDDEN_VALUE</p>
      <div style="opacity:0"><p>TRANSPARENT_VALUE</p></div>
      <p style="position:absolute;clip:rect(0,0,0,0)">CLIPPED_VALUE</p>
      <div data-private><p>PRIVATE_MARKED_VALUE</p></div>
      <section id="oracle"><p class="visible-count">Visible</p><p class="visible-count">Visible too</p>
        <div id="private" hidden><span class="visible-count" title="FORBIDDEN_PRIVATE_PREFIX">Hidden candidate</span></div>
        <div data-private><span class="visible-count" title="SECRET_MARKED_PREFIX">Private candidate</span></div>
      </section>
      <div id="passwordInput" contenteditable>FORBIDDEN_EDITABLE</div>
      <p id="lines">First<br>Second</p>
      <script>window.fixtureClicks = 0;</script>
      <a id="valid" href="/child">Open fixture</a><a id="unsafe" href="javascript:void(0)">Unsafe link</a>
      <a id="token" href="/child?access_token=FORBIDDEN_PUBLIC_URL">Signed link</a>
      <input id="public" name="search" value="ordinary value">
      <input id="pw" type="password" value="FORBIDDEN_PASSWORD">
      <input id="apiKey" value="FORBIDDEN_KEY">
      <label for="field">API Key</label><input id="field" value="FORBIDDEN_LABELLED_KEY">
      <span id="extra-label">Verification code</span><input id="other-field" aria-labelledby="extra-label" value="FORBIDDEN_ARIA_VALUE">
      <textarea id="code" autocomplete="one-time-code">FORBIDDEN_OTP</textarea>
      <input id="hidden-input" style="display:none" value="FORBIDDEN_HIDDEN">
      <input id="checked" type="checkbox" checked>
      <button id="disabled" disabled>Disabled button</button>
      <iframe name="same-fixture" srcdoc='<title>Local frame</title><p id="label">Same-site fixture</p>'></iframe>
      <iframe name="cross-fixture" src="http://localhost:${port}/child"></iframe>
      <p id="long">${'x'.repeat(13000)}</p>
      <div style="height:1200px"></div>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain', '--site-per-process'],
    env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(url);
  await page.evaluate(() => {
    Object.defineProperty(Document.prototype, 'title', { get: () => 'POISONED_TITLE' });
    Document.prototype.querySelector = () => { throw new Error('POISONED_QUERY'); };
    Element.prototype.getAttribute = () => { throw new Error('POISONED_ATTRIBUTE'); };
    Object.defineProperty(HTMLInputElement.prototype, 'value', { get: () => 'POISONED_VALUE' });
  });
  const read = (expression: string) => readBrowserExpression(page.mainFrame(), expression);
  assert.equal(await read('document.title'), 'Fixture title');
  assert.equal(await read('window.location.href'), url + '/');
  assert.equal(await read('window.innerWidth'), 1280);
  assert.ok(Number(await read('document.documentElement.scrollHeight')) > 1200);
  assert.equal(await read('document.querySelector("#summary")?.textContent'), 'Alpha beta');
  assert.equal(await read('document.querySelector("#summary").getAttribute("title")'), 'Visible heading');
  assert.equal(await read('document.querySelector("#public").value'), 'ordinary value');
  assert.equal(await read('document.querySelector("#checked").checked'), true);
  assert.equal(await read('document.querySelector("#disabled").disabled'), true);
  assert.equal(await read('document.querySelector("#valid").href'), url + '/child');
  assert.equal(await read('document.querySelector("#valid")?.getAttribute("href")'), '/child');
  assert.equal(await read('document.querySelector("#unsafe").href'), null);
  assert.equal(await read('document.querySelector("#token").href'), null);
  assert.equal(await read('document.querySelector("#token").getAttribute("href")'), null);
  assert.equal(await read('document.querySelector("#hidden-input").value'), null);
  assert.equal(await read('document.querySelector("#missing")?.textContent'), null);
  assert.equal(await read('document.querySelectorAll(".missing").length'), 0);
  assert.equal(await read('document.querySelectorAll(".visible-count").length'), 2);
  assert.equal(await read('document.querySelectorAll("#oracle > p:nth-child(2n + 1)").length'), 1);
  assert.equal(await read('document.querySelectorAll("#private [title]").length'), 0);
  assert.equal(await read('document.querySelectorAll("a[href]").length'), 3);
  await assert.rejects(read("document.querySelectorAll('#oracle:has(#private [title^=FORBIDDEN])').length"), { code: 'policy_denied' });
  await assert.rejects(read("document.querySelectorAll('#private [title^=FORBIDDEN]').length"), { code: 'policy_denied' });
  await assert.rejects(read("document.querySelectorAll('#private.visible-count + div').length"), { code: 'policy_denied' });
  await assert.rejects(read("document.querySelectorAll('#oracle > :nth-child(1 of .visible-count)').length"), { code: 'policy_denied' });
  assert.ok(Number(await read('document.querySelector("#summary")?.getBoundingClientRect().width')) > 0);
  const body = String(await read('document.body.innerText'));
  assert.match(body, /Alpha beta/);
  assert.doesNotMatch(body, /HIDDEN_VALUE|TRANSPARENT_VALUE|CLIPPED_VALUE|PRIVATE_MARKED_VALUE|FORBIDDEN_|fixtureClicks/);
  assert.equal(await read('document.querySelector("#lines").innerText'), 'First\nSecond');
  assert.equal((await read('document.querySelector("#long").textContent') as string).length, 12_000);
  for (const selector of ['#pw', '#apiKey', '#field', '#other-field', '#code']) {
    await assert.rejects(read('document.querySelector("' + selector + '").value'), { code: 'policy_denied' });
  }
  await assert.rejects(read('document.querySelector(".").textContent'), { code: 'invalid_args' });
  await assert.rejects(read('document.querySelector("#disabled").click()'), { code: 'browser_script_unsupported' });

  const same = page.frame({ name: 'same-fixture' });
  const cross = page.frame({ name: 'cross-fixture' });
  assert.ok(same && cross);
  assert.equal(await readBrowserExpression(same, 'document.querySelector("#label").textContent'), 'Same-site fixture');
  assert.equal(await readBrowserExpression(cross, 'document.title'), 'Remote frame');
});
