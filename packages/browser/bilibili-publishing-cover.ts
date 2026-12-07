import type { ElementHandle, Page } from 'playwright-core';
import { isBilibiliCoverFile } from '../contracts/publishing-settings.ts';
import { capturePaintedPublishingImage } from './publishing-image-capture.ts';

export const BILIBILI_COVER_MAX_BYTES = 8 * 1024 * 1024;
type CoverImage = { mimeType: string; buffer: Buffer };
const cdnPath = /^https:\/\/(i[012]\.hdslb\.com\/bfs\/new_dyn\/[a-f0-9]{32,64}\.(?:jpe?g|png|webp))(?:@[a-z0-9_,.x-]{1,100})?$/;

export function matchesBilibiliCoverSource(selected: string, outgoing: string) {
  const canonical = cdnPath.exec(selected)?.[1];
  if (!canonical) return outgoing === selected;
  // perfPicData may populate an http: URL in native request metadata.
  // Only compare identities here. The stored and native URLs are unchanged.
  const metadata = outgoing.startsWith('//') ? `https:${outgoing}` : outgoing.replace(/^http:\/\//, 'https://');
  return cdnPath.exec(metadata)?.[1] === canonical;
}

/** Compare the frozen asset with pixels of the selected native IMG itself. */
export async function verifyBilibiliCover(page: Page, image: ElementHandle<Element>, cover: CoverImage, source: string): Promise<boolean> {
  if (!isBilibiliCoverFile(cover.mimeType) || cover.buffer.length < 1 || cover.buffer.length > BILIBILI_COVER_MAX_BYTES) return false;
  const cdn = cdnPath.test(source);
  const verify = (snapshot?: Buffer) => image.evaluate(async (element, input): Promise<boolean | 'tainted'> => {
    if (element.localName !== 'img' || element.namespaceURI !== 'http://www.w3.org/1999/xhtml') return false;
    const node = element as HTMLImageElement;
    const realm = node.ownerDocument.defaultView;
    if (!realm || !node.isConnected || !node.complete || node.currentSrc !== input.source) return false;
    const url = new URL(node.currentSrc);
    const local = url.protocol === 'data:' ? /^data:image\/(?:png|jpeg);base64,/i.test(input.source) :
      ['https:', 'blob:'].includes(url.protocol) && url.origin === realm.origin;
    if (!local && !input.cdn) return false;
    const attributes = ['src', 'srcset', 'sizes', 'crossorigin'];
    const originalAttributes = attributes.map(name => node.getAttribute(name));
    const width = node.naturalWidth, height = node.naturalHeight;
    const horizontal = (width: number, height: number) =>
      width >= 128 && height >= 72 && width <= 8192 && height <= 8192 && Math.abs(width / height - 16 / 9) <= 0.055;
    const unchanged = () => {
      const display = node.getBoundingClientRect(), style = realm.getComputedStyle(node);
      if (!node.isConnected || !node.complete || node.currentSrc !== input.source || node.naturalWidth !== width ||
          node.naturalHeight !== height || attributes.some((name, index) => node.getAttribute(name) !== originalAttributes[index]) ||
          display.width < 32 || display.height < 18 || Math.abs(display.width / display.height - 16 / 9) > 0.15 ||
          style.objectPosition !== '50% 50%' || style.transform !== 'none' || style.filter !== 'none' ||
          style.clipPath !== 'none' || !['none','fill','contain','cover','scale-down'].includes(style.objectFit)) return false;
      if (!input.snapshot) return true;
      // Only compare a clean presentation that paints the whole mounted image.
      return Math.abs(display.width / display.height / (width / height) - 1) <= 0.012 &&
        ['fill', 'contain', 'cover'].includes(style.objectFit) &&
        [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft,
          style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth].every(value => value === '0px');
    };
    if (!horizontal(width, height) || !unchanged()) return false;
    function staticFile(source: { encoded: string; mimeType: string }) {
      const bytes = Uint8Array.from(atob(source.encoded), character => character.charCodeAt(0));
      if (bytes.length < 12) return false;
      const view = new DataView(bytes.buffer);
      if (source.mimeType === 'image/png') {
        if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) return false;
        for (let at = 8; at + 12 <= bytes.length;) {
          const length = view.getUint32(at), tag = view.getUint32(at + 4);
          if (at + 12 + length > bytes.length || tag === 0x6163544c) return false; // acTL
          if (tag === 0x49454e44) return bytes;
          at += 12 + length;
        }
        return false;
      }
      return source.mimeType === 'image/jpeg' && view.getUint16(0) === 0xffd8 ? bytes : false;
    }
    if (local && url.protocol === 'data:') {
      const comma = input.source.indexOf(',');
      if (input.source.length > input.maxEncoded ||
          !staticFile({ encoded: input.source.slice(comma + 1), mimeType: input.source.slice(5, input.source.indexOf(';')) })) return false;
    }
    const approved = staticFile(input.cover);
    if (!approved) return false;
    const canvasWidth = 144, canvasHeight = 81;
    const context = new OffscreenCanvas(canvasWidth, canvasHeight).getContext('2d', { willReadFrequently: true });
    if (!context) return false;
    context.imageSmoothingQuality = 'high';
    const read = (asset: CanvasImageSource) => {
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvasWidth, canvasHeight);
      context.drawImage(asset, 0, 0, canvasWidth, canvasHeight);
      return context.getImageData(0, 0, canvasWidth, canvasHeight).data;
    };
    const original = await createImageBitmap(new Blob([approved], { type: input.cover.mimeType }));
    try {
      if (!horizontal(original.width, original.height) || !unchanged()) return false;
      const expected = read(original);
      let observed: Uint8ClampedArray;
      if (input.snapshot) {
        const bytes = Uint8Array.from(atob(input.snapshot), character => character.charCodeAt(0));
        const captured = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        try {
          const display = node.getBoundingClientRect();
          if (Math.abs(captured.width - display.width) > 2 || Math.abs(captured.height - display.height) > 2) return false;
          observed = read(captured);
        } finally { captured.close(); }
      } else {
        try { observed = read(node); }
        catch (error) { return error instanceof DOMException && error.name === 'SecurityError' ? 'tainted' : false; }
      }
      if (!unchanged()) return false;
      const tiles = Array.from({ length: 16 }, () => ({ error: 0, count: 0 }));
      let error = 0, changed = 0;
      for (let pixel = 0; pixel < canvasWidth * canvasHeight; pixel++) {
        const offset = 4 * pixel;
        const difference = Math.max(Math.abs(observed[offset] - expected[offset]), Math.abs(observed[offset + 1] - expected[offset + 1]),
          Math.abs(observed[offset + 2] - expected[offset + 2]));
        const tile = tiles[Math.floor(4 * Math.floor(pixel / canvasWidth) / canvasHeight) * 4 + Math.floor(4 * (pixel % canvasWidth) / canvasWidth)];
        tile.count++; tile.error += difference;
        error += difference;
        if (difference > 24) changed++;
      }
      return error <= 5 * canvasWidth * canvasHeight && changed <= 0.025 * canvasWidth * canvasHeight &&
        tiles.every(tile => tile.error <= 8 * tile.count);
    } finally { original.close(); }
  }, { source, cdn, maxEncoded: 4 * Math.ceil(BILIBILI_COVER_MAX_BYTES / 3) + 64,
    cover: { encoded: cover.buffer.toString('base64'), mimeType: cover.mimeType }, snapshot: snapshot?.toString('base64'),
  }).catch(() => false);
  const observed = await verify();
  if (observed !== 'tainted' || !cdn) return observed === true;
  const painted = await capturePaintedPublishingImage(page, image).catch(() => undefined);
  return Boolean(painted && await verify(painted) === true);
}
