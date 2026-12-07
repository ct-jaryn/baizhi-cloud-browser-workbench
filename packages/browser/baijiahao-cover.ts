import type { ElementHandle, Page } from 'playwright-core';
import { isBaijiahaoMediaFile } from '../contracts/publishing-settings.ts';
import { isStaticJpegOrPng } from '../domain/assets/file.ts';
import { capturePaintedPublishingImage } from './publishing-image-capture.ts';

type Raster = { mimeType: string; buffer: Buffer };

export function isStaticBaijiahaoAsset(file: Raster) {
  return isBaijiahaoMediaFile(file.mimeType, file.buffer.length) && isStaticJpegOrPng(file);
}

const maxImageBytes = 8 * 1024 * 1024;

function staticResource(file: Raster) {
  if (file.mimeType !== 'image/webp') return isStaticBaijiahaoAsset(file);
  const { buffer } = file;
  if (buffer.length < 20 || buffer.length > maxImageBytes || buffer.toString('ascii', 0, 4) !== 'RIFF' ||
      buffer.toString('ascii', 8, 12) !== 'WEBP' || buffer.readUInt32LE(4) + 8 !== buffer.length) return false;
  let image = false;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const name = buffer.toString('ascii', offset, offset + 4), length = buffer.readUInt32LE(offset + 4);
    const end = offset + 8 + length + (length % 2);
    if (end > buffer.length || name === 'ANIM' || name === 'ANMF' ||
        name === 'VP8X' && (!length || Boolean(buffer[offset + 8] & 0x02))) return false;
    if (name === 'VP8 ' || name === 'VP8L') image = true;
    if (end === buffer.length) return image;
    offset = end;
  }
  return false;
}

/** Read bytes held by the mounted document, never a separate HTTPS request. */
async function readCachedStaticImage(page: Page, image: ElementHandle<Element>, source: string) {
  const owner = await image.ownerFrame();
  if (!owner) return false;
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Page.enable');
    const { frameTree } = await session.send('Page.getResourceTree');
    const matches = owner === page.mainFrame() ? [frameTree] :
      frameTree.childFrames?.filter(node => node.frame.url === owner.url()) ?? [];
    const resource = matches[0]?.resources.filter(item => item.url === source);
    if (matches.length !== 1 || resource?.length !== 1 || resource[0].type !== 'Image' || resource[0].failed ||
        resource[0].canceled || (resource[0].contentSize ?? 0) > maxImageBytes ||
        !['image/jpeg','image/png','image/webp'].includes(resource[0].mimeType)) return false;
    const { content, base64Encoded } = await session.send('Page.getResourceContent', { frameId: matches[0].frame.id, url: source });
    if (!base64Encoded || content.length > 4 * Math.ceil(maxImageBytes / 3)) return false;
    const raster = { mimeType: resource[0].mimeType, buffer: Buffer.from(content, 'base64') };
    return staticResource(raster) && raster;
  } finally { await session.detach().catch(() => {}); }
}

const rasterImage = /^image\/(?:jpeg|png|gif|webp|bmp)$/;

/** Compare decoded pixels of the selected image itself, without re-fetching its URL or compositing the page. */
export function verifyBaijiahaoCover(image: ElementHandle<Element>, file: Raster) {
  return verifyImage(image, file, 'cover');
}

export function verifyBaijiahaoMedia(page: Page, image: ElementHandle<Element>, file: Raster, role: 'cover' | 'body') {
  return verifyImage(image, file, role, { page, host: host => /(?:^|\.)(?:baidu\.com|bdstatic\.com|bdimg\.com)$/i.test(host) });
}

export function verifyMountedPublishingImage(page: Page, image: ElementHandle<Element>, file: Raster, source: string,
  host: (hostname: string) => boolean) {
  return verifyImage(image, file, 'body', { page, host, source });
}

async function verifyImage(image: ElementHandle<Element>, file: Raster, role: 'cover' | 'body',
  mountedImage?: { page: Page; host(hostname: string): boolean; source?: string }): Promise<boolean> {
  const page = mountedImage?.page;
  if (!rasterImage.test(file.mimeType) || file.buffer.length < 1 || file.buffer.length > 8 * 1024 * 1024 ||
      page && !isStaticBaijiahaoAsset(file)) return false;
  let mounted: string | undefined;
  let cached: Raster | undefined;
  if (mountedImage) {
    mounted = await image.evaluate(node => {
      const source = (node as HTMLImageElement).currentSrc;
      if (!source?.startsWith('https:')) return undefined;
      if (source.length >= 2048) return '';
      return source;
    }).catch(() => '');
    if (mounted === '' || mountedImage.source !== undefined && mounted !== mountedImage.source) return false;
    if (mounted) {
      const url = new URL(mounted);
      if (url.username || url.password || url.port || !mountedImage.host(url.hostname)) return false;
      const resource = await readCachedStaticImage(mountedImage.page, image, mounted).catch(() => false as const);
      if (!resource) return false;
      if (mountedImage.source !== undefined) cached = resource;
    }
  }
  const readback = (capture?: Buffer) => image.evaluate(async (node, input): Promise<boolean | 'tainted'> => {
      const { expected, mimeType, cover, strict } = input;
      const realm = node.ownerDocument.defaultView;
      if (!realm || !(node instanceof realm.HTMLImageElement) || !node.isConnected || !node.complete || !node.currentSrc ||
          !node.naturalWidth || !node.naturalHeight) return false;
      const { width: previewWidth, height: previewHeight } = node.getBoundingClientRect();
      const { naturalWidth, naturalHeight } = node;
      const previewRatio = previewWidth / previewHeight, intrinsicRatio = naturalWidth / naturalHeight;
      const style = realm.getComputedStyle(node);
      if (style.objectPosition !== '50% 50%' || cover && (previewWidth < 64 || previewHeight < 48 || previewWidth > 1024 ||
          previewHeight > 768 || Math.abs(previewRatio - 4 / 3) > 0.035) ||
          !cover && (previewWidth < (input.cached ? 1 : 12) || previewHeight < (input.cached ? 1 : 12) || Math.abs(previewRatio / intrinsicRatio - 1) > 0.06) ||
          strict && (style.transform !== 'none' || style.filter !== 'none' || style.clipPath !== 'none' ||
            naturalWidth > 8192 || naturalHeight > 8192)) return false;
      const source = node.currentSrc, src = node.getAttribute('src'), srcset = node.getAttribute('srcset');
      const sizes = node.getAttribute('sizes'), cors = node.getAttribute('crossorigin');
      if (strict) {
        const url = new URL(source);
        if (input.requiredSource !== undefined && source !== input.requiredSource) return false;
        if (url.protocol === 'data:' || url.protocol === 'blob:') {
          let bytes: Uint8Array, type: string;
          if (url.protocol === 'data:') {
            const prefix = /^data:image\/(jpeg|png);base64,/i.exec(source);
            if (!prefix || source.length - prefix[0].length > 4 * Math.ceil(8 * 1024 * 1024 / 3)) return false;
            bytes = Uint8Array.from(atob(source.slice(prefix[0].length)), char => char.charCodeAt(0));
            type = prefix[1].toLowerCase();
          } else {
            if (url.origin !== realm.origin) return false;
            // Object URLs are tied to a browser-local immutable Blob.
            const response = await fetch(source, { redirect: 'error' });
            const length = Number(response.headers.get('content-length'));
            type = response.headers.get('content-type') === 'image/jpeg' ? 'jpeg' :
              response.headers.get('content-type') === 'image/png' ? 'png' : '';
            if (!response.ok || !type || !length || length > 8 * 1024 * 1024) { await response.body?.cancel(); return false; }
            bytes = new Uint8Array(await response.arrayBuffer());
          }
          if (bytes.length < 12 || bytes.length > 8 * 1024 * 1024) return false;
          const view = new DataView(bytes.buffer);
          if (type === 'jpeg') {
            if (view.getUint16(0) !== 0xffd8 || view.getUint16(bytes.length - 2) !== 0xffd9) return false;
          } else {
            if (view.getBigUint64(0) !== 0x89504e470d0a1a0an) return false;
            let isStatic = false;
            for (let index = 8; index + 12 <= bytes.length;) {
              const length = view.getUint32(index), kind = view.getUint32(index + 4);
              if (index + 12 + length > bytes.length || [0x6163544c,0x6663544c,0x66644154].includes(kind)) return false;
              if (kind === 0x49454e44) { isStatic = length === 0 && index + 12 === bytes.length; break; }
              index += length + 12;
            }
            if (!isStatic) return false;
          }
        } else if (source !== input.mounted) return false;
      }
      const original = await createImageBitmap(new Blob(
        [Uint8Array.from(atob(expected), char => char.charCodeAt(0))], { type: mimeType }));
      try {
        const width = cover ? 80 : 96, height = cover ? 60 : 96, minimumSide = cover ? 60 : input.cached ? 1 : 16;
        const unchanged = () => node.isConnected && node.complete && node.currentSrc === source &&
          node.getAttribute('src') === src && node.getAttribute('srcset') === srcset && node.getAttribute('sizes') === sizes &&
          node.getAttribute('crossorigin') === cors && node.naturalWidth === naturalWidth && node.naturalHeight === naturalHeight;
        if (original.width < (cover ? 80 : minimumSide) || original.height < minimumSide || !unchanged() ||
            strict && (original.width > 8192 || original.height > 8192) ||
            !cover && Math.abs(original.width / original.height / intrinsicRatio - 1) > 0.025) return false;
        const read = (asset: CanvasImageSource, imageWidth: number, imageHeight: number) => {
          const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
          if (!context) throw Error('Canvas unavailable');
          context.imageSmoothingQuality = 'high';
          const cropWidth = cover ? Math.min(imageWidth, imageHeight * width / height) : imageWidth;
          const cropHeight = cover ? Math.min(imageHeight, imageWidth * height / width) : imageHeight;
          context.fillStyle = '#fff';
          context.fillRect(0, 0, width, height);
          context.drawImage(asset, (imageWidth - cropWidth) / 2, (imageHeight - cropHeight) / 2, cropWidth, cropHeight, 0, 0, width, height);
          return context.getImageData(0, 0, width, height).data;
        };
        const approved = read(original, original.width, original.height);
        let observed: Uint8ClampedArray;
        if (input.cached) {
          const bytes = Uint8Array.from(atob(input.cached.encoded), char => char.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes], { type: input.cached.mimeType }));
          try {
            // naturalWidth and naturalHeight are density-corrected for srcset.
            if (bitmap.width > 8192 || bitmap.height > 8192 ||
                Math.abs(bitmap.width / bitmap.height / intrinsicRatio - 1) > 0.025) return false;
            observed = read(bitmap, bitmap.width, bitmap.height);
          } finally { bitmap.close(); }
        } else if (input.capture) {
          const bytes = Uint8Array.from(atob(input.capture), char => char.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          try {
            if (Math.abs(bitmap.width - previewWidth) > 2 || Math.abs(bitmap.height - previewHeight) > 2) return false;
            observed = read(bitmap, bitmap.width, bitmap.height);
          } finally { bitmap.close(); }
        } else {
          try { observed = read(node, naturalWidth, naturalHeight); }
          catch (error) { return strict && error instanceof DOMException && error.name === 'SecurityError' ? 'tainted' : false; }
        }
        if (!unchanged()) return false;
        const tiles = Array.from({ length: 16 }, () => ({ error: 0, samples: 0 }));
        let error = 0, mismatched = 0;
        for (let index = 0; index < observed.length; index += 4) {
          const pixel = index / 4;
          const difference = Math.max(
            Math.abs(observed[index] - approved[index]),
            Math.abs(observed[index + 1] - approved[index + 1]),
            Math.abs(observed[index + 2] - approved[index + 2]),
          );
          const column = Math.floor((pixel % width) * 4 / width);
          const row = Math.floor(Math.floor(pixel / width) * 4 / height);
          const tile = tiles[row * 4 + column];
          tile.error += difference;
          tile.samples++;
          error += difference;
          if (difference > 24) mismatched++;
        }
        // Bounded allowance for resizing and image re-encoding. It does not
        // authorize a new crop, overlay, or different visually significant image.
        const pixels = observed.length / 4;
        return error / pixels <= 5 && mismatched / pixels <= 0.025 && tiles.every(tile => tile.error <= 8 * tile.samples);
      } finally {
        original.close();
      }
    }, { expected: file.buffer.toString('base64'), mimeType: file.mimeType, cover: role === 'cover',
      strict: Boolean(page), mounted, requiredSource: mountedImage?.source, capture: capture?.toString('base64'),
      cached: cached ? { mimeType: cached.mimeType, encoded: cached.buffer.toString('base64') } : undefined }).catch(() => false);
  const result = await readback();
  if (result !== 'tainted' || !page) return result === true;
  const screenshot = await capturePaintedPublishingImage(page, image).catch(() => undefined);
  return screenshot ? (await readback(screenshot)) === true : false;
}
