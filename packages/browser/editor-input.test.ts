import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import type { Page } from 'playwright-core';
import { editorFormattingSourceValid, fillEditorInput } from './editor-input.ts';
import type { EditorInputOptions } from './editor-input.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const native = { skip: !executablePath && 'set JARYN_BROWSER_TEST_EXECUTABLE to local Chrome', timeout: 20_000 };

async function open(t: TestContext, markup: string) {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain', '--disable-background-networking'],
    env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(markup);
  return page;
}

function options(text: string, patch: Partial<EditorInputOptions> = {}): EditorInputOptions {
  return { text, mode: 'replace', method: 'auto', timeoutMs: 1200, write: async operation => operation(), ...patch };
}

async function fill(page: Page, selector: string, input: EditorInputOptions) {
  const el = await page.locator(selector).elementHandle();
  assert.ok(el);
  try { return await fillEditorInput(page, el, input); } finally { await el.dispose(); }
}

test('static editor formatting validation bounds UTF-16 and rejects malformed or attributed markup without a browser', () => {
  assert.equal(editorFormattingSourceValid('<DIV><strong>甲 &amp; 乙</strong><br /></DIV>'), true);
  assert.equal(editorFormattingSourceValid('<p>' + 'x'.repeat(99_993) + '</p>'), true);
  for (const raw of ['plaintext', '<p>' + 'x'.repeat(99_994) + '</p>', '<p>invalid', '<img>', '<p class="x">plain</p>', '<p>\0</p>', '<p>\ud800</p>']) {
    assert.equal(editorFormattingSourceValid(raw), false);
  }
});

test('trusted input preserves blank lines in textarea, appends, clears and withholds password evidence', native, async t => {
  const page = await open(t, '<textarea id="editor">original</textarea><input type="password" id="sensitive" value="old-secret">'
    + '<script>window.fixtureEvents=[];document.addEventListener("input",e=>fixtureEvents.push({id:e.target.id,trusted:e.isTrusted}));</script>');
  const replace = await fill(page, '#editor', options('  一\r\n\r\n二  '));
  assert.equal(replace.ok, true, JSON.stringify(replace));
  assert.equal(await page.locator('#editor').inputValue(), '  一\n\n二  ');
  assert.deepEqual(replace.evidence?.inputReadback, {
    verified: true, changed: true, method: 'insert_text', trusted: true, mode: 'replace', valueLength: 8,
    expectedLength: 8, value: '  一\n\n二  ', previewOnly: true, previewTruncated: false, verificationNormalization: 'crlf_nbsp',
  });
  assert.equal((await fill(page, '#editor', options('\n\n追加', { mode: 'append', method: 'insert_text' }))).ok, true);
  assert.equal(await page.locator('#editor').inputValue(), '  一\n\n二  \n\n追加');
  const cleared = await fill(page, '#editor', options(''));
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.equal(await page.locator('#editor').inputValue(), '');
  const secret = await fill(page, '#sensitive', options('-addition', { mode: 'append' }));
  assert.equal(secret.ok, true, JSON.stringify(secret));
  assert.equal(await page.locator('#sensitive').inputValue(), 'old-secret-addition');
  assert.doesNotMatch(JSON.stringify(secret), /old-secret|addition|"value":/);
  const events = await page.evaluate('fixtureEvents') as { id: string; trusted: boolean }[];
  assert.deepEqual([...new Set(events.map(event => event.id))], ['editor', 'sensitive']);
  assert.equal(events.every(event => event.trusted), true);
});

test('trusted contenteditable input preserves blank lines inside the explicitly selected iframe', native, async t => {
  const page = await open(t, '<textarea id="outside">page</textarea><iframe srcdoc="<div id=editable contenteditable=true>old</div>"></iframe>');
  const input = page.frameLocator('iframe').locator('#editable');
  const el = await input.elementHandle();
  assert.ok(el);
  try {
    const initial = await fillEditorInput(page, el, options('甲\n\n乙'));
    assert.equal(initial.ok, true, JSON.stringify(initial));
    assert.equal(await input.innerHTML(), '甲<div><br></div><div>乙</div>');
    const appended = await fillEditorInput(page, el, options('\n丙', { mode: 'append' }));
    assert.equal(appended.ok, true, JSON.stringify(appended));
    assert.equal(await input.innerHTML(), '甲<div><br></div><div>乙</div><div>丙</div>');
    assert.equal(await page.locator('#outside').inputValue(), 'page');
  } finally { await el.dispose(); }
});

test('CodeMirror-compatible content verifies the model rather than surface DOM and uses trusted input', native, async t => {
  const page = await open(t, '<div class="cm-editor"><div class="cm-content" contenteditable="true">old</div></div>'
    + '<script>'
    + 'const dom=document.querySelector(".cm-editor"), contentDOM=dom.firstElementChild;'
    + 'let model="old";const state={doc:{toString:()=>model},selection:{main:{from:0,to:0},ranges:[{}]}};'
    + 'contentDOM.cmView={view:{dom,contentDOM,state,focus(){contentDOM.focus();},'
    + 'dispatch({selection}){state.selection.main={from:selection.anchor,to:selection.head};'
    + 'const range=document.createRange();range.selectNodeContents(contentDOM);'
    + 'if(selection.anchor===selection.head)range.collapse(false);'
    + 'getSelection().removeAllRanges();getSelection().addRange(range);}}};'
    + 'window.fixtureInputTrusted=false;let frame;contentDOM.addEventListener("input",e=>{'
    + 'window.fixtureInputTrusted=e.isTrusted;clearTimeout(frame);frame=setTimeout(()=>{'
    + 'model=contentDOM.innerText;contentDOM.textContent="virtualized window";},100);});'
    + '</script>');
  const result = await fill(page, '.cm-editor', options('### Source\nSecond line'));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await page.locator('.cm-content').innerText(), 'virtualized window');
  assert.equal(await page.evaluate('fixtureInputTrusted'), true);
  assert.equal((result.evidence?.inputReadback as { value: string }).value, '### Source\nSecond line');
});

test('paste emits one scoped untrusted clipboard event with reconstructed markup, and rejects unsafe or mismatched HTML before dispatch', native, async t => {
  const page = await open(t, '<div id="editor" contenteditable="true">old</div>'
    + '<script>window.fixturePaste=[];const editor=document.querySelector("#editor");editor.addEventListener("paste",event=>{'
    + 'const text=event.clipboardData.getData("text/plain"),html=event.clipboardData.getData("text/html");'
    + 'fixturePaste.push({trusted:event.isTrusted,text,html});event.preventDefault();'
    + 'if(html) editor.innerHTML=html;else editor.textContent=text;});</script>');
  let writes = 0;
  const write: EditorInputOptions['write'] = async operation => { writes++; return operation(); };
  for (const html of ['<img src="https://example.test/tracker">', '<p onclick="x()">good</p>', '<div>good', '<p><div>good</div></p>', '<strong>Different</strong>']) {
    const result = await fill(page, '#editor', options('good', { method: 'paste', html, write }));
    assert.equal(result.code, 'editor_html_invalid', JSON.stringify(result));
  }
  assert.equal(writes, 0);
  assert.deepEqual(await page.evaluate('fixturePaste'), []);
  const tested = await fill(page, '#editor', options('甲 & 乙', { method: 'paste', html: '<STRONG>甲 &amp; 乙</STRONG>', write }));
  assert.equal(tested.ok, true, JSON.stringify(tested));
  assert.equal((tested.evidence?.inputReadback as { trusted: boolean }).trusted, false);
  assert.deepEqual(await page.evaluate('fixturePaste'), [{ trusted: false, text: '甲 & 乙', html: '<strong>甲 &amp; 乙</strong>' }]);
  assert.equal(writes, 1);
});

test('a moving focus cannot dispatch into another field and a failed paste is not replayed', native, async t => {
  const page = await open(t, '<textarea id="editor">old</textarea><textarea id="other">other</textarea>'
    + '<div id="lossy" contenteditable="true">before</div>'
    + '<script>const lossy=document.querySelector("#lossy");lossy.addEventListener("paste",event=>{event.preventDefault();lossy.textContent="partial";});</script>');
  let writes = 0;
  const focusRedirect = await fill(page, '#editor', options('wrong', { timeoutMs: 350,
    write: async operation => { writes++; await page.locator('#other').focus(); return operation(); } }));
  assert.equal(focusRedirect.code, 'not_interactable');
  assert.equal(writes, 1);
  assert.equal(await page.locator('#editor').inputValue(), 'old');
  assert.equal(await page.locator('#other').inputValue(), 'other');
  const rejected = await fill(page, '#lossy', options('complete', { method: 'paste', timeoutMs: 300,
    write: async operation => { writes++; return operation(); } }));
  assert.equal(rejected.code, 'verify_failed');
  assert.equal(rejected.effect?.dispatched, true);
  assert.equal(await page.locator('#lossy').innerText(), 'partial');
  assert.equal(writes, 2);
});

test('a focus change into a sibling frame aborts insertion and stops target-level beforeinput', native, async t => {
  const page = await open(t, '<textarea id="editor">original</textarea>'
    + '<iframe srcdoc="<textarea id=outside>other document</textarea>"></iframe>');
  const sibling = page.frameLocator('iframe').locator('#outside');
  await sibling.evaluate(node => {
    node.setAttribute('data-saw-beforeinput', 'false');
    node.addEventListener('beforeinput', () => node.setAttribute('data-saw-beforeinput', 'true'));
  });
  const nativeInsert = page.keyboard.insertText.bind(page.keyboard);
  page.keyboard.insertText = async text => {
    await sibling.focus();
    return nativeInsert(text);
  };
  try {
    const result = await fill(page, '#editor', options('scoped-secret', { timeoutMs: 300 }));
    assert.equal(result.code, 'verify_failed');
    assert.equal(result.effect?.dispatched, true);
    assert.equal(await page.locator('#editor').inputValue(), 'original');
    assert.equal(await sibling.inputValue(), 'other document');
    assert.equal(await sibling.getAttribute('data-saw-beforeinput'), 'false');
  } finally { page.keyboard.insertText = nativeInsert; }
});
