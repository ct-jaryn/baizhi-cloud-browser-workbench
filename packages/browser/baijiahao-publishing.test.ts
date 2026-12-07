import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import { PageTools } from './connection.ts';
import { BAIJIAHAO_EDITOR_URL, BAIJIAHAO_LIST_URL, baijiahaoPublishingPort } from './index.ts';
import type { BaijiahaoEditorProbe } from './index.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const native = { skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 30_000 };
const authorId = '1786246345111554', oldId = '1786246345111888', newId = '1786246345111889';
const frameUrl = 'https://baijiahao.baidu.com/ueditor-fixture';
const coverRef = '803b8604-1ebb-41cf-8d61-2170c4d459ad';
const additionalCoverRefs = ['da6d6e2e-b272-430a-a0e1-c7d50eb8ab3e', 'bbeb6d42-b640-4b62-a34a-38b5fded8ca8'] as const;
const bodyImageRefs = ['191edebf-83ea-4424-b07f-f859d25d6bd2', 'bb60eca2-63a1-4913-bde4-cff3276cfa3d'] as const;
const title = '原稿标题';
const body = '核对原稿🧭。\n\n逐项检查。';
const draft = { title, body, bodyFormat: 'plain' as const, coverRef };
const author = `<header><a href="https://author.baidu.com/home?app_id=${authorId}">原作者</a></header>`;
const when = Date.parse('2026-11-18T22:33:15+08:00');
const otherCover = `data:image/svg+xml,${encodeURIComponent('<svg width="196" height="147" xmlns="http://www.w3.org/2000/svg"><rect width="196" height="147" fill="red"/></svg>')}`;

function frameHtml(requireKeys: boolean) {
  return `<body contenteditable="true" style="min-height:120px;white-space:pre-wrap">\n<script>
    window.inputs=[];window.keys=[];
    document.body.addEventListener('keydown',event=>{if(event.isTrusted)keys.push(event.key)});
    document.body.addEventListener('input',event=>{
      inputs.push(event.isTrusted);
      if (!${requireKeys} || keys.length) {
        const length=[...document.body.innerText.replace(/\\s/g,'')].length;
        parent.document.querySelector('#word').innerText='字数 '+length+' 已保存';
      }
    });
  </script></body>`;
}

function mainHtml(requireKeys: boolean, source: 'url'|'inline', forgedCover = false, lateDraft = false) {
  const iframe = source === 'url' ? '<iframe id="ueditor_fixture" src="/ueditor-fixture" style="width:640px;height:175px"></iframe>' :
    `<iframe id="ueditor_fixture" style="width:640px;height:175px" srcdoc="${frameHtml(requireKeys).replaceAll('&','&amp;').replaceAll('"','&quot;')}"></iframe>`;
  return `${author}<aside><textarea id="inputTextArea">不会触碰的助手</textarea><button id="decoy">发布</button></aside>
    <main><div class="FeEditorApp" id="title" contenteditable="true" style="border:1px solid black;min-height:28px"></div>
    ${iframe}<p role="status" id="word">字数 0 ${lateDraft ? '已保存' : '草稿恢复完成'}</p><section class="cover">
    <label><input type="radio" name="cover" checked>单图</label><label><input type="radio" name="cover">三图</label>
    <button id="choose">选择封面</button><div class="cover-preview"></div></section>
    <button id="send">发布</button><button id="schedule">定时发布</button><button id="save">存草稿</button></main>
    <div role="dialog" id="chooser" hidden><label>本地上传<input id="upload" type="file" accept="image/png" hidden></label>
    <p>封面预览(4:3)</p><button id="cancel">取消</button><button id="confirm" disabled>确定</button></div>
    <script>
      window.actions=[];
      const picker=document.querySelector('#chooser');
      document.querySelector('#choose').onclick=e=>{if(e.isTrusted){actions.push('choose');picker.hidden=false;}};
      document.querySelector('#upload').onchange=e=>{if(e.target.files.length===1){actions.push('upload');const b=document.querySelector('#confirm');b.disabled=false;b.innerText='确定 (1)';}};
      document.querySelector('#confirm').onclick=e=>{
        if(!e.isTrusted)return; actions.push('cover');
        const file=document.querySelector('#upload').files[0];
        const image=new Image();image.width=200;image.height=150;
        image.src=${forgedCover} ? ${JSON.stringify(otherCover)} : URL.createObjectURL(file);
        document.querySelector('.cover-preview').append(image);picker.hidden=true;
      };
      for(const id of ['send','schedule','save','decoy'])document.querySelector('#'+id).onclick=e=>{if(e.isTrusted)actions.push(id);};
      if(${lateDraft})setTimeout(()=>{
        document.querySelector('#title').innerText='恢复中的旧稿';
        document.querySelector('iframe').contentDocument.body.innerText='原工作区已有内容';
        document.querySelector('#word').innerText='字数 8 草稿恢复完成';
      },1800);
    </script>`;
}

async function fixture(t: TestContext, options: { requireKeys?: boolean; inline?: boolean; forgedCover?: boolean; lateDraft?: boolean } = {}) {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const editor = await context.newPage();
  const cover = await editor.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 240; canvas.height = 180;
    const paint = canvas.getContext('2d')!;
    paint.fillStyle = '#caf7dd'; paint.fillRect(0, 0, 240, 180);
    paint.fillStyle = '#223ca6'; paint.fillRect(50, 35, 110, 100);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const authorized = { name: 'authorized.png', mimeType: 'image/png', buffer: Buffer.from(cover, 'base64') };
  let newRow = false;
  await context.route('**/*', route => {
    const address = route.request().url();
    let html;
    if (address === BAIJIAHAO_EDITOR_URL) html = mainHtml(Boolean(options.requireKeys), options.inline?'inline':'url', options.forgedCover, options.lateDraft);
    else if (address === frameUrl) html = frameHtml(Boolean(options.requireKeys));
    else if (address === BAIJIAHAO_LIST_URL) html = `${author}<main><h1>内容管理</h1>
      <article data-article-id="${oldId}"><h2>${title}</h2><span>草稿</span><time datetime="2026-11-18T22:33">22:33</time></article>
      ${newRow ? `<article data-article-id="${newId}"><h2><a href="https://baijiahao.baidu.com/s?id=${newId}">${title}</a></h2>
        <span class="status">审核中</span><time datetime="2026-11-18T22:33:15+08:00">22:33:15</time></article>` : ''}</main>`;
    if (!html) return route.abort();
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8">' + html });
  });
  await editor.goto(BAIJIAHAO_EDITOR_URL);
  const loaded: string[] = [];
  const loader = async (id: string) => { loaded.push(id); assert.equal(id, coverRef); return authorized; };
  const tools = new PageTools(browser, context, () => {}, 3000, loader);
  t.after(() => tools.close());
  const port = baijiahaoPublishingPort(tools);
  const tabId = ((await tools.execute('tabs_list', {})).data as {tabId:number;url:string}[]).find(tab => tab.url === BAIJIAHAO_EDITOR_URL)!.tabId;
  return { browser, context, editor, tools, port, tabId, loaded, loader, show() { newRow = true; } };
}

function mediaEditorHtml() {
  return `${author}<aside><textarea id="inputTextArea">不会触碰的助手</textarea><button id="decoy">发布</button></aside>
    <main><div class="FeEditorApp" id="title" contenteditable="true" style="border:1px solid black;min-height:28px"></div>
    <iframe id="ueditor_fixture" src="/ueditor-fixture" style="width:640px;height:175px"></iframe>
    <p role="status" id="word">字数 0 草稿恢复完成</p>
    <section class="article-cover-group" id="cover-group">
      <label><input id="mode-single" type="radio" name="cover" checked>单图</label>
      <label><input id="mode-triple" type="radio" name="cover">三图</label>
      <div class="article-cover-item" data-cover-slot="cover-1" hidden><img id="cover-1" width="240" height="180" hidden></div>
      <div class="article-cover-item" data-cover-slot="cover-2" hidden><img id="cover-2" width="240" height="180" hidden></div>
      <div class="article-cover-item" data-cover-slot="cover-3" hidden><img id="cover-3" width="240" height="180" hidden></div>
    </section>
    <button id="send">发布</button><button id="schedule">定时发布</button><button id="save">存草稿</button></main>
    <style>.article-cover-item img{display:block;width:240px;height:180px;object-fit:contain;object-position:50% 50%}</style>
    <script>
      window.actions=[];
      document.querySelector('#title').addEventListener('input',()=>{if(!actions.includes('title'))actions.push('title')});
      for(const id of ['send','schedule','save','decoy'])document.querySelector('#'+id).onclick=e=>{if(e.isTrusted)actions.push(id);};
    </script>`;
}

function mediaFrameHtml() {
  return `<body contenteditable="true" style="min-height:120px;white-space:pre-wrap"><script>
    document.body.addEventListener('input',()=>{
      if(!parent.actions.includes('body'))parent.actions.push('body');
      const length=[...document.body.innerText.replace(/\\s/g,'')].length;
      parent.document.querySelector('#word').innerText='字数 '+length+' 已保存';
    });
  </script></body>`;
}

async function mediaFixture(t: TestContext) {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const editor = await context.newPage();
  const createImage = (color: string, mark: string) => editor.evaluate(({ color, mark }) => {
    const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 240;
    const paint = canvas.getContext('2d')!;
    paint.fillStyle = '#eaf0f7'; paint.fillRect(0, 0, 320, 240);
    paint.fillStyle = color; paint.fillRect(28, 32, 196, 164);
    paint.fillStyle = '#17202d'; paint.font = 'bold 34px sans-serif'; paint.fillText(mark, 236, 212);
    return canvas.toDataURL('image/png');
  }, { color, mark });
  const mediaSources = new Map<string, string>([
    [coverRef, await createImage('#174f9d', 'C1')],
    [additionalCoverRefs[0], await createImage('#b22d38', 'C2')],
    [additionalCoverRefs[1], await createImage('#168455', 'C3')],
    [bodyImageRefs[0], await createImage('#813aa0', 'B1')],
    [bodyImageRefs[1], await createImage('#ba6e12', 'B2')],
  ]);
  const wrongImage = await createImage('#292929', 'WRONG');
  const mediaBuffers = new Map([...mediaSources].map(([id, source]) => [id, Buffer.from(source.split(',')[1], 'base64')]));
  const imageBuffer = mediaBuffers.get(coverRef)!;
  const loadingUrl = 'https://baijiahao.baidu.com/fixture-loading-image.png';
  let releasePending: (() => Promise<void>) | undefined;
  let newRow = false;
  await context.route('**/*', async route => {
    const address = route.request().url();
    if (address === loadingUrl) {
      await new Promise<void>(resolve => {
        releasePending = async () => {
          await route.fulfill({ contentType: 'image/png', body: imageBuffer });
          resolve();
        };
      });
      return;
    }
    let html: string | undefined;
    if (address === BAIJIAHAO_EDITOR_URL) html = mediaEditorHtml();
    else if (address === frameUrl) html = mediaFrameHtml();
    else if (address === BAIJIAHAO_LIST_URL) html = `${author}<main><h1>内容管理</h1>
      <article data-article-id="${oldId}"><h2>${title}</h2><span>草稿</span><time datetime="2026-11-18T22:33">22:33</time></article>
      ${newRow ? `<article data-article-id="${newId}"><h2><a href="https://baijiahao.baidu.com/s?id=${newId}">${title}</a></h2>
        <span class="status">审核中</span><time datetime="2026-11-18T22:33:15+08:00">22:33:15</time></article>` : ''}</main>`;
    if (html) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8">' + html });
    return route.abort();
  });
  await editor.goto(BAIJIAHAO_EDITOR_URL);
  const loaded: string[] = [];
  const loader = async (id: string) => {
    loaded.push(id);
    const buffer = mediaBuffers.get(id);
    assert.ok(buffer, `unexpected media ref ${id}`);
    return { name: `${id}.png`, mimeType: 'image/png', buffer };
  };
  const tools = new PageTools(browser, context, () => {}, 3000, loader);
  t.after(() => tools.close());
  const port = baijiahaoPublishingPort(tools);
  const tabId = ((await tools.execute('tabs_list', {})).data as { tabId: number; url: string }[])
    .find(tab => tab.url === BAIJIAHAO_EDITOR_URL)!.tabId;
  const selection = { coverRef, baijiahaoAdditionalCoverRefs: additionalCoverRefs, imageRefs: bodyImageRefs };
  const defaultCovers = [coverRef, ...additionalCoverRefs].map(ref => mediaSources.get(ref)!);
  const defaultInline = bodyImageRefs.map(ref => mediaSources.get(ref)!);
  async function prepare() {
    return port.prepareDraft(tabId, { authorId, draft: { ...draft, imageRefs: bodyImageRefs }, beforeMutation: async () => {} });
  }
  async function humanSelectMedia(input: { covers?: readonly string[]; inline?: readonly string[]; loadingSlot?: number } = {}) {
    await editor.locator('#mode-triple').check();
    await editor.evaluate(async ({ covers, inline, loadingSlot, loadingUrl }) => {
      const slots = Array.from(document.querySelectorAll<HTMLElement>('.article-cover-item'));
      for (const [index, slot] of slots.entries()) {
        const image = slot.querySelector('img')!;
        const source = covers[index];
        if (index === loadingSlot) {
          slot.hidden = false; image.hidden = false; image.src = loadingUrl;
        } else if (source) {
          slot.hidden = false; image.hidden = false; image.src = source;
          await image.decode();
        } else {
          slot.hidden = true; image.hidden = true; image.removeAttribute('src');
        }
      }
      const frame = document.querySelector<HTMLIFrameElement>('#ueditor_fixture')!;
      const doc = frame.contentDocument!;
      const paragraphs = [doc.createElement('p'), doc.createElement('p'), doc.createElement('p')];
      paragraphs[0].append(doc.createTextNode('核对原稿🧭。'));
      paragraphs[1].append(doc.createElement('br'));
      paragraphs[2].append(doc.createTextNode('逐项检查。'));
      for (const [index, source] of (inline ?? []).entries()) {
        const image = doc.createElement('img');
        image.width = 240; image.height = 180; image.style.objectFit = 'contain'; image.style.objectPosition = '50% 50%';
        image.src = source;
        paragraphs[index === 0 ? 0 : 2].append(image);
        await image.decode();
      }
      doc.body.replaceChildren(...paragraphs);
      doc.body.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
    }, { covers: input.covers ?? defaultCovers, inline: input.inline ?? defaultInline,
      loadingSlot: input.loadingSlot, loadingUrl });
    if (input.loadingSlot !== undefined) {
      const image = await editor.locator(`#cover-${input.loadingSlot + 1}`).evaluate((node: HTMLImageElement) => ({
        src: node.src, complete: node.complete, naturalWidth: node.naturalWidth,
      }));
      assert.equal(image.src, loadingUrl);
      assert.equal(image.complete, false);
      assert.equal(image.naturalWidth, 0);
    }
  }
  async function inspect() {
    return port.inspect(tabId, undefined, selection);
  }
  return { browser, context, editor, tools, port, tabId, loaded, selection, mediaSources, wrongImage, loadingUrl,
    humanSelectMedia, prepare, inspect, releaseLoading: async () => { await releasePending?.(); releasePending = undefined; },
    show() { newRow = true; } };
}

function verifiesMedia(probe: BaijiahaoEditorProbe, expectedAuthor = authorId) {
  return probe.authorId === expectedAuthor && probe.title === title && probe.body === body && probe.bodyRegistered &&
    probe.coverRef === coverRef && JSON.stringify(probe.baijiahaoAdditionalCoverRefs) === JSON.stringify(additionalCoverRefs) &&
    JSON.stringify(probe.bodyImageRefs) === JSON.stringify(bodyImageRefs);
}

test('Baijiahao protected publication requires a native browser connection', () => {
  assert.throws(() => baijiahaoPublishingPort({ closed: false, execute: async () => ({ ok: true, text: '' }), close: async () => {} }),
    { code: 'publishing_driver_unavailable' });
});

test('isolated Chrome retypes a still-unregistered original UEditor with genuine keys, attaches authorized cover and dispatches once after handoff', native, async t => {
  const { browser, context, editor, tools, port, tabId, loader, show } = await fixture(t, { requireKeys: true });
  const scope = editor.frameLocator('#ueditor_fixture');
  let allowed = 0;
  const input = { authorId, draft, beforeMutation: async () => { allowed++; } };
  await assert.rejects(port.prepareDraft(tabId, { ...input, beforeMutation: async () => { throw new Error('lease denied'); } }), /lease denied/);
  assert.deepEqual(await editor.evaluate('window.actions'), []);
  const prepared = await port.prepareDraft(tabId, input);
  assert.equal(prepared.title, title);
  assert.equal(prepared.body, body);
  assert.equal(prepared.bodyRegistered, true);
  assert.equal(prepared.contentFrameUrl, frameUrl);
  assert.equal(prepared.coverRef, coverRef);
  assert.match(prepared.documentKey!, /^baijiahao_[a-f0-9]{64}$/);
  assert.ok(allowed >= 6);
  assert.equal(await editor.locator('textarea#inputTextArea').inputValue(), '不会触碰的助手');
  assert.deepEqual(await scope.locator('body').evaluate(() => (window as unknown as {keys:string[]}).keys),
    Array.from(body, character => character === '\n' ? 'Enter' : character));
  assert.deepEqual(await editor.evaluate('window.actions'), ['choose', 'upload', 'cover']);

  const originalTarget = await tools.nativeTargetId(tabId);
  const reconnected = new PageTools(browser, context, () => {}, 3000, loader);
  const afterHandoff = baijiahaoPublishingPort(reconnected);
  const adopted = ((await reconnected.execute('tabs_list', {})).data as {tabId:number;url:string}[]).find(tab => tab.url === BAIJIAHAO_EDITOR_URL)!.tabId;
  assert.equal(await reconnected.nativeTargetId(adopted), originalTarget);
  assert.equal(await afterHandoff.documentKey(adopted), prepared.documentKey);
  assert.equal((await afterHandoff.inspect(adopted)).finalRef, undefined);
  const inspect = () => afterHandoff.inspect(adopted, undefined, { coverRef });
  const originalImage = await editor.locator('.cover-preview img').getAttribute('src');
  await editor.locator('.cover-preview img').evaluate((image, address) => image.setAttribute('src', address), otherCover);
  assert.equal((await inspect()).finalRef, undefined);
  await editor.locator('.cover-preview img').evaluate((image, address) => image.setAttribute('src', address!), originalImage);
  await editor.locator('.cover-preview img').evaluate(async (image: HTMLImageElement) => { await image.decode(); });
  const ready = await inspect();
  assert.ok(ready.finalRef);
  const verifies = (probe: BaijiahaoEditorProbe) => probe.authorId === authorId && probe.title === title && probe.body === body &&
    probe.coverRef === coverRef && probe.contentFrameUrl === frameUrl && probe.bodyRegistered;
  assert.equal((await reconnected.execute('click', { tabId: adopted, ref: ready.finalRef })).code, 'tool_not_allowed');
  assert.equal(await afterHandoff.dispatch(adopted, ready.finalRef, verifies, undefined, async () => { throw new Error('permit rejected'); }), 'not_dispatched');
  const final = await inspect();
  assert.ok(final.finalRef);
  await editor.locator('#send').evaluate((button, id) => button.addEventListener('click', () => {
    history.replaceState(null, '', `/builder/rc/clue?from=news&article_id=${id}`);
    const result=document.createElement('p');result.role='status';result.textContent='文章发布成功';document.body.append(result);
  }), newId);
  assert.equal(await afterHandoff.dispatch(adopted, final.finalRef, verifies, undefined, async () => {}), 'verified_dispatch');
  assert.equal(await afterHandoff.dispatch(adopted, final.finalRef, verifies), 'not_dispatched');
  assert.deepEqual(await editor.evaluate('window.actions'), ['choose', 'upload', 'cover', 'send']);
  const accepted = (await afterHandoff.inspect(adopted)).probe;
  assert.equal(accepted.kind, 'dispatch_receipt');
  assert.equal(accepted.articleId, newId);
  await assert.rejects(port.inspect(tabId), { code: 'identity_wrong_site' });

  const result = await reconnected.execute('tabs_create', { url: BAIJIAHAO_LIST_URL, reuse: false });
  const listTab = (result.data as {tabId:number}).tabId;
  const baseline = (await afterHandoff.inspect(listTab)).probe;
  assert.equal(baseline.kind, 'list'); assert.equal(baseline.ready, true);
  assert.deepEqual(baseline.items, [{ articleId:oldId, authorId, title, status:'draft' }]);
  show();
  await reconnected.execute('navigate', { tabId: listTab, url: BAIJIAHAO_LIST_URL });
  const receipt = (await afterHandoff.inspect(listTab)).probe;
  assert.equal(receipt.kind, 'list');
  assert.deepEqual(receipt.items[1], { articleId:newId, authorId, title, status:'submitted', url:`https://baijiahao.baidu.com/s?id=${newId}`, publishedAt:when });
});

test('isolated Chrome allows exact inherited UEditor but rejects a different selected cover image', native, async t => {
  const { editor, port, tabId } = await fixture(t, { inline: true, forgedCover: true });
  await assert.rejects(port.prepareDraft(tabId, { authorId, draft, beforeMutation: async () => {} }), { code: 'publication_editor_media_unverified' });
  const inspected = await port.inspect(tabId, undefined, { coverRef });
  assert.equal(inspected.probe.kind, 'editor');
  assert.equal(inspected.probe.contentFrameUrl, 'about:srcdoc');
  assert.equal(inspected.probe.contentFrameVerified, true);
  assert.equal(inspected.probe.coverRef, undefined);
  assert.equal(inspected.finalRef, undefined);
  assert.deepEqual(await editor.evaluate('window.actions'), ['choose', 'upload', 'cover']);
});

test('isolated Chrome leaves an asynchronously restored old draft untouched despite early saved status', native, async t => {
  const { editor, port, tabId } = await fixture(t, { lateDraft: true });
  let authorized = 0;
  await assert.rejects(port.prepareDraft(tabId, { authorId, draft, beforeMutation: async () => { authorized++; } }),
    { code: 'publication_editor_not_ready' });
  assert.equal(authorized, 0);
  assert.equal(await editor.locator('#title').innerText(), '恢复中的旧稿');
  assert.equal(await editor.frameLocator('#ueditor_fixture').locator('body').innerText(), '原工作区已有内容');
  assert.deepEqual(await editor.evaluate('window.actions'), []);
});

test('isolated Chrome binds the UEditor loader even when its replacement keeps the same URL', native, async t => {
  const { editor, port, tabId } = await fixture(t);
  const before = await port.documentKey(tabId);
  await editor.locator('#ueditor_fixture').evaluate(frame => new Promise<void>(resolve => {
    const replacement = frame.cloneNode(true) as HTMLIFrameElement;
    replacement.addEventListener('load', () => resolve(), { once: true });
    frame.replaceWith(replacement);
  }));
  assert.notEqual(await port.documentKey(tabId), before);
});

test('isolated Chrome leaves new images for human selection, proves three cover slots and ordered UEditor images, then accepts the original receipt and list row', native, async t => {
  const f = await mediaFixture(t);
  const prepared = await f.prepare() as BaijiahaoEditorProbe & { requiresManualMedia?: boolean };
  assert.equal(prepared.requiresManualMedia, true);
  assert.equal(prepared.title, title);
  assert.equal(prepared.body, body);
  assert.equal(prepared.bodyRegistered, true);
  assert.deepEqual(await f.editor.evaluate('window.actions'), ['title', 'body']);
  assert.deepEqual(f.loaded, [coverRef, ...bodyImageRefs]);
  assert.equal(await f.editor.locator('.article-cover-item img[src]').count(), 0);
  assert.equal(await f.editor.frameLocator('#ueditor_fixture').locator('img').count(), 0);

  const listCreated = await f.tools.execute('tabs_create', { url: BAIJIAHAO_LIST_URL, reuse: false });
  const listTab = (listCreated.data as { tabId: number }).tabId;
  const baseline = (await f.port.inspect(listTab)).probe;
  assert.equal(baseline.kind, 'list');
  assert.equal(baseline.ready, true);
  assert.deepEqual(baseline.items, [{ articleId: oldId, authorId, title, status: 'draft' }]);

  await f.humanSelectMedia({ covers: [f.mediaSources.get(coverRef)!, f.wrongImage, f.mediaSources.get(additionalCoverRefs[1])!] });
  assert.equal((await f.inspect()).finalRef, undefined, 'unapproved pixels in a visible cover slot are rejected');
  await f.humanSelectMedia({ covers: [f.mediaSources.get(additionalCoverRefs[0])!, f.mediaSources.get(coverRef)!, f.mediaSources.get(additionalCoverRefs[1])!] });
  assert.equal((await f.inspect()).finalRef, undefined, 'cover slot order is bound to the selected refs');
  await f.humanSelectMedia({ inline: bodyImageRefs.slice().reverse().map(ref => f.mediaSources.get(ref)!) });
  assert.equal((await f.inspect()).finalRef, undefined, 'body images in different paragraphs must preserve the authorized order');
  await f.humanSelectMedia({ inline: [f.mediaSources.get(bodyImageRefs[0])!] });
  assert.equal((await f.inspect()).finalRef, undefined, 'missing body image is rejected');
  await f.humanSelectMedia({ covers: [f.mediaSources.get(coverRef)!, f.mediaSources.get(additionalCoverRefs[0])!] });
  assert.equal((await f.inspect()).finalRef, undefined, 'a missing third cover slot is rejected');
  await f.humanSelectMedia({ loadingSlot: 2 });
  assert.equal((await f.inspect()).finalRef, undefined, 'an image that has not finished loading is rejected');
  await f.releaseLoading();
  await f.humanSelectMedia();

  const ready = await f.inspect();
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  assert.equal(ready.probe.kind, 'editor');
  assert.equal(ready.probe.coverRef, coverRef);
  assert.deepEqual(ready.probe.baijiahaoAdditionalCoverRefs, additionalCoverRefs);
  assert.deepEqual(ready.probe.bodyImageRefs, bodyImageRefs);
  assert.equal(ready.probe.body, body);
  assert.deepEqual(await f.editor.frameLocator('#ueditor_fixture').locator('p').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).innerText)),
    ['核对原稿🧭。', '\n', '逐项检查。']);

  await f.editor.locator('#send').evaluate((button, id) => button.addEventListener('click', () => {
    history.replaceState(null, '', `/builder/rc/clue?from=news&article_id=${id}`);
    const result = document.createElement('p'); result.role = 'status'; result.textContent = '文章发布成功'; document.body.append(result);
  }), newId);
  assert.equal(await f.port.dispatch(f.tabId, ready.finalRef, probe => verifiesMedia(probe), undefined, async () => {}), 'verified_dispatch');
  assert.equal(await f.port.dispatch(f.tabId, ready.finalRef, probe => verifiesMedia(probe)), 'not_dispatched');
  const clue = (await f.port.inspect(f.tabId)).probe;
  assert.equal(clue.kind, 'dispatch_receipt');
  assert.equal(clue.articleId, newId);
  f.show();
  await f.tools.execute('navigate', { tabId: listTab, url: BAIJIAHAO_LIST_URL });
  const receipt = (await f.port.inspect(listTab)).probe;
  assert.equal(receipt.kind, 'list');
  assert.equal(receipt.ready, true);
  assert.deepEqual(receipt.items[1], { articleId: newId, authorId, title, status: 'submitted',
    url: `https://baijiahao.baidu.com/s?id=${newId}`, publishedAt: when });
});

test('isolated Chrome does not dispatch once media changes after beforeClick', native, async t => {
  const f = await mediaFixture(t);
  const prepared = await f.prepare() as BaijiahaoEditorProbe & { requiresManualMedia?: boolean };
  assert.equal(prepared.requiresManualMedia, true);
  await f.humanSelectMedia();
  const ready = await f.inspect();
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  assert.equal(await f.port.dispatch(f.tabId, ready.finalRef, probe => verifiesMedia(probe), undefined, async () => {
    await f.editor.locator('#cover-2').evaluate(async (image: HTMLImageElement, source) => {
      image.src = source;
      await image.decode();
    }, f.wrongImage);
  }), 'not_dispatched');
  assert.equal(await f.port.dispatch(f.tabId, ready.finalRef, probe => verifiesMedia(probe)), 'not_dispatched');
  assert.equal((await f.inspect()).finalRef, undefined, 'the failed guarded submission cannot be re-armed');
  assert.equal(await f.editor.evaluate('window.actions.filter(action => action === "send").length'), 0);
});
