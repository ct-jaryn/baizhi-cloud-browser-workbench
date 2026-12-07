import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { ModelRequestNotSentError } from '../../agent/model.ts';
import { AppError } from '../../contracts/index.ts';
import { publicAddress } from '../external-kb/remote.ts';

type Address = { address: string; family: 4 | 6 };
type Exchange = (url: URL, address: Address, key: string, body: string, signal?: AbortSignal) => Promise<Response>;
export interface ModelEndpointOptions {
  allowedOrigins: readonly string[];
  allowHttpLoopback?: boolean;
  resolve?: (hostname: string) => Promise<Address[]>;
  exchange?: Exchange;
}

const loopback = new Set(['127.0.0.1', '::1']);
const bareHost = (url: URL) => url.hostname.replace(/^\[|\]$/g, '');
const blocked = () => new AppError('model_endpoint_denied', '模型地址未获部署配置的来源授权。', 400);
const changed = () => new AppError('model_connection_changed', '模型连接已修改或停用。', 409);
const unreachable = () => new AppError('model_unreachable', '连接模型 API 失败或超时。', 502);

function parse(raw: string, allowHttp: boolean) {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || /[\x00-\x20\x7f\\]/.test(raw)) throw blocked();
  let url: URL;
  try { url = new URL(raw); } catch { throw blocked(); }
  const host = bareHost(url), family = isIP(host);
  if (url.username || url.password || url.hash || url.search || Buffer.byteLength(url.href) > 2048 ||
      (!family && (!host.includes('.') || host.endsWith('.'))) ||
      (url.protocol === 'http:' ? !allowHttp || !loopback.has(host) :
        url.protocol !== 'https:' || (Boolean(family) && !publicAddress(host)))) throw blocked();
  return url;
}

function socketRequest(url: URL, address: Address, key: string, body: string, signal?: AbortSignal) {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise<Response>((resolve, reject) => {
    const request = send({
      hostname: bareHost(url), protocol: url.protocol, port: url.port || undefined,
      path: url.pathname, method: 'POST', agent: false, family: address.family, signal,
      lookup: (_host, _options, done) => done(null, address.address, address.family),
      rejectUnauthorized: true, maxHeaderSize: 16384,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json',
        'content-length': Buffer.byteLength(body), 'accept-encoding': 'identity' },
    }, incoming => {
      const status = incoming.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        incoming.destroy();
        reject(new AppError('model_redirect_denied', '模型服务返回跳转，凭据未随跳转发送。', 502));
        return;
      }
      if (status < 200 || status > 599) { incoming.destroy(); reject(unreachable()); return; }
      if (status >= 400 || status === 204 || status === 205) {
        incoming.destroy();
        resolve(new Response(null, { status }));
        return;
      }
      if (incoming.headers['content-encoding'] && incoming.headers['content-encoding'] !== 'identity') {
        incoming.destroy();
        reject(new AppError('model_response_invalid', '模型服务返回不支持的响应编码。', 502));
        return;
      }
      const stream = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
      resolve(new Response(stream, { status, headers: { 'content-type': incoming.headers['content-type'] || 'application/json' } }));
    });
    request.once('error', reject);
    request.end(body);
  });
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) { void promise.catch(() => {}); return Promise.reject(unreachable()); }
  return new Promise((resolve, reject) => {
    const abort = () => reject(unreachable());
    signal.addEventListener('abort', abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export class ModelEndpointPolicy {
  private origins: ReadonlySet<string>;
  private allowHttp: boolean;
  private resolveDns: NonNullable<ModelEndpointOptions['resolve']>;
  private exchange: Exchange;

  constructor(options: ModelEndpointOptions) {
    this.allowHttp = options.allowHttpLoopback === true;
    this.origins = new Set(options.allowedOrigins.map(origin => {
      const url = parse(origin.trim(), this.allowHttp);
      if (url.pathname !== '/') throw blocked();
      return url.origin;
    }));
    this.resolveDns = options.resolve ?? (async hostname => (await lookup(hostname, { all: true, verbatim: true })).filter(
      (record): record is Address => record.family === 4 || record.family === 6));
    this.exchange = options.exchange ?? socketRequest;
  }

  endpoint(raw: string) {
    const url = parse(raw.trim(), this.allowHttp);
    if (!this.origins.has(url.origin)) throw blocked();
    url.pathname = url.pathname.replace(/\/+$/, '');
    if (!url.pathname.endsWith('/chat/completions')) url.pathname = url.pathname.replace(/\/$/, '') + '/chat/completions';
    if (Buffer.byteLength(url.href) > 2048) throw blocked();
    return url.href;
  }

  permits(raw: string) {
    try { return this.endpoint(raw) === raw; } catch { return false; }
  }

  guardedFetch(endpoint: string, key: string, current: () => Promise<boolean>): typeof fetch {
    const target = new URL(this.endpoint(endpoint));
    return async (input, init) => {
      let exchangeStarted = false;
      try {
        const requested = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (requested !== target.href || init?.method !== 'POST' || typeof init.body !== 'string') throw blocked();
        const signal = init.signal ?? AbortSignal.timeout(60_000);
        if (!await abortable(current(), signal)) throw changed();
        const host = bareHost(target), family = isIP(host);
        const addresses: Address[] = family === 4 || family === 6 ?
          [{ address: host, family }] : await abortable(this.resolveDns(host), signal);
        if (!addresses.length || addresses.some(address => isIP(address.address) !== address.family ||
            (target.protocol === 'http:' ? !loopback.has(address.address) : !publicAddress(address.address)))) throw blocked();
        if (!await abortable(current(), signal)) throw changed();
        signal.throwIfAborted();
        exchangeStarted = true;
        return await this.exchange(target, addresses[0], key, init.body, signal);
      } catch (error) {
        const failure = error instanceof AppError ? error : unreachable();
        if (!exchangeStarted) throw new ModelRequestNotSentError(failure);
        if (failure instanceof ModelRequestNotSentError) throw new AppError(failure.code, failure.message, failure.status);
        throw failure;
      }
    };
  }
}
