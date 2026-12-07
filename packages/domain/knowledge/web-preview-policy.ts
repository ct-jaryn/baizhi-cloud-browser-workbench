import { isIP } from 'node:net';
import { AppError } from '../../contracts/index.ts';

export const KNOWLEDGE_PREVIEW_MAX_TEXT = 100_000;
export const KNOWLEDGE_PREVIEW_MAX_TITLE = 160;
export const KNOWLEDGE_PREVIEW_MAX_URL = 2048;

const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const privateDomain = /(?:^|\.)(localhost|local|internal|lan|home|invalid|onion)$/i;
const denied = () => new AppError('knowledge_preview_url_denied', '请输入公开网站的 HTTPS 网页地址。', 400);

export function knowledgePreviewUrl(value: unknown): URL {
  if (typeof value !== 'string' || !value || value.length > KNOWLEDGE_PREVIEW_MAX_URL || /[\x00-\x20\x7f\\]/.test(value)) throw denied();
  let url: URL;
  try { url = new URL(value); } catch { throw denied(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hostname.length > 253 ||
      !domain.test(url.hostname) || privateDomain.test(url.hostname) || isIP(url.hostname) ||
      Buffer.byteLength(url.href) > KNOWLEDGE_PREVIEW_MAX_URL) throw denied();
  return url;
}

export function knowledgePreviewProxyId(value: unknown): string | null {
  return typeof value === 'string' && /^prx_[A-Za-z0-9_-]{1,156}$/.test(value) ? value : null;
}
