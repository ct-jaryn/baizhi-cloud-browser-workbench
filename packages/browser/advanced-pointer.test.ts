import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { PageTools } from './connection.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
test('trusted click reports observation, verifies postconditions, and protects remapped clicks and overlays', {
  skip: !executablePath && 'set JARYN_BROWSER_TEST_EXECUTABLE to a local Chrome executable', timeout: 30_000,
}, async t => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><title>Pointer test</title><style>
      button,label { display:block; margin: 10px; width: 200px; padding: 5px; }
      #unsafe-label a { display: block; width: 100%; background: white; }
      .ignore { pointer-events: none; }
      .covered { position: relative; width: 230px; height: 50px; }
      #overlay { z-index: 5; position: absolute; inset: 0; background: grey; }
      input[type=checkbox] { display: none; }
      </style>
      <button id="observe"><span class="ignore">文本按钮</span></button>
      <div id="proof"></div><div role="status" id="status">旧提示</div>
      <div class="vanish">一期</div><div class="vanish">二期</div>
      <input id="original" type="checkbox"><label id="associated" for="original">唯一可用</label>
      <input id="duplicate" type="checkbox"><label for="duplicate">甲</label><label for="duplicate">乙</label>
      <div class="covered"><button id="under">不可穿透</button><div id="overlay"></div></div>
      <div inert><button id="inert">不可点击</button></div>
      <input id="moved" type="checkbox"><input id="other" type="checkbox">
      <label id="transition" for="moved">移动时改换原目标</label>
      <input id="unsafe" type="checkbox"><label id="unsafe-label" for="unsafe"><a href="/unexpected">不可代点链接</a></label>
      <input id="hover-only" type="checkbox"><label id="hover-label" for="hover-only">仅移动时变化</label>
      <div role="status" id="hover-proof"></div>
      <button id="noop">保持原状态</button><p id="already">条件预先满足</p>
      <script>
        let clicks = 0;
        document.getElementById('observe').addEventListener('click', event => {
          document.getElementById('proof').textContent = event.isTrusted + ':' + (++clicks);
          document.getElementById('status').textContent = '新提示';
          document.querySelectorAll('.vanish').forEach(element => { element.hidden = true; });
        });
        document.getElementById('transition').addEventListener('mouseenter', event => event.currentTarget.htmlFor = 'other');
        document.getElementById('hover-label').addEventListener('mouseenter', () => document.getElementById('hover-proof').textContent = '鼠标已移动');
        document.getElementById('hover-label').addEventListener('click', event => event.preventDefault());
      </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const session = new PageTools(browser, context, () => {}, 900);
  const opened = await session.execute('tabs_create', { url });
  assert.equal(opened.ok, true, opened.text);
  const { tabId } = opened.data as { tabId: number };
  const click = (args: Record<string, unknown>) => session.execute('click', { tabId, ...args });

  const explicit = await click({ text: '文本按钮', expect: { selector: '.vanish', visible: false, timeoutMs: 500 } });
  assert.equal(explicit.ok, true, explicit.text);
  assert.equal(explicit.effect?.verifiedScope, 'page_effect');
  assert.equal(explicit.effect?.verified, true);
  assert.equal(explicit.effect?.targetVerified, true);
  assert.equal(explicit.effect?.promptAppeared, true);
  assert.match((await session.execute('query_elements', { tabId, selector: '#proof' })).text, /true:1/);

  assert.equal((await click({ selector: '#original' })).ok, false);
  const label = await click({ selector: '#original', resolveTarget: true });
  assert.equal(label.ok, true, label.text);
  assert.equal(label.evidence?.targetResolution, 'associated_label');
  assert.equal(label.effect?.domChanged, true);
  assert.match((await session.execute('query_elements', { tabId, selector: '#original' })).text, /"checked":true/);
  assert.equal((await click({ selector: '#duplicate', resolveTarget: true })).code, 'ambiguous_target');

  const covered = await click({ selector: '#under', resolveTarget: true });
  assert.equal(covered.code, 'occluded');
  assert.equal((covered.evidence?.coveringElement as { selector?: string })?.selector, 'div#overlay');
  assert.equal(covered.effect?.dispatched, undefined);
  assert.equal((await click({ selector: '#inert', resolveTarget: true })).code, 'target_inactive');

  const changed = await click({ selector: '#moved', resolveTarget: true });
  assert.equal(changed.code, 'stale_ref');
  assert.equal(changed.effect?.dispatched, false);
  assert.equal(changed.effect?.pointerMoved, true);
  assert.match((await session.execute('query_elements', { tabId, selector: '#other' })).text, /"checked":false/);

  const nested = await click({ selector: '#unsafe', resolveTarget: true });
  assert.equal(nested.code, 'stale_ref');
  assert.equal(nested.effect?.dispatched, false);
  assert.match((await session.execute('query_elements', { tabId, selector: '#unsafe' })).text, /"checked":false/);

  const hoverOnly = await click({ selector: '#hover-only', resolveTarget: true });
  assert.equal(hoverOnly.ok, true, hoverOnly.text);
  assert.equal(hoverOnly.effect?.domChanged, false);
  assert.equal(hoverOnly.effect?.promptAppeared, false);
  assert.match((await session.execute('query_elements', { tabId, selector: '#hover-proof' })).text, /鼠标已移动/);

  await context.pages()[0].locator('#noop').focus();
  const already = await click({ selector: '#noop', expect: { selector: '#already', timeoutMs: 300 } });
  assert.equal(already.ok, true, already.text);
  assert.equal(already.effect?.postconditionSatisfied, true);
  assert.equal(already.effect?.verified, false);
  assert.match(already.text, /指定页面条件/);

  const noEffect = await click({ selector: '#observe', expect: { selector: '#never-there', timeoutMs: 300 } });
  assert.equal(noEffect.code, 'no_effect');
  assert.equal(noEffect.effect?.dispatched, true);
  assert.equal(noEffect.effect?.verified, false);
  assert.equal(noEffect.effect?.promptAppeared, false);
  assert.match((await session.execute('query_elements', { tabId, selector: '#proof' })).text, /true:2/);
});
