import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import type { Page } from 'playwright-core';
import { PageTools } from './connection.ts';
import type { UploadPayload } from './connection.ts';
import { CNBLOGS_EDITOR_URL, CNBLOGS_LIST_URL, cnblogsPublicPostUrl, cnblogsPublishingPort } from './index.ts';
import type { CnblogsEditorProbe } from './index.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const isolated = { skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 35_000 };
const authorId = 'fixtureoperator';
const articleId = '16240968';
const savedUrl = `${CNBLOGS_EDITOR_URL}/${articleId}`;
const articleUrl = cnblogsPublicPostUrl(authorId, articleId)!;
const postedAt = Date.parse('2026-11-18T22:33:15+08:00');
const title = '原稿 标题';
const body = '# 开头\n\n外链 ![已有图片](https://example.invalid/test.png)\n\n```js\n  x = 1;\n```\n';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zg1sAAAAASUVORK5CYII=', 'base64');
const draft = { title, body: body.replaceAll('\n', '\r\n'), bodyFormat: 'markdown' as const };
const owner = `<header><a href="https://www.cnblogs.com/${authorId}/">我的博客</a></header>`;
const markdownEditor = `<div class="CodeMirror"><textarea id="markdown" aria-label="Markdown"></textarea></div>
  <script>const wrapper=document.querySelector('.CodeMirror'), input=wrapper.firstElementChild;
  wrapper.CodeMirror={getWrapperElement:()=>wrapper,getInputField:()=>input,getValue:()=>input.value,getOption:()=>false,
    posFromIndex:value=>value,indexFromPos:value=>value,focus:()=>input.focus(),
    setSelection:(from,to)=>input.setSelectionRange(from,to),getCursor:edge=>edge==='from'?input.selectionStart:input.selectionEnd};</script>`;
function editorFixture(preset: 'codemirror' | 'textarea', saveDraft = false) {
  return `${owner}<aside><textarea placeholder="旁栏正文">其他稿件</textarea><button id="aside-send">发布</button></aside>
    <main><input id="title" placeholder="请输入标题">
    ${preset === 'codemirror' ? markdownEditor : '<textarea id="markdown" placeholder="请输入正文"></textarea>'}
    <button id="publish">发布</button><button id="save">保存草稿</button><button id="schedule">定时发布</button></main>
    <script>
    window.fixture=[];window.inputs=[];
    for(const id of ['aside-send','publish','save','schedule'])document.getElementById(id).onclick=event=>fixture.push([id,event.isTrusted]);
    document.getElementById('title').oninput=event=>inputs.push(['title',event.isTrusted]);
    document.getElementById('markdown').oninput=event=>{
      inputs.push(['body',event.isTrusted]);
      if (${saveDraft} && !window.didCreate && location.pathname==='/posts/edit' && event.target.value===${JSON.stringify(body)}) {
        window.didCreate=true;
        fetch('/fixture-autosave',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
          title:document.getElementById('title').value,body:event.target.value,
        })}).then(response=>{
          if(response.status===201) {
            history.replaceState(null,'','/posts/edit/${articleId}');
            document.getElementById('publish').innerText='发布草稿';
          }
        });
      }
    };
    </script>`;
}

const row = (id: string, statusText: string, moment: string, url = `${CNBLOGS_EDITOR_URL}/${id}`, headline = title) =>
  `<tr><td><a href="${url}">${headline}</a></td><td>${moment}</td><td>${statusText}</td></tr>`;
const list = (rows: string) => `${owner}<main><table><thead><tr><th>标题</th><th>发布时间</th><th>发布状态</th></tr></thead>
  <tbody>${rows}</tbody></table></main>`;

async function fixture(t: TestContext, options: { codemirror?: boolean; autosave?: boolean; loadUpload?: (ref: string) => Promise<UploadPayload> } = {}) {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  let listRows = row('13240964', '未发布', '2026-11-17 21:32') + row('13240968', '已定时', '2026-11-18 22:33');
  const home = editorFixture(options.codemirror ? 'codemirror' : 'textarea', options.autosave);
  await context.route('**/*', route => {
    const address = route.request().url();
    if (route.request().method() === 'POST' && address === 'https://i.cnblogs.com/fixture-autosave') {
      return route.fulfill({ status: 201, headers: { location: `/posts/edit/${articleId}` } });
    }
    const content = address === CNBLOGS_EDITOR_URL || address === savedUrl ? home : address === CNBLOGS_LIST_URL || address.endsWith('/posts?status=published')
      ? list(listRows) : null;
    return content ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: content }) : route.abort();
  });
  const editor = await context.newPage(), management = await context.newPage();
  await Promise.all([editor.goto(CNBLOGS_EDITOR_URL), management.goto(CNBLOGS_LIST_URL)]);
  const tools = new PageTools(browser, context, () => {}, 2300, options.loadUpload);
  t.after(() => tools.close());
  const port = cnblogsPublishingPort(tools);
  const tabs = (await tools.execute('tabs_list', {})).data as { tabId: number; url: string }[];
  const editTab = tabs.find(tab => tab.url === CNBLOGS_EDITOR_URL)?.tabId;
  const listTab = tabs.find(tab => tab.url === CNBLOGS_LIST_URL)?.tabId;
  assert.ok(editTab && listTab);
  return { editor, management, tools, port, editTab, listTab, setList(rows: string) { listRows = rows; } };
}

test('the protected blog publication port cannot be constructed from generic browser commands', () => {
  assert.throws(() => cnblogsPublishingPort({ closed: false, execute: async () => ({ ok: true, text: '' }), close: async () => {} }),
    { code: 'publishing_driver_unavailable' });
  assert.equal(cnblogsPublicPostUrl('someone/evil', articleId), null);
});

test('isolated Chrome publishes only the exact original CodeMirror draft after same-DOM auto-save and a single permit', isolated, async t => {
  const { editor, management, tools, port, editTab, listTab, setList } = await fixture(t, { codemirror: true, autosave: true });
  assert.equal((await port.inspect(editTab)).finalRef, undefined);
  let guards = 0;
  const input = { authorId, draft, beforeMutation: async () => { guards++; } };
  await assert.rejects(port.prepareDraft(editTab, { ...input, authorId: 'somebodyelse' }), { code: 'publication_editor_content_mismatch' });
  await assert.rejects(port.prepareDraft(editTab, { ...input, beforeMutation: async () => { throw new Error('lease lost'); } }), /lease lost/);
  await assert.rejects(port.prepareDraft(editTab, { ...input, assertWriteWindow: () => { throw new Error('expired'); } }), /expired/);
  await assert.deepEqual(await editor.evaluate('window.inputs'), []);
  await editor.goto(savedUrl);
  await assert.rejects(port.prepareDraft(editTab, input), { code: 'publication_editor_content_mismatch' });
  assert.equal((await port.inspect(editTab)).finalRef, undefined);
  await editor.goto(CNBLOGS_EDITOR_URL);
  const baseline = (await port.inspect(listTab)).probe;
  assert.equal(baseline.kind, 'list');
  assert.equal(baseline.ready, true);
  assert.deepEqual(baseline.items.map(item => [item.articleId, item.status, item.postedAt]), [
    ['13240964', 'draft', undefined], ['13240968', 'unknown', undefined],
  ]);
  guards = 0;
  const prepared = await port.prepareDraft(editTab, input);
  assert.equal(prepared.authorId, authorId);
  assert.equal(prepared.title, title);
  assert.equal(prepared.body, body);
  assert.equal(guards, 2);
  assert.equal(await editor.locator('aside textarea').inputValue(), '其他稿件');
  const entries: [string, boolean][] = await editor.evaluate('window.inputs');
  assert.ok(entries.some(([name]) => name === 'title') && entries.some(([name]) => name === 'body'));
  assert.ok(entries.every(([, trusted]) => trusted));
  await editor.waitForURL(savedUrl);
  const first = await port.inspect(editTab);
  assert.ok(first.finalRef);
  assert.equal(first.probe.kind, 'editor');
  assert.equal(first.probe.draftId, articleId);
  assert.equal(first.probe.url, savedUrl);
  assert.equal(first.probe.finalLabel, '发布草稿');
  assert.equal((await tools.execute('click', { tabId: editTab, ref: first.finalRef })).code, 'tool_not_allowed');
  const verify = (probe: CnblogsEditorProbe) => probe.authorId === authorId && probe.title === title && probe.body === body &&
    probe.draftId === articleId && probe.finalLabel === '发布草稿';
  assert.equal(await port.dispatch(listTab, first.finalRef, verify), 'not_dispatched');
  assert.equal(await port.dispatch(editTab, first.finalRef, verify, undefined, async () => { throw new Error('approve first'); }), 'not_dispatched');
  assert.deepEqual(await editor.evaluate('window.fixture'), []);
  const final = await port.inspect(editTab);
  assert.ok(final.finalRef);
  let permits = 0;
  assert.equal(await port.dispatch(editTab, final.finalRef, verify, undefined, async () => { permits++; }), 'verified_dispatch');
  assert.equal(await port.dispatch(editTab, final.finalRef, verify), 'not_dispatched');
  assert.equal((await port.inspect(editTab)).finalRef, undefined);
  assert.equal(permits, 1);
  assert.deepEqual(await editor.evaluate('window.fixture'), [['publish', true]]);

  setList(row(articleId, '已发布', '<time datetime="2026-11-18T22:33:15+08:00">2026-11-18 22:33</time>', articleUrl) +
    row('13240964', '审核中', '<time datetime="2026-11-18T22:33:15">2026-11-18 22:33</time>') +
    row('13240968', '已驳回', '2026-11-18 22:33'));
  await management.reload();
  const receipt = (await port.inspect(listTab)).probe;
  assert.equal(receipt.kind, 'list');
  assert.equal(receipt.ready, true);
  assert.deepEqual(receipt.items[0], { authorId, articleId, title, status: 'published', postedAt, url: articleUrl });
  assert.deepEqual(receipt.items.slice(1).map(item => [item.articleId, item.status, item.postedAt]), [
    ['13240964', 'submitted', undefined], ['13240968', 'rejected', undefined],
  ]);
  await management.goto(CNBLOGS_LIST_URL + '?status=published');
  await assert.rejects(port.inspect(listTab), { code: 'identity_wrong_site' });
});

test('isolated Chrome stops changed native textarea proofs and blocks pointer-sequence injection', isolated, async t => {
  const { editor, port, editTab } = await fixture(t);
  const input = { authorId, draft, beforeMutation: async () => {} };
  await editor.locator('#markdown').fill('现有草稿');
  await assert.rejects(port.prepareDraft(editTab, input), { code: 'publication_editor_content_mismatch' });
  await editor.reload();
  await assert.rejects(port.prepareDraft(editTab, { ...input, beforeMutation: async () => {
    await editor.locator('#title').evaluate(node => node.replaceWith(node.cloneNode(true)));
  } }), { code: 'publication_editor_content_mismatch' });
  assert.deepEqual(await editor.evaluate('window.inputs'), []);
  await editor.reload();
  await editor.locator('main').evaluate(main => main.setAttribute('data-editor-mode', '富文本编辑器'));
  await assert.rejects(port.prepareDraft(editTab, input), { code: 'publication_editor_content_mismatch' });
  await editor.reload();
  await editor.locator('main').evaluate(main => main.replaceWith(...main.childNodes));
  await assert.rejects(port.prepareDraft(editTab, input), { code: 'publication_editor_content_mismatch' });
  await editor.reload();
  const draftProof = await port.prepareDraft(editTab, input);
  assert.equal(draftProof.body, body);
  assert.equal(draftProof.draftId, undefined);
  const first = await port.inspect(editTab);
  assert.ok(first.finalRef);
  const verify = (probe: CnblogsEditorProbe) => probe.authorId === authorId && probe.title === title && probe.body === body && probe.finalLabel === '发布';
  await editor.locator('#publish').evaluate(node => node.replaceWith(node.cloneNode(true)));
  assert.equal(await port.dispatch(editTab, first.finalRef, verify, undefined, async () => assert.fail('target changed before permit')), 'not_dispatched');

  await editor.reload();
  await port.prepareDraft(editTab, input);
  const second = await port.inspect(editTab);
  assert.ok(second.finalRef);
  await editor.locator('#publish').evaluate(node => node.addEventListener('pointerdown', () => {
    (document.getElementById('markdown') as HTMLTextAreaElement).value = '竞态修改';
    (node as HTMLElement).click();
  }));
  assert.equal(await port.dispatch(editTab, second.finalRef, verify, undefined, async () => {}), 'unknown');
  assert.equal((await port.inspect(editTab)).finalRef, undefined);
  assert.deepEqual(await editor.evaluate('window.fixture'), []);
});

test('isolated Chrome never treats a rebind or unrelated POST as the new blog draft', isolated, async t => {
  const { editor, port, editTab } = await fixture(t);
  let writes = 0;
  const input = { authorId, draft, beforeMutation: async () => { writes++; } };
  await editor.locator('#title').evaluate(node => node.addEventListener('input', () => {
    history.replaceState(null, '', '/posts/edit/16240968');
  }, { once: true }));
  await assert.rejects(port.prepareDraft(editTab, input), { code: 'publication_editor_content_mismatch' });
  assert.equal(writes, 1);
  assert.equal(await editor.locator('#markdown').inputValue(), '');
  assert.equal((await port.inspect(editTab)).finalRef, undefined);

  for (const knownId of [false, true]) {
    await editor.goto(CNBLOGS_EDITOR_URL);
    await editor.locator('#title').evaluate((node, { title, knownId }) => node.addEventListener('input', () => {
      if ((node as HTMLInputElement).value !== title) return;
      void fetch('/fixture-autosave', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: knownId ? title : '另一个记录', body: '' }) }).then(response => {
        if (response.status === 201) history.replaceState(null, '', '/posts/edit/16240968');
      });
    }), { title, knownId });
    writes = 0;
    await assert.rejects(port.prepareDraft(editTab, { ...input, previousArticleIds: knownId ? [articleId] : [], beforeMutation: async () => {
      writes++;
      if (writes === 2) await editor.waitForURL(savedUrl);
    } }), { code: 'publication_editor_content_mismatch' });
    assert.equal(await editor.locator('#markdown').inputValue(), '');
    assert.equal((await port.inspect(editTab)).finalRef, undefined);
  }
});

function mockImagePastes(editor: Page, images: readonly string[]) {
  return editor.evaluate(markdown => {
    const target = document.querySelector<HTMLTextAreaElement>('#markdown')!;
    const state = window as typeof window & { uploaded: unknown[] };
    state.uploaded = [];
    target.addEventListener('paste', async event => {
      event.preventDefault();
      const file = event.clipboardData?.files[0];
      if (!file || event.clipboardData?.files.length !== 1 || target.selectionStart !== target.value.length) return;
      const index = state.uploaded.length;
      state.uploaded.push([file.name, file.type, Array.from(new Uint8Array(await file.arrayBuffer()))]);
      target.value += '\n' + markdown[index] + '\n';
    });
  }, images);
}

test('isolated Chrome supplies only ordered workspace files and reads exact Markdown before one final click', isolated, async t => {
  const refs = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
  let jpeg: Buffer;
  const images = ['![一](https://img2024.cnblogs.com/blog/123/202611/first.png =120x80)',
    '![二](https://img2024.cnblogs.com/blog/123/202611/second.jpg)'];
  const loaded: string[] = [];
  const { port, editor, editTab } = await fixture(t, { codemirror: true, loadUpload: async ref => {
    loaded.push(ref);
    return { name: 'workspace-image', mimeType: ref === refs[0] ? 'image/png' : 'image/jpeg', buffer: ref === refs[0] ? png : jpeg };
  } });
  jpeg = Buffer.from(await editor.evaluate(() => document.createElement('canvas').toDataURL('image/jpeg').split(',')[1]), 'base64');
  await mockImagePastes(editor, images);
  let guards = 0;
  const prepared = await port.prepareDraft(editTab, { authorId, draft: { ...draft, imageRefs: refs, imageRequirement: 'required' },
    beforeMutation: async () => { guards++; } });
  const expected = body + '\n\n' + images.join('\n\n');
  assert.deepEqual(loaded, refs);
  assert.equal(guards, 4);
  assert.equal(prepared.body, expected);
  assert.deepEqual(prepared.uploadedImages, refs.map((ref, index) => ({ ref, markdown: images[index] })));
  assert.deepEqual(await editor.evaluate('window.uploaded'), [
    ['jaryn-image-1.png', 'image/png', [...png]], ['jaryn-image-2.jpg', 'image/jpeg', [...jpeg]],
  ]);
  const { finalRef } = await port.inspect(editTab);
  assert.ok(finalRef);
  const verify = (probe: CnblogsEditorProbe) => probe.body === expected;
  assert.equal(await port.dispatch(editTab, finalRef, verify), 'verified_dispatch');
  assert.equal(await port.dispatch(editTab, finalRef, verify), 'not_dispatched');
  assert.deepEqual(await editor.evaluate('window.fixture'), [['publish', true]]);

});

test('isolated Chrome refuses an uploaded image link outside the original provider', isolated, async t => {
  const ref = '00000000-0000-4000-8000-000000000001';
  const { port, editor, editTab } = await fixture(t, { loadUpload: async () => ({
    name: 'fixture.png', mimeType: 'image/png', buffer: png,
  }) });
  await mockImagePastes(editor, ['![一](https://img2024.cnblogs.com.example.test/blog/123/202611/foreign.png)']);
  await assert.rejects(port.prepareDraft(editTab, { authorId, draft: { ...draft, imageRefs: [ref] },
    beforeMutation: async () => {} }), { code: 'publication_media_unverified' });
  assert.equal((await port.inspect(editTab)).finalRef, undefined);
  assert.deepEqual(await editor.evaluate('window.fixture'), []);
});
