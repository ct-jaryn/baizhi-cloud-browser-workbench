import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { BILIBILI_EDITOR_FRAME_URL, BILIBILI_EDITOR_URL } from '../contracts/publishing-settings.ts';
import { verifyBilibiliBodyImage } from './bilibili-publishing-body-image.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;

test('Bilibili reads tainted rendered pixels without accepting cover layers or ancestor filters', {
  skip: !executablePath && '需要本机 Chrome 或 Chromium', timeout: 25_000,
}, async t => {
  const chrome = await chromium.launch({ executablePath, headless: true,
    args: ['--use-mock-keychain', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => chrome.close());
  const page = await chrome.newPage({ serviceWorkers: 'block' });
  const side = 240;
  const [approved, different] = await page.evaluate(size => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const context = canvas.getContext('2d')!;
    return ['#c52027', '#3adfd8'].map(color => {
      context.fillStyle = color;
      context.fillRect(0, 0, size, size);
      return canvas.toDataURL().split(',')[1];
    });
  }, side);
  const asset = { mimeType: 'image/png', buffer: Buffer.from(approved, 'base64') };
  const source = (path: string) => `https://i0.hdslb.com/bfs/new_dyn/${path.repeat(32)}.png`;
  const original = source('a'), wrong = source('b');
  const bands = [[0, 19], [20, 120], [121, 220], [221, side]];
  const cover = (x: number, y: number, width: number, height: number) =>
    `<div class="overlay" style="pointer-events:none;position:absolute;left:${x}px;top:${y}px;width:${width}px;height:${height}px;background:#c52027"></div>`;
  // The cover skips the nine hit-test points, but occupies the rest of the image.
  const overlays = [...bands.map(([start, end]) => cover(0, start, side, end - start)),
    ...[19, 120, 220].flatMap(y => bands.map(([start, end]) => cover(start, y, end - start, 1)))].join('');
  const fetched: string[] = [];
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url === BILIBILI_EDITOR_URL) return route.fulfill({ contentType: 'text/html',
      body: `<body style="margin:0"><iframe src="${BILIBILI_EDITOR_FRAME_URL}" style="display:block;border:0;width:400px;height:320px"></iframe></body>` });
    if (url === BILIBILI_EDITOR_FRAME_URL) return route.fulfill({ contentType: 'text/html',
      body: `<body style="margin:0"><div id="image-parent"><img src="${wrong}" style="display:block;width:${side}px;height:${side}px"></div>${overlays}</body>` });
    if (url !== original && url !== wrong) return route.abort();
    fetched.push(route.request().resourceType());
    return route.fulfill({ contentType: 'image/png', body: Buffer.from(url === original ? approved : different, 'base64') });
  });
  await page.goto(BILIBILI_EDITOR_URL);
  const frame = page.frameLocator('iframe');
  const image = await frame.locator('img').elementHandle();
  const verify = (url: string) => verifyBilibiliBodyImage(page, image, asset, url);
  assert.equal(await verify(wrong), false, 'cover layers cannot substitute for the mounted pixels');
  await frame.locator('.overlay').evaluateAll(nodes => nodes.forEach(node => node.remove()));
  await frame.locator('#image-parent').evaluate(node => { (node as HTMLElement).style.filter = 'invert(1)'; });
  assert.equal(await verify(wrong), false, 'ancestor filters cannot substitute for the mounted pixels');
  await frame.locator('#image-parent').evaluate(node => node.removeAttribute('style'));
  assert.equal(await verify(wrong), false);
  await image.evaluate(async (node, url) => {
    const picture = node as HTMLImageElement;
    picture.src = url;
    await picture.decode();
  }, original);
  assert.equal(await verify(original), true);
  assert.deepEqual(fetched, ['image','image']);
});
