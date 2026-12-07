import { createHash, timingSafeEqual } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { createServer } from 'node:https';
import { createConnection, isIP } from 'node:net';
import type { Socket } from 'node:net';
import { Transform } from 'node:stream';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { publicAddress } from '../packages/domain/external-kb/remote.ts';
import { knowledgePreviewUrl } from '../packages/domain/knowledge/web-preview-policy.ts';
import { integerEnv } from '../packages/contracts/runtime.ts';

type Address = { address: string; family: 4 | 6 };
type Hooks = {
  resolve?: (host: string, signal: AbortSignal) => Promise<Address[]>;
  dial?: (address: Address, port: 443) => Socket;
};
const defaults = {
  maxConnections: 128, maxPendingLookups: 32, headerMs: 5_000, setupMs: 6_000,
  idleMs: 12_000, lifetimeMs: 45_000, maxBytes: 32 * 1024 * 1024,
};
type Options = { cert: Buffer | string; key: Buffer | string; username: string; password: string; limits?: Partial<typeof defaults> };
const replies = {
  400: 'Bad Request', 403: 'Forbidden', 405: 'Method Not Allowed', 407: 'Proxy Authentication Required',
  413: 'Content Too Large', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout',
} as const;
type Rejection = keyof typeof replies;
const digest = (value: string) => createHash('sha256').update(value).digest();

function reject(socket: Duplex, status: Rejection) {
  if (socket.destroyed || socket.writableEnded) return;
  const extra = status === 407 ? 'Proxy-Authenticate: Basic realm="knowledge"\r\n' : status === 405 ? 'Allow: CONNECT\r\n' : '';
  socket.end(`HTTP/1.1 ${status} ${replies[status]}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`);
  const deadline = setTimeout(() => socket.destroy(), 1000);
  deadline.unref();
  socket.once('close', () => clearTimeout(deadline));
}

function destination(request: IncomingMessage) {
  const host = /^([a-z0-9.-]{1,253}):443$/i.exec(request.url ?? '')?.[1]?.toLowerCase();
  if (!host) return null;
  try { return knowledgePreviewUrl(`https://${host}`).hostname === host ? host : null; }
  catch { return null; }
}

async function freshAddresses(host: string, signal: AbortSignal): Promise<Address[]> {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: 1500, tries: 2 });
  const cancel = () => resolver.cancel();
  const noRecords = (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENODATA' || error.code === 'ENOTFOUND') return [];
    throw error;
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const fqdn = host + '.';
    const [v4, v6] = await Promise.all([resolver.resolve4(fqdn).catch(noRecords), resolver.resolve6(fqdn).catch(noRecords)]);
    return [...v4.map(address => ({ address, family: 4 as const })), ...v6.map(address => ({ address, family: 6 as const }))];
  } finally {
    signal.removeEventListener('abort', cancel);
    resolver.cancel();
  }
}

export function createKnowledgeHttpsProxy(options: Options, {
  resolve = freshAddresses,
  dial = (address, port) => createConnection({ host: address.address, family: address.family, port, autoSelectFamily: false }),
}: Hooks = {}) {
  const { cert, key, username, password } = options;
  const limits = { ...defaults, ...options.limits };
  if (!/^[\x21-\x39\x3b-\x7e]{1,128}$/.test(username) || !/^[\x20-\x7e]{24,512}$/.test(password) ||
      Object.values(limits).some(value => !Number.isSafeInteger(value) || value < 1 || value > 0x7fff_ffff)) {
    throw new Error('knowledge_https_proxy_invalid_configuration');
  }
  const expected = digest(Buffer.from(`${username}:${password}`).toString('base64'));
  const authorized = (req: IncomingMessage) => {
    const values = req.headersDistinct['proxy-authorization'];
    const match = values?.length === 1 && /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(values[0]);
    return Boolean(match && timingSafeEqual(expected, digest(match[1])));
  };
  let pendingLookups = 0;
  const headerDeadlines = new WeakMap<Duplex, NodeJS.Timeout>();
  const clearHeaderDeadline = (socket: Duplex) => clearTimeout(headerDeadlines.get(socket));
  const server = createServer({
    cert, key, minVersion: 'TLSv1.2', ALPNProtocols: ['http/1.1'],
    maxHeaderSize: 8192, handshakeTimeout: limits.headerMs, headersTimeout: limits.headerMs,
    requestTimeout: limits.headerMs,
  }, (req, res) => {
    clearHeaderDeadline(req.socket);
    res.writeHead(405, { Allow: 'CONNECT', Connection: 'close', 'Content-Length': 0 }).end();
  });
  server.maxConnections = limits.maxConnections;
  server.maxHeadersCount = 0; // Bound the raw header bytes so duplicate auth headers remain visible.
  server.on('secureConnection', socket => {
    const deadline = setTimeout(() => socket.destroy(), limits.headerMs);
    deadline.unref();
    headerDeadlines.set(socket, deadline);
    socket.once('close', () => clearHeaderDeadline(socket));
  });
  server.on('clientError', (_error, socket) => reject(socket, 400));
  server.on('tlsClientError', (_error, socket) => socket.destroy());
  server.on('upgrade', (_req, socket) => reject(socket, 405));
  server.on('connect', (req, client, head) => {
    clearHeaderDeadline(client);
    client.on('error', () => client.destroy());
    if (req.httpVersion !== '1.1' || req.rawHeaders.length > 96 || req.headers['transfer-encoding'] !== undefined ||
        (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) {
      reject(client, 400);
      return;
    }
    if (!authorized(req)) { reject(client, 407); return; }
    const host = destination(req);
    if (!host) { reject(client, 403); return; }
    if (head.length > limits.maxBytes) { reject(client, 413); return; }
    if (pendingLookups >= limits.maxPendingLookups) { reject(client, 503); return; }
    client.pause();
    const admission = new AbortController();
    let upstream: Socket | undefined;
    let idle: NodeJS.Timeout | undefined;
    let connected = false;
    const stop = (response?: Rejection) => {
      clearTimeout(setup);
      clearTimeout(lifetime);
      clearTimeout(idle);
      admission.abort();
      upstream?.destroy();
      if (response !== undefined && !connected) reject(client, response);
      else client.destroy();
    };
    const setup = setTimeout(() => stop(504), limits.setupMs);
    const lifetime = setTimeout(() => stop(), limits.lifetimeMs);
    client.once('close', () => stop());
    pendingLookups++;
    void (async () => {
      let addresses: Address[];
      try { addresses = await resolve(host, admission.signal); }
      finally { pendingLookups--; }
      if (admission.signal.aborted || client.destroyed || client.writableEnded) return;
      if (!addresses.length || addresses.length > 64 ||
          addresses.some(address => isIP(address.address) !== address.family || !publicAddress(address.address))) {
        stop(403);
        return;
      }
      const target = dial(addresses[0], 443);
      upstream = target;
      target.once('error', () => stop(502));
      target.once('close', () => { if (!connected && !admission.signal.aborted) stop(502); });
      target.once('connect', () => {
        if (admission.signal.aborted) return;
        clearTimeout(setup);
        connected = true;
        idle = setTimeout(() => stop(), limits.idleMs);
        let bytes = head.length;
        const meter = () => new Transform({ transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > limits.maxBytes) { callback(new Error('knowledge_https_proxy_byte_limit')); return; }
          idle?.refresh();
          callback(null, chunk);
        } }).once('error', () => stop());
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) target.write(head);
        client.pipe(meter()).pipe(target);
        target.pipe(meter()).pipe(client);
      });
    })().catch(() => { if (!admission.signal.aborted) stop(502); });
  });
  return server;
}

async function launch() {
  const env = process.env;
  const host = env.KNOWLEDGE_PROXY_HOST ?? '127.0.0.1';
  const rawPort = env.KNOWLEDGE_PROXY_PORT ?? '8443';
  const port = Number(rawPort);
  if (!isIP(host) || !/^\d{1,5}$/.test(rawPort) || port < 1 || port > 65535 ||
      !env.KNOWLEDGE_PROXY_TLS_CERT_FILE || !env.KNOWLEDGE_PROXY_TLS_KEY_FILE) {
    throw new Error('knowledge_https_proxy_invalid_configuration');
  }
  const [cert, key] = await Promise.all([readFile(env.KNOWLEDGE_PROXY_TLS_CERT_FILE), readFile(env.KNOWLEDGE_PROXY_TLS_KEY_FILE)]);
  const maxConnections = integerEnv('KNOWLEDGE_PROXY_MAX_CONNECTIONS', defaults.maxConnections, 32, 4096);
  const maxPendingLookups = integerEnv('KNOWLEDGE_PROXY_MAX_PENDING_DNS', Math.min(defaults.maxPendingLookups, maxConnections),
    1, Math.min(maxConnections, 512));
  const server = createKnowledgeHttpsProxy({
    cert, key, username: env.KNOWLEDGE_PROXY_USERNAME ?? '', password: env.KNOWLEDGE_PROXY_PASSWORD ?? '',
    limits: { maxConnections, maxPendingLookups },
  });
  server.on('error', () => { console.error('knowledge_https_proxy_server_failed'); process.exitCode = 1; });
  server.listen(port, host, () => console.log('knowledge_https_proxy_ready'));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await launch().catch(() => { console.error('knowledge_https_proxy_start_failed'); process.exitCode = 1; });
}
