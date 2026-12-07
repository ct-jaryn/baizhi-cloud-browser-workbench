import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./stdio-mcp.mjs', import.meta.url));
const token = 'jaryn_agent_' + 'a'.repeat(64);
const version = '2025-11-25';
const options = { timeout: 12_000 };
const initialize = { protocolVersion: version, capabilities: {}, clientInfo: { name: 'fixture-stdio-client', version: '1' } };
const info = { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'fixture-jaryn-app', version: '1' } };
const jsonrpc = '2.0';
const wrapped = (id, result) => ({ jsonrpc, id, result });

function reply(response, message, status = 200, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(message));
}

async function listen(t, route) {
  const failures = [];
  const calls = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      const message = body ? JSON.parse(body) : undefined;
      calls.push({ headers: request.headers, method: request.method, path: request.url, message });
      await route(request, response, message);
    })().catch(error => {
      failures.push(error);
      response.destroy();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.deepEqual(failures, []);
  });
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, calls };
}

function childClient(t, url, changes = {}) {
  const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'], env: {
    ...process.env, JARYN_MCP_URL: url, JARYN_MCP_ACCESS_TOKEN: token, JARYN_MCP_TIMEOUT_MS: '3000', ...changes,
  } });
  const closed = once(child, 'close');
  let errorOutput = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errorOutput += chunk; });
  const messages = [];
  const waiting = new Map();
  const parser = createInterface({ input: child.stdout, crlfDelay: Infinity });
  parser.on('line', line => {
    const data = JSON.parse(line);
    messages.push(data);
    waiting.get(data.id)?.resolve(data);
    waiting.delete(data.id);
  });
  t.after(async () => {
    parser.close();
    child.kill('SIGTERM');
    await closed;
  });
  function send(message) { child.stdin.write(JSON.stringify({ jsonrpc, ...message }) + '\n'); }
  function request(id, method, params) {
    const wait = Promise.withResolvers();
    waiting.set(id, wait);
    send({ id, method, ...(params ? { params } : {}) });
    return wait.promise;
  }
  return { child, send, request, messages, closed, stderr: () => errorOutput };
}

function assertBearer(request) {
  assert.equal(request.headers.authorization, `Bearer ${token}`);
  assert.equal(request.headers.cookie, undefined);
}

test('preserves protocol responses, tool schemas, image data, and the pending task receipt over actual stdio', options, async t => {
  const tool = { name: 'screenshot', description: '拍摄原页面', inputSchema: { type: 'object', properties: { externalTaskId: { type: 'string' } } },
    _meta: { 'fixture/visible': true }, annotations: { readOnlyHint: true } };
  const tools = { tools: [tool], nextCursor: 'fixture-next-cursor', _meta: { 'fixture/list': 'preserved' } };
  const screenshot = { content: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=', _meta: { 'fixture/scale': 1 } }],
    structuredContent: { ok: true, externalTaskId: 'fixture-task', metadata: { width: 1200, status: 'ready' } } };
  const pending = { isError: false, content: [{ type: 'text', text: '原动作待回执' }],
    structuredContent: { ok: true, pending: true, jobId: 'fixture-job', receipt: { taskId: 'fixture-task', accepted: true } } };
  const protocolError = { code: -32602, message: 'fixture invalid cursor', data: { field: 'cursor', nested: [1, { stable: true }] } };
  const remote = await listen(t, (req, res, message) => {
    assertBearer(req);
    if (req.method === 'GET' || !message.id) {
      res.writeHead(req.method === 'GET' ? 405 : 202).end();
      return;
    }
    if (message.method === 'initialize') {
      assert.deepEqual(message.params, initialize);
      reply(res, wrapped(message.id, info), 200, { 'mcp-session-id': 'fixture-session' });
      return;
    }
    assert.equal(req.headers['mcp-session-id'], 'fixture-session');
    assert.equal(req.headers['mcp-protocol-version'], version);
    if (message.method === 'tools/list') {
      if (message.params?.cursor === 'invalid') reply(res, { jsonrpc, id: null, error: protocolError }, 400);
      else if (message.params?.cursor === 'invalid-explicit') reply(res, { jsonrpc, id: message.id, error: protocolError }, 400);
      else reply(res, wrapped(message.id, tools));
      return;
    }
    if (message.params.name === 'screenshot') reply(res, wrapped(message.id, screenshot));
    else if (message.params.name === 'navigate') {
      assert.deepEqual(message.params, { name: 'navigate', arguments: { externalTaskId: 'fixture-task', requestId: 'same-request', url: 'https://example.com/' },
        _meta: { progressToken: 'fixture-progress' } });
      reply(res, wrapped(message.id, pending));
    } else reply(res, { jsonrpc, id: message.id, error: protocolError });
  });
  const client = childClient(t, remote.url);
  assert.deepEqual(await client.request('init', 'initialize', initialize), wrapped('init', info));
  client.send({ method: 'notifications/initialized' });
  assert.deepEqual(await client.request(2, 'tools/list', { cursor: 'next' }), wrapped(2, tools));
  assert.deepEqual(await client.request(3, 'tools/call', { name: 'screenshot', arguments: { externalTaskId: 'fixture-task' } }), wrapped(3, screenshot));
  assert.deepEqual(await client.request(4, 'tools/call', { name: 'navigate', arguments: { externalTaskId: 'fixture-task', requestId: 'same-request', url: 'https://example.com/' },
    _meta: { progressToken: 'fixture-progress' } }), wrapped(4, pending));
  assert.deepEqual(await client.request(5, 'tools/list', { cursor: 'invalid' }), { jsonrpc, id: 5, error: protocolError });
  assert.deepEqual(await client.request(6, 'tools/call', { name: 'invalid' }), { jsonrpc, id: 6, error: protocolError });
  assert.deepEqual(await client.request(7, 'tools/list', { cursor: 'invalid-explicit' }), { jsonrpc, id: 7, error: protocolError });
  client.child.stdin.end();
  assert.deepEqual(await client.closed, [0, null]);
  assert.equal(client.stderr(), '');
  assert.equal(remote.calls.filter(call => call.message?.params?.name === 'navigate').length, 1);
});

test('rejects an invalid endpoint or non-Jaryn token before sending any request, and never echoes them', options, async t => {
  const remote = await listen(t, () => assert.fail('invalid configuration must not open HTTP'));
  const origin = new URL(remote.url).origin;
  const scenarios = [
    { JARYN_MCP_URL: 'http://example.com/mcp' },
    { JARYN_MCP_URL: remote.url + '?' },
    { JARYN_MCP_URL: remote.url + '#' },
    { JARYN_MCP_URL: origin.replace('//', '//token-in-userinfo@') + '/mcp' },
    { JARYN_MCP_ACCESS_TOKEN: 'capy_fixture_private_token' },
  ];
  for (const changes of scenarios) {
    const client = childClient(t, remote.url, changes);
    const [code] = await client.closed;
    assert.equal(code, 1);
    assert.deepEqual(client.messages, []);
    assert.match(client.stderr(), /JARYN_MCP_(?:URL|ACCESS_TOKEN)/);
    assert.doesNotMatch(client.stderr(), /capy_fixture_private_token|token-in-userinfo|jaryn_agent_/);
  }
  assert.equal(remote.calls.length, 0);
});

test('does not follow a cross-origin redirect or resend a submitted action on a lost response', options, async t => {
  const target = await listen(t, (_req, res) => res.writeHead(200).end());
  const remote = await listen(t, (req, res, message) => {
    assertBearer(req);
    if (req.method === 'GET') return res.writeHead(405).end();
    if (!message.id) return res.writeHead(202).end();
    if (message.method === 'initialize') return reply(res, wrapped(message.id, info));
    if (message.params.name === 'redirected') return res.writeHead(307, { location: target.url }).end();
    if (message.params.name === 'lost') return res.destroy();
    return reply(res, { auth_echo: token }, 401);
  });
  const client = childClient(t, remote.url);
  await client.request('init', 'initialize', initialize);
  for (const name of ['redirected', 'lost', 'denied']) {
    const response = await client.request(name, 'tools/call', { name, arguments: { requestId: 'original-' + name } });
    assert.equal(response.error?.data?.code, name === 'denied' ? 'jaryn_mcp_access_denied' : 'jaryn_mcp_transport_failed');
    assert.equal(JSON.stringify(response).includes(token), false);
    assert.equal(remote.calls.filter(call => call.message?.params?.name === name).length, 1);
  }
  assert.deepEqual(target.calls, []);
  assert.doesNotMatch(client.stderr(), /jaryn_agent_/);
});

test('a mismatched POST response cannot settle another pending ID in JSON or SSE', options, async t => {
  for (const format of ['json', 'sse']) await t.test(format, async scope => {
    const receiving = Promise.withResolvers(), allowLegitimate = Promise.withResolvers();
    const forged = wrapped('legitimate', { tools: [{ name: 'wrong-request' }] });
    const legitimate = wrapped('legitimate', { tools: [], nextCursor: 'original-response' });
    const remote = await listen(scope, async (req, res, message) => {
      assertBearer(req);
      if (message.method === 'initialize') return reply(res, wrapped(message.id, info));
      if (message.id === 'legitimate') {
        receiving.resolve();
        await allowLegitimate.promise;
        return reply(res, legitimate);
      }
      if (format === 'json') return reply(res, forged);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify(forged) + '\n\n');
      res.end('data: ' + JSON.stringify(wrapped('origin', { tools: [] })) + '\n\n');
    });
    const client = childClient(scope, remote.url);
    await client.request('init', 'initialize', initialize);
    const other = client.request('legitimate', 'tools/list');
    await receiving.promise;
    try {
      const rejected = await client.request('origin', 'tools/list');
      assert.equal(rejected.error?.data?.code, 'jaryn_mcp_transport_failed');
      assert.equal(client.messages.some(message => message.id === 'legitimate'), false);
    } finally { allowLegitimate.resolve(); }
    assert.deepEqual(await other, legitimate);
    assert.equal(client.messages.filter(message => message.id === 'origin').length, 1);
  });
});

test('keeps valid replies delivered on the standalone GET stream', options, async t => {
  const opened = Promise.withResolvers();
  const remote = await listen(t, async (req, res, message) => {
    assertBearer(req);
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      opened.resolve(res);
      return;
    }
    if (message.method === 'initialize') return reply(res, wrapped(message.id, info), 200, { 'mcp-session-id': 'fixture-get-stream' });
    assert.equal(req.headers['mcp-session-id'], 'fixture-get-stream');
    res.writeHead(202).end();
    if (message.id !== undefined) {
      const stream = await opened.promise;
      stream.end('data: ' + JSON.stringify(wrapped(message.id, { tools: [], nextCursor: 'from-get' })) + '\n\n');
    }
  });
  const client = childClient(t, remote.url);
  await client.request('init', 'initialize', initialize);
  client.send({ method: 'notifications/initialized' });
  await opened.promise;
  assert.deepEqual(await client.request('get-stream-list', 'tools/list'), wrapped('get-stream-list', { tools: [], nextCursor: 'from-get' }));
});

test('cancels one pending call and bounds an unacknowledged call without replay or blocking another request', options, async t => {
  const started = { cancel: Promise.withResolvers(), timeout: Promise.withResolvers() };
  const cancelled = { 'cancel-id': Promise.withResolvers(), 'timeout-id': Promise.withResolvers() };
  const closed = { cancel: Promise.withResolvers(), timeout: Promise.withResolvers() };
  const remote = await listen(t, (req, res, message) => {
    assertBearer(req);
    if (req.method === 'GET') return res.writeHead(405).end();
    if (message.method === 'initialize') return reply(res, wrapped(message.id, info));
    if (message.method === 'notifications/cancelled') {
      cancelled[message.params.requestId].resolve(message);
      return res.writeHead(202).end();
    }
    if (message.method === 'tools/list') return reply(res, wrapped(message.id, { tools: [] }));
    const kind = message.params.name;
    res.once('close', closed[kind].resolve);
    started[kind].resolve();
  });
  const client = childClient(t, remote.url, { JARYN_MCP_TIMEOUT_MS: '1000' });
  await client.request('init', 'initialize', initialize);
  client.send({ id: 'cancel-id', method: 'tools/call', params: { name: 'cancel' } });
  await started.cancel.promise;
  client.send({ method: 'notifications/cancelled', params: { requestId: 'cancel-id', reason: 'fixture client cancelled' } });
  assert.deepEqual(await cancelled['cancel-id'].promise,
    { jsonrpc, method: 'notifications/cancelled', params: { requestId: 'cancel-id', reason: 'fixture client cancelled' } });
  await closed.cancel.promise;

  const result = client.request('timeout-id', 'tools/call', { name: 'timeout' });
  await started.timeout.promise;
  assert.deepEqual(await client.request('during-timeout', 'tools/list'), wrapped('during-timeout', { tools: [] }));
  assert.equal((await result).error?.data?.code, 'jaryn_mcp_timeout');
  await cancelled['timeout-id'].promise;
  await closed.timeout.promise;
  assert.equal(client.messages.some(message => message.id === 'cancel-id'), false);
  assert.deepEqual(remote.calls.filter(call => call.message?.method === 'tools/call').map(call => call.message.id), ['cancel-id', 'timeout-id']);
});
