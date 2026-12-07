import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { isStaticBaijiahaoAsset, verifyBaijiahaoCover, verifyBaijiahaoMedia } from './baijiahao-cover.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;

test('Baijiahao verifies a transcoded rendered cover without trusting a separate CDN response',
  { skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 20_000 }, async t => {
    const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
    t.after(() => browser.close());
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    const samples = await page.evaluate(() => {
      const source = document.createElement('canvas');
      source.width = 400;
      source.height = 240;
      const paint = source.getContext('2d')!;
      const gradient = paint.createLinearGradient(10, 10, 390, 210);
      gradient.addColorStop(0, '#1d3f68');
      gradient.addColorStop(1, '#67affa');
      paint.fillStyle = gradient;
      paint.fillRect(0, 0, source.width, source.height);
      paint.fillStyle = '#e5b044';
      paint.fillRect(85, 35, 110, 154);
      paint.fillStyle = '#673b5c';
      paint.fillRect(212, 140, 108, 70);
      const resized = document.createElement('canvas');
      resized.width = 240;
      resized.height = 180;
      const result = resized.getContext('2d')!;
      result.drawImage(source, 40, 0, 320, 240, 0, 0, 240, 180);
      const original = source.toDataURL().split(',')[1];
      const jpeg = resized.toDataURL('image/jpeg', 0.86).split(',')[1];
      result.fillStyle = '#245e3f';
      result.fillRect(0, 0, 52, 54);
      const decoy = resized.toDataURL('image/jpeg', 0.86).split(',')[1];
      return { original, jpeg, decoy };
    });
    const origin = 'https://baijiahao.baidu.com', cdn = 'https://fixture.img.baidu.com/cover.jpg';
    let fetches = 0;
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.fulfill({ contentType: 'text/html', body:
        `<section style="position:relative;width:198px;height:148px"><img id="selected-cover" crossorigin="anonymous" width="198" height="148"
          src="${cdn}" alt="selected"><img id="approved-overlay" hidden width="198" height="148" src="${cdn}"
          style="position:absolute;inset:0;pointer-events:none"></section>` });
      if (route.request().url().startsWith(cdn)) {
        const isImage = route.request().resourceType() === 'image';
        if (!isImage) fetches++;
        return route.fulfill({ contentType: 'image/jpeg', headers: { 'access-control-allow-origin': '*' },
          body: Buffer.from(isImage && url.search ? samples.decoy : samples.jpeg, 'base64') });
      }
      return route.abort();
    });
    await page.goto(origin);
    const cover = await page.locator('#selected-cover').elementHandle();
    assert.ok(cover);
    const file = { mimeType: 'image/png', buffer: Buffer.from(samples.original, 'base64') };
    assert.equal(isStaticBaijiahaoAsset(file), true);
    assert.equal(await verifyBaijiahaoCover(cover, file), true);
    assert.equal(await verifyBaijiahaoMedia(page, cover, file, 'cover'), true);
    await cover.evaluate(async node => {
      const image = node as HTMLImageElement;
      image.src += '?decoy';
      await image.decode();
    });
    await page.locator('#approved-overlay').evaluate(node => { (node as HTMLImageElement).hidden = false; });
    assert.equal(await verifyBaijiahaoCover(cover, file), false);
    assert.equal(await verifyBaijiahaoMedia(page, cover, file, 'cover'), false);
    assert.equal(fetches, 0);
  });

test('Baijiahao extended media validates static JPEG and PNG containers', () => {
  const buffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==', 'base64');
  const prefix = buffer.subarray(0, 33), suffix = buffer.subarray(33);
  const animatedHeader = Buffer.from('000000086163544c000000020000000000000000', 'hex');
  assert.equal(isStaticBaijiahaoAsset({ mimeType: 'image/png', buffer }), true);
  assert.equal(isStaticBaijiahaoAsset({ mimeType: 'image/png', buffer: Buffer.concat([prefix, animatedHeader, suffix]) }), false);
  assert.equal(isStaticBaijiahaoAsset({ mimeType: 'image/gif', buffer }), false);
});
