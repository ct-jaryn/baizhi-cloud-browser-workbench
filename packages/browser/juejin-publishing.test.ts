import assert from 'node:assert/strict';
import test from 'node:test';
import { planWriteWindowError } from '../domain/publishing/store/schedule-window.ts';
import { chromium } from 'playwright-core';
import { PageTools } from './connection.ts';
import { JUEJIN_EDITOR_URL, juejinAuthorPostsUrl, juejinPublishingPort } from './index.ts';
import type { JuejinEditorProbe } from './index.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const authorId = '845134521336789123';
const draftId = '7500000000000000001';
const articleId = '7500000000000000002';
const editorUrl = `https://juejin.cn/editor/drafts/${draftId}?v=2`;
const receiptUrl = `https://juejin.cn/editor/drafts/${draftId}/published`;
const articleUrl = `https://juejin.cn/post/${articleId}`;
const listUrl = juejinAuthorPostsUrl(authorId);
const draft = { title: '受控原稿', body: '# 起始\r\n\r\n    原样 😀  \r\n末行\r\n', bodyFormat: 'markdown' as const };
const originalBody = draft.body.replace(/\r\n/g, '\n');
const owner = `<header><a href="/user/${authorId}">原发布账号</a></header>`;

test('Juejin protected publishing port rejects a generic browser implementation', () => {
  assert.throws(() => juejinPublishingPort({ closed: false, execute: async () => ({ ok: true, text: '' }), close: async () => {} }),
    { code: 'publishing_driver_unavailable' });
  assert.throws(() => juejinAuthorPostsUrl('x/y'));
});

test('isolated Chrome verifies same Juejin draft, exact CodeMirror readback, one native dispatch and read-only receipt', {
  skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 35_000,
}, async t => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext();
  let listed = false;
  const panel = `<section id="settings" hidden>
    <div class="category-list"><button aria-pressed="true">前端</button><button aria-pressed="false">开发工具</button></div>
    <div class="tag-input"><div class="byte-select__wrap"><span class="byte-select__tag">前端开发</span>
      <div role="listbox"><span class="byte-tag">候选标签</span></div></div></div>
    <button id="cancel">取消</button><button id="final" class="ui-btn btn primary medium"
      onclick="if(event.isTrusted)window.calls.push('final')">确定并发布</button></section>`;
  const pageFixture = `${owner}<div class="top"><button id="open" class="xitu-btn"
    onclick="window.calls.push('open');document.getElementById('settings').hidden=false">发布</button></div>
    <input class="title-input" placeholder="输入文章标题..." oninput="saveTitle()">
    <div class="CodeMirror" style="width:320px;height:180px">原文编辑器</div>${panel}
    <button aria-label="无关控件"><span hidden>确定并发布</span></button>
    <script>
      window.calls=[];
      const editor=document.querySelector('.CodeMirror');
      let source='';
      editor.CodeMirror={getValue:()=>source,setValue:value=>{window.calls.push('markdown');source=value;
        if(location.pathname.endsWith('/new'))setTimeout(()=>history.replaceState({},'',${JSON.stringify(editorUrl)}),180);},
        getWrapperElement:()=>editor,getOption:()=>false};
      function saveTitle(){window.calls.push('title');}
    </script>`;
  await context.route('**/*', route => {
    const url = route.request().url();
    let body: string;
    if (url === JUEJIN_EDITOR_URL || url === editorUrl) body = pageFixture;
    else if (url === listUrl) body = `${owner}<div class="entry-list">${listed ?
      `<article class="entry-card"><h2><a class="title" href="${articleUrl}">${draft.title}</a></h2></article><button>加载更多</button>` :
      '<p role="status">暂无文章</p>'}</div>`;
    else if (url === receiptUrl) body = `<title>发布成功 - 掘金</title>${owner}<main class="publish-success"><h1>发布成功</h1>
      <a href="${articleUrl}">查看文章</a><aside class="recommend"><a href="/post/7500000000000000003">查看文章</a></aside></main>`;
    else if (url === articleUrl) body = `<article><h1>${draft.title}</h1>
      <div class="author-info-block"><a href="/user/${authorId}">原发布账号</a></div>
      <div class="markdown-body"><a href="/user/1234">正文中提到的账号</a></div></article>`;
    else return route.abort();
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  const editor = await context.newPage(), works = await context.newPage();
  await Promise.all([editor.goto(JUEJIN_EDITOR_URL), works.goto(listUrl)]);
  const tools = new PageTools(browser, context, () => {}, 4_000);
  t.after(() => tools.close());
  const port = juejinPublishingPort(tools);
  const tabs = (await tools.execute('tabs_list', {})).data as { tabId: number; url: string }[];
  const editorTabId = tabs.find(tab => tab.url === JUEJIN_EDITOR_URL)?.tabId;
  const listTabId = tabs.find(tab => tab.url === listUrl)?.tabId;
  assert.ok(editorTabId && listTabId);
  const baseline = (await port.inspect(listTabId)).probe;
  assert.equal(baseline.kind, 'list');
  assert.equal(baseline.complete, true);
  assert.deepEqual(baseline.items, []);
  await editor.bringToFront();
  assert.equal((await port.inspect(editorTabId)).finalRef, undefined);
  let guards = 0;
  const input = { authorId, draft, beforeMutation: async () => { guards++; } };
  await assert.rejects(port.prepareDraft(editorTabId, { ...input, authorId: '1234' }), { code: 'publication_editor_content_mismatch' });
  await assert.rejects(port.prepareDraft(editorTabId, { ...input, beforeMutation: async () => { throw new Error('lease unavailable'); } }), /lease unavailable/);
  await assert.rejects(port.prepareDraft(editorTabId, { ...input, beforeMutation: async () => {},
    assertWriteWindow: () => { throw planWriteWindowError(); } }), { code: 'publishing_plan_schedule_expired' });
  await assert.rejects(port.prepareDraft(editorTabId, { ...input, beforeMutation: async () => {
    await editor.locator('.title-input').evaluate(element => element.replaceWith(element.cloneNode(true)));
  } }), { code: 'publication_editor_content_mismatch' });
  assert.deepEqual(await editor.evaluate('window.calls'), []);
  await editor.goto(editorUrl);
  await assert.rejects(port.prepareDraft(editorTabId, input), { code: 'publication_editor_content_mismatch' });
  assert.equal(guards, 0);
  await editor.goto(JUEJIN_EDITOR_URL);
  const preparation = await port.prepareDraft(editorTabId, input);
  assert.equal(preparation.url, editorUrl);
  assert.equal(preparation.draftId, draftId);
  assert.equal(preparation.title, draft.title);
  assert.equal(preparation.body, originalBody);
  assert.deepEqual(await editor.evaluate('window.calls'), ['title', 'markdown']);
  assert.equal(guards, 2);
  await assert.rejects(port.prepareDraft(editorTabId, input), { code: 'publication_editor_content_mismatch' });
  assert.equal(guards, 2);
  assert.deepEqual(await editor.evaluate('window.calls'), ['title', 'markdown']);

  // Only the fixture simulates the human reopening the original panel.
  await editor.locator('#open').click();
  const settings = await port.inspect(editorTabId);
  assert.equal(settings.probe.kind, 'editor');
  assert.ok(settings.finalRef);
  assert.deepEqual(settings.probe.categoryOptions, ['前端', '开发工具']);
  assert.equal(settings.probe.selectedCategory, '前端');
  assert.deepEqual(settings.probe.selectedTags, ['前端开发']);
  assert.equal((await tools.execute('click', { tabId: editorTabId, ref: settings.finalRef })).code, 'tool_not_allowed');
  assert.equal(await port.dispatch(listTabId, settings.finalRef, () => true), 'not_dispatched');
  await editor.locator('#final').evaluate(element => element.replaceWith(element.cloneNode(true)));
  assert.equal(await port.dispatch(editorTabId, settings.finalRef, () => true), 'not_dispatched');

  await editor.locator('#settings').evaluate(element => {
    const decoy = document.createElement('button');
    decoy.id = 'decoy'; decoy.textContent = '确定并发布'; element.after(decoy);
  });
  assert.equal((await port.inspect(editorTabId)).finalRef, undefined);
  await editor.locator('#decoy').evaluate(element => element.remove());
  const replaced = (await port.inspect(editorTabId)).finalRef;
  assert.ok(replaced);
  await editor.locator('.category-list button').first().evaluate(button => button.setAttribute('aria-pressed', 'false'));
  assert.equal(await port.dispatch(editorTabId, replaced, () => true), 'not_dispatched');
  await editor.locator('.category-list button').first().evaluate(button => button.setAttribute('aria-pressed', 'true'));
  const verifies = (probe: JuejinEditorProbe) => probe.draftId === draftId && probe.authorId === authorId && probe.title === draft.title &&
    probe.body === originalBody && probe.selectedCategory === '前端' && probe.selectedTags?.join(',') === '前端开发';
  const movedRef = (await port.inspect(editorTabId)).finalRef;
  assert.ok(movedRef);
  await editor.locator('#final').evaluate(element => {
    element.addEventListener('mousedown', () => {
      const [first, second] = document.querySelectorAll('.category-list button');
      first.setAttribute('aria-pressed', 'false');
      second.setAttribute('aria-pressed', 'true');
    }, { once: true });
  });
  assert.equal(await port.dispatch(editorTabId, movedRef, verifies), 'unknown');
  assert.deepEqual(await editor.evaluate('window.calls'), ['title', 'markdown', 'open']);
  await editor.locator('.category-list button').evaluateAll(([first, second]) => {
    first.setAttribute('aria-pressed', 'true');
    second.setAttribute('aria-pressed', 'false');
  });
  const finalRef = (await port.inspect(editorTabId)).finalRef;
  assert.ok(finalRef);
  assert.equal(await port.dispatch(editorTabId, finalRef, verifies), 'verified_dispatch');
  assert.equal(await port.dispatch(editorTabId, finalRef, verifies), 'not_dispatched');
  assert.deepEqual(await editor.evaluate('window.calls'), ['title', 'markdown', 'open', 'final']);

  await editor.goto(receiptUrl);
  const receipt = (await port.inspect(editorTabId)).probe;
  assert.equal(receipt.kind, 'receipt');
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.draftId, draftId);
  assert.equal(receipt.authorId, authorId);
  assert.equal(receipt.articleId, articleId);
  assert.equal(await port.inspectArticle(editorTabId), null);
  listed = true;
  await works.reload();
  const list = (await port.inspect(listTabId)).probe;
  assert.equal(list.kind, 'list');
  assert.equal(list.complete, true);
  assert.equal(list.items[0]?.url, articleUrl);
  await works.goto(articleUrl);
  const article = await port.inspectArticle(listTabId);
  assert.equal(article?.authorId, authorId);
  assert.equal(article.title, draft.title);
});
