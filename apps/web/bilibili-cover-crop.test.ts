import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import type { AssetItem } from '../../packages/domain/assets/index.ts';
import type { PublicationDraft } from '../../packages/domain/publishing/index.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const root = fileURLToPath(new URL('./', import.meta.url));
const library = 'a238b2f0-8330-4780-a5fc-8c3a86a667cd', sourceId = '09ae39e5-541e-4768-9a9e-7254e0ee9824';
const narrowSourceId = '0a33979f-628a-4940-bdff-cc12c4c4499e';
const coverId = 'eddda20e-35a0-4af3-8fc1-1b4d5c23d4b0', accountId = 'e2302d07-1bac-4f16-9932-b0cc9d33146f';
const draftId = '9b7a2165-c76c-4a37-aa70-97eedc58d1a1';
const origin = 'https://fixture-workbench.invalid';
const imagePath = (id: string) => '/api/assets/items/' + id + '/content';
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('Bilibili draft freezes an explicitly cropped cover and retries the same private upload without altering its source', {
  skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 35_000,
}, async t => {
  const built = await build({ root, configFile: root + 'vite.config.ts', logLevel: 'error', build: { write: false } });
  assert.ok(!Array.isArray(built) && 'output' in built);
  const assets = new Map(built.output.map(item => ['/' + item.fileName, item.type === 'chunk' ? item.code : Buffer.from(item.source)]));
  const browser = await chromium.launch({ executablePath, headless: true,
    args: ['--use-mock-keychain', '--disable-background-networking', '--no-proxy-server'],
    env: { PATH: process.env.PATH ?? '', ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) } });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  const failures: unknown[] = [];
  page.on('pageerror', error => failures.push(error));
  const images = await page.evaluate(() => [[480, 640], [128, 500]].map(([width, height]) => {
    const image = document.createElement('canvas');
    image.width = width; image.height = height;
    const pixels = image.getContext('2d')!;
    pixels.fillStyle = '#d02524'; pixels.fillRect(0, 0, width, height / 2);
    pixels.fillStyle = '#2848c0'; pixels.fillRect(0, height / 2, width, height / 2);
    return image.toDataURL('image/png').split(',')[1];
  }));
  const [portrait, narrowPortrait] = images.map(data => Buffer.from(data, 'base64'));
  const createdAt = new Date().toISOString();
  const source: AssetItem = { id: sourceId, libraryId: library, filename: '工作区竖图.png', mime: 'image/png',
    size: portrait.length, sha256: sha256(portrait), createdAt };
  const narrowSource: AssetItem = { ...source, id: narrowSourceId, filename: '窄竖图.png', size: narrowPortrait.length, sha256: sha256(narrowPortrait) };
  const uploads: { key: string | null; filename: string; buffer: Buffer }[] = [];
  const savedDrafts: PublicationDraft[] = [];
  let cover: AssetItem | undefined;
  await context.route('**/*', async route => {
    try {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== origin) throw new Error('Unexpected route: ' + url.origin);
      const path = url.pathname === '/' ? '/index.html' : url.pathname;
      if (assets.has(path)) return route.fulfill({ body: assets.get(path), contentType: path.endsWith('.js') ?
        'text/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' });
      if (path === '/favicon.ico') return route.fulfill({ status: 404 });
      if (path === '/api/session') return route.fulfill({ json: { authenticated: true } });
      if (path === '/api/status') return route.fulfill({ json: { browserConfigured: true, modelConfigured: true, capacity: { used: 0, limit: 100 } } });
      if (path === '/api/publishing/accounts') return route.fulfill({ json: { accounts: [
        { id: accountId, platformId: 'bilibili', platformAccountId: '34591', displayName: 'B 站夹具作者',
          profileId: 'fixture-profile', verifiedAt: createdAt, archived: false, revision: 1 },
      ] } });
      if (path === '/api/publishing/platforms') return route.fulfill({ json: { platforms: [{ id: 'bilibili', label: 'B 站专栏' }] } });
      if (path === '/api/publishing/drafts') {
        if (request.method() === 'POST') {
          const posted = request.postDataJSON() as { accountId: string; content: PublicationDraft };
          assert.equal(posted.accountId, accountId);
          savedDrafts.push(posted.content);
          return route.fulfill({ status: 201, json: { draft: { id: draftId, accountId, content: posted.content, revision: 1, state: 'draft', updatedAt: createdAt } } });
        }
        return route.fulfill({ json: { drafts: [] } });
      }
      if (path === '/api/assets/libraries') return route.fulfill({ json: { libraries: [
        { id: library, name: '工作区图片库', description: '', itemCount: cover ? 3 : 2, createdAt, updatedAt: createdAt },
      ] } });
      if (path === '/api/assets/libraries/' + library + '/items') {
        if (request.method() === 'GET') return route.fulfill({ json: { items: cover ? [source, narrowSource, cover] : [source, narrowSource] } });
        assert.equal(request.method(), 'POST');
        const buffer = request.postDataBuffer(), filename = url.searchParams.get('filename');
        assert.ok(buffer?.length && filename);
        assert.equal(request.headers()['content-type'], 'image/jpeg');
        uploads.push({ key: url.searchParams.get('requestId'), filename, buffer });
        if (!cover) {
          cover = { id: coverId, libraryId: library, filename, mime: 'image/jpeg', size: buffer.length, sha256: sha256(buffer), createdAt };
          return route.fulfill({ status: 503, json: { error: { message: '暂未收到上传回执。' } } });
        }
        return route.fulfill({ status: 201, json: { item: cover } });
      }
      if ([sourceId, narrowSourceId, coverId].some(id => path === imagePath(id))) {
        assert.equal(request.method(), 'GET');
        const body = path === imagePath(coverId) ? uploads[0].buffer : path === imagePath(sourceId) ? portrait : narrowPortrait;
        return route.fulfill({ body, contentType: path === imagePath(coverId) ? 'image/jpeg' : 'image/png' });
      }
      throw new Error('Unexpected route: ' + path);
    } catch (error) {
      failures.push(error);
      return route.fulfill({ status: 500 });
    }
  });
  await page.goto(origin + '/#/publishing', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '新建草稿' }).click();
  const editor = page.getByRole('dialog', { name: '新建发文草稿' });
  await editor.getByLabel('发布账号').selectOption(accountId);
  await editor.getByLabel('稿件标题').fill('验证冻结的裁剪封面');
  await editor.getByLabel('正文', { exact: true }).fill('这里是原稿正文。');
  const field = editor.getByRole('group', { name: 'B 站专栏封面（选填）' });
  const choose = (id = sourceId) => field.getByLabel('可选封面').selectOption(id);
  const crop = page.getByRole('dialog', { name: /裁剪/ });
  await field.getByLabel('图片素材库').selectOption(library);
  await choose(narrowSourceId);
  await field.getByRole('button', { name: '裁剪为 16:9' }).click();
  const vertical = crop.getByRole('slider', { name: /垂直/ });
  await vertical.waitFor();
  assert.equal(await vertical.isEnabled(), true);
  assert.equal(await crop.getByRole('slider', { name: /缩放/ }).isDisabled(), true);
  await vertical.press('End');
  assert.equal(await vertical.inputValue(), '100');
  await page.keyboard.press('Escape');
  await crop.waitFor({ state: 'hidden' });
  assert.equal(await editor.isVisible(), true, 'closing the crop preserves the original draft dialog');
  await choose();
  await field.getByRole('button', { name: '选为封面' }).click();
  await choose();
  await field.getByRole('button', { name: '裁剪为 16:9' }).click();
  await crop.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(uploads.length, 0);
  assert.match(await field.getByRole('list', { name: '已选封面' }).innerText(), /工作区竖图/);
  await field.getByRole('button', { name: '裁剪为 16:9' }).click();
  await crop.getByRole('slider', { name: /垂直/ }).press('Home');
  await crop.getByRole('button', { name: /保存.*封面/ }).click();
  await crop.getByText('暂未收到上传回执。').waitFor();
  assert.equal(savedDrafts.length, 0);
  assert.equal(uploads.length, 1);
  await crop.getByRole('button', { name: /保存.*封面|重试/ }).click();
  await crop.waitFor({ state: 'hidden' });
  assert.equal(uploads.length, 2);
  assert.match(uploads[0].key ?? '', /^[a-f\d]{32}$/);
  assert.deepEqual(uploads[0], uploads[1]);
  const image = await page.evaluate(async encoded => {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const draw = canvas.getContext('2d')!;
    draw.drawImage(bitmap, 0, 0);
    const bottom = Array.from(draw.getImageData(bitmap.width / 2, bitmap.height - 8, 1, 1).data);
    const dimensions = [bitmap.width, bitmap.height];
    bitmap.close();
    return { dimensions, bottom };
  }, uploads[0].buffer.toString('base64'));
  assert.deepEqual(image.dimensions, [480, 270]);
  assert.ok(image.bottom[0] > 185 && image.bottom[1] < 65 && image.bottom[2] < 65, 'the selected top crop excludes the blue lower half');
  assert.equal(await field.getByRole('list', { name: '已选封面' }).locator('img').getAttribute('src'), imagePath(coverId));
  assert.equal(savedDrafts.length, 0);
  await editor.getByRole('button', { name: '保存草稿' }).click();
  await page.getByText('已保存发文草稿。', { exact: true }).waitFor();
  assert.equal(savedDrafts.length, 1);
  assert.equal(savedDrafts[0].coverRef, coverId);
  assert.equal(savedDrafts[0].body, '这里是原稿正文。');
  assert.equal(sha256(portrait), source.sha256);
  assert.deepEqual(failures, []);
});
