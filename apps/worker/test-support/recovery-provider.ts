import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import WebSocket, { WebSocketServer, type RawData } from 'ws';

const SESSION_PREFIX = '/openapi/v1/browser/sessions';
const SESSION_MAX = 64 * 1024;
const CDP_MAX = 64 * 1024 * 1024;
const FIXTURE_AUTH = /^Bearer\s+\S+$/;

type SessionData = {
  session_id: string;
  status: 'ready' | 'stopping' | 'released';
  expires_at: string;
  control_state: 'agent' | 'none';
  human_action_status: 'none';
  runtime_connection: { state: 'connected' };
  control_grant: null | { id: string; phase: 'awaiting_first_connection' | 'claimed'; connect_before: string };
  control_phase?: 'awaiting_first_connection';
  billing: { status: 'reserved' | 'settled'; actual_charge_centipoints?: number };
};

type Grant = { id: string; phase: 'awaiting_first_connection' | 'claimed'; connectBefore: string };

function json(res: ServerResponse, status: number, data: Record<string, unknown>, code?: string) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ code: code ?? (status >= 400 ? (status === 409 ? 'control_busy' : status === 404 ? 'not_found' : 'invalid_request') : 'ok'), data }));
}

async function readObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const raw of req) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    size += chunk.byteLength;
    if (size > SESSION_MAX) throw new Error('body_limit');
    chunks.push(chunk);
  }
  if (!size) return {};
  const value: unknown = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_body');
  return value as Record<string, unknown>;
}

function sameCreatePayload(left: Record<string, unknown>, right: Record<string, unknown>) {
  return left.max_seconds === right.max_seconds && left.profile_id === right.profile_id && left.egress_line_id === right.egress_line_id;
}

/**
 * Local-only CapyBrowser protocol fixture. The only outbound socket is the
 * explicitly supplied loopback Chrome CDP endpoint; no supplier URL is used.
 */
export async function startRecoveryProvider(cdpUrl: string, { holdFirstCreate = false, waitBeforeCreateThrottle }:
  { holdFirstCreate?: boolean; waitBeforeCreateThrottle?: () => Promise<void> } = {}) {
  let localCdp: URL;
  try { localCdp = new URL(cdpUrl); } catch { throw new Error('recovery fixture requires a local CDP WebSocket URL'); }
  if (localCdp.protocol !== 'ws:' || localCdp.hostname !== '127.0.0.1' || !localCdp.port ||
      !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(localCdp.pathname) || localCdp.username || localCdp.password ||
      localCdp.search || localCdp.hash) {
    throw new Error('recovery fixture only permits ws://127.0.0.1 CDP');
  }

  const sessionId = `worker_recovery_${randomBytes(12).toString('hex')}`;
  const controlOrigin = 'wss://worker-recovery.fixture.baizhi.cloud';
  const server = createServer((req, res) => { void handle(req, res); });
  const websocketServer = new WebSocketServer({ noServer: true, maxPayload: CDP_MAX, perMessageDeflate: false });
  const sockets = new Set<WebSocket>();
  const httpSockets = new Set<import('node:net').Socket>();
  const pendingCreateWaiters = new Set<() => void>();
  const createKeys: string[] = [];
  const issuedGrants: string[] = [];
  const claimedGrants: string[] = [];
  let createCount = 0;
  let acceptedCreateKey: string | undefined;
  let acceptedCreatePayload: Record<string, unknown> | undefined;
  let holdConsumed = false;
  let egressLineId = 'default';
  let expiresAt = Date.now() + 600_000;
  let grantSequence = 0;
  let grant: Grant | undefined;
  let stopCount = 0;
  let releaseChecks = 0;
  let released = false;
  let closed = false;

  function makeSession(): SessionData {
    const live = !released;
    return {
      session_id: sessionId,
      status: live ? 'ready' : 'released',
      expires_at: new Date(expiresAt).toISOString(),
      control_state: live ? 'agent' : 'none',
      human_action_status: 'none',
      runtime_connection: { state: 'connected' },
      control_grant: live && grant ? { id: grant.id, phase: grant.phase, connect_before: grant.connectBefore } : null,
      billing: live ? { status: 'reserved' } : { status: 'settled', actual_charge_centipoints: 137 },
    };
  }

  function issueGrant() {
    grantSequence += 1;
    const id = `cgr_${grantSequence.toString(16).padStart(32, '0')}`;
    const connectBy = Math.min(expiresAt, Date.now() + 120_000);
    if (connectBy <= Date.now()) throw new Error('fixture session expired before control grant');
    grant = { id, phase: 'awaiting_first_connection', connectBefore: new Date(connectBy).toISOString() };
    issuedGrants.push(id);
    return grant;
  }

  function waitUntilCreateSocketCloses(req: IncomingMessage, res: ServerResponse) {
    return new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        req.socket.off('close', done);
        res.off('close', done);
        pendingCreateWaiters.delete(done);
        resolve();
      };
      pendingCreateWaiters.add(done);
      req.socket.once('close', done);
      res.once('close', done);
      if (closed || req.socket.destroyed || res.destroyed) done();
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    try {
      if (closed) return json(res, 503, {});
      if (!FIXTURE_AUTH.test(String(req.headers.authorization ?? ''))) return json(res, 401, {}, 'unauthorized');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';

      if (url.pathname === '/openapi/v1/pricing' && method === 'GET') {
        return json(res, 200, {
          pricing_version: 'worker-recovery-fixture-v1', unit: 'point', centipoints_per_point: 100,
          start_fee: { centipoints: 100 }, runtime_rate: { centipoints_per_minute: 100 },
          egress: { pricing_version: 'worker-recovery-egress-v1', specified_line_additional_fee_centipoints: 0 },
          metering: {
            charge_starts_when: 'session_ready', charge_stops_when: 'first_accepted_stop_or_session_deadline',
            waits_and_handoffs_billed: true, post_stop_cleanup_billed: false, expiry_stops_at_deadline: true,
            duration_resolution: 'millisecond', rounding: 'nearest_centipoint',
          },
        });
      }

      if (url.pathname === '/openapi/v1/browser/egress-lines' && method === 'GET') {
        const ids = new Set(['default', egressLineId]);
        return json(res, 200, { items: [...ids].map(id => ({ id, enabled: true,
          pricing_version: 'worker-recovery-egress-v1', additional_fee_centipoints: 0 })) });
      }

      if (url.pathname.startsWith('/openapi/v1/browser/profiles/') && method === 'GET') {
        const id = decodeURIComponent(url.pathname.slice('/openapi/v1/browser/profiles/'.length));
        if (!/^[A-Za-z0-9_-]{1,160}$/.test(id)) return json(res, 404, {});
        return json(res, 200, { id, egress_line_id: egressLineId });
      }

      if (url.pathname === SESSION_PREFIX && method === 'POST') {
        const body = await readObject(req);
        const key = String(req.headers['idempotency-key'] ?? '');
        if (!/^[\x21-\x7e]{8,128}$/.test(key) || !Number.isInteger(body.max_seconds) || Number(body.max_seconds) < 1 || Number(body.max_seconds) > 7_000) {
          return json(res, 400, {});
        }
        createKeys.push(key);
        if (waitBeforeCreateThrottle && createKeys.length === 1) {
          await waitBeforeCreateThrottle();
          if (!res.destroyed) res.setHeader('retry-after', '30');
          return json(res, 429, {}, 'egress_capacity_exceeded');
        }
        if (!acceptedCreateKey) {
          acceptedCreateKey = key;
          acceptedCreatePayload = body;
          createCount = 1;
          const requestedSeconds = Number(body.max_seconds);
          egressLineId = typeof body.egress_line_id === 'string' ? body.egress_line_id : 'default';
          expiresAt = Date.now() + requestedSeconds * 1_000;
        } else if (key !== acceptedCreateKey || !acceptedCreatePayload || !sameCreatePayload(acceptedCreatePayload, body)) {
          return json(res, 409, {}, 'idempotency_conflict');
        }
        if (holdFirstCreate && !holdConsumed) {
          holdConsumed = true;
          await waitUntilCreateSocketCloses(req, res);
          return;
        }
        return json(res, 200, makeSession());
      }

      if (url.pathname === `${SESSION_PREFIX}/${sessionId}` && method === 'GET') {
        if (!acceptedCreateKey) return json(res, 404, {});
        if (stopCount > 0 && !released) {
          releaseChecks += 1;
          released = true;
          grant = undefined;
        }
        return json(res, 200, makeSession());
      }

      if (url.pathname === `${SESSION_PREFIX}/${sessionId}/control` && method === 'POST') {
        if (!acceptedCreateKey || released) return json(res, 404, {});
        await readObject(req);
        if (grant?.phase === 'awaiting_first_connection' && Date.parse(grant.connectBefore) > Date.now()) {
          return json(res, 409, {}, 'control_busy');
        }
        const next = issueGrant();
        return json(res, 200, { cdp_url: `${controlOrigin}/control/${next.id}`, expires_at: next.connectBefore, grant_id: next.id });
      }

      if (url.pathname === `${SESSION_PREFIX}/${sessionId}/control/recover` && method === 'POST') {
        if (!acceptedCreateKey || released) return json(res, 404, {});
        const body = await readObject(req);
        if (!grant || body.expected_grant_id !== grant.id || grant.phase !== 'awaiting_first_connection') {
          return json(res, 409, {}, 'control_grant_changed');
        }
        const prior = grant.id;
        const next = issueGrant();
        if (next.id === prior) return json(res, 409, {}, 'control_grant_changed');
        return json(res, 200, { cdp_url: `${controlOrigin}/control/${next.id}`, expires_at: next.connectBefore, grant_id: next.id });
      }

      if (url.pathname === `${SESSION_PREFIX}/${sessionId}` && method === 'DELETE') {
        if (!acceptedCreateKey) return json(res, 404, {});
        stopCount += 1;
        res.setHeader('cache-control', 'no-store');
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ code: 'ok', data: { ...makeSession(), status: 'stopping' } }));
        }
        return;
      }

      return json(res, 404, {});
    } catch {
      if (!res.headersSent) json(res, 400, {});
      else res.destroy();
    }
  }

  server.on('connection', socket => {
    httpSockets.add(socket);
    socket.once('close', () => httpSockets.delete(socket));
  });

  const requestedGrant = new WeakMap<WebSocket, string>();
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const match = /^\/control\/(cgr_[a-f0-9]{32})$/.exec(url.pathname);
    const requested = match?.[1];
    if (closed || !requested || !grant || grant.id !== requested || grant.phase !== 'awaiting_first_connection' ||
        Date.parse(grant.connectBefore) <= Date.now() || released) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    websocketServer.handleUpgrade(req, socket, head, client => {
      requestedGrant.set(client, requested);
      websocketServer.emit('connection', client, req);
    });
  });

  websocketServer.on('connection', (client: WebSocket) => {
    const requested = requestedGrant.get(client);
    if (!requested) { client.close(1008, 'missing fixture grant'); return; }
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    const remote = new WebSocket(localCdp.href, { followRedirects: false, handshakeTimeout: 5_000,
      maxPayload: CDP_MAX, perMessageDeflate: false });
    sockets.add(remote);
    remote.once('close', () => sockets.delete(remote));
    const queued: Array<{ data: RawData; binary: boolean }> = [];
    let opened = false;
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) client.close();
      if (remote.readyState === WebSocket.OPEN || remote.readyState === WebSocket.CONNECTING) remote.close();
    };
    client.on('message', (data, binary) => {
      if (opened && remote.readyState === WebSocket.OPEN) remote.send(data, { binary });
      else if (!detached) queued.push({ data, binary });
    });
    remote.on('message', (data, binary) => {
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary });
    });
    client.once('error', detach);
    remote.once('error', detach);
    client.once('close', detach);
    remote.once('close', detach);
    remote.once('open', () => {
      if (closed || released || !grant || grant.id !== requested || grant.phase !== 'awaiting_first_connection') {
        detach();
        return;
      }
      opened = true;
      grant.phase = 'claimed';
      claimedGrants.push(requested);
      for (const message of queued.splice(0)) remote.send(message.data, { binary: message.binary });
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('loopback provider failed to bind');
  const origin = `http://127.0.0.1:${address.port}`;

  return {
    origin,
    sessionId,
    controlOrigin,
    createKeys,
    issuedGrants,
    claimedGrants,
    createCount: () => createCount,
    stopCount: () => stopCount,
    released: () => released,
    releaseChecks: () => releaseChecks,
    async close() {
      if (closed) return;
      closed = true;
      for (const resolve of [...pendingCreateWaiters]) resolve();
      for (const socket of sockets) socket.terminate();
      for (const socket of httpSockets) socket.destroy();
      await new Promise<void>(resolve => websocketServer.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
    },
  };
}
