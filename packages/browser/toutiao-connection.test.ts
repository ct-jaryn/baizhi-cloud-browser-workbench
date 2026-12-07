import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { PageTools } from './connection.ts';
import { toutiaoPublishingPort } from './index.ts';
import type { SubmissionPreparation } from '../domain/publishing/index.ts';
import { planWriteWindowError } from '../domain/publishing/store/schedule-window.ts';
import { dispatchToutiaoSubmission, readToutiaoDispatchBaseline, readToutiaoVerifiedReceipt } from '../domain/publishing/drivers/toutiao.ts';
import { TOUTIAO_MANAGEMENT_LIST, TOUTIAO_PUBLISH_EDITOR } from '../domain/publishing/drivers/toutiao-probe.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const articleId = '7688637939592610342';
const publicUrl = 'https://www.toutiao.com/article/' + articleId + '/';
const attempt: SubmissionPreparation = {
  articleId: 'fixture-original', attemptId: 'fixture-attempt', contentVersion: 2, platformId: 'toutiao',
  authorId: '9999999999', intent: 'publish', publishAuthorized: true,
  draft: { title: '头条夹具原稿', body: '原稿第一段\n原稿第二段', bodyFormat: 'plain' },
};

test('Toutiao publication capability is available only on the native browser connection', () => {
  assert.throws(() => toutiaoPublishingPort({
    closed: false, execute: async () => ({ ok: true, text: 'fixture' }), close: async () => {},
  }), { code: 'publishing_driver_unavailable' });
});

test('isolated Toutiao connection rechecks and consumes the exact modal button and reads receipts through fixed ports', {
  skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 35_000,
}, async t => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const owner = `<header><a href="https://www.toutiao.com/c/user/${attempt.authorId}/">原账号</a></header>`;
  const paragraphs = attempt.draft.body.split('\n').map(text => '<p>' + text + '</p>').join('');
  let modal = false, submitted = false, expandNotice = false;
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    let body: string;
    if (url.href.startsWith(TOUTIAO_PUBLISH_EDITOR)) {
      body = `${owner}<textarea placeholder="请输入文章标题">${attempt.draft.title}</textarea>
        <div class="ProseMirror" contenteditable="true">${paragraphs}</div>
        <label><input type="radio" checked>无封面</label>
        <label><input type="checkbox">头条首发</label><label><input type="checkbox">同时发微头条</label>
        <button onclick="window.clicks.push('preview')">预览并发布</button>
        <button onclick="window.clicks.push('outside')">确认发布</button>
        ${modal ? '<div role="dialog"><button id="intended" onclick="if(event.isTrusted)window.clicks.push(\'confirm\')">确认发布</button></div>' : ''}
        <script>window.clicks=[];</script>`;
    } else if (url.href === TOUTIAO_MANAGEMENT_LIST) {
      body = owner + '<button role="tab" aria-selected="true">全部</button>' + (submitted ?
        `<div class="article-item"><a class="article-title" href="${publicUrl}">${attempt.draft.title}</a><span class="status">审核中</span></div>
          <div class="pagination">共 1 条作品</div>` : '<p role="status">暂无作品</p>');
    } else if (url.href === publicUrl) {
      body = `<article>${owner}<h1>${attempt.draft.title}</h1><div class="article-content">${paragraphs}</div>
        ${expandNotice ? '<button>展开全文</button>' : ''}</article>`;
    } else return route.abort();
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  const editor = await context.newPage();
  const works = await context.newPage();
  await Promise.all([editor.goto(TOUTIAO_PUBLISH_EDITOR), works.goto(TOUTIAO_MANAGEMENT_LIST)]);
  const tools = new PageTools(browser, context, () => {}, 4_000);
  t.after(() => tools.close());
  const port = toutiaoPublishingPort(tools);
  const tabs = (await tools.execute('tabs_list', {})).data as { tabId: number; url: string }[];
  const editorTabId = tabs.find(item => item.url === TOUTIAO_PUBLISH_EDITOR)?.tabId;
  const listTabId = tabs.find(item => item.url === TOUTIAO_MANAGEMENT_LIST)?.tabId;
  assert.ok(editorTabId && listTabId);
  assert.equal(await port.inspectArticle(editorTabId), null);
  await assert.rejects(port.inspect(123456), { code: 'no_tab' });

  const baseline = await readToutiaoDispatchBaseline(port, listTabId, attempt.authorId);
  await editor.bringToFront();
  let claims = 0;
  const input = { attempt, baseline, editorTabId };
  const claim: Parameters<typeof dispatchToutiaoSubmission>[1]['claim'] = async observation => {
    claims++;
    return { tabId: editorTabId, ref: observation.finalControl!.ref! };
  };
  await assert.rejects(dispatchToutiaoSubmission(port, { ...input, claim }), { code: 'submission_preflight_failed' });
  assert.deepEqual(await editor.evaluate('window.clicks'), []);
  assert.equal(claims, 0);

  modal = true;
  await editor.reload();
  const first = await port.inspect(editorTabId);
  assert.ok(first.finalRef);
  assert.equal((await tools.execute('click', { tabId: editorTabId, ref: first.finalRef })).code, 'tool_not_allowed');
  assert.equal(await port.dispatch(listTabId, first.finalRef, () => true), 'not_dispatched');
  await port.inspect(editorTabId);
  assert.equal(await port.dispatch(editorTabId, first.finalRef, () => true), 'not_dispatched');
  assert.equal(await dispatchToutiaoSubmission(port, { ...input, claim: async (observation, options) => {
    await editor.locator('#intended').evaluate(element => element.replaceWith(element.cloneNode(true)));
    return claim(observation, options);
  } }), 'not_dispatched');
  assert.equal(await dispatchToutiaoSubmission(port, { ...input, claim: async (observation, options) => {
    await editor.locator('.ProseMirror p').first().evaluate(element => { element.textContent = '变更后的原稿'; });
    return claim(observation, options);
  } }), 'not_dispatched');
  assert.deepEqual(await editor.evaluate('window.clicks'), []);

  await editor.reload();
  let consumedRef = '';
  const dispatchedAt = Date.now();
  assert.equal(await dispatchToutiaoSubmission(port, { ...input, claim: async (observation, options) => {
    const permit = await claim(observation, options);
    consumedRef = permit.ref;
    await port.inspect(listTabId);
    return permit;
  } }), 'verified_dispatch');
  assert.equal(await port.dispatch(editorTabId, consumedRef, () => true), 'not_dispatched');
  assert.deepEqual(await editor.evaluate('window.clicks'), ['confirm']);
  assert.equal(claims, 3);
  await editor.goto(TOUTIAO_PUBLISH_EDITOR + '?from=edit&pgc_id=' + articleId);
  await assert.rejects(port.inspect(editorTabId), { code: 'identity_wrong_site' });

  submitted = true;
  await works.reload();
  let articleTabId: number | undefined;
  const receipt = await readToutiaoVerifiedReceipt(port, {
    attempt, tabId: listTabId, baseline: baseline.snapshot, dispatchedAt,
    inspectArticle: async url => {
      assert.equal(url, publicUrl);
      const opened = await tools.execute('tabs_create', { url, reuse: false });
      assert.equal(opened.ok, true);
      articleTabId = (opened.data as { tabId: number }).tabId;
      return port.inspectArticle(articleTabId);
    },
  });
  assert.equal(receipt?.listItems?.[0]?.articleId, articleId);
  assert.equal(receipt?.listItems?.[0]?.status, '审核中');
  assert.ok(articleTabId);
  expandNotice = true;
  assert.equal((await tools.execute('navigate', { tabId: articleTabId, url: publicUrl })).ok, true);
  assert.equal(await port.inspectArticle(articleTabId), null);
});

test('isolated Toutiao draft preparation writes only verified empty native fields without opening preview', {
  skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 35_000,
}, async t => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route('**/*', route => route.request().url() !== TOUTIAO_PUBLISH_EDITOR ? route.abort() : route.fulfill({
    contentType: 'text/html; charset=utf-8', body: `
      <header><a href="https://www.toutiao.com/c/user/${attempt.authorId}/">原账号</a></header>
      <textarea placeholder="请输入文章标题" oninput="window.steps.push('title')"></textarea>
      <div class="ProseMirror" contenteditable="true" oninput="window.steps.push('body')"><p><br></p></div>
      <button onclick="window.steps.push('preview')">预览并发布</button>
      <script>window.steps=[];</script>`,
  }));
  const page = await context.newPage();
  await page.goto(TOUTIAO_PUBLISH_EDITOR);
  const tools = new PageTools(browser, context, () => {}, 1500);
  t.after(() => tools.close());
  const port = toutiaoPublishingPort(tools);
  const [{ tabId }] = (await tools.execute('tabs_list', {})).data as { tabId: number }[];
  let guards = 0;
  const input = { authorId: attempt.authorId, draft: attempt.draft, beforeMutation: async () => { guards++; } };
  await assert.rejects(port.prepareDraft(tabId, { ...input, beforeMutation: async () => { throw new Error('fixture lease lost'); } }), /fixture lease lost/);
  await assert.rejects(port.prepareDraft(tabId, { ...input, beforeMutation: async () => {},
    assertWriteWindow: () => { throw planWriteWindowError(); } }), { code: 'publishing_plan_schedule_expired' });
  assert.deepEqual(await page.evaluate('window.steps'), []);
  await assert.rejects(port.prepareDraft(tabId, { ...input, beforeMutation: async () => {
    await page.locator('textarea').evaluate(element => { element.replaceWith(element.cloneNode(true)); });
  } }), { code: 'publication_editor_content_mismatch' });
  assert.deepEqual(await page.evaluate('window.steps'), []);
  await page.locator('.ProseMirror').evaluate(element => { element.innerHTML = '<p><strong>已有原稿</strong></p>'; });
  await assert.rejects(port.prepareDraft(tabId, input), { code: 'publication_editor_content_mismatch' });
  assert.equal(guards, 0);
  assert.deepEqual(await page.evaluate('window.steps'), []);

  await page.reload();
  const prepared = await port.prepareDraft(tabId, input);
  assert.equal(prepared.title, attempt.draft.title);
  assert.equal(prepared.body, attempt.draft.body);
  assert.equal(prepared.finalConfirmationPresent, false);
  const steps = await page.evaluate<string[]>('window.steps');
  assert.equal(steps[0], 'title');
  assert.ok(steps.length > 1 && steps.slice(1).every(step => step === 'body'));
  assert.equal(guards, 2);
  await port.prepareDraft(tabId, input);
  assert.equal(guards, 2);
  assert.deepEqual(await page.evaluate('window.steps'), steps);
});
