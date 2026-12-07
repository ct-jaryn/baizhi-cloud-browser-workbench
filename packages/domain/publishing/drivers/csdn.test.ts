import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { PageTools, csdnPublishingPort } from '../../../browser/connection.ts';
import type { SubmissionPreparation } from '../index.ts';
import { planWriteWindowError } from '../store/schedule-window.ts';
import { CSDN_EDITOR_URL, dispatchCsdnSubmission, prepareCsdnEditor, readCsdnBaseline, readCsdnReceipt } from './csdn.ts';
import type { CsdnPublishingPort } from './csdn.ts';
import type { CsdnEditorProbe } from './csdn-probe.ts';

const attempt: SubmissionPreparation = { platformId: 'csdn', articleId: 'original', attemptId: 'original-attempt', contentVersion: 2,
  authorId: 'fixture_author', intent: 'publish', publishAuthorized: true,
  draft: { title: '原稿标题', body: '```js\n  const n = 1;\n```', bodyFormat: 'markdown' } };
const baseline = { authorId: attempt.authorId, capturedAt: Date.now() - 100, articleIds: ['111111'] };
const verifiedProbe: CsdnEditorProbe = { kind: 'editor', url: 'https://editor.csdn.net/md/', authorId: attempt.authorId, observedAt: Date.now(),
  title: attempt.draft.title, body: `${attempt.draft.body}\n`, editorModel: 'cledit', selectedTags: ['测试'],
  fieldChecks: [{ field: 'tags', required: true, state: 'present' }], markdownHasMedia: false, blocking: false };

test('dispatch verifies frozen Markdown and final ref before consuming a persistent permit', async () => {
  let claims = 0, interactions = 0;
  const claim = async () => { claims++; return { tabId: 1, ref: 'private-ref' }; };
  const browser: CsdnPublishingPort = {
    inspect: async () => ({ probe: verifiedProbe, finalRef: 'private-ref' }),
    dispatch: async (_tab, _ref, verify) => {
      assert.equal(verify(verifiedProbe), true);
      assert.equal(verify({ ...verifiedProbe, selectedTags: ['已更换'] }), false);
      assert.equal(verify({ ...verifiedProbe, body: '其他正文' }), false);
      interactions++;
      return 'verified_dispatch';
    },
  };
  assert.equal(await dispatchCsdnSubmission(browser, { attempt, baseline, claim, editorTabId: 1 }), 'verified_dispatch');
  assert.equal(claims, 1);
  assert.equal(interactions, 1);
  await assert.rejects(dispatchCsdnSubmission({ ...browser, inspect: async () => ({ probe: { ...verifiedProbe, editorModel: null }, finalRef: 'private-ref' }) },
    { attempt, baseline, claim, editorTabId: 1 }), { code: 'submission_preflight_failed' });
  assert.equal(claims, 1);
  assert.equal(await dispatchCsdnSubmission(browser, { attempt, baseline, editorTabId: 1,
    claim: async () => ({ tabId: 1, ref: 'other-element' }) }), 'not_dispatched');
  assert.equal(interactions, 1);
});

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
async function currentTab(tools: PageTools) {
  const tabs = (await tools.execute('tabs_list', {})).data as { tabId: number }[];
  assert.equal(tabs.length, 1);
  return tabs[0].tabId;
}

test('isolated browser probe reads fixed editor/list/acceptance and dispatches only the original element', {
  skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 35_000,
}, async t => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const account = '<header><a href="https://blog.csdn.net/fixture_author">夹具账号</a></header>';
  const button = '<button class="btn-b-red" onclick="if(event.isTrusted)window.fixtureClicks++">发布文章</button>';
  const code = `window.fixtureClicks=0; document.querySelector('.cm-content').cmView={view:{state:{doc:{toString(){return ${JSON.stringify(attempt.draft.body)};}}}}};`;
  const editor = `${account}<input class="article-bar__title" value="${attempt.draft.title}"><div class="cm-content" contenteditable="true">仅可见行</div>
    <button>发布文章</button><div class="modal__publish-article" role="dialog"><div>文章标签<span class="tag__item">测试</span><button class="tag__btn-tag">添加文章标签</button></div>${button}</div>
    <script>${code}</script>`;
  const list = `${account}<div class="article-item"><a class="title" href="https://blog.csdn.net/fixture_author/article/details/111111">已有稿件</a>
    <span class="status">已发布</span></div><div class="article-card"><a class="title" href="https://blog.csdn.net/other/article/details/999999">另一账号</a></div>`;
  const receipt = `${account}<h1>发布成功！正在审核中</h1><h2>${attempt.draft.title}</h2><article>正文不属于接收提示</article>`;
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    const body = url.hostname === 'editor.csdn.net' ? editor : url.pathname.startsWith('/mp_blog/creation') ? receipt : list;
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  const page = await context.newPage();
  const tools = new PageTools(browser, context, () => {}, 2500);
  const port = csdnPublishingPort(tools);
  const tabId = await currentTab(tools);
  await page.goto('https://mp.csdn.net/mp_blog/manage/article');
  const observedBaseline = await readCsdnBaseline(port, tabId, attempt.authorId);
  assert.deepEqual(observedBaseline.articleIds, baseline.articleIds);
  await assert.rejects(readCsdnBaseline(port, tabId, 'other'), { code: 'publishing_author_mismatch' });
  await page.goto('https://editor.csdn.net/md/');
  const initial = await port.inspect(tabId);
  assert.equal(initial.probe.kind, 'editor');
  if (initial.probe.kind === 'editor') assert.equal(initial.probe.body, attempt.draft.body);
  assert.ok(initial.finalRef);
  assert.equal((await tools.execute('click', { tabId, ref: initial.finalRef })).code, 'tool_not_allowed');
  assert.equal(await dispatchCsdnSubmission(port, { attempt, baseline: observedBaseline, editorTabId: tabId,
    claim: async observation => {
      await page.locator('.btn-b-red').evaluate(element => { element.replaceWith(element.cloneNode(true)); });
      return { tabId, ref: observation.finalControl!.ref! };
    } }), 'not_dispatched');
  assert.equal(await page.evaluate('window.fixtureClicks'), 0);
  const dispatched = await dispatchCsdnSubmission(port, { attempt, baseline: observedBaseline, editorTabId: tabId,
    claim: async observation => ({ tabId, ref: observation.finalControl!.ref! }) });
  assert.equal(dispatched, 'verified_dispatch');
  assert.equal(await page.evaluate('window.fixtureClicks'), 1);
  await page.goto('https://mp.csdn.net/mp_blog/creation/success/234567');
  const result = await readCsdnReceipt(port, { ...attempt, tabId });
  assert.equal(result.text, '发布成功！正在审核中');
  assert.equal(result.title, attempt.draft.title);
  await tools.close();
});

test('managed preparation writes only blank original editor and approved tags, with no final click', {
  skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 35_000,
}, async t => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'editor.csdn.net') return route.abort();
    const cm6 = url.searchParams.has('cm6');
    const body = url.searchParams.has('other') ? '其他原稿\n' : cm6 ? '' : '\n';
    await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <header><a href="https://blog.csdn.net/fixture_author">夹具账号</a></header>
      <div class="article-bar__title-display">编辑标题</div>
      <input hidden class="article-bar__title"><div class="editor"><pre style="min-height:2em" class="${cm6 ? 'cm-content' : 'editor__inner'}" contenteditable="true"></pre></div>
      <button class="btn-publish" type="button">发布文章</button>
      <div hidden class="modal__publish-article" role="dialog">
        <div id="tags">文章标签<button type="button" class="tag__btn-tag">添加文章标签</button></div>
        <div id="picker" hidden><ul><li>标签分类候选</li></ul><input id="tag" placeholder="搜索标签"><button type="button" aria-label="关闭">关闭</button></div>
        <button class="btn-b-red">发布文章</button>
      </div>
      <script>
        window.steps = []; window.finalClicks = 0;
        const title = document.querySelector('input.article-bar__title');
        const display = document.querySelector('.article-bar__title-display');
        const modal = document.querySelector('.modal__publish-article');
        const editor = document.querySelector('.editor');
        const picker = document.querySelector('#picker');
        const tagInput = document.querySelector('#tag');
        const add = document.querySelector('.tag__btn-tag');
        display.onclick = () => { window.steps.push('activate_title'); display.hidden = true; title.hidden = false; title.focus(); };
        title.oninput = () => window.steps.push('fill_title');
        document.querySelector('.btn-publish').onclick = () => { window.steps.push('open_settings'); modal.hidden = false; };
        add.onclick = () => { window.steps.push('open_tag_picker'); picker.hidden = false; };
        tagInput.oninput = () => window.steps.push('fill_tag');
        tagInput.onkeydown = event => {
          if (event.key !== 'Enter' || !event.isTrusted || !tagInput.value) return;
          window.steps.push('commit_tag');
          const chip = document.createElement('span');
          chip.className = 'tag__item'; chip.textContent = tagInput.value; add.before(chip); tagInput.value = '';
        };
        picker.querySelector('button').onclick = () => { window.steps.push('close_tag_picker'); picker.hidden = true; };
        modal.querySelector('.btn-b-red').onclick = () => { window.finalClicks++; };
        const file = { id: 'fixture-file' }, content = { id: 'fixture-file/content', text: ${JSON.stringify(body)} };
        window.source = content;
        if (${cm6}) {
          const contentDOM = editor.querySelector('.cm-content');
          const doc = { get length() { return content.text.length; }, toString: () => content.text };
          contentDOM.cmView = { view: { contentDOM, dom: editor, state: { doc },
            dispatch: ({ changes, userEvent }) => {
              if (changes.from !== 0 || changes.to !== doc.length || userEvent !== 'input.paste') throw Error('wrong change');
              window.steps.push('fill_markdown'); content.text = changes.insert;
            }} };
        } else {
          editor.__vue__ = {$el:editor,$options:{_componentTag:'editor'},$nextTick:async () => {},
            $store:{getters:{'content/current':content,'file/current':file,'content/isCurrentEditable':true},
              state:{content:{itemMap:{'fixture-file/content':content},revisionContent:null}},_actions:{'content/patchCurrent':[()=>{}]},
              dispatch:async (action,{text}) => {
                if (action !== 'content/patchCurrent') throw Error('wrong action');
                window.steps.push('fill_markdown'); content.text = text;
              }}};
        }
      </script>` });
  });
  const page = await context.newPage();
  const tools = new PageTools(browser, context, () => {}, 2500);
  const port = csdnPublishingPort(tools);
  const tabId = await currentTab(tools);
  let guards = 0;
  const input = { tabId, authorId: attempt.authorId, draft: attempt.draft, tags: ['Node.js', '测试'],
    beforeMutation: async () => { guards++; } };
  await page.goto(CSDN_EDITOR_URL + '?other=1');
  await assert.rejects(prepareCsdnEditor(port, input), { code: 'publication_editor_content_mismatch' });
  assert.equal(guards, 0);
  assert.equal(await page.evaluate('window.source.text'), '其他原稿\n');

  await page.goto(CSDN_EDITOR_URL);
  await assert.rejects(prepareCsdnEditor(port, { ...input, beforeMutation: async () => { throw new Error('fixture lease lost'); } }), /fixture lease lost/);
  await assert.rejects(prepareCsdnEditor(port, { ...input, beforeMutation: async () => {},
    assertWriteWindow: () => { throw planWriteWindowError(); } }), { code: 'publishing_plan_schedule_expired' });
  assert.deepEqual(await page.evaluate('window.steps'), []);
  const prepared = await prepareCsdnEditor(port, input);
  assert.deepEqual(prepared.selectedTags, input.tags);
  assert.equal(await page.evaluate('window.source.text'), attempt.draft.body + '\n');
  const expected = ['activate_title', 'fill_title', 'fill_markdown', 'open_settings', 'open_tag_picker', 'fill_tag', 'commit_tag',
    'fill_tag', 'commit_tag', 'close_tag_picker'];
  assert.deepEqual(await page.evaluate('window.steps'), expected);
  assert.equal(guards, expected.length);
  assert.deepEqual((await prepareCsdnEditor(port, input)).selectedTags, input.tags);
  assert.equal(guards, expected.length);
  assert.equal(await page.evaluate('window.finalClicks'), 0);

  let claims = 0;
  let windowClosed = false;
  const guarded = await prepareCsdnEditor(port, { ...input, assertWriteWindow: () => { if (windowClosed) throw planWriteWindowError(); } });
  assert.equal(await dispatchCsdnSubmission(guarded.submissionPort, { attempt, baseline, editorTabId: tabId,
    claim: async observation => {
      windowClosed = true;
      return { tabId, ref: observation.finalControl!.ref! };
    },
  }), 'not_dispatched');
  assert.equal(windowClosed, true);
  assert.equal(await page.evaluate('window.finalClicks'), 0);

  let authorityChecks = 0;
  assert.equal(await dispatchCsdnSubmission(prepared.submissionPort, { attempt, baseline, editorTabId: tabId,
    claim: async observation => ({ tabId, ref: observation.finalControl!.ref! }),
    beforeClick: async () => { authorityChecks++; throw new Error('original authority revoked'); },
  }), 'not_dispatched');
  assert.equal(authorityChecks, 1);
  assert.equal(await page.evaluate('window.finalClicks'), 0);

  await page.locator('.modal__publish-article .btn-b-red').evaluate(button => {
    button.addEventListener('mousedown', () => {
      const chip = document.querySelectorAll('.tag__item')[0];
      chip.textContent = '按下期间更换标签';
    }, { once: true });
  });
  assert.equal(await dispatchCsdnSubmission(prepared.submissionPort, { attempt, baseline, editorTabId: tabId,
    claim: async observation => ({ tabId, ref: observation.finalControl!.ref! }),
    beforeClick: async () => { authorityChecks++; },
  }), 'unknown');
  assert.equal(authorityChecks, 2);
  assert.equal(await page.evaluate('window.finalClicks'), 0);
  await page.locator('.tag__item').first().evaluate(chip => { chip.textContent = 'Node.js'; });

  assert.equal(await dispatchCsdnSubmission(prepared.submissionPort, { attempt, baseline, editorTabId: tabId,
    claim: async observation => {
      claims++;
      await page.locator('.tag__item').first().evaluate(chip => { chip.textContent = '其他标签'; });
      return { tabId, ref: observation.finalControl!.ref! };
    },
  }), 'not_dispatched');
  assert.equal(claims, 1);
  assert.equal(await page.evaluate('window.finalClicks'), 0);

  await page.goto(CSDN_EDITOR_URL + '?cm6=1');
  const cm6 = await prepareCsdnEditor(port, input);
  assert.deepEqual(cm6.selectedTags, input.tags);
  assert.equal(await page.evaluate('window.source.text'), attempt.draft.body);
  assert.deepEqual(await page.evaluate('window.steps'), expected);
  assert.equal(guards, expected.length * 2);
  assert.equal(await page.evaluate('window.finalClicks'), 0);
});
