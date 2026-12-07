import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import { PageTools } from './connection.ts';
import { BILIBILI_EDITOR_FRAME_URL, BILIBILI_EDITOR_URL, bilibiliPublishingPort } from './index.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const native = { skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 30_000 };
const authorId = '346746046';
const articleId = '92345678901234567';
const createUrl = 'https://api.bilibili.com/x/dynamic/feed/create/opus?gaia_source=main_web';
const firstRef = 'fixture_bili_image_first';
const secondRef = 'fixture_bili_image_second';
const refs = [firstRef, secondRef] as const;
const title = '隔离夹具的B站正文配图';
const body = '图片前第一段。\n图片后第二段，保留 #图文# 标签。';
const sourceFor = (hash: string) => `https://i0.hdslb.com/bfs/new_dyn/${hash}.png`;
const firstSource = sourceFor('a0'.repeat(16));
const secondSource = sourceFor('b1'.repeat(16));
const thirdSource = sourceFor('c2'.repeat(16));
const firstName = 'first-approved.png';
const secondName = 'second-approved.png';
const thirdName = 'third-unselected.png';
const evilSource = 'https://outside.invalid/not-authorized.png';

type EditorProbe = {
  kind: string;
  authorId: string;
  title: string;
  body: string;
  blocking: boolean;
  contentFrameVerified?: true;
  bodyRegistered?: boolean;
  settingsOpen?: boolean;
  publicNow?: true;
  bodyImageRefs?: readonly string[];
  receiptSource?: string;
  articleId?: string;
  fromOriginalDispatch?: true;
  [key: string]: unknown;
};
type MediaPort = {
  prepareDraft(tabId: number, input: { authorId: string; draft: { title: string; body: string; bodyFormat: 'plain'; imageRefs: readonly string[] } },
    signal?: AbortSignal): Promise<EditorProbe>;
  inspect(tabId: number, signal?: AbortSignal, options?: { coverRef?: string; imageRefs?: readonly string[] }):
    Promise<{ probe: EditorProbe; finalRef?: string }>;
  dispatch(tabId: number, ref: string, verify: (probe: EditorProbe) => boolean, signal?: AbortSignal,
    beforeClick?: () => Promise<void>): Promise<'verified_dispatch' | 'not_dispatched' | 'unknown'>;
};

type Asset = { name: string; source: string; bytes: Buffer; mimeType: string };

function frameHtml() {
  const inlineAssets = JSON.stringify({
    [firstName]: { source: firstSource },
    [secondName]: { source: secondSource },
    [thirdName]: { source: thirdSource },
  });
  return `<!doctype html><meta charset="utf-8"><style>
    body{font:16px sans-serif} .ProseMirror{min-height:120px;border:1px solid #777;padding:8px}
    .eva3-enhanced-image-wrapper{display:block;margin:12px 0}
    .eva3-image-element{margin:0}.eva3-image-box{width:320px;height:180px}
    .eva3-image-content{display:block;width:320px;height:180px;object-fit:contain}
  </style><main><textarea class="title-input__inner" placeholder="请输入标题"></textarea>
    <div class="tiptap ProseMirror" contenteditable="true"><p></p></div><span class="word-count">0/100000</span>
    <eva3-toolbar-image id="insert-inline-image" tabindex="0" role="button" aria-label="插入图片">插入图片</eva3-toolbar-image>
    <input id="inline-files" type="file" accept=".jpg,.jpeg,.png" hidden>
    <div><button id="settings" type="button">发布设置</button><button class="vui_button--blue" id="publish" type="button">发布</button>
      <button id="save" type="button">保存为草稿</button></div>
    <section class="publish-settings" aria-label="发布设置" hidden>
      <div class="form-item"><span class="form-item-label">可见范围</span>
        <label><input type="radio" name="visibility" value="2" checked>所有人可见</label>
        <label><input type="radio" name="visibility" value="1">仅自己可见</label></div>
      <div class="form-item"><span class="form-item-label">定时发布</span><button role="switch" aria-checked="false" type="button"></button></div>
      <div class="form-item"><span class="form-item-label">自定义封面</span>
        <button id="cover-switch" role="switch" aria-checked="false" type="button"></button>
        <div class="selected-cover"></div></div>
    </section>
    <div role="dialog" class="publish-success-dialog" hidden><div class="success-text">你的专栏已提交成功</div>
      <button class="success-check" type="button">点击查看</button></div>
    <script>
      const editor=document.querySelector('.ProseMirror');
      const wordCount=document.querySelector('.word-count');
      const toolbar=document.querySelector('#insert-inline-image');
      const upload=document.querySelector('#inline-files');
      const inlineAssets=${inlineAssets};
      let insertionBlock=null;
      let createMismatch=false;
      window.fixtureActions=[];
      window.setNativeImageMismatch=value=>{createMismatch=Boolean(value)};
      editor.addEventListener('input',()=>{
        if(!editor.querySelector('.eva3-enhanced-image-wrapper')){
          const lines=editor.innerText.replace(/\\r\\n/g,'\\n').split('\\n').filter(line=>line.length>0);
          editor.replaceChildren(...lines.map(line=>{const paragraph=document.createElement('p');paragraph.textContent=line;return paragraph;}));
        }
        wordCount.textContent=Array.from(editor.innerText.replace(/\\s/g,'')).length+'/100000';
      });
      toolbar.addEventListener('mousedown',event=>{
        const selection=window.getSelection();
        const candidate=selection?.anchorNode?.nodeType===Node.ELEMENT_NODE ? selection.anchorNode : selection?.anchorNode?.parentElement;
        insertionBlock=candidate?.closest('p,div') || Array.from(editor.children).find(node=>!node.classList.contains('eva3-enhanced-image-wrapper')) || editor;
        event.preventDefault();
      });
      toolbar.addEventListener('click',()=>upload.click());
      upload.addEventListener('change',()=>{
        const file=upload.files?.[0];
        const asset=file && inlineAssets[file.name];
        if(!file || !asset || !insertionBlock || insertionBlock===editor)return;
        const wrapper=document.createElement('div');wrapper.className='eva3-enhanced-image-wrapper';wrapper.dataset.fileName=file.name;
        const figure=document.createElement('figure');figure.className='eva3-image-element';figure.setAttribute('contenteditable','false');
        const box=document.createElement('div');box.className='eva3-image-box';
        const image=document.createElement('img');image.className='eva3-image-content';image.src=asset.source;
        image.dataset.authorizedSize=file.name==='first-approved.png'?'12.34':'7.5';image.dataset.authorizedName=file.name;
        box.append(image);figure.append(box);wrapper.append(figure);insertionBlock.after(wrapper);
        window.fixtureActions.push('inline:'+file.name);
      });
      document.querySelector('#settings').addEventListener('click',()=>document.querySelector('section').hidden=false);
      for(const key of ['publish','save'])document.querySelector('#'+key).addEventListener('click',async event=>{
        window.fixtureActions.push(key+':'+event.isTrusted);
        if(key!=='publish' || !event.isTrusted)return;
        const paragraphs=Array.from(editor.children).map(node=>{
          if(node.classList.contains('eva3-enhanced-image-wrapper')){
            const image=node.querySelector('img.eva3-image-content');
            const url=new URL(image.currentSrc);
            const normalized='http://i0.hdslb.com'+url.pathname;
            return {para_type:2,pic:{pics:[{url:normalized,width:image.naturalWidth,height:image.naturalHeight,
              size:Number(image.dataset.authorizedSize)}],style:0}};
          }
          const text=String(node.innerText||'');
          return {para_type:1,text:{nodes:text ? [{node_type:1,word:{words:text}}] : []}};
        });
        if(createMismatch){
          const photo=paragraphs.find(item=>item.para_type===2);
          const photos=paragraphs.filter(item=>item.para_type===2);
          if(photos.length===2){
            const first=photos[0].pic.pics[0].url;
            photos[0].pic.pics[0].url=photos[1].pic.pics[0].url;
            photos[1].pic.pics[0].url=first;
          }
        }
        const payload={raw_content:'',opus_req:{scene:12,meta:{app_meta:{from:'create.creative.h5',mobi_app:'web'}},option:{private_pub:2},
          opus:{opus_source:2,title:document.querySelector('textarea').value,content:{paragraphs},pub_info:{},article:{category_id:15,list_id:0}}}};
        const response=await fetch(${JSON.stringify(createUrl)},{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
        if((await response.json()).code===0)document.querySelector('.publish-success-dialog').hidden=false;
      });
    </script></main>`;
}

async function fixture(t: TestContext) {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  const makePng = async (color: string) => page.evaluate(fill => {
    const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;
    const context=canvas.getContext('2d')!;context.fillStyle='#0a7bc2';context.fillRect(0,0,640,360);
    context.fillStyle=fill;context.fillRect(76,48,220,250);return canvas.toDataURL('image/png');
  }, color);
  const firstBytes = Buffer.from((await makePng('#a72422')).split(',')[1], 'base64');
  const secondBytes = Buffer.from((await makePng('#66ad26')).split(',')[1], 'base64');
  const thirdBytes = Buffer.from((await makePng('#b060dc')).split(',')[1], 'base64');
  const assets: Record<string, Asset> = {
    [firstRef]: { name: firstName, source: firstSource, bytes: firstBytes, mimeType: 'image/png' },
    [secondRef]: { name: secondName, source: secondSource, bytes: secondBytes, mimeType: 'image/png' },
    fixture_bili_image_third: { name: thirdName, source: thirdSource, bytes: thirdBytes, mimeType: 'image/png' },
  };
  const visited = new Set<string>();
  const nativePosts: Record<string, unknown>[] = [];
  const createRequests: string[] = [];
  const cdnRequests: { url: string; origin?: string; cookie?: string; referer?: string }[] = [];
  let releaseSecond: (() => void) | undefined;
  let heldSecondRequest: (() => void) | undefined;
  let holdSecond = false;
  let wrongNextFirstImage = false, wrongFirstImageServed = false;
  const secondRequestSeen = new Promise<void>(resolve => { heldSecondRequest = resolve; });
  page.on('request', request => {
    try {
      const url=new URL(request.url());
      if(url.origin==='https://api.bilibili.com' && url.pathname==='/x/dynamic/feed/create/opus') createRequests.push(url.href);
    } catch { /* Ignore non-HTTP browser URLs. */ }
  });
  await context.route('**/*', async route => {
    const request = route.request(), address = request.url();
    visited.add(address);
    if (address === BILIBILI_EDITOR_URL) {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<header><a href="https://space.bilibili.com/${authorId}">原作者</a></header>
        <main><iframe src="${BILIBILI_EDITOR_FRAME_URL}" style="width:900px;height:680px"></iframe></main>` });
    }
    if (address === BILIBILI_EDITOR_FRAME_URL) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: frameHtml() });
    const sourceAsset = Object.values(assets).find(asset => asset.source === address);
    if (sourceAsset) {
      const headers = request.headers();
      cdnRequests.push({ url: address, origin: headers.origin, cookie: headers.cookie, referer: headers.referer });
      let bytes=sourceAsset.bytes;
      if(address===firstSource && wrongNextFirstImage && !headers.origin){
        wrongNextFirstImage=false;wrongFirstImageServed=true;bytes=thirdBytes;
      }
      if (holdSecond && address === secondSource) {
        heldSecondRequest?.();
        await new Promise<void>(resolve => { releaseSecond = resolve; });
      }
      return route.fulfill({ contentType: sourceAsset.mimeType, headers: {
        'access-control-allow-origin': 'https://member.bilibili.com', 'cache-control': 'no-store', 'vary': 'Origin',
      }, body: bytes });
    }
    if (new URL(address).origin === 'https://outside.invalid') return route.abort();
    if (address === createUrl) {
      const headers = { 'access-control-allow-origin': 'https://member.bilibili.com',
        'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      const value = request.postDataJSON() as Record<string, unknown>;
      nativePosts.push(value);
      const json = JSON.stringify({ code: 0, data: { dyn_id_str: articleId } });
      return route.fulfill({ status: 200, headers: { ...headers, 'content-length': String(Buffer.byteLength(json)) },
        contentType: 'application/json', body: json });
    }
    return route.abort();
  });
  await page.goto(BILIBILI_EDITOR_URL);
  const child = page.frameLocator('iframe');
  const tools = new PageTools(browser, context, () => {}, 3_000, async ref => {
    const asset=assets[ref];
    assert.ok(asset, `Unexpected asset ref ${ref}`);
    return { name: asset.name, mimeType: asset.mimeType, buffer: asset.bytes };
  });
  t.after(() => tools.close());
  const tabs = (await tools.execute('tabs_list', {})).data as { tabId: number; url: string }[];
  const tabId = tabs.find(tab => tab.url === BILIBILI_EDITOR_URL)?.tabId;
  assert.ok(tabId);
  const port = bilibiliPublishingPort(tools) as unknown as MediaPort;
  const verify = (probe: EditorProbe) => probe.kind === 'editor' && probe.authorId === authorId && !probe.blocking &&
    probe.title === title && probe.body === body && probe.contentFrameVerified === true && probe.bodyRegistered === true &&
    probe.settingsOpen === true && probe.publicNow === true && probe.bodyImageRefs?.length === refs.length &&
    refs.every((ref, index) => probe.bodyImageRefs?.[index] === ref);
  const insert = async (name: string, paragraphText: string, waitForDecode = true) => {
    const paragraph = child.locator('.ProseMirror > p, .ProseMirror > div').filter({ hasText: paragraphText }).first();
    await paragraph.click();
    const chooserPromise = page.waitForEvent('filechooser');
    await child.locator('eva3-toolbar-image').click();
    const chooser = await chooserPromise;
    await chooser.setFiles({ name, mimeType: 'image/png', buffer: assets[Object.keys(assets).find(ref => assets[ref].name === name)!].bytes });
    const wrapper = child.locator(`.eva3-enhanced-image-wrapper[data-file-name="${name}"]`);
    await wrapper.waitFor();
    if (waitForDecode) await wrapper.locator('img.eva3-image-content').evaluate(image => (image as HTMLImageElement).decode());
    return wrapper;
  };
  const waitForHeldSecondRequest = async () => { await secondRequestSeen; };
  const finishSecondRequest = () => { holdSecond = false; releaseSecond?.(); releaseSecond = undefined; };
  return { browser, context, page, child, tools, port, tabId, assets, nativePosts, createRequests, cdnRequests, visited, verify, insert,
    setHoldSecond(value: boolean) { holdSecond=value; }, waitForHeldSecondRequest, finishSecondRequest,
    setWrongNextFirstImage(value: boolean) { wrongNextFirstImage=value; }, wrongFirstImageServed: () => wrongFirstImageServed };
}

function assertNoUnexpectedInternet(visited: Set<string>) {
  for (const address of visited) {
    const url = new URL(address);
    assert.ok(['member.bilibili.com', 'space.bilibili.com', 'i0.hdslb.com', 'api.bilibili.com'].includes(url.hostname) ||
      url.hostname === 'outside.invalid', `Unexpected browser request: ${url.hostname}`);
  }
}

test('Bilibili verifies manually inserted ordered inline images across text paragraphs and rechecks retained DOM refs', native, async t => {
  const { child, port, tabId, assets, nativePosts, cdnRequests, visited, verify, insert, setHoldSecond,
    waitForHeldSecondRequest, finishSecondRequest, setWrongNextFirstImage, wrongFirstImageServed } = await fixture(t);
  const draft = { title, body, bodyFormat: 'plain' as const, imageRefs: refs };
  const prepared = await port.prepareDraft(tabId, { authorId, draft });
  assert.equal(prepared.kind, 'editor');
  assert.equal(prepared.title, '');
  assert.equal(prepared.body, '');
  assert.equal(prepared.requiresManualEntry, true);
  assert.equal(await child.locator('.ProseMirror img').count(), 0, 'prepare must not inject inline images');

  await child.locator('textarea').fill(title);
  await child.locator('.ProseMirror').fill(body);
  await child.locator('#settings').click();

  await insert(firstName, '图片前第一段。');
  setHoldSecond(true);
  await insert(secondName, '图片后第二段', false);
  await waitForHeldSecondRequest();
  assert.equal((await port.inspect(tabId, undefined, { imageRefs: refs })).finalRef, undefined,
    'an image still loading cannot produce a final reference');
  finishSecondRequest();
  await child.locator('.eva3-enhanced-image-wrapper img').nth(1).evaluate(image => (image as HTMLImageElement).decode());

  const inspect = () => port.inspect(tabId, undefined, { imageRefs: refs });
  const ready = await inspect();
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  assert.equal(ready.probe.kind, 'editor');
  assert.equal(ready.probe.body, body, JSON.stringify(await child.locator('.ProseMirror').evaluate(node => ({
    html: node.innerHTML, children: Array.from(node.childNodes, child => ({ type: child.nodeType, name: child.nodeName,
      text: child.textContent, className: child instanceof Element ? child.className : undefined })),
  }))));
  assert.deepEqual(ready.probe.bodyImageRefs, refs);
  assert.equal(nativePosts.length, 0, 'inspection is read-only');

  const wrappers = child.locator('.eva3-enhanced-image-wrapper');
  await wrappers.evaluateAll(nodes => nodes[0].before(nodes[1]));
  assert.deepEqual(await wrappers.evaluateAll(nodes => nodes.map(node => (node.querySelector('img') as HTMLImageElement).currentSrc)),
    [secondSource, firstSource]);
  assert.equal((await inspect()).finalRef, undefined, 'same text with image order reversed is not ready');
  await child.locator('.ProseMirror').evaluate((editor, { firstSource, secondSource }) => {
    const wrappers=Array.from(editor.querySelectorAll(':scope > .eva3-enhanced-image-wrapper'));
    const paragraphs=Array.from(editor.querySelectorAll(':scope > p'));
    const forSource = (source: string) => wrappers.find(wrapper => wrapper.querySelector('img')?.getAttribute('src') === source)!;
    paragraphs[0].after(forSource(firstSource));
    paragraphs[1].after(forSource(secondSource));
  }, { firstSource, secondSource });

  const extra = await insert(thirdName, '图片后第二段');
  assert.equal((await inspect()).finalRef, undefined, 'an unselected third image is rejected');
  await extra.evaluate(node => node.remove());
  const afterExtra = await inspect();
  assert.ok(afterExtra.finalRef, `removing the extra image restores the approved two image proof: ${JSON.stringify({probe:afterExtra.probe,
    html:await child.locator('.ProseMirror').evaluate(node=>node.innerHTML),text:await child.locator('.ProseMirror').innerText()})}`);

  const firstImage = child.locator('.eva3-enhanced-image-wrapper img').nth(0);
  const firstImageSource = await firstImage.getAttribute('src');
  assert.equal(firstImageSource, firstSource);
  const decoyData = `data:image/png;base64,${assets.fixture_bili_image_third.bytes.toString('base64')}`;
  setWrongNextFirstImage(true);
  await firstImage.evaluate(async (image, { source, temporary }) => {
    const node=image as HTMLImageElement;
    node.src=temporary;await node.decode();node.src=source;await node.decode();
  }, { source: firstSource, temporary: decoyData });
  assert.equal(wrongFirstImageServed(), true, 'fixture served different pixels for the same CDN URL');
  assert.equal((await inspect()).finalRef, undefined, 'same CDN URL with different rendered pixels is rejected');
  await firstImage.evaluate(async (image, { source, temporary }) => {
    const node=image as HTMLImageElement;
    node.src=temporary;await node.decode();node.src=source;await node.decode();
  }, { source: firstSource, temporary: `data:image/png;base64,${assets[firstRef].bytes.toString('base64')}` });
  assert.ok((await inspect()).finalRef, 'restoring the approved pixels restores the approved image proof');

  const secondImage = child.locator('.eva3-enhanced-image-wrapper img').nth(1);
  const originalSource = await secondImage.getAttribute('src');
  assert.ok(originalSource);
  await secondImage.evaluate((image, address) => { (image as HTMLImageElement).src = address; }, evilSource);
  await secondImage.waitFor({ state: 'visible' });
  await assert.rejects(secondImage.evaluate(image => (image as HTMLImageElement).decode()));
  assert.equal((await inspect()).finalRef, undefined, 'unknown external images fail closed');
  await secondImage.evaluate((image, address) => { (image as HTMLImageElement).src = address; }, originalSource);
  await secondImage.evaluate(image => (image as HTMLImageElement).decode());
  assert.ok((await inspect()).finalRef, 'restoring the selected source restores the approved two image proof');

  const retained = await inspect();
  assert.ok(retained.finalRef, JSON.stringify(retained.probe));
  await secondImage.evaluate(image => image.replaceWith(image.cloneNode(true)));
  assert.equal(await port.dispatch(tabId, retained.finalRef!, verify, undefined, async () => {}), 'not_dispatched',
    'replacing an image invalidates the retained DOM proof before the trusted click');
  assert.equal(nativePosts.length, 0);

  const final = await inspect();
  assert.ok(final.finalRef);
  assert.equal(await port.dispatch(tabId, final.finalRef!, verify, undefined, async () => {}), 'verified_dispatch');
  await child.locator('.publish-success-dialog').waitFor({ state: 'visible' });
  const payload = nativePosts[0] as { opus_req: { opus: { content: { paragraphs: Record<string, unknown>[] } } } };
  const paragraphs = payload.opus_req.opus.content.paragraphs;
  assert.deepEqual(paragraphs.map(item => item.para_type), [1, 2, 1, 2]);
  assert.deepEqual(paragraphs.filter(item => item.para_type === 2).map(item =>
    (item.pic as { pics: { url: string }[] }).pics.map(image => image.url)), [[
      `http://i0.hdslb.com${new URL(firstSource).pathname}`,
    ], [
      `http://i0.hdslb.com${new URL(secondSource).pathname}`,
    ]]);
  assert.deepEqual(paragraphs.filter(item => item.para_type === 2).map(item =>
    (item.pic as { pics: { size: number }[] }).pics.map(image => image.size)), [[12.34], [7.5]]);
  const receipt = (await port.inspect(tabId)).probe;
  assert.equal(receipt.kind, 'acceptance');
  assert.equal(receipt.articleId, articleId);
  assert.equal(receipt.fromOriginalDispatch, true);
  assert.ok(cdnRequests.length >= 2);
  assert.equal(cdnRequests.some(request => request.origin === 'https://member.bilibili.com'), false,
    'pixel proof must read the rendered image without a credentialless duplicate CDN fetch');
  assertNoUnexpectedInternet(visited);
});

test('Bilibili blocks a native create request with reversed authorized body images before network and returns no ID', native, async t => {
  const { page, child, port, tabId, nativePosts, createRequests, visited, verify, insert } = await fixture(t);
  const draft = { title, body, bodyFormat: 'plain' as const, imageRefs: refs };
  await port.prepareDraft(tabId, { authorId, draft });
  await child.locator('textarea').fill(title);
  await child.locator('.ProseMirror').fill(body);
  await child.locator('#settings').click();
  await insert(firstName, '图片前第一段。');
  await insert(secondName, '图片后第二段');
  await page.frameLocator('iframe').locator('body').evaluate(() => {
    (window as unknown as { setNativeImageMismatch(value: boolean): void }).setNativeImageMismatch(true);
  });
  const ready = await port.inspect(tabId, undefined, { imageRefs: refs });
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  assert.ok(verify(ready.probe));
  const requestSeen = page.waitForRequest(request => {
    try { return request.method() === 'POST' && new URL(request.url()).pathname === '/x/dynamic/feed/create/opus'; }
    catch { return false; }
  });
  const dispatch = await port.dispatch(tabId, ready.finalRef!, verify, undefined, async () => {});
  assert.ok(dispatch === 'verified_dispatch' || dispatch === 'unknown');
  const request = await requestSeen;
  const requestPhotos = (request.postDataJSON() as { opus_req: { opus: { content: { paragraphs: { para_type: number; pic?: { pics: { url: string }[] } }[] } } } })
    .opus_req.opus.content.paragraphs.filter(item => item.para_type === 2).map(item => item.pic!.pics[0].url);
  assert.deepEqual(requestPhotos, [
    `http://i0.hdslb.com${new URL(secondSource).pathname}`,
    `http://i0.hdslb.com${new URL(firstSource).pathname}`,
  ]);
  assert.equal(createRequests.length, 1, 'the original page emitted the guarded request');
  assert.equal(nativePosts.length, 0, 'the Playwright network route never received the rejected POST');
  assert.equal(await child.locator('.publish-success-dialog').isVisible(), false);
  const settled = await port.inspect(tabId);
  assert.notEqual(settled.probe.kind, 'acceptance');
  assert.equal(settled.probe.articleId, undefined);
  assertNoUnexpectedInternet(visited);
});
