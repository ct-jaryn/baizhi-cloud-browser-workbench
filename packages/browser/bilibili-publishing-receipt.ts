import type { CDPSession, Frame, Page, Request, Route } from 'playwright-core';
import { BILIBILI_OPUS_ID } from '../contracts/publishing-settings.ts';
import { bilibiliBodyImageKey } from './bilibili-publishing-body-image.ts';
import type { BilibiliBodyImage } from './bilibili-publishing-body-image.ts';
import { matchesBilibiliCoverSource } from './bilibili-publishing-cover.ts';

type Expected = { title: string; body: string; coverSource?: string; bodyImages: readonly BilibiliBodyImage[] };
type Candidate = { request: Request; valid: boolean; finished: boolean };
const createPath = '/x/dynamic/feed/create/opus';
const maxRequestCharacters = 512 * 1024;
const maxResponseBytes = 64 * 1024;

function object(value: unknown) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function exactContent(content: unknown, expected: Expected) {
  const paragraphs = object(content)?.paragraphs;
  if (!Array.isArray(paragraphs) || paragraphs.length < 1 ||
      paragraphs.length > expected.body.length + expected.bodyImages.length + 1) return false;
  const lines: string[] = [];
  let length = 0, position = 0;
  const positive = (value: unknown, max: number) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;
  for (const value of paragraphs) {
    const paragraph = object(value);
    if (paragraph?.para_type === 2) {
      const picture = object(paragraph.pic), pictures = picture?.pics;
      if (paragraph.text !== undefined || !Array.isArray(pictures) || pictures.length < 1 ||
          pictures.length > expected.bodyImages.length - position ||
          !(picture?.style === 0 && pictures.length === 1 || (picture?.style === 1 || picture?.style === 2) && pictures.length > 1)) {
        return false;
      }
      for (const item of pictures) {
        const part = object(item), approved = expected.bodyImages[position++];
        const key = bilibiliBodyImageKey(approved.url);
        if (!part || !key || typeof part.url !== 'string' || part.url.length > 256 || approved.afterLine !== lines.length ||
            key !== bilibiliBodyImageKey(part.url) ||
            !positive(part.width, 8192) || !positive(part.height, 8192) ||
            !(typeof part.size === 'number' && Number.isFinite(part.size) && part.size > 0 && part.size <= 32 * 1024) ||
            Object.keys(part).some(key => !['url','width','height','size','ai_gen_pic'].includes(key))) return false;
      }
      continue;
    }
    const words = object(paragraph?.text)?.nodes;
    if (paragraph?.para_type !== 1 || paragraph.pic !== undefined || !Array.isArray(words) || words.length > expected.body.length + 1) return false;
    const line: string[] = [];
    if (lines.length) length++;
    for (const value of words) {
      const node = object(value);
      const word = object(node?.word)?.words;
      if (node?.node_type !== 1 || typeof word !== 'string') return false;
      length += word.length;
      if (length > expected.body.length + 1) return false;
      line.push(word);
    }
    lines.push(line.join(''));
  }
  if (lines.at(-1) === '' && expected.bodyImages.at(-1)?.afterLine === lines.length - 1) lines.pop();
  return position === expected.bodyImages.length && lines.join('\n').replace(/\u00a0/g, ' ') === expected.body;
}

function requestMatches(request: Request, frame: Frame) {
  if (request.method() !== 'POST' || request.isNavigationRequest() || !['fetch', 'xhr'].includes(request.resourceType())) return false;
  try {
    const url = new URL(request.url());
    return request.frame() === frame && url.origin === 'https://api.bilibili.com' && url.pathname === createPath &&
      !url.username && !url.password && !url.hash;
  } catch { return false; }
}

function permittedPayload(request: Request, expected: Expected) {
  const raw = request.postData();
  if (!raw || raw.length > maxRequestCharacters ||
      !/^application\/json(?:\s*;|$)/i.test(request.headers()['content-type'] || '')) return false;
  try {
    const data = object(JSON.parse(raw));
    if (!data || data.raw_content !== '' || ['draft_id_str','dyn_id_str','cvid_str'].some(id => Object.hasOwn(data, id))) return false;
    const input = object(data.opus_req);
    const opus = object(input?.opus);
    const option = object(input?.option);
    const info = object(opus?.pub_info);
    const article = object(opus?.article);
    const cover = article?.cover;
    const coverUrl = Array.isArray(cover) && cover.length === 1 ? object(cover[0])?.url : undefined;
    const coverMatches = expected.coverSource ? typeof coverUrl === 'string' &&
      matchesBilibiliCoverSource(expected.coverSource, coverUrl) : cover === undefined;
    return Boolean(input?.scene === 12 && opus?.opus_source === 2 && opus.title === expected.title && info && option &&
      option.private_pub === 2 && !Object.hasOwn(option, 'timer_pub_time') && !Object.hasOwn(info, 'timer_pub_time') &&
      !Object.keys(option).some(key => /^(?:only_fans|upower|only_charge)/i.test(key)) &&
      !Object.hasOwn(opus, 'attachments') && coverMatches && exactContent(opus.content, expected));
  } catch { return false; }
}

/** Bind the editor's own POST to the approved document. No synthetic submission is sent. */
export async function watchBilibiliCreate(page: Page, frame: Frame, expected: Expected) {
  let count = 0, candidate: Candidate | undefined, armed = false, routed = false, stopped = false;
  let cdp: CDPSession | undefined;
  const createEndpoint = (url: URL) => url.origin === 'https://api.bilibili.com' && url.pathname === createPath;
  const gateMedia = Boolean(expected.coverSource || expected.bodyImages.length);
  const routeCreate = async (route: Route, request: Request) => {
    if (request.method() === 'OPTIONS') return route.fallback();
    if (!armed || stopped || routed || !requestMatches(request, frame) || !permittedPayload(request, expected)) {
      await route.abort('blockedbyclient').catch(() => {});
      return;
    }
    routed = true;
    await route.fallback();
  };
  if (gateMedia) {
    cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Network.setBypassServiceWorker', { bypass: true });
      await page.route(createEndpoint, routeCreate);
    } catch (error) {
      await cdp.detach().catch(() => {});
      throw error;
    }
  }
  const onRequest = (request: Request) => {
    if (!requestMatches(request, frame)) return;
    count++;
    candidate = count === 1 ? { request, valid: permittedPayload(request, expected), finished: false } : undefined;
  };
  const onFinished = (request: Request) => { if (candidate?.request === request) candidate.finished = true; };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    page.off('request', onRequest);
    page.off('requestfinished', onFinished);
    page.off('close', stop);
    // Keep denying later retries on the original page after the single click.
    if (gateMedia && !armed) {
      void page.unroute(createEndpoint, routeCreate).catch(() => {});
      void cdp?.detach().catch(() => {});
    }
  };
  const timeout = setTimeout(stop, 20_000);
  timeout.unref();
  page.on('request', onRequest);
  page.on('requestfinished', onFinished);
  page.on('close', stop);

  return {
    arm() { armed = true; },
    stop,
    async readId(clickedAt: number) {
      const observed = candidate;
      if (!observed?.finished || !observed.valid || !clickedAt) return null;
      const { request } = observed;
      const started = request.timing().startTime;
      if (!Number.isFinite(started) || started < clickedAt || request.redirectedFrom() || request.redirectedTo()) return null;
      try {
        const response = await request.response();
        if (!response || response.request() !== request || response.url() !== request.url() ||
            response.status() !== 200 || response.fromServiceWorker()) return null;
        const headers = response.headers();
        if (!/^application\/json(?:\s*;|$)/i.test(headers['content-type'] || '')) return null;
        const declared = headers['content-length'];
        const bound = declared === undefined ? (await request.sizes()).responseBodySize :
          /^[1-9][0-9]{0,4}$/.test(declared) ? Number(declared) : 0;
        if (!Number.isSafeInteger(bound) || bound < 1 || bound > maxResponseBytes) return null;
        const bytes = await response.body();
        if (candidate !== observed || !bytes.length || bytes.length > maxResponseBytes) return null;
        const data = object(JSON.parse(bytes.toString('utf8')));
        const id = object(data?.data)?.dyn_id_str;
        return data?.code === 0 && typeof id === 'string' && BILIBILI_OPUS_ID.test(id) ? id : null;
      } catch { return null; }
    },
  };
}
