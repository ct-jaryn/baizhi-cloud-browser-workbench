import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import type { Page } from 'playwright-core';
import { PageTools } from './connection.ts';
import { MEDIUM_EDITOR_URL, MEDIUM_LIST_URL, mediumPublishingPort } from './index.ts';
import type { MediumEditorProbe } from './index.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const opts = { skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 25_000 };
const authorId = 'fixture.author', id = '07ab12cd34ef';
const edit = `https://medium.com/p/${id}/edit`;
const publicUrl = `https://medium.com/@${authorId}/the-article-${id}`;
const acceptanceUrl = `https://medium.com/p/${id}/submission`;
const draftsUrl = 'https://medium.com/me/stories';
const title = '原稿大小写 Medium';
const body = '首行  保留\n软换行\n\n原样第二段。';
const rateLimitText = 'The author of this story has published or scheduled the maximum of two stories in the past 24 hours';
const saveFailedText = 'Something is wrong and we cannot save your story';
const draft = { title, body, bodyFormat: 'plain' as const };
const owner = `<header><a href="https://medium.com/@${authorId}">原账号</a></header>`;
const escaped = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
const panel = `<div role="dialog" class="publish-panel" hidden>
  <h2>Story preview</h2><p>Publishing to: @${authorId}</p>
  <button aria-label="Remove topic: Engineering" data-topic="Engineering">Engineering ×</button>
  <label><input id="email" type="checkbox">Send email to subscribers</label>
  <label><input id="paywall" type="checkbox">Paywall this story</label>
  <label><input id="schedule" type="radio">Schedule for later</label>
  <input id="preview-title" aria-label="Story preview title">
  <button id="final" onclick="if (event.isTrusted) window.sends++">Publish now</button></div>`;

function fixtureEditor(saved: { title: string; body: string } | null, saveFailure?: boolean) {
  const paragraphs = saved?.body.split('\n\n').map(text => `<p class="graf graf--p">${escaped(text).replaceAll('\n', '<br>')}</p>`).join('') ??
    '<p class="graf graf--p graf--empty">Tell your story…</p>';
  return `${owner}<style>.section-inner{min-height:130px;border:1px solid black}.graf{white-space:pre-wrap}</style>
    <textarea id="decoy">旁栏不修改</textarea><button id="top" onclick="document.querySelector('.publish-panel').hidden=false">Publish</button>
    ${panel}<div class="postArticle-content"><div class="section-inner" contenteditable="true">
    <h3 class="graf graf--title">${saved?.title ? escaped(saved.title) : 'Title'}</h3>${paragraphs}</div></div>
    ${saveFailure ? `<div role="alert">${saveFailedText}</div>` : '<p role="status">Draft saved</p>'}
    <script>window.sends=0;window.effects=[];
    const editor=document.querySelector('.section-inner');
    function project(block){
      if(block.innerText.trim()==='Tell your story…')return '';
      let value=Array.from(block.childNodes).map(child=>child.nodeName==='BR'?'\\n':child.textContent).join('');
      if(block.lastChild?.nodeName==='BR')value=value.slice(0,-1);
      return value.replace(/\\u00a0/g,' ');
    }
    editor.addEventListener('input', event=>{
      window.effects.push([event.isTrusted,event.inputType]);
      fixtureSave({title:editor.firstElementChild.textContent,body:Array.from(editor.children).slice(1).map(project).join('\\n\\n')});
    });</script>`;
}

async function fixture(t: TestContext, config: { redirect?: number; draftRows?: string; draftsPagination?: boolean;
  saveFailureAfterReload?: boolean } = {}) {
  let saved: { title: string; body: string } | null = null;
  let show = false;
  const urls: string[] = [], writes: Array<{ title: string; body: string }> = [];
  let saveFailureWriteCount: number | undefined;
  const directory = await mkdtemp(join(tmpdir(), 'jaryn-medium-port-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = join(directory, 'key.pem'), cert = join(directory, 'cert.pem');
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=medium.com', '-keyout', key, '-out', cert]);
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, (request, response) => {
    const url = 'https://medium.com' + request.url;
    urls.push(url);
    if (url === MEDIUM_EDITOR_URL && config.redirect !== 200) return response.writeHead(config.redirect ?? 302, { location: `/p/${id}/edit` }).end();
    let markup;
    if (url === MEDIUM_EDITOR_URL) markup = fixtureEditor(null) + `<script>history.replaceState(null,'','/p/${id}/edit')</script>`;
    else if (url === edit) {
      const saveFailure = Boolean(config.saveFailureAfterReload && saved?.title === title && saved.body === body);
      if (saveFailure) saveFailureWriteCount = writes.length;
      markup = fixtureEditor(saved, saveFailure);
    }
    else if (url === draftsUrl) markup = `${owner}<main><h1>Stories</h1><a aria-current="page" href="/me/stories">Drafts</a>` +
      (config.draftRows ?? '<p>No stories in draft.</p>') + (config.draftsPagination ? '<button>Load more</button>' : '') + '</main>';
    else if (url === acceptanceUrl) markup = `${owner}<main><h1>Your story has been published and sent!</h1><a href="${publicUrl}">View story</a></main>`;
    else if (url === publicUrl) markup = `<article><h1>${title}</h1>${owner}<section><p>Visible public content</p></section></article>`;
    else if (url === MEDIUM_LIST_URL) markup = `${owner}<main><h1>Stories</h1><a aria-current="page" href="${MEDIUM_LIST_URL}">Published</a>` +
      (show ? `<article><h2><a href="${publicUrl}">${title}</a></h2></article>` : '<p>No published stories.</p>') + '</main>';
    if (markup) return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      .end('<!doctype html><meta charset="utf-8">' + markup);
    return response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  t.after(() => { server.closeAllConnections(); return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain', '--no-proxy-server',
    '--disable-background-networking', `--host-resolver-rules=MAP medium.com 127.0.0.1:${address.port}, MAP * ~NOTFOUND`],
    env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', ignoreHTTPSErrors: true });
  await context.exposeBinding('fixtureSave', (_source, value: { title: string; body: string }) => { writes.push(value); saved = value; });
  const tools = new PageTools(browser, context, () => {}, 4000);
  t.after(() => tools.close());
  return { browser, context, tools, port: mediumPublishingPort(tools), urls, writes,
    saveFailureWriteCount: () => saveFailureWriteCount,
    show() { show = true; } };
}

async function open(tools: PageTools, url: string) {
  const result = await tools.execute('tabs_create', { url, reuse: false });
  assert.equal(result.ok, true, result.text);
  return (result.data as { tabId: number }).tabId;
}

async function appendNotice(page: Page, text: string, options: { role?: 'alert' | 'status'; className?: string; hidden?: boolean } = {}) {
  await page.locator('body').evaluate((body, input) => {
    document.querySelector('#fixture-site-notice')?.remove();
    const notice = document.createElement('div');
    notice.id = 'fixture-site-notice';
    if (input.role) notice.setAttribute('role', input.role);
    if (input.className) notice.className = input.className;
    if (input.hidden) notice.hidden = true;
    notice.textContent = input.text;
    body.append(notice);
  }, { ...options, text });
}

test('Medium protected controls require a native browser connection', () => {
  assert.throws(() => mediumPublishingPort({ closed: false, execute: async () => ({ ok: true, text: '' }), close: async () => {} }),
    { code: 'publishing_driver_unavailable' });
});

test('isolated Chrome opens a new Medium draft, persists exact graf text, and after handoff clicks only the authorized final control', opts, async t => {
  const { browser, context, tools, port, urls, writes, show } = await fixture(t);
  let guards = 0;
  const input = { authorId, draft: { ...draft, body: body.replaceAll('\n', '\r\n') }, beforeMutation: async () => { guards++; } };
  await assert.rejects(port.prepareDraft({ ...input, beforeMutation: async () => { throw new Error('lease denied'); } }), /lease denied/);
  assert.equal(urls.includes(MEDIUM_EDITOR_URL), false);
  await assert.rejects(port.prepareDraft({ ...input, assertWriteWindow: () => { throw new Error('window expired'); } }), /window expired/);
  assert.equal(urls.includes(MEDIUM_EDITOR_URL), false);
  guards = 0;
  const { tabId, probe } = await port.prepareDraft(input);
  assert.equal(probe.title, title);
  assert.equal(probe.body, body);
  assert.equal(probe.authorId, authorId);
  assert.equal(probe.url, edit);
  assert.equal(probe.draftId, id);
  assert.equal(probe.saved, true);
  assert.equal(probe.panelOpen, false);
  assert.equal(guards, 7);
  assert.deepEqual(writes.at(-1), { title, body });
  assert.deepEqual(urls.filter(url => [MEDIUM_EDITOR_URL, edit].includes(url)), [MEDIUM_EDITOR_URL, edit, edit]);
  const editor = context.pages().find(page => page.url() === edit)!;
  assert.equal(await editor.locator('#decoy').inputValue(), '旁栏不修改');
  assert.ok(editor);
  const nativeId = await tools.nativeTargetId(tabId);
  assert.equal((await port.inspect(tabId)).finalRef, undefined);

  await editor.locator('#top').click();
  const currentConnection = new PageTools(browser, context, () => {}, 3000);
  const newPort = mediumPublishingPort(currentConnection);
  const reopened = ((await currentConnection.execute('tabs_list', {})).data as { tabId: number; url: string }[]).find(tab => tab.url === edit);
  assert.ok(reopened);
  assert.equal(await currentConnection.nativeTargetId(reopened.tabId), nativeId);
  const inspect = () => newPort.inspect(reopened.tabId);
  const settings = await inspect();
  assert.equal(settings.probe.kind, 'editor');
  assert.equal(settings.probe.personalPublic, true);
  assert.deepEqual(settings.probe.topics, ['Engineering']);
  assert.ok(settings.finalRef);
  assert.equal((await currentConnection.execute('click', { tabId: reopened.tabId, ref: settings.finalRef })).code, 'tool_not_allowed');
  const verify = (probe: MediumEditorProbe) => probe.draftId === id && probe.authorId === authorId && probe.title === title && probe.body === body &&
    probe.topics.join(',') === 'Engineering';

  for (const checkbox of ['email', 'schedule']) {
    await editor.locator(`#${checkbox}`).evaluate((node: HTMLInputElement) => { node.checked = true; });
    assert.equal((await inspect()).finalRef, undefined);
    await editor.locator(`#${checkbox}`).evaluate((node: HTMLInputElement) => { node.checked = false; });
  }
  await editor.locator('#email').evaluate((node: HTMLInputElement) => { node.hidden = true; node.checked = true; });
  assert.equal((await inspect()).finalRef, undefined);
  await editor.locator('#email').evaluate((node: HTMLInputElement) => { node.hidden = false; node.checked = false; });
  await editor.locator('#paywall').evaluate((node: HTMLInputElement) => { node.checked = true; });
  const paywalled = await inspect();
  assert.equal(paywalled.probe.kind, 'editor');
  if (paywalled.probe.kind !== 'editor') assert.fail('expected the original editor');
  assert.equal(paywalled.probe.paywalled, true);
  assert.ok(paywalled.finalRef, 'a paywall setting is publishable when the driver verifies it');
  await editor.locator('#paywall').evaluate((node: HTMLInputElement) => { node.checked = false; });
  const unpaid = await inspect();
  assert.equal(unpaid.probe.kind, 'editor');
  if (unpaid.probe.kind !== 'editor') assert.fail('expected the original editor');
  assert.equal(unpaid.probe.paywalled, false);

  await editor.locator('[data-topic]').evaluate(node => node.remove());
  assert.equal((await inspect()).finalRef, undefined);
  await editor.locator('.publish-panel').evaluate(panel => panel.insertAdjacentHTML('afterbegin', '<p id="empty">No topics selected.</p>'));
  const empty = await inspect();
  assert.equal(empty.probe.kind, 'editor');
  assert.deepEqual(empty.probe.topics, []);
  assert.ok(empty.finalRef);
  await editor.locator('#empty').evaluate(node => node.outerHTML = '<button aria-label="Remove selected topic: Unknown">✕</button>');
  assert.equal((await inspect()).finalRef, undefined);
  await editor.locator('[aria-label="Remove selected topic: Unknown"]').evaluate(node => {
    node.outerHTML = '<button aria-label="Remove topic: Engineering" data-topic="Engineering">Engineering ×</button>';
  });
  await editor.locator('#preview-title').fill('changed preview');
  assert.equal((await inspect()).finalRef, undefined);
  await editor.locator('#preview-title').fill('');
  const prior = await inspect();
  assert.ok(prior.finalRef);
  assert.equal(await newPort.dispatch(reopened.tabId, prior.finalRef, verify, undefined, async () => { throw new Error('DB permit unavailable'); }),
    'not_dispatched');
  const final = await inspect();
  assert.ok(final.finalRef);
  let permits = 0;
  assert.equal(await newPort.dispatch(reopened.tabId, final.finalRef, verify, undefined, async () => { permits++; }), 'verified_dispatch');
  assert.equal(permits, 1);
  assert.equal(await newPort.dispatch(reopened.tabId, final.finalRef, verify), 'not_dispatched');
  assert.equal(await editor.evaluate('window.sends'), 1);
  assert.equal((await inspect()).finalRef, undefined);

  const draftListing = (await newPort.inspect(await open(currentConnection, draftsUrl))).probe;
  assert.deepEqual(Reflect.ownKeys(draftListing).sort(), ['authorId', 'kind', 'observedAt', 'ready', 'url']);
  assert.equal(draftListing.kind, 'drafts');
  assert.equal(draftListing.ready, true);
  const baseline = (await newPort.inspect(await open(currentConnection, MEDIUM_LIST_URL))).probe;
  assert.equal(baseline.kind, 'list');
  assert.equal(baseline.ready, true);
  assert.deepEqual(baseline.items, []);
  show();
  const list = (await newPort.inspect(await open(currentConnection, MEDIUM_LIST_URL))).probe;
  assert.equal(list.kind, 'list');
  assert.equal(list.ready, true);
  assert.deepEqual(list.items, [{ url: publicUrl, articleId: id, authorId, title }]);
  const currentList = context.pages().findLast(page => page.url() === MEDIUM_LIST_URL)!;
  await currentList.locator('main').evaluate(node => {
    node.querySelector('a[aria-current]')?.removeAttribute('aria-current');
    node.insertAdjacentHTML('afterbegin', '<a role="tab" data-state="active">Unlisted</a>');
  });
  const inactive = (await newPort.inspect(((await currentConnection.execute('tabs_list', {})).data as { tabId: number; url: string }[])
    .findLast(tab => tab.url === MEDIUM_LIST_URL)!.tabId)).probe;
  assert.equal(inactive.kind, 'list');
  assert.equal(inactive.ready, false);
  const acceptance = (await newPort.inspect(await open(currentConnection, acceptanceUrl))).probe;
  assert.equal(acceptance.kind, 'acceptance');
  assert.equal(acceptance.text, 'Your story has been published and sent!');
  assert.equal(acceptance.articleId, id);
  const story = (await newPort.inspect(await open(currentConnection, publicUrl))).probe;
  assert.equal(story.kind, 'article');
  assert.equal(story.title, title);
  assert.equal(story.authorId, authorId);
});

test('isolated Chrome rejects a history-only Medium draft ID before typing', opts, async t => {
  const { port, writes } = await fixture(t, { redirect: 200 });
  await assert.rejects(port.prepareDraft({ authorId, draft, beforeMutation: async () => {} }), { code: 'publication_editor_not_ready' });
  assert.deepEqual(writes, []);
});

test('isolated Chrome never types in a previous draft or creates one from a partial Drafts list', opts, async t => {
  for (const config of [
    { redirect: 301 }, { draftRows: `<article><h2><a href="${edit}">Old draft</a></h2></article>` }, { draftsPagination: true },
  ]) {
    const { port, writes, urls } = await fixture(t, config);
    await assert.rejects(port.prepareDraft({ authorId, draft, beforeMutation: async () => {} }), { code: 'publication_editor_not_ready' });
    assert.deepEqual(writes, []);
    if (config.draftsPagination) assert.equal(urls.includes(MEDIUM_EDITOR_URL), false);
  }
});

test('visible rate-limit notice on the authenticated original editor is a distinct blocking outcome even with a disabled Publish button', opts, async t => {
  const { context, port } = await fixture(t);
  const { tabId } = await port.prepareDraft({ authorId, draft, beforeMutation: async () => {} });
  const editor = context.pages().find(page => page.url() === edit)!;
  await editor.locator('#top').click();
  await editor.locator('#final').evaluate((button: HTMLButtonElement) => { button.disabled = true; });
  await appendNotice(editor, rateLimitText, { role: 'alert' });

  const outcome = await port.inspect(tabId);
  assert.equal(outcome.probe.kind, 'editor');
  if (outcome.probe.kind !== 'editor') return;
  assert.equal(outcome.probe.authorId, authorId);
  assert.equal(outcome.probe.draftId, id);
  assert.equal(outcome.probe.siteIssue, 'medium_rate_limited');
  assert.equal(outcome.probe.blocking, true);
  assert.equal(outcome.finalRef, undefined);
  assert.equal(await editor.evaluate('window.sends'), 0);
});

test('visible draft-save failure notice has its own site issue result', opts, async t => {
  const { context, port } = await fixture(t);
  const { tabId } = await port.prepareDraft({ authorId, draft, beforeMutation: async () => {} });
  const editor = context.pages().find(page => page.url() === edit)!;
  await appendNotice(editor, saveFailedText, { role: 'status' });

  const outcome = await port.inspect(tabId);
  assert.equal(outcome.probe.kind, 'editor');
  if (outcome.probe.kind !== 'editor') return;
  assert.equal(outcome.probe.siteIssue, 'medium_save_failed');
  assert.equal(outcome.probe.blocking, true);
  assert.equal(outcome.finalRef, undefined);
});

test('issue wording in body text, hidden or unanchored notices, generic copy, and Drafts pages do not claim a specific site issue', opts, async t => {
  const { context, tools, port } = await fixture(t);
  const bodyOnlyDraft = { ...draft, body: `${rateLimitText}\n\n${saveFailedText}` };
  const { tabId } = await port.prepareDraft({ authorId, draft: bodyOnlyDraft, beforeMutation: async () => {} });
  const editor = context.pages().find(page => page.url() === edit)!;

  const bodyOnly = await port.inspect(tabId);
  assert.equal(bodyOnly.probe.kind, 'editor');
  if (bodyOnly.probe.kind !== 'editor') return;
  assert.equal(bodyOnly.probe.siteIssue, undefined);

  await appendNotice(editor, rateLimitText, { role: 'alert', hidden: true });
  const hidden = await port.inspect(tabId);
  assert.equal(hidden.probe.kind, 'editor');
  if (hidden.probe.kind !== 'editor') return;
  assert.equal(hidden.probe.siteIssue, undefined);

  await appendNotice(editor, 'Something went wrong. Please try again.', { className: 'notice' });
  const generic = await port.inspect(tabId);
  assert.equal(generic.probe.kind, 'editor');
  if (generic.probe.kind !== 'editor') return;
  assert.equal(generic.probe.siteIssue, undefined);

  await appendNotice(editor, rateLimitText, { role: 'alert' });
  await editor.locator('header').evaluate(node => node.remove());
  const unanchored = await port.inspect(tabId);
  assert.equal(unanchored.probe.kind, 'editor');
  if (unanchored.probe.kind !== 'editor') return;
  assert.equal(unanchored.probe.authorId, '');
  assert.equal(unanchored.probe.siteIssue, undefined);

  const draftsTabId = await open(tools, draftsUrl);
  const draftsPage = context.pages().find(page => page.url() === draftsUrl)!;
  await appendNotice(draftsPage, rateLimitText, { role: 'alert' });
  const drafts = await port.inspect(draftsTabId);
  assert.equal(drafts.probe.kind, 'drafts');
  if (drafts.probe.kind !== 'drafts') return;
  assert.equal('siteIssue' in drafts.probe, false);
});

test('a notice after the original Publish click remains readable but cannot expose or reuse a final action', opts, async t => {
  const { context, port } = await fixture(t);
  const { tabId } = await port.prepareDraft({ authorId, draft, beforeMutation: async () => {} });
  const editor = context.pages().find(page => page.url() === edit)!;
  await editor.locator('#top').click();
  const ready = await port.inspect(tabId);
  assert.ok(ready.finalRef);
  const originalRef = ready.finalRef;
  let dispatches = 0, permits = 0;
  const verify = (probe: MediumEditorProbe) => probe.authorId === authorId && probe.draftId === id && probe.title === title && probe.body === body;
  assert.equal(await port.dispatch(tabId, originalRef, verify, undefined, async () => { permits++; }), 'verified_dispatch');
  dispatches++;
  assert.equal(await editor.evaluate('window.sends'), 1);
  assert.equal(permits, 1);

  await appendNotice(editor, saveFailedText, { className: 'toast' });
  const afterClick = await port.inspect(tabId);
  assert.equal(afterClick.probe.kind, 'editor');
  if (afterClick.probe.kind !== 'editor') return;
  assert.equal(afterClick.probe.siteIssue, 'medium_save_failed');
  assert.equal(afterClick.probe.blocking, true);
  assert.equal(afterClick.finalRef, undefined);
  assert.equal(await port.dispatch(tabId, originalRef, verify, undefined, async () => { permits++; }), 'not_dispatched');
  assert.equal(dispatches, 1);
  assert.equal(permits, 1);
  assert.equal(await editor.evaluate('window.sends'), 1);
});

test('a draft-save failure is returned during original-draft readback without refilling or publishing', opts, async t => {
  const { context, tools, port, writes, saveFailureWriteCount } = await fixture(t, { saveFailureAfterReload: true });
  await assert.rejects(port.prepareDraft({ authorId, draft, beforeMutation: async () => {} }), { code: 'medium_save_failed' });

  const editor = context.pages().find(page => page.url() === edit);
  assert.ok(editor);
  const atFailure = saveFailureWriteCount();
  assert.ok(atFailure && atFailure > 0, 'the failure should appear on the persisted-draft reload');
  assert.equal(writes.length, atFailure, 'no more typing or save attempt may follow the failure readback');
  assert.deepEqual(writes.at(-1), { title, body });
  assert.equal(await editor.evaluate('window.sends'), 0);
  const tabs = (await tools.execute('tabs_list', {})).data as { tabId: number; url: string }[];
  const original = tabs.find(tab => tab.url === edit);
  assert.ok(original);
  const inspected = await port.inspect(original.tabId);
  assert.equal(inspected.probe.kind, 'editor');
  if (inspected.probe.kind !== 'editor') return;
  assert.equal(inspected.probe.siteIssue, 'medium_save_failed');
  assert.equal(inspected.finalRef, undefined);
});
