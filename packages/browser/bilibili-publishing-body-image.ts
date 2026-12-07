import type { ElementHandle, Page } from 'playwright-core';
import { isBilibiliBodyImageFile } from '../contracts/publishing-settings.ts';
import { capturePaintedPublishingImage } from './publishing-image-capture.ts';

export type BilibiliBodyImage = { url: string; afterLine: number };
type Asset = { mimeType: string; buffer: Buffer };
const cdnPath = /^https:\/\/i[012]\.hdslb\.com\/bfs\/new_dyn\/[a-f0-9]{32,64}\.(?:jpe?g|png|webp)(?:@[!a-z0-9_,.x-]{1,100})?$/;

export function bilibiliBodyImageKey(url: string) {
  const normalized = url.startsWith('//') ? 'https:' + url : url.replace(/^http:\/\//, 'https://');
  return cdnPath.test(normalized) ? normalized : undefined;
}

/** Verify the selected native image against the frozen workspace asset. */
export async function verifyBilibiliBodyImage(page: Page, image: ElementHandle<Element>, asset: Asset, url: string) {
  if (!bilibiliBodyImageKey(url) || !url.startsWith('https://') || !isBilibiliBodyImageFile(asset.mimeType, asset.buffer.length)) return false;
  const verify = (snapshot?: Buffer) => image.evaluate(async (element, input): Promise<boolean | 'tainted'> => {
    if (!(element instanceof element.ownerDocument.defaultView!.HTMLImageElement)) return false;
    const realm = element.ownerDocument.defaultView!;
    const naturalWidth = element.naturalWidth, naturalHeight = element.naturalHeight;
    const ratio = naturalWidth / naturalHeight;
    const attributes = ['src','srcset','sizes','crossorigin'];
    const originalAttributes = attributes.map(name => element.getAttribute(name));
    const dimensions = (width: number, height: number) => width >= 16 && height >= 16 && width <= 8192 && height <= 8192;
    const unchanged = () => {
      const style = realm.getComputedStyle(element), rect = element.getBoundingClientRect();
      return element.isConnected && element.complete && element.currentSrc === input.url &&
        element.naturalWidth === naturalWidth && element.naturalHeight === naturalHeight &&
        attributes.every((name, index) => element.getAttribute(name) === originalAttributes[index]) &&
        rect.width >= 12 && rect.height >= 12 && Math.abs(rect.width / rect.height / ratio - 1) <= 0.08 &&
        ['none','contain','cover','fill','scale-down'].includes(style.objectFit) && style.objectPosition === '50% 50%' &&
        style.transform === 'none' && style.filter === 'none' && style.clipPath === 'none';
    };
    if (!dimensions(naturalWidth, naturalHeight) || !unchanged()) return false;

    function staticImage(bytes: Uint8Array, mime: string) {
      if (bytes.byteLength < 12) return false;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (mime === 'image/jpeg') return view.getUint16(0) === 0xffd8 && view.getUint16(bytes.length - 2) === 0xffd9;
      if (mime === 'image/png' && view.getBigUint64(0) === 0x89504e470d0a1a0an) {
        for (let at = 8; at + 12 <= bytes.length;) {
          const size = view.getUint32(at), kind = view.getUint32(at + 4);
          if (at + 12 + size > bytes.length || [0x6163544c,0x6663544c,0x66644154].includes(kind)) return false;
          if (kind === 0x49454e44) return size === 0 && at + 12 === bytes.length;
          at += 12 + size;
        }
      }
      return false;
    }
    const expectedBytes = Uint8Array.from(atob(input.encoded), code => code.charCodeAt(0));
    if (!staticImage(expectedBytes, input.mimeType)) return false;
    function sample(value: CanvasImageSource) {
      const size = 96;
      const ctx = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true });
      if (!ctx) throw Error('Canvas unavailable');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, size, size);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(value, 0, 0, size, size);
      return ctx.getImageData(0, 0, size, size).data;
    }
    const original = await createImageBitmap(new Blob([expectedBytes], { type: input.mimeType }));
    try {
      if (!dimensions(original.width, original.height) || Math.abs(original.width / original.height / ratio - 1) > 0.025) return false;
      const expected = sample(original);
      let observed: Uint8ClampedArray;
      if (input.snapshot) {
        const bytes = Uint8Array.from(atob(input.snapshot), code => code.charCodeAt(0));
        const captured = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        try {
          const rect = element.getBoundingClientRect();
          if (Math.abs(captured.width - rect.width) > 2 || Math.abs(captured.height - rect.height) > 2) return false;
          observed = sample(captured);
        } finally { captured.close(); }
      } else {
        try { observed = sample(element); }
        catch (error) { return error instanceof DOMException && error.name === 'SecurityError' ? 'tainted' : false; }
      }
      if (!observed || !unchanged()) return false;
      const pixels = expected.length / 4, differences = new Array<number>(16).fill(0);
      let total = 0, changed = 0;
      for (let pixel = 0; pixel < pixels; pixel++) {
        const offset = pixel * 4;
        const delta = Math.max(Math.abs(observed[offset] - expected[offset]), Math.abs(observed[offset + 1] - expected[offset + 1]),
          Math.abs(observed[offset + 2] - expected[offset + 2]));
        total += delta;
        if (delta > 24) changed++;
        differences[Math.floor(pixel / (96 * 24)) * 4 + Math.floor(pixel % 96 / 24)] += delta;
      }
      return total <= pixels * 5 && changed <= pixels * 0.025 && differences.every(delta => delta <= pixels / 16 * 8);
    } finally { original.close(); }
  }, { url, mimeType: asset.mimeType, encoded: asset.buffer.toString('base64'), snapshot: snapshot?.toString('base64') }).catch(() => false);
  const result = await verify();
  if (result !== 'tainted') return result === true;
  const screenshot = await capturePaintedPublishingImage(page, image).catch(() => undefined);
  return screenshot ? (await verify(screenshot)) === true : false;
}
