import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import { PageTools } from './connection.ts';
import { BILIBILI_EDITOR_FRAME_URL, BILIBILI_EDITOR_URL, BILIBILI_LIST_FRAME_URL, BILIBILI_LIST_URL, bilibiliPublishingPort } from './index.ts';
import type { BilibiliEditorProbe } from './index.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const native = { skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 30_000 };
const authorId = '346746046', articleId = '92345678901234567';
const publicUrl = `https://www.bilibili.com/opus/${articleId}`;
const otherArticleUrl = 'https://www.bilibili.com/opus/12345678901234567';
const coverRef = '803b8604-1ebb-41cf-8d61-2170c4d459ad';
const approvedCdn = 'https://i0.hdslb.com/bfs/new_dyn/b0aaaaaab0aaaaaab0aaaaaab0aaaaaa.png';
const approvedThumbnail = approvedCdn + '@192w_108h.webp';
const wrongCdn = 'https://i0.hdslb.com/bfs/new_dyn/b1aaaaaab1aaaaaab1aaaaaab1aaaaaa.png';
const noCorsCdn = 'https://i1.hdslb.com/bfs/new_dyn/b2aaaaaab2aaaaaab2aaaaaab2aaaaaa.png';
const unknownCdn = 'https://assets.invalid/bfs/new_dyn/b0aaaaaab0aaaaaab0aaaaaab0aaaaaa.png';
const frozen = { title: '隔离夹具的B站原稿', body: '第一段🧭。\n\n第二段留住 #图文# 标签。', bodyFormat: 'plain' as const };
const createUrl = 'https://api.bilibili.com/x/dynamic/feed/create/opus?gaia_source=main_web';

const account = `<header><a href="https://space.bilibili.com/${authorId}">原作者</a>
  <article><a href="https://space.bilibili.com/987654321">推荐视频作者</a></article></header>`;
const root = (url: string) => `${account}<main><iframe src="${url}" style="width:900px;height:560px"></iframe></main>
  <aside><button id="decoy">发布</button></aside>`;
type FixtureMode = 'anchor' | 'create' | 'other-body' | 'other-cover' | 'anchor-only' | 'other-anchor-id';
const hasAnchor = (mode: FixtureMode) => ['anchor', 'anchor-only', 'other-anchor-id'].includes(mode);
const frameHtml = (mode: FixtureMode) => `<main><textarea class="title-input__inner" placeholder="请输入标题（建议30字以内）"></textarea>
  <div class="tiptap ProseMirror" contenteditable="true" style="white-space:pre-wrap;min-height:120px"></div>
  <span class="word-count">0/100000</span>
  <div><button id="settings">发布设置</button><button class="vui_button--blue" id="publish">发布</button><button id="save">保存为草稿</button></div>
  <section class="publish-settings" aria-label="发布设置" hidden>
    <div class="form-item"><label class="form-item-label">可见范围</label>
      <label><input type="radio" name="visibility" checked>所有人可见</label>
      <label><input type="radio" name="visibility">仅自己可见</label></div>
    <div class="form-item"><label class="form-item-label">定时发布</label>
      <button id="schedule" class="vui_switch" aria-checked="false" type="button"></button></div>
    <div class="form-item"><label class="form-item-label">自定义封面</label>
      <button role="switch" class="vui_switch--switch" aria-checked="false" type="button"></button>
      <div class="selected-cover"><img id="preview" width="192" height="108" hidden></div></div></section>
  <div class="vui_image-crop" hidden><button>确定</button></div>
  ${hasAnchor(mode) ? '<div role="dialog" id="success" hidden><h2>你的专栏已提交成功</h2><a>点击查看</a></div>'
    : '<div class="publish-success-dialog" id="success" hidden><div class="success-text">你的专栏已提交成功</div><button class="success-check">点击查看</button></div>'}
  <aside><button class="vui_button--blue" id="unrelated">发布</button><button>保存为草稿</button></aside></main>
  <script>
    window.actions=[];
    document.querySelector('.ProseMirror').addEventListener('input',event=>{
      if(event.isTrusted)document.querySelector('.word-count').textContent=event.target.innerText.trim().length+'/100000';
    });
    document.querySelector('#settings').onclick=()=>document.querySelector('section').hidden=false;
    document.querySelector('[role=switch]').onclick=event=>{
      const node=event.currentTarget;node.setAttribute('aria-checked',node.getAttribute('aria-checked')==='true'?'false':'true');
    };
    for(const key of ['publish','save','unrelated'])document.querySelector('#'+key).onclick=async event=>{
      actions.push(key+':'+event.isTrusted);
      if(key==='publish' && event.isTrusted){
        if(${JSON.stringify(mode)}!=='anchor-only'){
          const text=${JSON.stringify(mode === 'other-body' ? '另一篇正文' : frozen.body)};
          const paragraphs=text.split('\\n').map(line=>({para_type:1,text:{nodes:line ? [{node_type:1,word:{words:line}}] : []}}));
          const picture = document.querySelector('.selected-cover img').currentSrc;
          const article = {category_id:15,list_id:0};
          if(picture)article.cover=[{url:${JSON.stringify(mode === 'other-cover')} ? ${JSON.stringify(wrongCdn)} :
            picture===${JSON.stringify(approvedThumbnail)} ? ${JSON.stringify(approvedCdn.replace('https:', 'http:'))} : picture}];
          const response=await fetch(${JSON.stringify(createUrl)},{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({raw_content:'',opus_req:{scene:12,option:{private_pub:2},opus:{opus_source:2,
              title:document.querySelector('textarea').value,content:{paragraphs},pub_info:{},article}}})});
          if((await response.json()).code!==0)return;
        }
        if(${JSON.stringify(hasAnchor(mode))})document.querySelector('#success a').href=${JSON.stringify(mode === 'other-anchor-id' ? otherArticleUrl : publicUrl)};
        document.querySelector('#success').hidden=false;
      }
    };
  </script>`;

async function fixture(t: TestContext, mode: FixtureMode = 'anchor') {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const editor = await context.newPage();
  const generate = (fill: string) => editor.evaluate(color => {
    const image = document.createElement('canvas');
    image.width = 640; image.height = 360;
    const context = image.getContext('2d')!;
    context.fillStyle = '#09eaa1'; context.fillRect(0, 0, image.width, image.height);
    context.fillStyle = color; context.fillRect(70, 60, 200, 215);
    return image.toDataURL('image/png');
  }, fill);
  const approved = await generate('#a72422'), wrong = await generate('#66ad26');
  const file = { mimeType: 'image/png', name: 'authorized.png', buffer: Buffer.from(approved.split(',')[1], 'base64') };
  const other = Buffer.from(wrong.split(',')[1], 'base64');
  const listHtml = `<main><h1>图文管理</h1><article data-opus-id="${articleId}"><h2><a href="${publicUrl}">${frozen.title}</a></h2>
    <span class="status">已发布</span></article></main>`;
  const articleHtml = `<main><article><header><a rel="author" href="https://space.bilibili.com/${authorId}">原作者</a></header><h1>${frozen.title}</h1></article></main>`;
  const routes = new Map([[BILIBILI_EDITOR_URL, root(BILIBILI_EDITOR_FRAME_URL)], [BILIBILI_EDITOR_FRAME_URL, frameHtml(mode)],
    [BILIBILI_LIST_URL, root(BILIBILI_LIST_FRAME_URL)], [BILIBILI_LIST_FRAME_URL, listHtml], [publicUrl, articleHtml]]);
  const requests = new Map<string, number>();
  let posts = 0;
  await context.route('**/*', route => {
    const address = route.request().url();
    requests.set(address, (requests.get(address) ?? 0) + 1);
    const routeValue = routes.get(address);
    if (routeValue) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8">' + routeValue });
    if (address === createUrl) {
      const headers = { 'Access-Control-Allow-Origin': 'https://member.bilibili.com', 'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': 'content-type' };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      posts++;
      const body = JSON.stringify({ code:0, data:{ dyn_id_str:articleId } });
      return route.fulfill({ status: 200, headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) },
        contentType: 'application/json', body });
    }
    if ([approvedCdn, approvedThumbnail, wrongCdn, noCorsCdn, unknownCdn].includes(address)) {
      const cors = route.request().headers().origin === 'https://member.bilibili.com';
      return route.fulfill({ contentType: 'image/png',
        headers: { ...(address !== noCorsCdn ? { 'Access-Control-Allow-Origin': 'https://member.bilibili.com', 'Vary': 'Origin' } : {}),
          'Cache-Control': 'no-store' },
        body: address === wrongCdn || address === approvedCdn && !cors ? other : file.buffer,
      });
    }
    return route.abort();
  });
  await editor.goto(BILIBILI_EDITOR_URL);
  const child = editor.frameLocator('iframe');
  const loader = async (id: string) => { assert.equal(id, coverRef); return file; };
  const connect = () => new PageTools(browser, context, () => {}, 3000, loader);
  const tools = connect();
  const tabFor = async (connection: PageTools, url: string) =>
    ((await connection.execute('tabs_list', {})).data as { tabId: number; url: string }[]).find(tab => tab.url === url)!.tabId;
  const tabId = await tabFor(tools, BILIBILI_EDITOR_URL);
  const editorInputs = async () => {
    await child.locator('textarea').fill(frozen.title);
    await child.locator('.ProseMirror').fill(frozen.body);
    await child.locator('#settings').click();
  };
  const select = async (url: string, cors = false) => {
    const control = child.getByRole('switch');
    if (await control.getAttribute('aria-checked') === 'false') await control.click();
    await child.locator('#preview').evaluate(async (image: HTMLImageElement, { url, cors }) => {
      image.hidden = false;
      if (cors) image.crossOrigin = 'anonymous';
      else image.removeAttribute('crossorigin');
      image.src = url;
      await image.decode();
    }, { url, cors });
  };
  return { editor, child, connect, tools, port: bilibiliPublishingPort(tools), tabId, tabFor, editorInputs, select, requests, approved, posts: () => posts };
}

function expected(probe: BilibiliEditorProbe) {
  return probe.authorId === authorId && probe.title === frozen.title && probe.body === frozen.body &&
    probe.contentFrameVerified === true && probe.bodyRegistered && probe.settingsOpen && probe.publicNow === true;
}

test('Bilibili submission port requires an actual managed browser', () => {
  assert.throws(() => bilibiliPublishingPort({ closed: false, execute: async () => ({ ok: true, text: '' }), close: async () => {} }),
    { code:'publishing_driver_unavailable' });
});

test('manual preparation and one no-cover final in original editor, exact acceptance, authoritative iframe list and author-owned public work', native, async t => {
  const { child, port, tabId, connect, tabFor, editorInputs } = await fixture(t);
  const prepared = await port.prepareDraft(tabId, { authorId, draft: frozen });
  assert.equal(prepared.requiresManualEntry, true);
  assert.equal(prepared.title, '');
  assert.equal(prepared.body, '');
  assert.match(prepared.documentKey!, /^bilibili_[a-f0-9]{64}$/);
  await editorInputs();
  const returned = connect();
  const resumed = bilibiliPublishingPort(returned), original = await tabFor(returned, BILIBILI_EDITOR_URL);
  assert.equal(await resumed.documentKey(original), prepared.documentKey);
  const ready = await resumed.inspect(original);
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  assert.equal(ready.probe.kind, 'editor');
  assert.ok(expected(ready.probe), JSON.stringify(ready.probe));
  assert.equal(ready.probe.customCover, false);
  assert.equal((await returned.execute('click', { tabId: original, ref: ready.finalRef })).code, 'tool_not_allowed');
  assert.equal(await resumed.dispatch(original, ready.finalRef, expected), 'not_dispatched');
  assert.equal(await resumed.dispatch(original, ready.finalRef, expected, undefined, async () => {}), 'verified_dispatch');
  assert.equal(await resumed.dispatch(original, ready.finalRef, expected, undefined, async () => {}), 'not_dispatched');
  assert.deepEqual(await child.locator('#publish').evaluate(node => (node.ownerDocument.defaultView as unknown as {actions:string[]}).actions), ['publish:true']);
  await child.locator('#success').waitFor({ state:'visible' });
  const receipt = (await resumed.inspect(original)).probe;
  assert.equal(receipt.kind, 'acceptance');
  assert.equal(receipt.receiptSource, 'modal_link');
  assert.equal(receipt.articleId, articleId);
  assert.equal(receipt.articleUrl, publicUrl);
  assert.equal(receipt.fromOriginalDispatch, true);
  assert.equal(await resumed.documentKey(original), prepared.documentKey);
  const unrelatedConnection = connect();
  await assert.rejects(bilibiliPublishingPort(unrelatedConnection).inspect(await tabFor(unrelatedConnection, BILIBILI_EDITOR_URL)),
    { code:'publishing_receipt_unbound' });
  const listTab = (await returned.execute('tabs_create', { url: BILIBILI_LIST_URL, reuse: false })).data as { tabId: number };
  const list = (await resumed.inspect(listTab.tabId)).probe;
  assert.equal(list.kind, 'list');
  assert.equal(list.ready, true);
  assert.equal(list.contentFrameUrl, BILIBILI_LIST_FRAME_URL);
  assert.deepEqual(list.items, [{ articleId, authorId, title: frozen.title, status:'published', url: publicUrl }]);
  const publicTab = (await returned.execute('tabs_create', { url: publicUrl, reuse: false })).data as { tabId: number };
  const proof = (await resumed.inspect(publicTab.tabId)).probe;
  assert.equal(proof.kind, 'article');
  assert.equal(proof.authorId, authorId);
});

test('modern native create matches frozen paragraphs, specific response and the fresh original no-anchor dialog', native, async t => {
  const { child, port, tabId, editorInputs, posts } = await fixture(t, 'create');
  await port.prepareDraft(tabId, { authorId, draft: frozen });
  await editorInputs();
  await child.getByLabel('仅自己可见').check();
  assert.equal((await port.inspect(tabId)).finalRef, undefined);
  await child.getByLabel('所有人可见').check();
  await child.locator('#schedule').evaluate(node => node.setAttribute('aria-checked','true'));
  assert.equal((await port.inspect(tabId)).finalRef, undefined);
  await child.locator('#schedule').evaluate(node => node.setAttribute('aria-checked','false'));
  const ready = await port.inspect(tabId);
  assert.ok(ready.finalRef);
  assert.equal(posts(), 0);
  assert.equal(await port.dispatch(tabId, ready.finalRef, expected, undefined, async () => {}), 'verified_dispatch');
  await child.locator('.publish-success-dialog').waitFor({ state:'visible' });
  const receipt = (await port.inspect(tabId)).probe;
  assert.equal(receipt.kind, 'acceptance');
  assert.equal(receipt.receiptSource, 'native_create');
  assert.equal(receipt.articleId, articleId);
  assert.equal(receipt.articleUrl, undefined);
  assert.equal(posts(), 1);
});

test('a modern success dialogue cannot bind a response whose native request carried different article paragraphs', native, async t => {
  const { child, port, tabId, editorInputs, posts } = await fixture(t, 'other-body');
  await port.prepareDraft(tabId, { authorId, draft: frozen });
  await editorInputs();
  const ready = await port.inspect(tabId);
  assert.ok(ready.finalRef);
  assert.equal(await port.dispatch(tabId, ready.finalRef, expected, undefined, async () => {}), 'verified_dispatch');
  await child.locator('.publish-success-dialog').waitFor({ state:'visible' });
  await assert.rejects(port.inspect(tabId), { code:'publishing_receipt_unbound' });
  assert.equal(posts(), 1);
});

test('the native request binds the same verified CDN file beneath preview transforms and HTTP metadata', native, async t => {
  const { child, port, tabId, editorInputs, select, posts } = await fixture(t, 'create');
  await port.prepareDraft(tabId, { authorId, draft: { ...frozen, coverRef } });
  await editorInputs();
  await select(approvedThumbnail, true);
  const ready = await port.inspect(tabId, undefined, { coverRef });
  assert.ok(ready.finalRef);
  assert.equal(await port.dispatch(tabId, ready.finalRef, expected, undefined, async () => {}), 'verified_dispatch');
  await child.locator('#success').waitFor({ state:'visible' });
  const receipt = (await port.inspect(tabId)).probe;
  assert.equal(receipt.kind, 'acceptance');
  assert.equal(receipt.articleId, articleId);
  assert.equal(posts(), 1);
});

test('a no-CORS official CDN cover is verified from the selected IMG pixels without another fetch and yields one native receipt', native, async t => {
  const { child, port, tabId, editorInputs, select, requests, posts } = await fixture(t, 'create');
  await port.prepareDraft(tabId, { authorId, draft: { ...frozen, coverRef } });
  await editorInputs();
  await select(noCorsCdn);
  const tainted = await child.locator('#preview').evaluate((image: HTMLImageElement) => {
    if (image.hasAttribute('crossorigin')) return false;
    const context = new OffscreenCanvas(1, 1).getContext('2d')!;
    context.drawImage(image, 0, 0, 1, 1);
    try { context.getImageData(0, 0, 1, 1); return false; }
    catch (error) { return (error as Error).name === 'SecurityError'; }
  });
  assert.equal(tainted, true, 'the selected CDN image must be genuinely unreadable through canvas');
  assert.equal(requests.get(noCorsCdn), 1);

  const ready = await port.inspect(tabId, undefined, { coverRef });
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  assert.equal(ready.probe.kind, 'editor');
  assert.equal(ready.probe.coverRef, coverRef);
  assert.equal(requests.get(noCorsCdn), 1, 'pixel verification must read the mounted IMG without a second GET');
  assert.equal(posts(), 0);

  assert.equal(await port.dispatch(tabId, ready.finalRef, expected, undefined, async () => {}), 'verified_dispatch');
  await child.locator('.publish-success-dialog').waitFor({ state:'visible' });
  const receipt = (await port.inspect(tabId)).probe;
  assert.equal(receipt.kind, 'acceptance');
  assert.equal(receipt.receiptSource, 'native_create');
  assert.equal(receipt.articleId, articleId);
  assert.equal(posts(), 1);
  assert.equal(requests.get(noCorsCdn), 1, 'native submission and receipt inspection must not refetch the cover');
});

test('a different outgoing cover is blocked before the native POST reaches the platform', native, async t => {
  const { editor, child, port, tabId, editorInputs, select, posts } = await fixture(t, 'other-cover');
  await port.prepareDraft(tabId, { authorId, draft: { ...frozen, coverRef } });
  await editorInputs();
  await select(approvedCdn, true);
  const ready = await port.inspect(tabId, undefined, { coverRef });
  assert.ok(ready.finalRef);
  const [blocked, dispatched] = await Promise.all([
    editor.waitForEvent('requestfailed', { predicate: request => request.url() === createUrl && request.method() === 'POST', timeout: 3000 }),
    port.dispatch(tabId, ready.finalRef, expected, undefined, async () => {}),
  ]);
  assert.match(blocked.failure()?.errorText ?? '', /^net::ERR_BLOCKED_BY_CLIENT(?:\.Inspector)?$/);
  assert.equal(dispatched, 'verified_dispatch');
  assert.equal(posts(), 0);
  assert.equal(await child.locator('#success').isVisible(), false);
  const readback = await port.inspect(tabId, undefined, { coverRef });
  assert.equal(readback.probe.kind, 'editor');
  assert.equal(readback.finalRef, undefined);
  assert.equal(await port.dispatch(tabId, ready.finalRef, expected, undefined, async () => {}), 'not_dispatched');
});

for (const mode of ['anchor-only', 'other-anchor-id'] as const) {
  test(`a visible link with ${mode === 'anchor-only' ? 'no native create' : 'a mismatched response ID'} remains unbound`, native, async t => {
    const { child, port, tabId, editorInputs, posts } = await fixture(t, mode);
    await port.prepareDraft(tabId, { authorId, draft: frozen });
    await editorInputs();
    const ready = await port.inspect(tabId);
    assert.ok(ready.finalRef);
    assert.equal(await port.dispatch(tabId, ready.finalRef, expected, undefined, async () => {}), 'verified_dispatch');
    await child.locator('#success').waitFor({ state:'visible' });
    await assert.rejects(port.inspect(tabId), { code:'publishing_receipt_unbound' });
    assert.equal(posts(), mode === 'anchor-only' ? 0 : 1);
  });
}

test('selected official CDN cover is proved by its CORS-enabled pixels, with different images and unrelated hosts rejected', native, async t => {
  const { port, tabId, editorInputs, select, requests } = await fixture(t);
  await port.prepareDraft(tabId, { authorId, draft: { ...frozen, coverRef } });
  await editorInputs();
  await select(approvedCdn, true);
  assert.equal((await port.inspect(tabId)).finalRef, undefined);
  const ready = await port.inspect(tabId, undefined, { coverRef });
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  assert.equal(ready.probe.kind, 'editor');
  assert.equal(ready.probe.coverRef, coverRef);
  assert.equal(requests.get(approvedCdn), 1);
  await select(wrongCdn, true);
  assert.equal((await port.inspect(tabId, undefined, { coverRef })).finalRef, undefined);
  await select(unknownCdn, true);
  assert.equal((await port.inspect(tabId, undefined, { coverRef })).finalRef, undefined);
  assert.equal(requests.get(wrongCdn), 1);
  assert.equal(requests.get(unknownCdn), 1);
});

test('a CORS-enabled same-URL decoy cannot prove the tainted selected cover', native, async t => {
  const { child, port, tabId, editorInputs, select, requests } = await fixture(t);
  await port.prepareDraft(tabId, { authorId, draft: { ...frozen, coverRef } });
  await editorInputs();
  await select(approvedCdn);
  const sample = await child.locator('#preview').evaluate(async (selected: HTMLImageElement) => {
    const decoy = selected.ownerDocument.createElement('img');
    decoy.crossOrigin = 'anonymous';
    decoy.src = selected.currentSrc;
    selected.parentElement!.after(decoy);
    await decoy.decode();
    const pixel = (image: HTMLImageElement) => {
      const context = new OffscreenCanvas(640, 360).getContext('2d')!;
      context.drawImage(image, 0, 0);
      return Array.from(context.getImageData(100, 100, 1, 1).data);
    };
    let selectedTainted = false;
    try { pixel(selected); } catch (error) { selectedTainted = (error as Error).name === 'SecurityError'; }
    const result = { sameAddress: decoy.currentSrc === selected.currentSrc, selectedTainted, decoyPixel: pixel(decoy) };
    decoy.remove();
    return result;
  });
  assert.deepEqual(sample, { sameAddress: true, selectedTainted: true, decoyPixel: [0xa7,0x24,0x22,0xff] });
  assert.equal(requests.get(approvedCdn), 2);
  const checked = await port.inspect(tabId, undefined, { coverRef });
  assert.equal(checked.finalRef, undefined);
  assert.equal(checked.probe.kind, 'editor');
  assert.equal(checked.probe.coverRef, undefined);
  assert.equal(requests.get(approvedCdn), 2);
});

test('prior acceptance or native state drift around the permit cannot lead to a final action', native, async t => {
  const { child, port, tabId, editorInputs, select, approved } = await fixture(t);
  await port.prepareDraft(tabId, { authorId, draft: { ...frozen, coverRef } });
  await editorInputs();
  await select(approved);
  await child.locator('#success').evaluate((node, url) => {
    node.querySelector('a')!.href = url;
    node.removeAttribute('hidden');
  }, publicUrl);
  await assert.rejects(port.inspect(tabId, undefined, { coverRef }), { code:'publishing_receipt_unbound' });
  await child.locator('#success').evaluate(node => { node.setAttribute('hidden', ''); node.querySelector('a')!.removeAttribute('href'); });
  const ready = await port.inspect(tabId, undefined, { coverRef });
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  let guarded = false;
  assert.equal(await port.dispatch(tabId, ready.finalRef, expected, undefined, async () => {
    guarded = true;
    await child.locator('#publish').evaluate((button: HTMLButtonElement) => button.click());
    await child.getByRole('switch').click();
  }), 'not_dispatched');
  assert.equal(guarded, true);
  assert.deepEqual(await child.locator('#publish').evaluate(node => (node.ownerDocument.defaultView as unknown as {actions:string[]}).actions), []);
});

test('a previously disclosed hidden receipt ID cannot be adopted after the actual final click, even in a different modal', native, async t => {
  const { child, port, tabId, editorInputs } = await fixture(t);
  await port.prepareDraft(tabId, { authorId, draft: frozen });
  await editorInputs();
  await child.locator('#success').evaluate((active, url) => {
    const hidden = active.cloneNode(true) as HTMLElement;
    hidden.id = 'old-acceptance';
    hidden.querySelector('a')!.href = url;
    active.before(hidden);
  }, publicUrl);
  const ready = await port.inspect(tabId);
  assert.ok(ready.finalRef);
  assert.equal(await port.dispatch(tabId, ready.finalRef, expected, undefined, async () => {}), 'verified_dispatch');
  await child.locator('#success').waitFor({ state:'visible' });
  await assert.rejects(port.inspect(tabId), { code:'publishing_receipt_unbound' });
  assert.deepEqual(await child.locator('#publish').evaluate(node => (node.ownerDocument.defaultView as unknown as {actions:string[]}).actions), ['publish:true']);
});

test('replacing the same-origin editor iframe changes its persisted original identity', native, async t => {
  const { editor, port, tabId } = await fixture(t);
  const expected = await port.documentKey(tabId);
  await editor.locator('iframe').evaluate(node => new Promise<void>(resolve => {
    const copy = node.cloneNode(true);
    copy.addEventListener('load', () => resolve(), { once:true });
    node.replaceWith(copy);
  }));
  assert.notEqual(await port.documentKey(tabId), expected);
});
