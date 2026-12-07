import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { AppError } from '../../contracts/index.ts';

export type MediaKind = 'image' | 'video';
export interface SourceAuth { header: string; value: string }
interface Address { address: string; family: 4 | 6 }
interface Exchange {
  status: number;
  location?: string;
  contentType?: string;
  bytes: Buffer;
}
type Request = (url: URL, address: Address, headers: Record<string, string>, maxBytes: number, signal: AbortSignal) => Promise<Exchange>;

export const INDEX_MAX_BYTES = 4 * 1024 * 1024;
export const IMAGE_MAX_BYTES = 16 * 1024 * 1024;
export const VIDEO_MAX_BYTES = 64 * 1024 * 1024;
export const mediaMaxBytes = (kind: MediaKind) => kind === 'image' ? IMAGE_MAX_BYTES : VIDEO_MAX_BYTES;

const private4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) private4.addSubnet(address, prefix, 'ipv4');
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const exceptions6 = new BlockList();
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  exceptions6.addSubnet(address, prefix, 'ipv6');
}

const bareHost = (host: string) => host.replace(/^\[|\]$/g, '');
export function publicAddress(ip: string) {
  if (isIP(ip) === 4) return !private4.check(ip, 'ipv4');
  return isIP(ip) === 6 && global6.check(ip, 'ipv6') && !exceptions6.check(ip, 'ipv6');
}

const denied = () => new AppError('external_kb_origin_denied', '来源地址不在服务端允许的公网地址范围内。', 400);
const tooLarge = () => new AppError('external_kb_too_large', '远端内容超出允许的大小。', 413);
const remoteFailure = () => new AppError('external_kb_fetch_failed', '未能获取远端内容。', 502);
const unsupported = () => new AppError('external_kb_media_unsupported', '远端媒体的声明与实际格式不受支持。', 415);
const contentMime = (value?: string) => (value ?? '').split(';', 1)[0].trim().toLowerCase();

function readUrl(raw: string, base?: URL) {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || /[\x00-\x20\x7f\\]/.test(raw)) throw denied();
  let url: URL;
  try { url = new URL(raw, base); } catch { throw denied(); }
  const host = bareHost(url.hostname);
  const ipv = isIP(host);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash ||
      Buffer.byteLength(url.href) > 2048 || (ipv ? !publicAddress(host) : !host.includes('.') ||
      /(?:^|\.)(localhost|local|internal|lan|home|invalid)\.?$/.test(host) || host.endsWith('.'))) throw denied();
  return url;
}

function remoteRead(url: URL, address: Address, headers: Record<string, string>, cap: number, signal: AbortSignal): Promise<Exchange> {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise<Exchange>((resolve, reject) => {
    const req = send({
      protocol: url.protocol, hostname: bareHost(url.hostname), port: url.port || undefined,
      path: url.pathname + url.search, method: 'GET', signal, agent: false, family: address.family,
      lookup: (_host, _options, done) => done(null, address.address, address.family),
      rejectUnauthorized: true, maxHeaderSize: 16_384, headers,
    }, (response: IncomingMessage) => {
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        response.destroy();
        resolve({ status, location: response.headers.location, bytes: Buffer.alloc(0) });
        return;
      }
      if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
        response.destroy(); reject(remoteFailure()); return;
      }
      const length = response.headers['content-length'];
      if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > cap)) {
        response.destroy(); reject(tooLarge()); return;
      }
      void (async () => {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > cap) { response.destroy(); throw tooLarge(); }
          chunks.push(bytes);
        }
        if (length !== undefined && Number(length) !== size) throw remoteFailure();
        resolve({ status, contentType: response.headers['content-type'], bytes: Buffer.concat(chunks, size) });
      })().catch(reject);
    });
    req.once('error', reject);
    req.end();
  });
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => {});
    return Promise.reject(remoteFailure());
  }
  return new Promise((resolve, reject) => {
    const abort = () => reject(remoteFailure());
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

const imageTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/avif']);
const videoTypes = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'video/ogg']);
export function kindForMime(mime: string): MediaKind | undefined {
  if (imageTypes.has(mime)) return 'image';
  if (videoTypes.has(mime)) return 'video';
}
export function normalizedMime(raw?: string) {
  const mime = contentMime(raw);
  if (mime === 'image/jpg') return 'image/jpeg';
  if (mime === 'image/x-ms-bmp') return 'image/bmp';
  if (mime === 'video/x-m4v') return 'video/mp4';
  return mime;
}

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function sniff(bytes: Buffer) {
  const string = (start: number, end: number) => bytes.toString('latin1', start, end);
  if (bytes.subarray(0, png.length).equals(png)) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(string(0, 6))) return 'image/gif';
  if (string(0, 4) === 'RIFF' && string(8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 14 && string(0, 2) === 'BM') return 'image/bmp';
  if (bytes.length >= 16 && string(4, 8) === 'ftyp') {
    const major = string(8, 12);
    if (major === 'avif' || major === 'avis') return 'image/avif';
    if (major === 'qt  ') return 'video/quicktime';
    if (/^(isom|iso[2-8]|mp4[12]|avc1|M4V |dash|MSNV)$/.test(major)) return 'video/mp4';
  }
  // EBML is also used by Matroska. Require the declared WebM DocType in its bounded header.
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3 &&
      bytes.subarray(0, 128).includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]))) return 'video/webm';
  if (string(0, 4) === 'OggS' && bytes.subarray(0, 512).includes(Buffer.from([0x80,0x74,0x68,0x65,0x6f,0x72,0x61]))) return 'video/ogg';
}

export class ExternalKbRemote {
  private allowed: ReadonlySet<string>;
  private resolve: (hostname: string) => Promise<Address[]>;
  private request: Request;

  constructor(origins: readonly string[], hooks: {
    resolve?: (hostname: string) => Promise<Address[]>; request?: Request;
  } = {}) {
    this.allowed = new Set(origins.map(raw => {
      const url = readUrl(raw.trim());
      if (url.pathname !== '/' || url.search) throw denied();
      return url.origin;
    }));
    this.resolve = hooks.resolve ?? (async host => (await lookup(host, { all: true, verbatim: true })).filter(
      (record): record is Address => record.family === 4 || record.family === 6));
    this.request = hooks.request ?? remoteRead;
  }

  approved(raw: string, base?: URL): URL {
    const url = readUrl(raw, base);
    if (!this.allowed.has(url.origin)) throw denied();
    return url;
  }

  private async fetch(raw: string, indexUrl: string, auth: SourceAuth | null, cap: number, timeout: number, accept: string) {
    const origin = this.approved(indexUrl).origin;
    let url = this.approved(raw);
    const signal = AbortSignal.timeout(timeout);
    for (let hops = 0; hops <= 3; hops++) {
      if (signal.aborted) throw remoteFailure();
      const host = bareHost(url.hostname), family = isIP(host);
      const headers: Record<string, string> = { accept, 'accept-encoding': 'identity' };
      if (auth && url.protocol === 'https:' && url.origin === origin) headers[auth.header] = auth.value;
      let result: Exchange;
      try {
        const addresses: Address[] = family === 4 || family === 6 ? [{ address: host, family }] : await abortable(this.resolve(host), signal);
        if (!addresses.length || addresses.some(address => isIP(address.address) !== address.family || !publicAddress(address.address))) throw denied();
        result = await this.request(url, addresses[0], headers, cap, signal);
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw remoteFailure();
      }
      if ([301, 302, 303, 307, 308].includes(result.status) && result.location && hops < 3) {
        url = this.approved(result.location, url);
        continue;
      }
      if (result.status !== 200) throw remoteFailure();
      if (result.bytes.length > cap) throw tooLarge();
      return { ...result, url };
    }
    throw remoteFailure();
  }

  async index(url: string, auth: SourceAuth | null) {
    const result = await this.fetch(url, url, auth, INDEX_MAX_BYTES, 15_000, 'application/json');
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.bytes));
    } catch { throw new AppError('external_kb_invalid_index', '索引需要有效的 UTF-8 JSON。', 422); }
    const items = Array.isArray(value) ? value : value && typeof value === 'object' && 'items' in value ? value.items : null;
    if (!Array.isArray(items)) throw new AppError('external_kb_invalid_index', '索引需要数组或含 items 数组的对象。', 422);
    return { items: items as unknown[], base: result.url };
  }

  async media(item: { remoteUrl: string; kind: MediaKind; mime?: string | null }, indexUrl: string, auth: SourceAuth | null) {
    const result = await this.fetch(item.remoteUrl, indexUrl, auth, mediaMaxBytes(item.kind), 60_000, item.kind + '/*');
    const mime = sniff(result.bytes), declared = normalizedMime(result.contentType);
    if (!mime || kindForMime(mime) !== item.kind ||
        (declared && declared !== 'application/octet-stream' && declared !== mime) ||
        (item.mime && item.mime !== mime)) throw unsupported();
    return { bytes: result.bytes, mime };
  }
}
