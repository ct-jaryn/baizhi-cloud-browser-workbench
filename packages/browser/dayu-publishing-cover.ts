import type { ElementHandle } from 'playwright-core';
import { isDayuCoverFile } from '../contracts/publishing-settings.ts';

export type DayuImageRole = 'horizontal' | 'vertical' | 'body';
type ImageFile = { mimeType: string; buffer: Buffer };

/** Read dimensions before decoding a bounded static JPEG or PNG. */
export function inspectDayuImage(file: ImageFile) {
  const bytes = file.buffer;
  if (!isDayuCoverFile(file.mimeType, bytes.length)) return null;
  const dimensions = (width: number, height: number) => width >= 16 && height >= 16 && width <= 8192 && height <= 8192
    ? { width, height } : null;
  if (file.mimeType === 'image/png') {
    if (bytes.length < 45 || bytes.readBigUInt64BE(0) !== 0x89504e470d0a1a0an ||
        bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii',12,16) !== 'IHDR') return null;
    const size = dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    if (!size) return null;
    for (let at = 8; at + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(at), tag = bytes.toString('ascii', at + 4, at + 8);
      if (at + 12 + length > bytes.length || tag === 'acTL') return null;
      if (tag === 'IEND') return length === 0 && at + 12 === bytes.length ? size : null;
      at += 12 + length;
    }
    return null;
  }
  if (bytes.length < 12 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return null;
  for (let at = 2; at + 4 <= bytes.length;) {
    if (bytes[at++] !== 0xff) return null;
    while (at < bytes.length && bytes[at] === 0xff) at++;
    const marker = bytes[at++];
    if (at + 2 > bytes.length || marker === 0xda || marker === 0xd9) return null;
    const length = bytes.readUInt16BE(at);
    if (length < 2 || at + length > bytes.length) return null;
    if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
      return length >= 8 ? dimensions(bytes.readUInt16BE(at + 5), bytes.readUInt16BE(at + 3)) : null;
    }
    at += length;
  }
  return null;
}

export function dayuImageHasRole(dimensions: NonNullable<ReturnType<typeof inspectDayuImage>>, role: DayuImageRole) {
  const { width, height } = dimensions;
  if (role === 'horizontal') return width >= 160 && height >= 90 && Math.abs(width / height - 16 / 9) <= 0.02;
  if (role === 'vertical') return width >= 90 && height >= 120 && Math.abs(width / height - 3 / 4) <= 0.02;
  return width / height >= 1 / 8 && width / height <= 8;
}

/** Decode the inspected native image itself. Its src is never fetched or projected. */
export async function verifyDayuImage(image: ElementHandle<Element>, file: ImageFile, role: DayuImageRole): Promise<boolean> {
  const approvedSize = inspectDayuImage(file);
  if (!approvedSize || !dayuImageHasRole(approvedSize, role)) return false;
  return image.evaluate(async (element, { expected, mimeType, aspect, minWidth, minHeight }) => {
    if (element.localName !== 'img' || element.namespaceURI !== 'http://www.w3.org/1999/xhtml') return false;
    const node = element as HTMLImageElement;
    const realm = node.ownerDocument.defaultView;
    if (!realm || !node.isConnected || !node.complete || !node.currentSrc) return false;
    const source = node.currentSrc, src = node.getAttribute('src'), srcset = node.getAttribute('srcset');
    const sizes = node.getAttribute('sizes'), cors = node.getAttribute('crossorigin');
    if (/^data:/i.test(source)) {
      const prefix = /^data:image\/(png|jpeg);base64,/i.exec(source);
      const maxBytes = 5 * 1024 * 1024;
      if (!prefix || source.length - prefix[0].length > 4 * Math.ceil(maxBytes / 3)) return false;
      const encoded = atob(source.slice(prefix[0].length));
      if (encoded.length > maxBytes) return false;
      if (prefix[1].toLowerCase() === 'png') {
        // Canvas uses the default image of an animated PNG. Inspect the mounted
        // data URL itself so matching that frame does not certify the animation.
        if (!encoded.startsWith('\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR')) return false;
        let staticPng = false;
        for (let offset = 8; offset + 12 <= encoded.length;) {
          const length = encoded.charCodeAt(offset) * 0x1000000 + encoded.charCodeAt(offset + 1) * 0x10000 +
            encoded.charCodeAt(offset + 2) * 0x100 + encoded.charCodeAt(offset + 3);
          const tag = encoded.slice(offset + 4, offset + 8);
          const end = offset + 12 + length;
          if (end > encoded.length || tag === 'acTL' || tag === 'fcTL' || tag === 'fdAT') return false;
          if (tag === 'IEND') {
            staticPng = length === 0 && end === encoded.length;
            break;
          }
          offset = end;
        }
        if (!staticPng) return false;
      } else if (!encoded.startsWith('\xff\xd8\xff') || !encoded.endsWith('\xff\xd9')) return false;
    } else {
      const address = new URL(source);
      if (!['https:', 'blob:'].includes(address.protocol) || address.origin !== realm.origin) return false;
    }
    const dimensions = (width: number, height: number) => width >= minWidth && height >= minHeight && width <= 8192 && height <= 8192 &&
      (aspect ? Math.abs(width / height - aspect) <= 0.02 : width / height >= 1 / 8 && width / height <= 8);
    const naturalWidth = node.naturalWidth, naturalHeight = node.naturalHeight;
    const ratio = naturalWidth / naturalHeight;
    const acceptableLayout = () => {
      const style = realm.getComputedStyle(node), box = node.getBoundingClientRect();
      return box.width >= (aspect ? 18 : 12) && box.height >= (aspect ? 18 : 12) &&
        (aspect ? Math.abs(box.width / box.height - aspect) <= 0.1 : Math.abs(box.width / box.height / ratio - 1) <= 0.05) &&
        ['none', 'contain', 'cover', 'fill', 'scale-down'].includes(style.objectFit) &&
        style.objectPosition === '50% 50%' && style.transform === 'none' && style.filter === 'none' && style.clipPath === 'none';
    };
    if (!dimensions(naturalWidth, naturalHeight) || !acceptableLayout()) return false;
    const bytes = Uint8Array.from(atob(expected), char => char.charCodeAt(0));
    const original = await createImageBitmap(new Blob([bytes], { type: mimeType }));
    try {
      if (!dimensions(original.width, original.height) || !node.isConnected || !node.complete || !acceptableLayout() ||
          !aspect && Math.abs(original.width / original.height / ratio - 1) > 0.02 ||
          node.naturalWidth !== naturalWidth || node.naturalHeight !== naturalHeight || node.currentSrc !== source ||
          node.getAttribute('src') !== src || node.getAttribute('srcset') !== srcset || node.getAttribute('sizes') !== sizes ||
          node.getAttribute('crossorigin') !== cors) return false;
      const width = aspect ? 144 : 128, height = aspect ? Math.round(144 / aspect) : 128;
      const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
      if (!context) return false;
      context.imageSmoothingQuality = 'high';
      const read = (asset: CanvasImageSource) => {
        context.fillStyle = '#fff';
        context.fillRect(0, 0, width, height);
        context.drawImage(asset, 0, 0, width, height);
        return context.getImageData(0, 0, width, height).data;
      };
      const actual = read(node), approved = read(original);
      const tiles = Array.from({ length: 16 }, () => ({ error: 0, count: 0 }));
      let error = 0, changed = 0;
      for (let pixel = 0; pixel < width * height; pixel++) {
        const offset = 4 * pixel;
        const difference = Math.max(...[0, 1, 2].map(channel => Math.abs(actual[offset + channel] - approved[offset + channel])));
        const tile = tiles[Math.floor(4 * Math.floor(pixel / width) / height) * 4 + Math.floor(4 * (pixel % width) / width)];
        tile.count++; tile.error += difference;
        error += difference;
        if (difference > 24) changed++;
      }
      return error <= 5 * width * height && changed <= 0.025 * width * height && tiles.every(tile => tile.error <= 8 * tile.count);
    } finally {
      original.close();
    }
  }, { expected: file.buffer.toString('base64'), mimeType: file.mimeType,
    aspect: role === 'horizontal' ? 16 / 9 : role === 'vertical' ? 3 / 4 : undefined,
    minWidth: role === 'horizontal' ? 160 : role === 'vertical' ? 90 : 16,
    minHeight: role === 'horizontal' ? 90 : role === 'vertical' ? 120 : 16,
  }).catch(() => false);
}
