import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { PageTools } from './connection.ts';
import { WEIBO_EDITOR_URL, weiboAuthorPostsUrl, weiboPublishingPort } from './index.ts';
import type { WeiboEditorProbe } from './index.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const authorId = '567890123';
const otherAuthorId = '999990123';
const originalId = 'Mprev1234';
const postedId = 'Mnew12345';
const reappearedId = 'Molder123';
const privateId = 'Mlimit123';
const postedAt = Date.parse('2026-11-18T22:33:15+08:00');
const listUrl = weiboAuthorPostsUrl(authorId);
const plain = '第一段记录核对步骤。\n\n第二段保留原始结果。 https://example.invalid/record';
const fileId = '751a070b-3b1c-47cd-bebf-ece175f3a794';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1kAAAAASUVORK5CYII=', 'base64');
const pngUrl = `data:image/png;base64,${png.toString('base64')}`;
const owner = `<header><a href="/u/${authorId}">原发布账号</a></header>`;
const style = '<style>textarea{display:block;width:450px;height:65px} img{width:28px;height:28px}</style>';
const editor = `${style}${owner}<article><textarea id="comment">其他草稿</textarea><button id="comment-send">发送</button></article>
  <div class="woo-panel-main _publishCard_fixture">
    <textarea id="composer" placeholder="有什么新鲜事想分享给大家？"></textarea>
    <input id="photos" type="file" multiple accept="image/png" hidden>
    <span class="_iconitem_fixture"><span class="woo-picture"><img src="${pngUrl}"></span></span>
    <div class="Pic_list"></div><button id="send">发送</button>
  </div><textarea id="unrelated">不应写入</textarea>
  <script>
    window.events=[];
    document.querySelector('#comment-send').onclick=()=>events.push('comment');
    document.querySelector('#composer').oninput=event=>events.push(event.isTrusted?'input':'untrusted-input');
    document.querySelector('#photos').onchange=event=>{
      events.push('files');
      const previews=document.querySelector('.Pic_list');
      previews.replaceChildren(...Array.from(event.target.files, file=>{
        const image=new Image(); image.src=URL.createObjectURL(file); return image;
      }));
    };
    document.querySelector('#send').onclick=event=>events.push(event.isTrusted?'send':'untrusted-send');
  </script>`;

function listCard(uid: string, postId: string, contents: string, other = '', publication = '刚刚', timeAttr = '', visibility = '') {
  return `<article><header class="Feed_head"><a href="/u/${uid}">微博账号</a><a href="/${uid}/${postId}" ${timeAttr}>${publication}</a>${visibility}</header>
    <div class="wbpro-feed-content"><div class="_wbtext_fixture">${contents}</div></div>${other}</article>`;
}
const rendered = `第一段记录核对步骤。<br><br>第二段保留原始结果。 <a href="https://weibo.cn/sinaurl?u=${encodeURIComponent('https://example.invalid/record')}">网页链接</a>`;
const expanded = `<span id="expand-post" role="button">展开全文</span>`;
const listBody = (posted: boolean) => `${style}${owner}<p role="alert">发布成功</p><main>
  ${listCard(authorId, originalId, '既有帖 ... <span id="expand-other" role="button">展开</span>')}
  ${listCard(otherAuthorId, 'Mnon12345', rendered)}
  ${posted ? listCard(authorId, postedId, `第一段记录核对步骤。 ... ${expanded}`, `<div class="picture"><img src="${pngUrl}"></div>`,
    '<time datetime="2026-11-18T22:33:15+08:00">刚刚</time>') : ''}
  ${posted ? listCard(authorId, 'Mquote123', rendered, '<div class="Feed_retweet">转发引用</div>') : ''}
  ${posted ? listCard(authorId, reappearedId, rendered, `<div class="picture"><img src="${pngUrl}"></div>`, '昨天', `data-time="${(postedAt - 86_400_000) / 1000}"`) : ''}
  ${posted ? listCard(authorId, privateId, rendered, '', '刚刚', `date="${postedAt}"`, '<span title="仅自己可见">仅自己可见</span>') : ''}
  </main><script>window.expansions=[]; document.querySelector('#expand-other').onclick=()=>expansions.push('old');
  const expand=document.querySelector('#expand-post'); if(expand) expand.onclick=event=>{
    if(event.isTrusted){ expansions.push('post'); expand.parentElement.innerHTML=${JSON.stringify(rendered)}; }
  };</script>`;

const opts = { skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 35_000 };
const draft = { title: '留档名不写入编辑器', body: plain, bodyFormat: 'plain' as const, imageRefs: [fileId] };

test('protected Weibo port requires the native browse connection and stable account ID', () => {
  assert.throws(() => weiboPublishingPort({ closed: false, execute: async () => ({ ok: true, text: '' }), close: async () => {} }),
    { code: 'publishing_driver_unavailable' });
  assert.throws(() => weiboAuthorPostsUrl('1/12345'));
  assert.throws(() => weiboAuthorPostsUrl('0567890123'));
});

test('isolated Chrome binds one Weibo draft and trusted image upload to one guarded publish click and the full card', opts, async t => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  let posted = false;
  let previewFetches = 0;
  const cdnPreview = 'https://wx1.sinaimg.cn/local-test.png';
  await context.route('**/*', route => {
    const address = route.request().url();
    if (address === cdnPreview) {
      if (route.request().resourceType() === 'fetch') previewFetches++;
      return route.fulfill({ contentType: 'image/png', body: png, headers: { 'access-control-allow-origin': '*' } });
    }
    const body = address === WEIBO_EDITOR_URL ? editor : [listUrl, listUrl + '?from=other'].includes(address) ? listBody(posted) : null;
    return body ? route.fulfill({ contentType: 'text/html; charset=utf-8', body }) : route.abort();
  });
  const page = await context.newPage(), works = await context.newPage();
  await Promise.all([page.goto(WEIBO_EDITOR_URL), works.goto(listUrl)]);
  const loaded: string[] = [];
  const tools = new PageTools(browser, context, () => {}, 2200, async id => {
    loaded.push(id);
    assert.equal(id, fileId.toUpperCase());
    return { name: '已授权照片.png', mimeType: 'image/png', buffer: png };
  });
  t.after(() => tools.close());
  const port = weiboPublishingPort(tools);
  const tabs = (await tools.execute('tabs_list', {})).data as { tabId: number; url: string }[];
  const tab = tabs.find(entry => entry.url === WEIBO_EDITOR_URL)?.tabId;
  const baselineTab = tabs.find(entry => entry.url === listUrl)?.tabId;
  assert.ok(tab && baselineTab);
  const baseline = (await port.inspect(baselineTab)).probe;
  assert.equal(baseline.kind, 'list');
  assert.equal(baseline.authorId, authorId);
  assert.equal(baseline.ready, true);
  assert.equal(baseline.items.length, 1);
  assert.deepEqual(baseline.items[0], { articleId: originalId, authorId, url: `https://weibo.com/${authorId}/${originalId}`,
    body: null, imageCount: 0, collapsedPrefix: '既有帖' });
  assert.equal((await port.inspect(tab)).finalRef, undefined);
  let guards = 0;
  const input = { authorId, draft: { ...draft, body: plain.replaceAll('\n', '\r\n'), imageRefs: [fileId.toUpperCase()] },
    beforeMutation: async () => { guards++; } };
  await assert.rejects(port.prepareDraft(tab, { ...input, authorId: otherAuthorId }), { code: 'publication_editor_content_mismatch' });
  assert.deepEqual(loaded, []);
  await assert.rejects(port.prepareDraft(tab, { ...input, beforeMutation: async () => { throw new Error('no write until lease'); } }), /no write until lease/);
  await assert.rejects(port.prepareDraft(tab, { ...input, assertWriteWindow: () => { throw new Error('window closed'); } }), /window closed/);
  await assert.rejects(port.prepareDraft(tab, { ...input, beforeMutation: async () => {
    await page.locator('#composer').evaluate(node => node.replaceWith(node.cloneNode(true)));
  } }), { code: 'publication_editor_content_mismatch' });
  assert.deepEqual(await page.evaluate('window.events'), []);
  await page.reload();
  await page.locator('.Pic_list').evaluate((root, src) => { const image=new Image(); image.src=src; root.append(image); }, pngUrl);
  await assert.rejects(port.prepareDraft(tab, input), { code: 'publication_editor_content_mismatch' });
  await page.reload();
  await page.locator('#photos').evaluate(upload => upload.addEventListener('change', () => {
    const decoy = document.createElement('canvas');
    const canvas = decoy.getContext('2d')!;
    canvas.fillStyle = 'red'; canvas.fillRect(0, 0, decoy.width, decoy.height);
    document.querySelector('.Pic_list img')!.setAttribute('src', decoy.toDataURL('image/png'));
  }));
  await assert.rejects(port.prepareDraft(tab, input), { code: 'publication_editor_media_unverified' });
  assert.equal(await page.locator('#photos').evaluate(node => (node as HTMLInputElement).files?.length), 1);
  assert.equal((await port.inspect(tab)).finalRef, undefined);
  await page.reload();
  await page.locator('#photos').evaluate((upload, source) => upload.addEventListener('change', () => {
    document.querySelector('.Pic_list img')!.setAttribute('src', source);
  }), cdnPreview);
  await assert.rejects(port.prepareDraft(tab, input), { code: 'publication_editor_media_unverified' });
  assert.equal(previewFetches, 0);
  assert.equal((await port.inspect(tab)).finalRef, undefined);
  await page.reload();
  guards = 0;
  const result = await port.prepareDraft(tab, input);
  assert.equal(guards, 2);
  assert.equal(result.body, plain);
  assert.deepEqual(result.imageRefs, [fileId.toUpperCase()]);
  assert.equal(result.blocking, false);
  assert.equal(await page.inputValue('#comment'), '其他草稿');
  assert.equal(await page.inputValue('#unrelated'), '不应写入');
  const preparedEvents: string[] = await page.evaluate('window.events');
  assert.match(preparedEvents.join(','), /^(?:input,)+files$/);

  const verify = (probe: WeiboEditorProbe) => probe.authorId === authorId && probe.body === plain && probe.imageRefs[0] === fileId.toUpperCase();
  const prepared = await port.inspect(tab);
  assert.ok(prepared.finalRef);
  assert.equal((await tools.execute('click', { tabId: tab, ref: prepared.finalRef })).code, 'tool_not_allowed');
  assert.equal(await port.dispatch(baselineTab, prepared.finalRef, verify), 'not_dispatched');
  // Same-alt preview replacement with the same source loses browser attachment proof.
  await page.locator('.Pic_list img').evaluate(node => { (window as unknown as { fixtureImage?: Element }).fixtureImage=node; node.replaceWith(node.cloneNode()); });
  const drifted = await port.inspect(tab);
  assert.equal(drifted.finalRef, undefined);
  assert.equal(drifted.probe.kind, 'editor');
  assert.deepEqual(drifted.probe.imageRefs, []);
  assert.equal(drifted.probe.blocking, true);
  await page.locator('.Pic_list img').evaluate(node => node.replaceWith((window as unknown as { fixtureImage: Element }).fixtureImage));

  const final = await port.inspect(tab);
  assert.ok(final.finalRef);
  let permits = 0;
  assert.equal(await port.dispatch(tab, final.finalRef, verify, undefined, async () => {
    assert.deepEqual(await page.evaluate('window.events'), preparedEvents);
    permits++;
  }), 'verified_dispatch');
  assert.equal(permits, 1);
  assert.equal(await port.dispatch(tab, final.finalRef, verify), 'not_dispatched');
  assert.equal((await port.inspect(tab)).finalRef, undefined);
  assert.deepEqual(await page.evaluate('window.events'), [...preparedEvents, 'send']);

  posted = true;
  await works.reload();
  const folded = (await port.inspect(baselineTab)).probe;
  assert.equal(folded.kind, 'list');
  assert.equal(folded.ready, true);
  assert.deepEqual(folded.items.map(item => item.articleId), [originalId, postedId, 'Mquote123', reappearedId, privateId]);
  assert.equal(folded.items[2].body, null);
  assert.equal(folded.items[0].publishedAt, undefined);
  assert.equal(folded.items[1].publishedAt, postedAt);
  assert.equal(folded.items[3].publishedAt, postedAt - 86_400_000);
  assert.equal(folded.items[3].body, plain);
  assert.equal(folded.items[4].body, null);
  assert.equal(folded.items[1].body, null);
  assert.equal(folded.items[1].collapsedPrefix, '第一段记录核对步骤。');
  assert.equal(await port.expand(baselineTab, otherAuthorId, postedId), false);
  assert.equal(await port.expand(baselineTab, authorId, 'Mnot12345'), false);
  assert.equal(await port.expand(baselineTab, authorId, postedId), true);
  assert.deepEqual(await works.evaluate('window.expansions'), ['post']);
  const receipt = (await port.inspect(baselineTab)).probe;
  assert.equal(receipt.kind, 'list');
  assert.deepEqual(receipt.items[1], { articleId: postedId, authorId, url: `https://weibo.com/${authorId}/${postedId}`, body: plain,
    imageCount: 1, publishedAt: postedAt });
  await works.goto(listUrl + '?from=other');
  await assert.rejects(port.inspect(baselineTab), { code: 'identity_wrong_site' });
});

test('isolated Chrome keeps a denied or drifted Weibo submission from clicking, including before authorization', opts, async t => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', route => route.request().url() === WEIBO_EDITOR_URL
    ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: editor }) : route.abort());
  const page = await context.newPage();
  await page.goto(WEIBO_EDITOR_URL);
  const tools = new PageTools(browser, context, () => {}, 2200);
  t.after(() => tools.close());
  const port = weiboPublishingPort(tools);
  const [{ tabId }] = (await tools.execute('tabs_list', {})).data as { tabId: number }[];
  const input = { authorId, draft: { ...draft, imageRefs: [] }, beforeMutation: async () => {} };
  await page.locator('body').evaluate(body => {
    const warning=document.createElement('div'); warning.id='access'; warning.setAttribute('role','dialog'); warning.innerText='请先登录'; body.append(warning);
  });
  await assert.rejects(port.prepareDraft(tabId, input), { code: 'publication_editor_content_mismatch' });
  await page.locator('#access').evaluate(warning => warning.remove());
  await page.locator('.woo-panel-main').evaluate(composer => {
    const audience=document.createElement('button'); audience.id='audience'; audience.setAttribute('data-visibility','private');
    audience.innerText='仅自己可见'; composer.append(audience);
  });
  await assert.rejects(port.prepareDraft(tabId, input), { code: 'publication_editor_content_mismatch' });
  await page.locator('#audience').evaluate(audience => {
    audience.setAttribute('data-visibility','public'); (audience as HTMLElement).innerText='公开';
  });
  await assert.rejects(port.prepareDraft(tabId, { ...input, draft }), { code: 'publication_editor_media_unverified' });
  await port.prepareDraft(tabId, input);
  const verify = (probe: WeiboEditorProbe) => probe.authorId === authorId && probe.body === plain && !probe.imageRefs.length;
  const first = await port.inspect(tabId);
  assert.ok(first.finalRef);
  const denied = await port.dispatch(tabId, first.finalRef, verify, undefined, async () => { throw new Error('denied by durable authority'); });
  assert.equal(denied, 'not_dispatched');
  assert.match((await page.evaluate<string[]>('window.events')).join(','), /^input(?:,input)*$/);
  const replaced = await port.inspect(tabId);
  assert.ok(replaced.finalRef);
  await page.locator('#send').evaluate(node => node.replaceWith(node.cloneNode(true)));
  const stale = await port.dispatch(tabId, replaced.finalRef, verify, undefined, async () => assert.fail('stale target touched permit'));
  assert.equal(stale, 'not_dispatched');

  await page.reload();
  await port.prepareDraft(tabId, input);
  const fresh = await port.inspect(tabId);
  assert.ok(fresh.finalRef);
  const injected = await port.dispatch(tabId, fresh.finalRef, verify, undefined, async () => {
    await page.locator('#send').evaluate(node => (node as HTMLButtonElement).click());
    throw new Error('authorization unavailable');
  });
  assert.equal(injected, 'not_dispatched');
  const ready = await port.inspect(tabId);
  assert.ok(ready.finalRef);
  await page.locator('#send').evaluate(node => {
    node.addEventListener('pointerdown', () => {
      (document.querySelector('#composer') as HTMLTextAreaElement).value='写入竞态';
      (node as HTMLButtonElement).click();
    });
  });
  assert.equal(await port.dispatch(tabId, ready.finalRef, verify, undefined, async () => {}), 'unknown');
  assert.equal((await port.inspect(tabId)).finalRef, undefined);
  assert.match((await page.evaluate<string[]>('window.events')).join(','), /^input(?:,input)*$/);
});
