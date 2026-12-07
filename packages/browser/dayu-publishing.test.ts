import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { crc32 } from 'node:zlib';
import { chromium } from 'playwright-core';
import { PageTools } from './connection.ts';
import { DAYU_EDITOR_URL, DAYU_LIST_URL, dayuPublishingPort } from './index.ts';
import type { DayuEditorProbe } from './index.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const native = { skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 30_000 };
const frameUrl = 'https://mp.dayu.com/ueditor-fixture';
const authorId = '12345678901234567', articleId = '12345678901234568', oldId = '12345678901234569';
const coverRef = '803b8604-1ebb-41cf-8d61-2170c4d459ad';
const imageRefs = ['191edebf-83ea-4424-b07f-f859d25d6bd2', 'bb60eca2-63a1-4913-bde4-cff3276cfa3d'];
const additionalHorizontalRefs = ['da6d6e2e-b272-430a-a0e1-c7d50eb8ab3e', 'bbeb6d42-b640-4b62-a34a-38b5fded8ca8'] as const;
const verticalCoverRef = 'ae7daa21-7d4c-4099-9a8b-7b2719ce6ea5';
const title = '大鱼号原稿标题', body = '第一段🧭。\n\n第二段原文。';
const header = `<header><span class="user-name">隔离账号</span>账号 ID: ${authorId}</header>`;
const draft = { title, body, bodyFormat: 'plain' as const, coverRef };
const when = '2026-11-18T22:33:15+08:00';
type DayuCoverSelection = { additionalHorizontalRefs?: readonly [string, string]; verticalRef?: string };
type DayuCoverEditorProbe = Omit<DayuEditorProbe, 'bodyCoverCount'> & {
  dayuCover?: DayuCoverSelection; bodyCoverCount: number; bodyCoverRefs?: readonly string[];
};
const coverProbe = (probe: DayuEditorProbe) => probe as DayuCoverEditorProbe;

function editorHtml() {
  return `${header}<style>
    .article-write-article-cover_normal-item .article-write-article-cover-cover-item{display:inline-block;width:240px;height:135px}
    .article-write-article-cover_vertical .article-write-article-cover-cover-item{display:inline-block;width:180px;height:240px}
    .article-write-article-cover-cover-item img{width:100%;height:100%;object-fit:contain;object-position:50% 50%}
    .widgets-pop [aria-label="横版封面"] img{display:block;width:240px;height:135px;object-fit:contain;object-position:50% 50%}
    .widgets-pop [aria-label="竖版封面"] img{display:block;width:180px;height:240px;object-fit:contain;object-position:50% 50%}
  </style><aside><textarea id="decoy">原助手</textarea><button id="elsewhere">确认发表</button></aside>
    <main><input id="title" placeholder="在此输入文章标题，最少5个字"><div id="ue_editor">
      <iframe id="ueditor_0" src="/ueditor-fixture" style="width:620px;height:260px"></iframe></div>
    <p role="status">字数 0 已保存</p>
    <fieldset><legend>信息来源</legend>
      <label><input id="source-default" type="radio" name="source">无需标注</label>
      <label><input id="source-ai" type="radio" name="source">AI生成</label></fieldset>
    <section class="article-write-article-cover_normal">
      <div class="article-write-article-cover_normal-option">
        <div class="w-radio w-radio_checked" style="display:inline-block;width:16px;height:16px"></div><span>单封面</span>
      </div>
      <div class="article-write-article-cover_normal-option">
        <div class="w-radio" style="display:inline-block;width:16px;height:16px"></div><span>三封面</span>
      </div>
      <div class="article-write-article-cover_normal-item">
        <div class="article-write-article-cover-cover-item" data-cover-slot="horizontal-1"><img id="cover" width="240" height="135" hidden></div>
        <div class="article-write-article-cover-cover-item" data-cover-slot="horizontal-2" hidden><img id="cover-2" width="240" height="135" hidden></div>
        <div class="article-write-article-cover-cover-item" data-cover-slot="horizontal-3" hidden><img id="cover-3" width="240" height="135" hidden></div>
      </div>
    </section>
    <section class="article-write-article-cover_vertical">
      <div class="article-write-article-cover-cover-item" data-cover-slot="vertical"><img id="vertical-cover" width="180" height="240" hidden></div>
    </section>
    <div class="w-btn-toolbar"><button id="open">发表</button><button id="save">保存</button>今天剩余：1 篇</div>
    </main>
    <div class="widgets-pop" role="dialog" hidden><h2>文章预览</h2>
      <div aria-label="横版封面" id="preview-horizontal"></div><div aria-label="竖版封面" id="preview-vertical"></div>
      <button id="final">确认发表</button></div>
    <div class="widgets-pop" role="dialog" hidden><h2>文章预览</h2><button id="hidden-final">确认发表</button></div>
    <script>
      window.actions=[];
      window.bindEditor=()=>{
        const inner=document.querySelector('iframe').contentDocument.body;
        let counted=inner.innerText.trim().length;
        window.UE={instants:{ue_editor:{isReady:true,body:inner,getContentLength:()=>counted}}};
        inner.addEventListener('input',event=>{
          if(event.isTrusted){if(actions.at(-1)!=='body')actions.push('body');counted=inner.innerText.trim().length;}
        });
      };
      document.querySelector('iframe').addEventListener('load',bindEditor);
      document.querySelector('#title').addEventListener('input',event=>{if(event.isTrusted)actions.push('title');});
      document.querySelectorAll('.article-write-article-cover_normal-option').forEach((option,index)=>{
        option.querySelector('.w-radio').addEventListener('click',()=>{
          document.querySelectorAll('.article-write-article-cover_normal-option .w-radio').forEach(circle=>circle.classList.remove('w-radio_checked'));
          option.querySelector('.w-radio').classList.add('w-radio_checked');
          document.querySelectorAll('.article-write-article-cover_normal-item .article-write-article-cover-cover-item').forEach((slot,slotIndex)=>{
            slot.hidden=index===0 ? slotIndex>0 : false;
          });
        });
      });
      for(const value of ['final','open','save','hidden-final','elsewhere'])document.querySelector('#'+value).onclick=async event=>{
        actions.push(value+':'+event.isTrusted);
        if(value==='open'){
          const copies=(selector,target)=>{
            const destination=document.querySelector(target);
            const nodes=Array.from(document.querySelectorAll(selector)).filter(image=>!image.hidden).map(image=>{
              const copy=image.cloneNode(true);
              copy.removeAttribute('id');
              return copy;
            });
            destination.replaceChildren(...nodes);
            return nodes;
          };
          const horizontal=copies('.article-write-article-cover_normal-item .article-write-article-cover-cover-item img:not([hidden])','#preview-horizontal');
          const vertical=copies('.article-write-article-cover_vertical .article-write-article-cover-cover-item img:not([hidden])','#preview-vertical');
          await Promise.all([...horizontal,...vertical].map(image=>image.decode()));
          document.querySelector('.widgets-pop').hidden=false;
        }
      };
    </script>`;
}

type DayuListFixtureOptions = {
  withListImages?: boolean;
  listBodyImageSources?: readonly string[];
  listCoverEvidence?: { horizontal: readonly string[]; vertical?: string };
  listCoverEvidenceOutsideRow?: boolean;
  listGenericCoverOnly?: boolean;
};

async function fixture(t: TestContext, withListImages: boolean | DayuListFixtureOptions = false) {
  const listOptions = typeof withListImages === 'boolean' ? {} : withListImages;
  const includeListImages = typeof withListImages === 'boolean' ? withListImages : withListImages.withListImages ?? false;
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const editor = await context.newPage();
  const createImage = (color: string, width: number, height: number) => editor.evaluate(({ color, width, height }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const paint = canvas.getContext('2d')!;
    paint.fillStyle = '#b9fcc4'; paint.fillRect(0, 0, width, height);
    paint.fillStyle = color; paint.fillRect(width / 8, height / 8, width / 2, height * 3 / 4);
    return canvas.toDataURL('image/png');
  }, { color, width, height });
  const cover = await createImage('#442ea5', 320, 180);
  const otherCover = await createImage('#b42625', 320, 180);
  const thirdCover = await createImage('#1769a8', 320, 180);
  const verticalCover = await createImage('#8d307d', 180, 240);
  const wrongVerticalCover = await createImage('#bd7b19', 180, 240);
  const portrait = await createImage('#99228a', 160, 240);
  const secondPortrait = await createImage('#467a0e', 160, 240);
  const wrongPortrait = await createImage('#007bdc', 160, 240);
  const sources = new Map<string, string>([[coverRef, cover], [additionalHorizontalRefs[0], otherCover],
    [additionalHorizontalRefs[1], thirdCover], [verticalCoverRef, verticalCover], ['wrong-vertical', wrongVerticalCover],
    [imageRefs[0], portrait], [imageRefs[1], secondPortrait]]);
  const loader = async (id: string) => {
    const value = sources.get(id);
    assert.ok(value);
    return { name: 'accepted.png', mimeType: 'image/png', buffer: Buffer.from(value.split(',')[1], 'base64') };
  };
  const bodyImageDimensions = new Map([[portrait, [160, 240]], [cover, [320, 180]], [otherCover, [320, 180]],
    [thirdCover, [320, 180]], [verticalCover, [180, 240]], [secondPortrait, [160, 240]]]);
  const resolveImage = (value: string) => sources.get(value) ?? value;
  const renderedImages = listOptions.listBodyImageSources ? listOptions.listBodyImageSources.map(value => {
    const source = resolveImage(value);
    const [width, height] = bodyImageDimensions.get(source) ?? [160, 160];
    return `<p><img src="${source}" width="${width}" height="${height}"></p>`;
  }).join('') : includeListImages ?
      `<p><img src="${portrait}" width="120" height="180"></p>` +
      `<p><img src="${cover}" width="240" height="135"></p><p><img src="${secondPortrait}" width="120" height="180"></p>` : '';
  const dedicatedListCovers = listOptions.listCoverEvidence ?
    `<div aria-label="横版封面">${listOptions.listCoverEvidence.horizontal.map((value, index) =>
      `<img src="${resolveImage(value)}" data-list-horizontal="${index}" width="240" height="135">`).join('')}</div>` +
    (listOptions.listCoverEvidence.vertical ? `<div aria-label="竖版封面"><img src="${resolveImage(listOptions.listCoverEvidence.vertical)}" width="180" height="240"></div>` : '') : '';
  const dedicatedListCoversInRow = listOptions.listCoverEvidenceOutsideRow ? '' : dedicatedListCovers;
  const dedicatedListCoversOutsideRow = listOptions.listCoverEvidenceOutsideRow ? dedicatedListCovers : '';
  const genericListCover = listOptions.listGenericCoverOnly || listOptions.listCoverEvidenceOutsideRow ?
    `<img src="${cover}" alt="文章封面" width="240" height="135">` : dedicatedListCovers ||
    `<img src="${cover}" alt="文章封面" width="240" height="135">`;
  const listed = `${header}<main><h1>作品管理</h1>
    <article class="article-item" data-article-id="${articleId}"><h2><a href="/article/${articleId}">${title}</a></h2>
    <span>审核中</span><time datetime="${when}" data-published-at="${when}">22:33:15</time>
    <section aria-label="文章全文"><p>第一段🧭。</p><p><br></p><p>第二段原文。</p>${renderedImages}</section>
    ${listOptions.listGenericCoverOnly ? genericListCover : dedicatedListCoversInRow || genericListCover}</article>
    ${dedicatedListCoversOutsideRow}
    <article class="article-item" data-article-id="${oldId}"><h2>旧文</h2><span>已发布</span>
    <time datetime="2026-11-18T22:00:00+08:00">22:00:00</time></article></main>`;
  await context.route('**/*', route => {
    const address = route.request().url();
    const html = address === DAYU_EDITOR_URL ? editorHtml() : address === frameUrl ?
      '<body contenteditable="true" style="min-height:140px;white-space:pre-wrap"></body>' : address === DAYU_LIST_URL ? listed : '';
    return html ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8">' + html }) : route.abort();
  });
  await editor.goto(DAYU_EDITOR_URL);
  await editor.waitForFunction(() => 'UE' in window);
  const tools = new PageTools(browser, context, () => {}, 3000, loader);
  const tabFor = async (active: PageTools, url: string) =>
    ((await active.execute('tabs_list', {})).data as { tabId: number; url: string }[]).find(tab => tab.url === url)!.tabId;
  const tabId = await tabFor(tools, DAYU_EDITOR_URL);
  async function humanWrite() {
    await editor.locator('#title').fill(title);
    await editor.frameLocator('#ueditor_0').locator('body').fill(body);
  }
  async function humanPick(address = cover, inline?: string | readonly string[]) {
    await editor.locator('#source-ai').check();
    await editor.locator('#cover').evaluate(async (image: HTMLImageElement, value) => {
      image.hidden = false; image.src = value;
      await image.decode();
    }, address);
    if (inline) await editor.evaluate(async addresses => {
      const frame = document.querySelector('iframe')!;
      const doc = frame.contentDocument!;
      for (const address of addresses) {
        const paragraph = doc.createElement('p');
        const image = doc.createElement('img');
        image.src = address;
        paragraph.append(image); doc.body.append(paragraph);
        await image.decode();
      }
    }, typeof inline === 'string' ? [inline] : inline);
    await editor.locator('#open').click();
    await editor.locator('.widgets-pop:not([hidden])').waitFor({ state: 'visible' });
  }
  async function selectCoverMode(mode: 'single' | 'triple') {
    const option = editor.locator('.article-write-article-cover_normal-option').nth(mode === 'single' ? 0 : 1);
    await option.locator(':scope > .w-radio').click();
    await option.locator(':scope > .w-radio.w-radio_checked').waitFor();
  }
  async function setCoverImage(slot: 'cover' | 'cover-2' | 'cover-3' | 'vertical-cover', address: string) {
    const image = editor.locator(`#${slot}`);
    await image.evaluate(async (node, source) => {
      const element = node as HTMLImageElement;
      element.hidden = false;
      element.src = source;
      await element.decode();
    }, address);
  }
  async function humanPickLayout(input: { horizontal: readonly (string | undefined)[]; vertical?: string; inline?: readonly string[];
    extraHorizontal?: string }) {
    await editor.locator('#source-ai').check();
    await selectCoverMode(input.horizontal.length === 1 ? 'single' : 'triple');
    const horizontalSlots = ['cover', 'cover-2', 'cover-3'] as const;
    for (const [index, address] of input.horizontal.entries()) {
      if (address) await setCoverImage(horizontalSlots[index], address);
    }
    if (input.vertical) await setCoverImage('vertical-cover', input.vertical);
    if (input.inline) await editor.evaluate(async addresses => {
      const doc = document.querySelector('iframe')!.contentDocument!;
      for (const address of addresses) {
        const paragraph = doc.createElement('p');
        const image = doc.createElement('img');
        image.src = address;
        paragraph.append(image); doc.body.append(paragraph);
        await image.decode();
      }
    }, [...input.inline]);
    if (input.extraHorizontal) await editor.evaluate(async source => {
      const slot = document.createElement('div');
      slot.className = 'article-write-article-cover-cover-item';
      slot.dataset.coverSlot = 'horizontal-extra';
      const image = document.createElement('img');
      image.src = source; slot.append(image);
      document.querySelector('.article-write-article-cover_normal-item')!.append(slot);
      await image.decode();
    }, input.extraHorizontal);
    await editor.locator('#open').click();
    await editor.locator('.widgets-pop:not([hidden])').waitFor({ state: 'visible' });
  }
  return { editor, port: dayuPublishingPort(tools), tools, tabId, browser, context, loader, tabFor, humanWrite, humanPick,
    selectCoverMode, setCoverImage, humanPickLayout, cover, otherCover, thirdCover, verticalCover, wrongVerticalCover,
    portrait, secondPortrait, wrongPortrait };
}

const verifies = (probe: DayuEditorProbe) => probe.authorId === authorId && probe.title === title && probe.body === body &&
  probe.bodyRegistered && probe.coverRef === coverRef && probe.panelOpen && probe.informationSource === 'AI生成';

function pngAnimation(first: string, second: string) {
  const chunks = (url: string) => {
    const png = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
    const result: { type: string; data: Buffer; raw: Buffer }[] = [];
    for (let at = 8; at < png.length;) {
      const end = at + 12 + png.readUInt32BE(at);
      result.push({ type: png.toString('ascii', at + 4, at + 8), data: png.subarray(at + 8, end - 4), raw: png.subarray(at, end) });
      at = end;
    }
    return result;
  };
  const u32 = (value: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
  };
  const chunk = (type: string, data: Buffer) => {
    const payload = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([u32(data.length), payload, u32(crc32(payload))]);
  };
  const base = chunks(first), alternate = chunks(second);
  assert.deepEqual(base[0].data, alternate[0].data);
  const animationControl = chunk('acTL', Buffer.concat([u32(2), u32(0)]));
  const frameControl = (sequence: number) => chunk('fcTL', Buffer.concat([
    u32(sequence), base[0].data.subarray(0, 8), u32(0), u32(0), Buffer.from([0, 1, 0, 2, 0, 0]),
  ]));
  const firstData = base.findIndex(item => item.type === 'IDAT');
  assert.ok(firstData > 0);
  const encoded = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), ...base.slice(0, firstData).map(item => item.raw), animationControl, frameControl(0),
    ...base.filter(item => item.type === 'IDAT').map(item => item.raw), frameControl(1),
    ...alternate.filter(item => item.type === 'IDAT').map((item, index) => chunk('fdAT', Buffer.concat([u32(index + 2), item.data]))),
    base.at(-1)!.raw,
  ]);
  return `data:image/png;base64,${encoded.toString('base64')}`;
}

test('Dayu publishing requires a native managed browser connection', () => {
  assert.throws(() => dayuPublishingPort({ closed: false, execute: async () => ({ ok: true, text: '' }), close: async () => {} }),
    { code: 'publishing_driver_unavailable' });
});

test('manual title and multiline UEditor, exact media and source, reconnect and one protected final click in original tab', native, async t => {
  const { editor, port, tabId, browser, context, loader, tabFor, humanWrite, humanPick, cover, otherCover } = await fixture(t);
  const prepared = await port.prepareDraft(tabId, { authorId, draft });
  assert.equal(prepared.title, '');
  assert.equal(prepared.body, '');
  assert.equal(prepared.requiresManualEntry, true);
  assert.equal(prepared.contentFrameUrl, frameUrl);
  assert.match(prepared.documentKey!, /^dayu_[a-f0-9]{64}$/);
  assert.equal(await editor.locator('#decoy').inputValue(), '原助手');
  assert.deepEqual(await editor.evaluate('actions'), []);
  await humanWrite();
  await humanPick(cover, cover);

  const reconnected = new PageTools(browser, context, () => {}, 3000, loader);
  const returned = dayuPublishingPort(reconnected);
  const returnedTab = await tabFor(reconnected, DAYU_EDITOR_URL);
  assert.equal(await returned.documentKey(returnedTab), prepared.documentKey);
  assert.equal((await returned.inspect(returnedTab)).finalRef, undefined);
  const candidate = await returned.inspect(returnedTab, undefined, { coverRef });
  assert.ok(candidate.finalRef, JSON.stringify(candidate.probe));
  assert.equal(candidate.probe.kind, 'editor');
  assert.equal(candidate.probe.bodyCoverCount, 1);
  assert.equal(candidate.probe.documentKey, prepared.documentKey);
  assert.equal((await reconnected.execute('click', { tabId: returnedTab, ref: candidate.finalRef })).code, 'tool_not_allowed');
  await editor.locator('#final').evaluate((button, list) => button.addEventListener('click', () => {
    setTimeout(() => location.assign(list), 160);
  }), DAYU_LIST_URL);
  const fresh = await returned.inspect(returnedTab, undefined, { coverRef });
  assert.ok(fresh.finalRef);
  assert.equal(await returned.dispatch(returnedTab, fresh.finalRef, verifies, undefined, async () => {}), 'verified_dispatch');
  assert.equal(await returned.dispatch(returnedTab, fresh.finalRef, verifies), 'not_dispatched');
  await editor.waitForURL(DAYU_LIST_URL);
  const probeList = async () => (await returned.inspect(returnedTab, undefined, { coverRef })).probe;
  await editor.locator('img[alt="文章封面"]').evaluate(async (image: HTMLImageElement) => image.decode());
  const list = await probeList();
  assert.equal(list.kind, 'list');
  assert.equal(list.ready, true);
  assert.equal(list.fromOriginalDispatch, true);
  assert.deepEqual(list.items, [{ articleId, authorId, title, status:'submitted', url:`https://mp.dayu.com/article/${articleId}`,
    publishedAt:Date.parse(when), body, coverRef }, { articleId:oldId, authorId, title:'旧文', status:'published' }]);
  await editor.locator('img[alt="文章封面"]').evaluate(async (image: HTMLImageElement, address) => {
    image.src = address;
    await image.decode();
  }, otherCover);
  const differentCover = await probeList();
  assert.equal(differentCover.kind, 'list');
  assert.equal(differentCover.items[0].body, undefined);
  assert.equal(differentCover.items[0].coverRef, undefined);
  await editor.locator('img[alt="文章封面"]').evaluate(async (image: HTMLImageElement, address) => {
    image.src = address;
    await image.decode();
  }, cover);
  await editor.locator('section[aria-label="文章全文"]').evaluate((node: HTMLElement) => {
    Object.assign(node.style, { maxHeight: '18px', overflow: 'hidden' });
  });
  const clipped = await probeList();
  assert.equal(clipped.kind, 'list');
  assert.equal(clipped.items[0].body, undefined);
  const other = (await reconnected.execute('tabs_create', { url: DAYU_LIST_URL, reuse: false })).data as { tabId: number };
  assert.equal((await returned.inspect(other.tabId)).probe.kind, 'list');
  const otherList = (await returned.inspect(other.tabId, undefined, { coverRef })).probe;
  assert.equal(otherList.kind, 'list');
  assert.equal(otherList.fromOriginalDispatch, undefined);
  assert.equal(otherList.items[0].coverRef, undefined);
});

test('preparation stays manual without writing and leaves later restored content intact', native, async t => {
  const { editor, port, tabId } = await fixture(t);
  const pending = await port.prepareDraft(tabId, { authorId, draft });
  assert.equal(pending.requiresManualEntry, true);
  assert.match(pending.documentKey!, /^dayu_[a-f0-9]{64}$/);
  await editor.locator('#title').fill('恢复出的原来草稿');
  await assert.rejects(port.prepareDraft(tabId, { authorId, draft }),
    { code: 'publication_editor_not_ready' });
  assert.equal(await editor.locator('#title').inputValue(), '恢复出的原来草稿');
});

test('cover and optional inline image must match asset, selected source must remain frozen at final click', native, async t => {
  const { editor, port, tabId, humanWrite, humanPick, cover, otherCover } = await fixture(t);
  await port.prepareDraft(tabId, { authorId, draft });
  await humanWrite();
  await humanPick(cover, otherCover);
  const inspect = () => port.inspect(tabId, undefined, { coverRef });
  const bad = await inspect();
  assert.equal(bad.finalRef, undefined);
  assert.equal(bad.probe.kind, 'editor');
  assert.equal(bad.probe.coverRef, undefined);
  assert.equal(bad.probe.bodyCoverCount, 0);
  await editor.frameLocator('iframe').locator('img').evaluate(node => node.parentElement!.remove());
  assert.ok((await inspect()).finalRef);
  const ready = await inspect();
  assert.ok(ready.finalRef);
  assert.equal(await port.dispatch(tabId, ready.finalRef, verifies, undefined, async () => {
    await editor.locator('#source-default').check();
  }), 'not_dispatched');
  assert.deepEqual(await editor.evaluate('actions'), ['title', 'body', 'open:true']);
});

test('an early synthetic click cannot disable guard or send from native click', native, async t => {
  const { editor, port, tabId, humanWrite, humanPick } = await fixture(t);
  await port.prepareDraft(tabId, { authorId, draft });
  await humanWrite();
  await humanPick();
  const ready = await port.inspect(tabId, undefined, { coverRef });
  assert.ok(ready.finalRef);
  assert.equal(await port.dispatch(tabId, ready.finalRef, verifies, undefined, async () => {
    await editor.locator('#final').evaluate((button: HTMLButtonElement) => button.click());
  }), 'not_dispatched');
  assert.deepEqual(await editor.evaluate('actions'), ['title', 'body', 'open:true']);
});

test('an embedded APNG with a matching default frame cannot satisfy a frozen body image', native, async t => {
  const { editor, port, tabId, humanWrite, humanPick, cover, portrait, wrongPortrait } = await fixture(t);
  const selection = { coverRef, imageRefs: imageRefs.slice(0, 1) };
  await port.prepareDraft(tabId, { authorId, draft: { ...draft, ...selection } });
  await humanWrite();
  await humanPick(cover, pngAnimation(portrait, wrongPortrait));

  const inline = editor.frameLocator('#ueditor_0').locator('img');
  const defaultFrameMatches = await inline.evaluate(async (node: HTMLImageElement, source) => {
    const original = new Image();
    original.src = source;
    await original.decode();
    const canvas = document.createElement('canvas');
    canvas.width = node.naturalWidth;
    canvas.height = node.naturalHeight;
    const paint = canvas.getContext('2d')!;
    const pixels = (image: HTMLImageElement) => {
      paint.clearRect(0, 0, canvas.width, canvas.height);
      paint.drawImage(image, 0, 0);
      return paint.getImageData(0, 0, canvas.width, canvas.height).data;
    };
    const actual = pixels(node), expected = pixels(original);
    return actual.length > 0 && actual.every((value, index) => value === expected[index]);
  }, portrait);
  assert.equal(defaultFrameMatches, true);
  assert.equal((await port.inspect(tabId, undefined, selection)).finalRef, undefined);
  await inline.evaluate(async (node: HTMLImageElement, source) => { node.src = source; await node.decode(); }, portrait);
  assert.ok((await port.inspect(tabId, undefined, selection)).finalRef);
  assert.deepEqual(await editor.evaluate('actions'), ['title', 'body', 'open:true']);
});

test('ordered authorized portrait images and one cover copy bind the native upload list and one click', native, async t => {
  const { editor, port, tabId, humanWrite, humanPick, cover, portrait, secondPortrait, wrongPortrait } = await fixture(t, true);
  const expected = { coverRef, imageRefs };
  await port.prepareDraft(tabId, { authorId, draft: { ...draft, imageRefs } });
  await humanWrite();
  await humanPick(cover, [portrait, cover, secondPortrait]);
  const ready = await port.inspect(tabId, undefined, expected);
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  assert.equal(ready.probe.kind, 'editor');
  assert.equal(ready.probe.bodyCoverCount, 1);
  assert.deepEqual(ready.probe.bodyImageRefs, imageRefs);
  assert.equal(ready.probe.body, body);
  await editor.locator('#final').evaluate((button, list) => button.addEventListener('click', () => {
    setTimeout(() => location.assign(list), 160);
  }), DAYU_LIST_URL);
  assert.equal(await port.dispatch(tabId, ready.finalRef, probe => verifies(probe) &&
    probe.bodyImageRefs?.join(',') === imageRefs.join(','), undefined, async () => {}), 'verified_dispatch');
  await editor.waitForURL(DAYU_LIST_URL);
  const listImages = editor.locator('section[aria-label="文章全文"] img');
  await listImages.evaluateAll(images => Promise.all(images.map(image => (image as HTMLImageElement).decode())));
  const list = (await port.inspect(tabId, undefined, expected)).probe;
  assert.equal(list.kind, 'list');
  assert.equal(list.fromOriginalDispatch, true);
  assert.equal(list.items[0].body, body);
  assert.equal(list.items[0].coverRef, coverRef);
  assert.equal(list.items[0].bodyCoverCount, 1);
  assert.deepEqual(list.items[0].bodyImageRefs, imageRefs);
  await listImages.first().evaluate(async (image: HTMLImageElement, source) => {
    image.src = source;
    await image.decode();
  }, wrongPortrait);
  const untrusted = (await port.inspect(tabId, undefined, expected)).probe;
  assert.equal(untrusted.kind, 'list');
  assert.equal(untrusted.items[0].body, undefined);
  assert.equal(untrusted.items[0].bodyImageRefs, undefined);
});

test('reordered or wrong portrait pixels and selection drift during pointer-down do not publish', native, async t => {
  const { editor, port, tabId, humanWrite, humanPick, cover, portrait, secondPortrait, wrongPortrait } = await fixture(t);
  const expected = { coverRef, imageRefs };
  await port.prepareDraft(tabId, { authorId, draft: { ...draft, imageRefs } });
  await humanWrite();
  await humanPick(cover, [secondPortrait, portrait]);
  const inspect = () => port.inspect(tabId, undefined, expected);
  assert.equal((await inspect()).finalRef, undefined);
  const images = editor.frameLocator('#ueditor_0').locator('img');
  await images.nth(1).evaluate(image => image.parentElement!.after(image.parentElement!.previousElementSibling!));
  await images.first().evaluate(async (image: HTMLImageElement, source) => { image.src = source; await image.decode(); }, wrongPortrait);
  assert.equal((await inspect()).finalRef, undefined);
  await images.first().evaluate(async (image: HTMLImageElement, source) => { image.src = source; await image.decode(); }, portrait);
  const ready = await inspect();
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  assert.equal(await port.dispatch(tabId, ready.finalRef, verifies, undefined, async () => {
    await editor.locator('#final').evaluate(button => button.addEventListener('pointerdown', () => {
      const inline = document.querySelector('iframe')!.contentDocument!.querySelectorAll('img');
      inline[1].parentElement!.after(inline[0].parentElement!);
    }, { once: true }));
  }), 'not_dispatched');
  assert.deepEqual(await editor.evaluate('actions'), ['title', 'body', 'open:true']);
});

test('Dayu accepts one horizontal cover with an optional vertical cover and three ordered horizontal covers', native, async t => {
  const singleFixture = await fixture(t);
  const singleSelection = { coverRef, dayuCover: { verticalRef: verticalCoverRef } };
  await singleFixture.port.prepareDraft(singleFixture.tabId, { authorId, draft: { ...draft, ...singleSelection } });
  await singleFixture.humanWrite();
  await singleFixture.humanPickLayout({ horizontal: [singleFixture.cover], vertical: singleFixture.verticalCover });
  const single = await singleFixture.port.inspect(singleFixture.tabId, undefined, singleSelection);
  assert.ok(single.finalRef, JSON.stringify(single.probe));
  assert.deepEqual(coverProbe(single.probe as DayuEditorProbe).dayuCover, singleSelection.dayuCover);
  assert.equal(coverProbe(single.probe as DayuEditorProbe).bodyCoverCount, 0);

  const tripleFixture = await fixture(t);
  const tripleSelection = { coverRef, dayuCover: { additionalHorizontalRefs } };
  await tripleFixture.port.prepareDraft(tripleFixture.tabId, { authorId, draft: { ...draft, ...tripleSelection } });
  await tripleFixture.humanWrite();
  await tripleFixture.humanPickLayout({ horizontal: [tripleFixture.cover, tripleFixture.otherCover, tripleFixture.thirdCover] });
  const triple = await tripleFixture.port.inspect(tripleFixture.tabId, undefined, tripleSelection);
  assert.ok(triple.finalRef, JSON.stringify(triple.probe));
  assert.deepEqual(coverProbe(triple.probe as DayuEditorProbe).dayuCover, tripleSelection.dayuCover);
  assert.equal(coverProbe(triple.probe as DayuEditorProbe).bodyCoverCount, 0);
});

test('Dayu verifies selected cover copies in body order and accepts each selected image at most once', native, async t => {
  const f = await fixture(t);
  const dayuCover = { additionalHorizontalRefs, verticalRef: verticalCoverRef } as const;
  const selected = { coverRef, dayuCover, imageRefs: [imageRefs[0]] };
  await f.port.prepareDraft(f.tabId, { authorId, draft: { ...draft, ...selected } });
  await f.humanWrite();
  const inline = [f.portrait, f.thirdCover, f.verticalCover, f.cover, f.otherCover];
  await f.humanPickLayout({ horizontal: [f.cover, f.otherCover, f.thirdCover], vertical: f.verticalCover, inline });
  const ready = await f.port.inspect(f.tabId, undefined, selected);
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  const probe = coverProbe(ready.probe as DayuEditorProbe);
  assert.deepEqual(probe.bodyImageRefs, selected.imageRefs);
  assert.deepEqual(probe.bodyCoverRefs, [additionalHorizontalRefs[1], verticalCoverRef, coverRef, additionalHorizontalRefs[0]]);
  assert.equal(probe.bodyCoverCount, 4);

  const duplicateFixture = await fixture(t);
  await duplicateFixture.port.prepareDraft(duplicateFixture.tabId, { authorId, draft: { ...draft, ...selected } });
  await duplicateFixture.humanWrite();
  await duplicateFixture.humanPickLayout({ horizontal: [duplicateFixture.cover, duplicateFixture.otherCover, duplicateFixture.thirdCover],
    vertical: duplicateFixture.verticalCover,
    inline: [duplicateFixture.portrait, duplicateFixture.cover, duplicateFixture.cover] });
  assert.equal((await duplicateFixture.port.inspect(duplicateFixture.tabId, undefined, selected)).finalRef, undefined,
    'a repeated in-body cover image cannot be counted twice as distinct selected cover proof');
});

test('Dayu rejects reordered, missing, excess, and wrong-aspect horizontal cover slots', native, async t => {
  const cases = ['reordered', 'missing', 'wrong-aspect', 'excess'] as const;
  for (const item of cases) {
    const f = await fixture(t);
    const expected = { coverRef, dayuCover: { additionalHorizontalRefs } };
    await f.port.prepareDraft(f.tabId, { authorId, draft: { ...draft, ...expected } });
    await f.humanWrite();
    const horizontal = item === 'reordered' ? [f.cover, f.thirdCover, f.otherCover] :
      item === 'missing' ? [f.cover, f.otherCover, undefined] :
      item === 'wrong-aspect' ? [f.cover, f.otherCover, f.verticalCover] :
      [f.cover, f.otherCover, f.thirdCover];
    await f.humanPickLayout({ horizontal, ...(item === 'excess' ? { extraHorizontal: f.cover } : {}) });
    assert.equal((await f.port.inspect(f.tabId, undefined, expected)).finalRef, undefined, item);
  }
});

test('Dayu does not dispatch after an authorized horizontal cover slot changes in the permit callback', native, async t => {
  const f = await fixture(t);
  const selection = { coverRef, dayuCover: { additionalHorizontalRefs } };
  await f.port.prepareDraft(f.tabId, { authorId, draft: { ...draft, ...selection } });
  await f.humanWrite();
  await f.humanPickLayout({ horizontal: [f.cover, f.otherCover, f.thirdCover] });
  const ready = await f.port.inspect(f.tabId, undefined, selection);
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  assert.equal(await f.port.dispatch(f.tabId, ready.finalRef!, probe => verifies(probe) &&
    JSON.stringify(probe.dayuCover) === JSON.stringify(selection.dayuCover), undefined, async () => {
    await f.setCoverImage('cover-2', f.thirdCover);
  }), 'not_dispatched');
  assert.deepEqual(await f.editor.evaluate('actions'), ['title', 'body', 'open:true']);

  const restoredFixture = await fixture(t);
  await restoredFixture.port.prepareDraft(restoredFixture.tabId, { authorId, draft: { ...draft, ...selection } });
  await restoredFixture.humanWrite();
  await restoredFixture.humanPickLayout({ horizontal: [restoredFixture.cover, restoredFixture.otherCover, restoredFixture.thirdCover] });
  const restoredReady = await restoredFixture.port.inspect(restoredFixture.tabId, undefined, selection);
  assert.ok(restoredReady.finalRef, JSON.stringify(restoredReady.probe));
  const image = restoredFixture.editor.locator('#cover-2');
  const originalSource = await image.getAttribute('src');
  assert.ok(originalSource);
  assert.equal(await restoredFixture.port.dispatch(restoredFixture.tabId, restoredReady.finalRef!, verifies, undefined, async () => {
    await image.evaluate(async (node: HTMLImageElement, { temporary, original }) => {
      node.src = temporary;
      await node.decode();
      node.src = original;
      await node.decode();
    }, { temporary: restoredFixture.thirdCover, original: originalSource });
  }), 'not_dispatched', 'a temporary SRC change remains detectable after the original image and attributes are restored');
  assert.equal(await image.getAttribute('src'), originalSource);
  assert.deepEqual(await restoredFixture.editor.evaluate('actions'), ['title', 'body', 'open:true']);
});

test('Dayu preview cover pixels are checked against the selected assets', native, async t => {
  const dayuCover = { additionalHorizontalRefs, verticalRef: verticalCoverRef } as const;
  const selected = { coverRef, dayuCover };
  const f = await fixture(t);
  await f.port.prepareDraft(f.tabId, { authorId, draft: { ...draft, ...selected } });
  await f.humanWrite();
  await f.humanPickLayout({ horizontal: [f.cover, f.otherCover, f.thirdCover], vertical: f.verticalCover });
  const preview = f.editor.locator('#preview-horizontal img').nth(1);
  await preview.evaluate(async (image: HTMLImageElement, source) => { image.src = source; await image.decode(); }, f.thirdCover);
  assert.equal((await f.port.inspect(f.tabId, undefined, selected)).finalRef, undefined,
    'a preview thumbnail with different pixels cannot confirm the selected three cover images');
  await preview.evaluate(async (image: HTMLImageElement, source) => { image.src = source; await image.decode(); }, f.otherCover);
  await f.editor.locator('#preview-vertical img').evaluate(image => image.remove());
  assert.equal((await f.port.inspect(f.tabId, undefined, selected)).finalRef, undefined,
    'an extended-cover selection requires its vertical preview image to remain visible');
  await f.editor.locator('#preview-vertical').evaluate(group => {
    const source = document.querySelector('#vertical-cover')!.cloneNode(true);
    group.append(source);
  });
  await f.editor.locator('#preview-vertical img').evaluate(image => (image as HTMLImageElement).decode());
  const ready = await f.port.inspect(f.tabId, undefined, selected);
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
});

test('Dayu binds the selected cover set only from dedicated labelled groups in the same original list row', native, async t => {
  const dayuCover = { additionalHorizontalRefs, verticalRef: verticalCoverRef } as const;
  const selected = { coverRef, dayuCover };
  const f = await fixture(t, { listCoverEvidence: { horizontal: [coverRef, ...additionalHorizontalRefs], vertical: verticalCoverRef } });
  await f.port.prepareDraft(f.tabId, { authorId, draft: { ...draft, ...selected } });
  await f.humanWrite();
  await f.humanPickLayout({ horizontal: [f.cover, f.otherCover, f.thirdCover], vertical: f.verticalCover });
  const ready = await f.port.inspect(f.tabId, undefined, selected);
  assert.ok(ready.finalRef, JSON.stringify(ready.probe));
  await f.editor.locator('#final').evaluate((button, list) => button.addEventListener('click', () => {
    setTimeout(() => location.assign(list), 160);
  }), DAYU_LIST_URL);
  assert.equal(await f.port.dispatch(f.tabId, ready.finalRef!, probe => verifies(probe) &&
    JSON.stringify(probe.dayuCover) === JSON.stringify(dayuCover), undefined, async () => {}), 'verified_dispatch');
  await f.editor.waitForURL(DAYU_LIST_URL);
  await f.editor.locator('[aria-label="横版封面"] img,[aria-label="竖版封面"] img').evaluateAll(images =>
    Promise.all(images.map(image => (image as HTMLImageElement).decode())));
  const list = (await f.port.inspect(f.tabId, undefined, selected)).probe;
  assert.equal(list.kind, 'list');
  assert.equal(list.fromOriginalDispatch, true);
  assert.equal(list.items[0].articleId, articleId);
  assert.equal(list.items[0].dayuCover && JSON.stringify(list.items[0].dayuCover), JSON.stringify(dayuCover));
  assert.equal(list.items[0].bodyCoverCount, 0);
});

test('Dayu does not bind an extended cover receipt from an ordinary thumbnail or cover groups outside the row', native, async t => {
  const dayuCover = { additionalHorizontalRefs, verticalRef: verticalCoverRef } as const;
  const selected = { coverRef, dayuCover };
  for (const options of [{ listGenericCoverOnly: true }, {
    listCoverEvidence: { horizontal: [coverRef, ...additionalHorizontalRefs], vertical: verticalCoverRef }, listCoverEvidenceOutsideRow: true,
  }]) {
    const f = await fixture(t, options);
    await f.port.prepareDraft(f.tabId, { authorId, draft: { ...draft, ...selected } });
    await f.humanWrite();
    await f.humanPickLayout({ horizontal: [f.cover, f.otherCover, f.thirdCover], vertical: f.verticalCover });
    const ready = await f.port.inspect(f.tabId, undefined, selected);
    assert.ok(ready.finalRef, JSON.stringify(ready.probe));
    await f.editor.locator('#final').evaluate((button, list) => button.addEventListener('click', () => {
      setTimeout(() => location.assign(list), 160);
    }), DAYU_LIST_URL);
    assert.equal(await f.port.dispatch(f.tabId, ready.finalRef!, verifies, undefined, async () => {}), 'verified_dispatch');
    await f.editor.waitForURL(DAYU_LIST_URL);
    await f.editor.locator('article[data-article-id] img').evaluateAll(images =>
      Promise.all(images.map(image => (image as HTMLImageElement).decode())));
    const list = (await f.port.inspect(f.tabId, undefined, selected)).probe;
    assert.equal(list.kind, 'list');
    assert.equal(list.fromOriginalDispatch, true);
    assert.equal(list.items[0].coverRef, undefined);
    assert.equal(list.items[0].dayuCover, undefined);
    assert.equal(list.items[0].body, undefined);
  }
});
