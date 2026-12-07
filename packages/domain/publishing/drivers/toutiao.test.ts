import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { classifyPublicationReceipt, publicationBodyFingerprint } from '../index.ts';
import type { SubmissionBinding, SubmissionPreparation } from '../index.ts';
import { dispatchToutiaoSubmission, readToutiaoBaseline, readToutiaoDispatchBaseline, readToutiaoPreparation, readToutiaoReceipt, readToutiaoVerifiedReceipt } from './toutiao.ts';
import type { ToutiaoDispatchPort, ToutiaoPublishingPort } from './toutiao.ts';
import { TOUTIAO_ARTICLE_PROBE, TOUTIAO_MANAGEMENT_LIST, TOUTIAO_PUBLISH_EDITOR, TOUTIAO_PUBLISHING_PROBE } from './toutiao-probe.ts';
import type { ToutiaoArticleProof, ToutiaoEditorProbe, ToutiaoListProbe, ToutiaoProbe } from './toutiao-probe.ts';

const attempt: SubmissionPreparation = { platformId: 'toutiao', articleId: 'article-1', attemptId: 'attempt-1', contentVersion: 3,
  authorId: '9999999999', intent: 'publish', publishAuthorized: true,
  draft: { title: '夹具稿件', body: '第一段\n第二段', bodyFormat: 'plain', imageRequirement: 'absent' } };
const oldId = '7688637939592610338', newId = '7688637939592610342';
const probe: ToutiaoEditorProbe = { kind: 'editor', url: TOUTIAO_PUBLISH_EDITOR, authorId: attempt.authorId, observedAt: Date.now(),
  title: attempt.draft.title, body: attempt.draft.body, hasInlineMedia: false, noCoverSelected: true, exclusivity: 'absent', microPost: 'unchecked', blocking: false,
  previewMaySubmit: true, finalConfirmationPresent: true };

test('preparation fails on draft mismatch, unverified cover/first release or preview-only target', async () => {
  const plan = { attempt, tabId: 2 };
  const inspect = (override: Partial<ToutiaoEditorProbe> = {}, finalRef: string | undefined = 'private-ref'): ToutiaoPublishingPort => ({
    inspect: async () => ({ probe: { ...probe, ...override }, finalRef }),
  });
  assert.equal((await readToutiaoPreparation(inspect(), plan)).body, attempt.draft.body);
  for (const override of [{ noCoverSelected: false }, { body: '第一段第二段' }, { body: '第一段\n\n第二段' }, { finalConfirmationPresent: false },
    { exclusivity: 'checked' as const }, { exclusivity: 'ambiguous' as const }, { microPost: 'checked' as const }, { microPost: 'absent' as const },
    { blocking: true }, { hasInlineMedia: true }]) {
    await assert.rejects(readToutiaoPreparation(inspect(override), plan), { code: 'submission_preflight_failed' });
  }
  await assert.rejects(readToutiaoPreparation(inspect({ authorId: 'other' }), plan), { code: 'publishing_author_mismatch' });
});

const list = (items: ToutiaoListProbe['items'] = [], complete = true): ToutiaoListProbe => ({
  kind: 'list', ready: true, complete, url: TOUTIAO_MANAGEMENT_LIST, authorId: attempt.authorId, observedAt: Date.now(), items,
});
const work = (articleId: string, title: string) => ({ articleId, title, titleComplete: true, authorId: attempt.authorId, status: '审核中' });

test('dispatch requires the complete original works list and rechecks a single durable final permit', async () => {
  let works = list([work(oldId, '原有作品')], false), fresh = { ...probe };
  let claims = 0, writes = 0, currentRef = 'private-ref', failedReceipt = false;
  const port: ToutiaoDispatchPort = {
    inspect: async (tabId) => ({ probe: tabId === 1 ? works : { ...probe, observedAt: Date.now() }, finalRef: 'private-ref' }),
    dispatch: async (tabId, ref, verify) => {
      assert.equal(tabId, 2);
      assert.ok(claims > writes);
      if (currentRef !== ref || !verify({ ...fresh, observedAt: Date.now() })) return 'not_dispatched';
      writes++;
      if (failedReceipt) throw new Error('fixture acknowledgement dropped');
      return 'verified_dispatch';
    },
  };
  await assert.rejects(readToutiaoDispatchBaseline(port, 1, attempt.authorId), { code: 'publishing_baseline_incomplete' });
  const claim = async () => { claims++; return { tabId: 2, ref: 'private-ref' }; };
  works = list([work(oldId, attempt.draft.title)]);
  await assert.rejects(dispatchToutiaoSubmission(port, { attempt, editorTabId: 2, claim,
    baseline: await readToutiaoDispatchBaseline(port, 1, attempt.authorId) }), { code: 'publishing_duplicate_title' });
  assert.equal(claims, 0);
  works = list([work(oldId, '原有作品')]);
  const baseline = await readToutiaoDispatchBaseline(port, 1, attempt.authorId);
  const input = { attempt, baseline, editorTabId: 2, claim };
  await assert.rejects(dispatchToutiaoSubmission(port, { ...input, editorTabId: 1 }), { code: 'submission_evidence_unbound' });
  assert.equal(await dispatchToutiaoSubmission(port, { ...input, claim: async () => ({ tabId: 2, ref: 'different-ref' }) }), 'not_dispatched');
  fresh = { ...probe, body: '原稿已被更改' };
  assert.equal(await dispatchToutiaoSubmission(port, input), 'not_dispatched');
  fresh = { ...probe };
  currentRef = 'replacement-ref';
  assert.equal(await dispatchToutiaoSubmission(port, input), 'not_dispatched');
  assert.equal(writes, 0);
  currentRef = 'private-ref';
  let spent = false;
  const durableClaim: typeof input.claim = async () => {
    if (spent) throw new Error('fixture permit already spent');
    spent = true;
    return claim();
  };
  failedReceipt = true;
  assert.equal(await dispatchToutiaoSubmission(port, { ...input, claim: durableClaim }), 'unknown');
  await assert.rejects(dispatchToutiaoSubmission(port, { ...input, claim: durableClaim }), /fixture permit already spent/);
  assert.equal(writes, 1);
});

test('formal receipt requires a fresh full ID, exact title and independently read original body', async () => {
  const dispatchedAt = Date.now();
  let works = list([work(oldId, attempt.draft.title), work(newId, attempt.draft.title)]);
  const port: ToutiaoPublishingPort = { inspect: async () => ({ probe: works }) };
  const articleUrl = 'https://www.toutiao.com/article/' + newId + '/';
  let proof = { url: articleUrl, authorId: attempt.authorId, articleId: newId, title: attempt.draft.title, body: attempt.draft.body };
  let detailReads = 0;
  const baseline = { authorId: attempt.authorId, capturedAt: dispatchedAt - 1, articleIds: [oldId] };
  const input = { attempt, tabId: 1, baseline, dispatchedAt, async inspectArticle(url: string) {
    assert.equal(url, articleUrl);
    detailReads++;
    return { ...proof, observedAt: Date.now() };
  } };
  const found = await readToutiaoVerifiedReceipt(port, input);
  assert.ok(found);
  assert.equal(found.listItems?.[0].articleId, newId);
  assert.equal(classifyPublicationReceipt({ ...attempt, title: attempt.draft.title, bodyHash: publicationBodyFingerprint(attempt.draft.body),
    dispatchedAt, baseline }, found).status, 'submitted');
  proof = { ...proof, body: '第一段' };
  assert.equal(await readToutiaoVerifiedReceipt(port, input), null);
  proof = { ...proof, body: attempt.draft.body, url: articleUrl.replace(newId, oldId) };
  assert.equal(await readToutiaoVerifiedReceipt(port, input), null);
  works = list([work(newId, attempt.draft.title), work('7688637939592610343', attempt.draft.title)]);
  assert.equal(await readToutiaoVerifiedReceipt(port, input), null);
  works = list(works.items, false);
  await assert.rejects(readToutiaoVerifiedReceipt(port, input), { code: 'publishing_baseline_incomplete' });
  assert.equal(detailReads, 3);
});

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
test('isolated Chrome uses fixed paths, title and paragraphs, verifies own new full ID and ignores generic publish claims', {
  skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 35_000,
}, async t => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const account = `<header><a href="https://www.toutiao.com/c/user/${attempt.authorId}/">夹具账号</a></header>`;
  let newer = false, filters = false, onlyValid = false, hasNext = false, articleNotice = false, extra = '';
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === 'www.toutiao.com') return route.fulfill({ contentType: 'text/html; charset=utf-8', body:
      '<article>' + account + '<h1>' + attempt.draft.title + '</h1><div class="article-content"><p>第一段</p><p>第二段</p></div>' +
      (articleNotice ? '<button>展开全文</button>' : '') + '</article>' });
    const tab = (text: string, selected: boolean) => `<button role="tab" aria-selected="${selected}">${text}</button>`;
    const old = `<div class="article-item"><a class="article-title" href="https://mp.toutiao.com/profile_v4/graphic/preview?pgc_id=${oldId}">旧稿</a><span class="status">已发布</span></div>`;
    const cards = onlyValid ? old : old + `
      <div class="article-item"><a class="article-title" href="https://www.toutiao.com/article/76886379395926/">截断编号</a><span class="status">已发布</span></div>
      <div class="article-item"><a class="article-title" href="https://evil.example/?pgc_id=7688637939592610343">伪造</a><span class="status">已发布</span></div>`;
    const latest = newer ? `<div class="article-card"><a class="article-title" href="https://www.toutiao.com/article/${newId}/">${attempt.draft.title}</a><span class="status">审核中</span></div>` : '';
    const editor = `<textarea placeholder="请输入文章标题（2～30个字）">${attempt.draft.title}</textarea>
      <div class="ProseMirror" contenteditable="true"><p>第一段</p><p class="ProseMirror-widget">占位内容</p><p>第二段</p></div>
      <label><input type="radio" checked>无封面</label><label class="exclusive-checkbox-wraper"><input type="checkbox">声明首发</label>
      <label><input type="checkbox"><span class="byte-checkbox-inner-text">同时发微头条</span></label>
      <button onclick="window.fixtureClicks.push('preview')">预览并发布</button><button onclick="window.fixtureClicks.push('outside')">确认发布</button>
      <div role="dialog"><button onclick="window.fixtureClicks.push('confirm')">确认发布</button></div><script>window.fixtureClicks=[];</script>`;
    const pagination = `<div class="pagination"><p>共 ${newer ? 2 : 1} 条作品</p><button ${hasNext ? '' : 'disabled'}>下一页</button></div>`;
    const main = url.pathname.endsWith('/articles') ? `${tab('全部', !filters)}${tab('审核中', filters)}${cards}${latest}${pagination}` : editor;
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `${account}${main}${extra}` });
  });
  const page = await context.newPage();
  const fixed: ToutiaoPublishingPort = { inspect: async () => {
    const projection = await page.evaluateHandle(TOUTIAO_PUBLISHING_PROBE);
    try {
      const data = await projection.getProperty('data');
      const result = await data.jsonValue() as ToutiaoProbe | null;
      if (!result) throw new Error('fixture wrong site');
      const control = (await projection.getProperty('control')).asElement();
      return { probe: result, ...(control ? { finalRef: 'fixed-private-ref' } : {}) };
    } finally { await projection.dispose(); }
  } };
  await page.goto(TOUTIAO_MANAGEMENT_LIST);
  const baseline = await readToutiaoBaseline(fixed, 1, attempt.authorId);
  assert.deepEqual(baseline.articleIds, [oldId]);
  await assert.rejects(readToutiaoDispatchBaseline(fixed, 1, attempt.authorId), { code: 'publishing_baseline_incomplete' });
  onlyValid = true;
  await page.reload();
  assert.deepEqual((await readToutiaoDispatchBaseline(fixed, 1, attempt.authorId)).snapshot.articleIds, [oldId]);
  hasNext = true;
  await page.reload();
  await assert.rejects(readToutiaoDispatchBaseline(fixed, 1, attempt.authorId), { code: 'publishing_baseline_incomplete' });
  hasNext = false;
  const dispatchedAt = Date.now();
  await page.goto(TOUTIAO_PUBLISH_EDITOR);
  assert.equal((await readToutiaoPreparation(fixed, { attempt, tabId: 1 })).finalControl?.ref, 'fixed-private-ref');
  assert.deepEqual(await page.evaluate('window.fixtureClicks'), []);
  const projection = await page.evaluateHandle(TOUTIAO_PUBLISHING_PROBE);
  try {
    const confirm = (await projection.getProperty('control')).asElement();
    assert.ok(confirm);
    await confirm.click();
    assert.deepEqual(await page.evaluate('window.fixtureClicks'), ['confirm']);
  } finally { await projection.dispose(); }
  await page.goto(`${TOUTIAO_PUBLISH_EDITOR}?from=edit&pgc_id=${oldId}`);
  await assert.rejects(readToutiaoPreparation(fixed, { attempt, tabId: 1 }), /wrong site/);
  newer = true;
  await page.goto(TOUTIAO_MANAGEMENT_LIST);
  const binding: SubmissionBinding = { ...attempt, title: attempt.draft.title, bodyHash: publicationBodyFingerprint(attempt.draft.body), dispatchedAt, baseline };
  const found = classifyPublicationReceipt(binding, await readToutiaoReceipt(fixed, { ...attempt, tabId: 1 }));
  assert.equal(found.status, 'unknown');
  const article = await context.newPage();
  const receipt = await readToutiaoVerifiedReceipt(fixed, { attempt, tabId: 1, baseline, dispatchedAt, inspectArticle: async url => {
    await article.goto(url);
    return article.evaluate<ToutiaoArticleProof | null>(TOUTIAO_ARTICLE_PROBE);
  } });
  assert.equal(receipt?.listItems?.[0].articleId, newId);
  assert.equal(classifyPublicationReceipt(binding, receipt!).url, `https://www.toutiao.com/article/${newId}/`);
  articleNotice = true;
  await article.reload();
  assert.equal(await article.evaluate(TOUTIAO_ARTICLE_PROBE), null);
  await assert.rejects(readToutiaoReceipt(fixed, { ...attempt, authorId: '1', tabId: 1 }), { code: 'publishing_author_mismatch' });
  filters = true;
  await page.goto(TOUTIAO_MANAGEMENT_LIST);
  await assert.rejects(readToutiaoReceipt(fixed, { ...attempt, tabId: 1 }), { code: 'publishing_baseline_unreadable' });
  filters = false;
  extra = '<div class="notice">今日发文已达 50 篇上限</div>';
  await page.goto(TOUTIAO_PUBLISH_EDITOR);
  await assert.rejects(readToutiaoPreparation(fixed, { attempt, tabId: 1 }), { code: 'submission_preflight_failed' });
});
