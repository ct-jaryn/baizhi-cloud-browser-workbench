import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { connect } from 'node:tls';
import { createKnowledgeHttpsProxy } from './knowledge-https-proxy.ts';

// This self-signed certificate is trusted only by the loopback test client.
const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgkfUrKgDKRzHgmcoa
vpdkEdq1ffgGOJSgqRfAMjBZdCGhRANCAARdGokDU9TyRnV7t+CYVlOfZFMhgFmx
m8Sx4CrBQxZEeNY4HJ0q05D5ooMtJFlUo8hquViKobbRiPDj8Zf0AcZ1
-----END PRIVATE KEY-----`;
const cert = `-----BEGIN CERTIFICATE-----
MIIBdjCCARygAwIBAgIUEEE+IGvPrgnkaatT3JGOkfQcdXIwCgYIKoZIzj0EAwIw
ITEfMB0GA1UEAwwWa25vd2xlZGdlLmV4YW1wbGUudGVzdDAeFw0yNjExMTcxNzM5
MDlaFw0zNTAyMDMxNzM5MDlaMCExHzAdBgNVBAMMFmtub3dsZWRnZS5leGFtcGxl
LnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARdGokDU9TyRnV7t+CYVlOf
ZFMhgFmxm8Sx4CrBQxZEeNY4HJ0q05D5ooMtJFlUo8hquViKobbRiPDj8Zf0AcZ1
ozIwMDAdBgNVHQ4EFgQUizvpZn3freywfwdckk6xI0+E9YowDwYDVR0TAQH/BAUw
AwEB/zAKBggqhkjOPQQDAgNIADBFAiEAxGGsKG91LT+9ByvmaMjOf3viak6NFdCO
9p1jo9AnfYICIFBAKV6VWIvgs0T7KtFfsyA/1W8sk3c45kRwJop6XuPM
-----END CERTIFICATE-----`;
const host = 'knowledge.example.test';
const username = 'isolated-test';
const password = 'fixture-only-credential-32-bytes';
const auth = 'Proxy-Authorization: Basic ' + Buffer.from(`${username}:${password}`).toString('base64') + '\r\n';
const okay = 'HTTP/1.1 200 Connection Established\r\n\r\n';
const authority = (target = host + ':443', authorization = auth, body = '') =>
  `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${authorization}\r\n${body}`;
type Limits = NonNullable<Parameters<typeof createKnowledgeHttpsProxy>[0]['limits']>;
type Resolve = NonNullable<NonNullable<Parameters<typeof createKnowledgeHttpsProxy>[1]>['resolve']>;
const testAddress = { address: '8.8.8.8', family: 4 } as const;

async function fixture(t: TestContext, resolve: Resolve = async () => [testAddress], limits?: Limits) {
  const sockets = new Set<Socket>();
  const lookups: string[] = [];
  const dials: unknown[] = [];
  const received: Buffer[] = [];
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  };
  const echo = createServer(socket => {
    track(socket);
    socket.on('data', (data: Buffer) => { received.push(data); socket.write(data); });
  });
  echo.listen(0, '127.0.0.1');
  await once(echo, 'listening');
  const echoAddress = echo.address();
  assert.ok(echoAddress && typeof echoAddress !== 'string');
  const proxy = createKnowledgeHttpsProxy({ cert, key, username, password, limits }, {
    async resolve(host, signal) { lookups.push(host); return resolve(host, signal); },
    dial(address, port) { dials.push({ address, port }); return createConnection(echoAddress.port, '127.0.0.1'); },
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const proxyAddress = proxy.address();
  assert.ok(proxyAddress && typeof proxyAddress !== 'string');
  const port = proxyAddress.port;
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([proxy, echo].map(server => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    })));
  });
  async function client() {
    const socket = connect({ host: '127.0.0.1', port, servername: host, ca: cert });
    track(socket);
    await once(socket, 'secureConnect');
    return socket;
  }
  async function reply(request: string) { return exchange(await client(), request); }
  return { received, dials, lookups, client, reply, port };
}

function exchange(socket: Socket, request = '', expected?: string, allowReset = false) {
  return new Promise<string>((resolve, reject) => {
    let text = '';
    const done = () => { cleanup(); resolve(text); };
    const error = (failure: NodeJS.ErrnoException) => {
      if (allowReset && failure.code === 'ECONNRESET') { done(); return; }
      cleanup();
      reject(failure);
    };
    const data = (chunk: Buffer) => {
      text += chunk.toString('utf8');
      if (expected && text.includes(expected)) done();
    };
    const cleanup = () => { socket.off('data', data); socket.off('error', error); socket.off('close', done); };
    socket.on('data', data);
    socket.once('error', error);
    socket.once('close', done);
    if (request) socket.write(request);
  });
}

test('requires TLS, single Basic credentials, canonical DNS host/443 and CONNECT', { timeout: 5000 }, async t => {
  const proxy = await fixture(t);
  for (const bad of ['', 'Proxy-Authorization: Basic bm9wZQ==\r\n', auth + auth]) {
    const result = await proxy.reply(authority(host + ':443', bad));
    assert.match(result, /^HTTP\/1\.1 407/);
    assert.match(result, /Proxy-Authenticate: Basic realm="knowledge"/);
    assert.doesNotMatch(result, new RegExp(username + '|' + password));
  }
  for (const target of ['127.0.0.1:443', host + ':80', 'localhost:443', 'a.internal:443', host + '.:443', '2130706433:443']) {
    assert.match(await proxy.reply(authority(target)), /^HTTP\/1\.1 403/, target);
  }
  assert.match(await proxy.reply(`CONNECT ${host}:443 HTTP/1.1\r\n${auth}Content-Length: 3\r\n\r\nabc`), /^HTTP\/1\.1 400/);
  assert.match(await proxy.reply(`GET https://${host}/ HTTP/1.1\r\nHost: ${host}\r\n${auth}\r\n`), /^HTTP\/1\.1 405/);
  const plaintext = createConnection(proxy.port, '127.0.0.1');
  assert.doesNotMatch(await exchange(plaintext, authority(), undefined, true), /^HTTP\/1\.1 200/);
  assert.deepEqual(proxy.lookups, []);
  assert.deepEqual(proxy.dials, []);
});

test('remote socket receives a pinned public address and every new tunnel rejects unsafe or mixed DNS', { timeout: 5000 }, async t => {
  const answers = [[testAddress, { address: '2606:4700:4700::1111', family: 6 }],
    [testAddress, { address: '169.254.169.254', family: 4 }], [], [{ address: '::ffff:192.168.1.1', family: 6 }],
    [{ address: testAddress.address, family: 6 }]] as const;
  let index = 0;
  const proxy = await fixture(t, async () => [...answers[index++]]);
  const client = await proxy.client();
  assert.equal(await exchange(client, authority(undefined, undefined, 'early'), okay + 'early'), okay + 'early');
  assert.equal(await exchange(client, 'later', 'later'), 'later');
  client.destroy();
  for (let i = 1; i < answers.length; i++) assert.match(await proxy.reply(authority()), /^HTTP\/1\.1 403/);
  assert.deepEqual(proxy.lookups, answers.map(() => host));
  assert.deepEqual(proxy.dials, [{ address: testAddress, port: 443 }]);
  assert.equal(Buffer.concat(proxy.received).toString(), 'earlylater');
});

test('a configured proxy carries 100 independent loopback fixture tunnels at once', { timeout: 10_000 }, async t => {
  const proxy = await fixture(t, undefined, { maxConnections: 256, maxPendingLookups: 128 });
  const clients = await Promise.all(Array.from({ length: 100 }, () => proxy.client()));
  await Promise.all(clients.map(async socket => {
    assert.equal(await exchange(socket, authority(), okay), okay);
  }));
  assert.equal(proxy.lookups.length, clients.length);
  assert.equal(proxy.dials.length, clients.length);
  await Promise.all(clients.map(async (socket, index) => {
    const marker = `client-${index}-echo`;
    assert.equal(await exchange(socket, marker, marker), marker);
  }));
});

test('bounds stalled DNS resolution, simultaneous DNS admission and abandoned header parsing', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers<void>();
  const proxy = await fixture(t, async (_host, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    entered.resolve();
  }), { maxPendingLookups: 1, setupMs: 350, headerMs: 220 });
  const first = proxy.reply(authority());
  await entered.promise;
  const connected = await proxy.client();
  assert.match(await exchange(connected, authority()), /^HTTP\/1\.1 503/);
  assert.match(await first, /^HTTP\/1\.1 504/);
  assert.deepEqual(proxy.dials, []);
  const abandoned = await proxy.client();
  assert.equal(await exchange(abandoned, `CONNECT ${host}:443 HTTP/1.1\r\n`), '');
});

test('meters both tunnel directions and enforces idle plus absolute lifetime', { timeout: 5000 }, async t => {
  const bounded = await fixture(t, undefined, { maxBytes: 32, idleMs: 100, lifetimeMs: 900 });
  const byteLimited = await bounded.client();
  assert.equal(await exchange(byteLimited, authority(), okay), okay);
  assert.equal(await exchange(byteLimited, '1'.repeat(17), undefined, true), '');
  assert.equal(Buffer.concat(bounded.received).length, 17);

  const idle = await bounded.client();
  assert.equal(await exchange(idle, authority(), okay), okay);
  assert.equal(await exchange(idle), '');

  const short = await fixture(t, undefined, { idleMs: 1500, lifetimeMs: 250 });
  const active = await short.client();
  assert.equal(await exchange(active, authority(), okay), okay);
  const traffic = setInterval(() => active.write('x'), 40);
  try { assert.match(await exchange(active, '', undefined, true), /^x+$/); }
  finally { clearInterval(traffic); }
});
