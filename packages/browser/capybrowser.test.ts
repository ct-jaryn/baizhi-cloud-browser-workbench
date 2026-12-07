import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CapyBrowser, CapyBrowserError } from './capybrowser.ts';

const key = 'fixture-provider-key';
const fixtureRun = 'sess_fixture';
const envelope = (data: unknown, status = 200) => Response.json({ code: 'ok', data }, { status });

test('CapyBrowser manages the original run using stable idempotency and confirms separate state fields', async () => {
  const calls: { url: string; method?: string; body?: BodyInit | null }[] = [];
  const provider = new CapyBrowser({ apiKey: key, fetchImpl: async (url, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), `Bearer ${key}`);
    assert.equal(init?.redirect, 'error');
    calls.push({ url: String(url), method: init?.method, body: init?.body });
    if (init?.method === 'POST') {
      assert.equal(headers.get('idempotency-key'), 'request-fixture-1');
      return envelope({ session_id: fixtureRun, status: 'starting' }, 202);
    }
    return envelope({ session_id: fixtureRun, status: init?.method === 'DELETE' ? 'released' : 'ready',
      human_action_status: init?.method === 'DELETE' ? 'completed' : 'in_progress', save_status: 'saved',
      billing: { status: 'settled', actual_charge_centipoints: 125 } });
  } });
  assert.deepEqual(await provider.createRun({ idempotencyKey: 'request-fixture-1', maxSeconds: 600, profileId: 'prof_fixture' }), {
    id: fixtureRun, status: 'starting',
  });
  assert.deepEqual(await provider.getRun(fixtureRun), { id: fixtureRun, status: 'ready', humanControl: true, saveStatus: 'saved', billingStatus: 'settled', actualChargeCentipoints: 125 });
  assert.deepEqual(await provider.stopRun(fixtureRun), { id: fixtureRun, status: 'released', saveStatus: 'saved', billingStatus: 'settled', actualChargeCentipoints: 125 });
  assert.deepEqual(calls.map(call => [new URL(call.url).pathname, call.method]), [
    ['/openapi/v1/browser/sessions', 'POST'], ['/openapi/v1/browser/sessions/sess_fixture', 'GET'], ['/openapi/v1/browser/sessions/sess_fixture', 'DELETE'],
  ]);
  assert.deepEqual(JSON.parse(String(calls[0].body)), { max_seconds: 600, profile_id: 'prof_fixture' });
});

test('CapyBrowser recognizes an accepted stop only when the receipt binds to the requested session', async () => {
  const receipts = [
    envelope({ session_id: fixtureRun, status: 'ready' }, 202),
    envelope({ session_id: 'different_session', status: 'stopping' }, 202),
  ];
  const provider = new CapyBrowser({ apiKey: key, fetchImpl: async (url, init) => {
    assert.equal(init?.method, 'DELETE');
    assert.equal(new URL(String(url)).pathname, '/openapi/v1/browser/sessions/' + fixtureRun);
    const response = receipts.shift();
    assert.ok(response);
    return response;
  } });
  assert.deepEqual(await provider.stopRun(fixtureRun), { id: fixtureRun, status: 'ready', stopAccepted: true });
  await assert.rejects(provider.stopRun(fixtureRun), { code: 'cloud_browser_invalid_response', uncertain: true });
  assert.deepEqual(receipts, []);
});

test('CapyBrowser distinguishes explicit quota rejection, a lost outcome and a cancelled unsent creation', async () => {
  let calls = 0;
  const provider = new CapyBrowser({ apiKey: key, fetchImpl: async () => {
    calls++;
    if (calls === 1) return Response.json({ code: 'account_concurrency_exceeded', message: key }, { status: 429, headers: { 'retry-after': '7' } });
    throw new Error(`raw request error ${key}`);
  } });
  const payload = { idempotencyKey: 'request-fixture-1', maxSeconds: 600 };
  await assert.rejects(provider.createRun(payload), { code: 'account_concurrency_exceeded', uncertain: false, retryAfterSeconds: 7 });
  await assert.rejects(provider.createRun(payload), { code: 'cloud_browser_provider_unreachable', uncertain: true, message: '百智云请求未收到有效回执' });
  await assert.rejects(provider.createRun(payload, AbortSignal.abort()), { code: 'cancelled', uncertain: false });
  assert.equal(calls, 2);
});

test('CapyBrowser keeps safe create request IDs with the HTTP receipt when the session is unknown', async () => {
  const input = { idempotencyKey: 'request-fixture-1', maxSeconds: 600 };
  const receipts = [
    { status: 503, body: { code: 'fixture', request_id: 'req-fixture_1', message: key }, id: 'req-fixture_1' },
    { status: 202, body: { code: 'ok', request_id: 'req-fixture_2', data: {} }, id: 'req-fixture_2' },
    ...['https://example.com/receipt', 'Bearer_fixture', 'sk_fixture', 'jaryn_key_fixture',
      'req-trailing\n', 'req-' + key.toUpperCase(), 'req-' + input.idempotencyKey, null].map(requestId => ({
      status: 503, body: { code: 'fixture', request_id: requestId, message: key }, id: undefined,
    })),
  ];
  for (const { status, body, id } of receipts) {
    const provider = new CapyBrowser({ apiKey: key, fetchImpl: async () => Response.json(body, { status }) });
    await assert.rejects(provider.createRun(input), (error: unknown) => {
      assert.ok(error instanceof CapyBrowserError);
      assert.equal(error.uncertain, true);
      assert.equal(error.httpStatus, status);
      assert.equal(error.providerRequestId, id);
      assert.ok(!error.message.includes(key));
      return true;
    });
  }
  const disconnected = new CapyBrowser({ apiKey: key, fetchImpl: async () => { throw new Error('no response'); } });
  await assert.rejects(disconnected.createRun(input), {
    code: 'cloud_browser_provider_unreachable', providerRequestId: undefined, httpStatus: undefined,
  });
});

test('CapyBrowser rejects control redirects and verifies artifact bytes and SHA before returning them', async () => {
  const fixtureBytes = Buffer.from('fixture');
  const sha256 = createHash('sha256').update(fixtureBytes).digest('hex');
  const provider = new CapyBrowser({ apiKey: key, fetchImpl: async url => {
    if (new URL(String(url)).pathname.endsWith('/control')) return envelope({ cdp_url: `wss://untrusted.example/?token=${key}` });
    return new Response(fixtureBytes, { headers: { 'content-length': String(fixtureBytes.length), 'x-content-sha256': sha256 } });
  } });
  await assert.rejects(provider.getControl(fixtureRun), { code: 'cloud_browser_invalid_control', message: '百智云控制地址无效' });
  const artifact = { id: 'dl_fixture', filename: 'fixture.txt', size_bytes: fixtureBytes.length, sha256, state: 'ready' as const };
  assert.deepEqual(await provider.getDownload(fixtureRun, artifact), { bytes: fixtureBytes, sha256, filename: 'fixture.txt' });
  await assert.rejects(provider.getDownload(fixtureRun, { ...artifact, sha256: '0'.repeat(64) }), { code: 'cloud_browser_download_unconfirmed' });
});

test('CapyBrowser requires both download integrity headers and rejects bytes that disagree with valid metadata', async t => {
  const fixtureBytes = Buffer.from('fixture');
  const sha256 = createHash('sha256').update(fixtureBytes).digest('hex');
  const artifact = { id: 'dl_fixture', filename: 'fixture.txt', size_bytes: fixtureBytes.length, sha256, state: 'ready' as const };
  const validHeaders = { 'Content-Length': String(fixtureBytes.length), 'X-Content-SHA256': sha256.toUpperCase() };
  const invalidHeaders = [
    ['missing length', 'Content-Length', null],
    ['non-decimal length', 'Content-Length', '0x7'],
    ['incorrect length', 'Content-Length', '8'],
    ['missing SHA-256', 'X-Content-SHA256', null],
    ['empty SHA-256', 'X-Content-SHA256', ''],
    ['incorrect SHA-256', 'X-Content-SHA256', '0'.repeat(64)],
  ] as const;

  for (const [name, header, value] of invalidHeaders) {
    await t.test(name, async () => {
      const headers = new Headers(validHeaders);
      if (value === null) headers.delete(header);
      else headers.set(header, value);
      let cancelled = false;
      const body = new ReadableStream({ cancel() { cancelled = true; } });
      const provider = new CapyBrowser({ apiKey: key, fetchImpl: async () => new Response(body, { headers }) });
      await assert.rejects(provider.getDownload(fixtureRun, artifact), { code: 'cloud_browser_download_unconfirmed' });
      assert.equal(cancelled, true);
    });
  }

  const good = new CapyBrowser({ apiKey: key, fetchImpl: async () => new Response(fixtureBytes, { headers: validHeaders }) });
  assert.deepEqual(await good.getDownload(fixtureRun, artifact), { bytes: fixtureBytes, sha256, filename: 'fixture.txt' });
  for (const bytes of [Buffer.from('corrupt'), fixtureBytes.subarray(1)]) {
    const bad = new CapyBrowser({ apiKey: key, fetchImpl: async () => new Response(bytes, { headers: validHeaders }) });
    await assert.rejects(bad.getDownload(fixtureRun, artifact), { code: 'cloud_browser_download_unconfirmed' });
  }
});
