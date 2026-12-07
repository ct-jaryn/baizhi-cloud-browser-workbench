import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import { generateMiaoxiangSong, inspectMiaoxiangSong, MIAOXIANG_STUDIO_URL } from './miaoxiang.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const native = { skip: !executablePath && 'set JARYN_BROWSER_TEST_EXECUTABLE to local Chrome', timeout: 20_000 };
const lyrics = '第一行  白月光\n\n最后一行。';
const style = '钢琴与弦乐\n轻拍';
const input = { lyrics: lyrics.replaceAll('\n', '\r\n'), style };
const action = { check() {}, write<T>(work: () => Promise<T>) { return work(); } };
declare const generationFixture: {
  clicks: { trusted: boolean; lyrics: string; style: string }[];
  record(id: string, status: 'pending' | 'completed', songs?: { id: string; lyrics: string }[]): void;
};

function studio(behavior: 'new' | 'reuse-old' | 'missing-registry') {
  return `<!doctype html><meta charset="utf-8">
    <button type="button">专业模式</button>
    <section hidden>
      <div data-testid="lyric-editor"><div contenteditable="true" style="white-space:pre-wrap">请输入歌词</div></div>
      <textarea data-testid="style-prompt-textarea">原风格</textarea>
      <button type="button" data-testid="create-song-button">生成歌曲</button>
    </section>
    ${behavior === 'missing-registry' ? '' : '<div data-testid="music-generation-list"></div>'}
    <script>
      const list = document.querySelector('[data-testid="music-generation-list"]');
      const editor = document.querySelector('[contenteditable="true"]');
      const style = document.querySelector('textarea');
      const clicks = [];
      function mark(parent, tag, testId, text) {
        const node = document.createElement(tag);
        node.dataset.testid = testId;
        node.textContent = text;
        parent.append(node);
        return node;
      }
      function record(id, status, songs = []) {
        let group = list.querySelector('[data-generation-id="' + id + '"]');
        if (!group) {
          group = document.createElement('article');
          group.dataset.generationId = id;
          list.append(group);
        }
        group.dataset.generationStatus = status;
        group.replaceChildren();
        mark(group, 'p', 'generation-status', status === 'pending' ? '1/2首歌曲生成中' : '已完成');
        for (const song of songs) {
          const card = document.createElement('div');
          card.dataset.songId = song.id;
          card.dataset.songStatus = 'completed';
          group.append(card);
          mark(card, 'p', 'song-status', '已完成');
          mark(card, 'pre', 'song-lyrics', song.lyrics);
        }
      }
      if (list) record('old-group', 'completed');
      document.querySelector('button').addEventListener('click', () => { document.querySelector('section').hidden = false; });
      document.querySelector('[data-testid="create-song-button"]').addEventListener('click', event => {
        const lyrics = Array.from(editor.childNodes, line => line.textContent).join('\\n');
        clicks.push({ trusted: event.isTrusted, lyrics, style: style.value });
        if (list) record(${JSON.stringify(behavior === 'new' ? 'current-group' : 'old-group')}, 'pending');
      });
      window.generationFixture = { clicks, record };
    </script>`;
}

async function open(t: TestContext, behavior: Parameters<typeof studio>[0]) {
  const browser = await chromium.launch({ executablePath, headless: true,
    env: { PATH: process.env.PATH ?? '' },
    proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1,localhost' },
    args: ['--use-mock-keychain', '--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', route => route.request().url() === MIAOXIANG_STUDIO_URL
    ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: studio(behavior) }) : route.abort('blockedbyclient'));
  const page = await context.newPage();
  await page.goto(MIAOXIANG_STUDIO_URL);
  return page;
}

test('native music generation reads complete input and reconciles only two matching versions', native, async t => {
  const page = await open(t, 'new');
  const generated = await generateMiaoxiangSong(page, input, action, 2_000);
  assert.equal(generated.ok, true, generated.text);
  const receipt = { generationId: 'current-group', lyricsSha256: createHash('sha256').update(lyrics).digest('hex') };
  assert.deepEqual(generated.data, receipt);
  assert.deepEqual(await page.evaluate(() => generationFixture.clicks),
    [{ trusted: true, lyrics, style }]);
  assert.deepEqual((await inspectMiaoxiangSong(page, receipt)).data, { status: 'pending', generationId: 'current-group' });

  const songs = [{ id: 'song-a', lyrics }, { id: 'song-b', lyrics }];
  await page.evaluate(([first, second]) => generationFixture.record('current-group', 'completed',
    [first, { ...second, lyrics: '其他歌词' }]), songs);
  assert.deepEqual((await inspectMiaoxiangSong(page, receipt)).data, { status: 'unknown', generationId: 'current-group' });
  await page.evaluate(versions => generationFixture.record('current-group', 'completed', versions), songs);
  assert.deepEqual((await inspectMiaoxiangSong(page, receipt)).data,
    { status: 'completed', generationId: 'current-group', assetIds: ['song-a', 'song-b'] });
  assert.equal(await page.evaluate(() => generationFixture.clicks.length), 1);
});

test('changing an old generation leaves the single native click unconfirmed', native, async t => {
  const page = await open(t, 'reuse-old');
  const report = await generateMiaoxiangSong(page, input, action, 1_200);
  assert.equal(report.ok, false);
  assert.equal(report.code, 'miaoxiang_generation_unknown');
  assert.equal(report.data, undefined);
  assert.deepEqual(await page.evaluate(() => generationFixture.clicks),
    [{ trusted: true, lyrics, style }]);
});

test('a professional editor without recognizable generation records cannot submit', native, async t => {
  const page = await open(t, 'missing-registry');
  const report = await generateMiaoxiangSong(page, input, action, 2_000);
  assert.equal(report.ok, false);
  assert.equal(report.code, 'miaoxiang_preflight_failed');
  assert.deepEqual(await page.evaluate(() => generationFixture.clicks), []);
});
