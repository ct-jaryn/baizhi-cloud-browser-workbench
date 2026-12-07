import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../contracts/index.ts';
import { createModel, modelToolContextBytes, ModelRateLimitError, ModelRequestNotSentError } from './model.ts';
import type { ModelMessage, ModelUsageMeter } from './model.ts';

const configuration = { url: 'http://127.0.0.1:1/v1', key: 'local-fixture-key', model: 'fixture-model' };
const messages: ModelMessage[] = [{ role: 'user', content: '预算 fixture' }];
const output = { choices: [{ message: { content: 'fixture output' }, finish_reason: 'stop' }] };
const expectedInput = 16 + Math.ceil(Buffer.byteLength('预算 fixture') / 2);

function ledger() {
  const estimated: number[] = [], actual: number[] = [];
  let releases = 0;
  const meter: ModelUsageMeter = {
    async reserve(tokens) {
      estimated.push(tokens);
      return {
        async record(tokens) { actual.push(tokens); },
        async release() { releases++; },
      };
    },
  };
  return { meter, estimated, actual, releases: () => releases };
}

function stream(...events: unknown[]) {
  return new Response(events.map(event => `data: ${event === '[DONE]' ? '[DONE]' : JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

test('model POST waits for the workspace meter and uses the original budget error', async () => {
  const receipt = Promise.withResolvers<never>();
  const called = Promise.withResolvers<number>();
  let posts = 0;
  const model = createModel({
    ...configuration,
    fetchImpl: async () => { posts++; return Response.json(output); },
    usageMeter: { reserve(tokens) { called.resolve(tokens); return receipt.promise; } },
  });
  const step = model.step(messages, 10, undefined, 'none');
  assert.equal(await called.promise, expectedInput + 10);
  assert.equal(posts, 0);
  const denied = new AppError('workspace_model_budget_exhausted', '预算已达到上限。', 409);
  receipt.reject(denied);
  await assert.rejects(step, error => error === denied);
  assert.equal(posts, 0);
});

test('workspace estimates include actual tools, history, images and maximum output', async () => {
  const tracker = ledger();
  const requests: Array<{ max_tokens: number; messages: ModelMessage[]; tools?: unknown[] }> = [];
  const history: ModelMessage[] = [
    ...messages,
    { role: 'assistant', content: null, tool_calls: [{ id: 'fixture', type: 'function', function: { name: 'screenshot', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'fixture', content: [{ type: 'text', text: '文字' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,fixture' } }] },
  ];
  const fetchImpl: typeof fetch = async (_url, request) => {
    assert.ok(tracker.estimated.length > requests.length);
    requests.push(JSON.parse(String(request?.body)));
    return Response.json({ ...output, usage: { total_tokens: 43 } });
  };
  const options = { ...configuration, fetchImpl, usageMeter: tracker.meter };
  const model = createModel(options);
  await model.step(history, 19, undefined, 'all');
  await model.step(history, 20, undefined, 'atomic');
  await model.step(history, 21, undefined, 'none');
  await createModel({ ...options, tools: false }).step(history, 22);
  const historyTokens = expectedInput + 32 + 4096 + Math.ceil(Buffer.byteLength('文字') / 2) +
    Math.ceil(Buffer.byteLength(JSON.stringify(history[1].tool_calls)) / 2);
  assert.deepEqual(tracker.estimated, [
    historyTokens + 19 + Math.ceil(modelToolContextBytes.all / 3),
    historyTokens + 20 + Math.ceil(modelToolContextBytes.atomic / 3),
    historyTokens + 21,
    historyTokens + 22,
  ]);
  assert.deepEqual(requests.map(request => request.max_tokens), [19, 20, 21, 22]);
  assert.deepEqual(requests.map(request => Boolean(request.tools)), [true, true, false, false]);
  assert.ok(requests.every(request => JSON.stringify(request.messages) === JSON.stringify(history)));
  assert.deepEqual(tracker.actual, [43, 43, 43, 43]);
});

test('meter settles complete coherent JSON and SSE receipts even when output fails validation', async () => {
  const tracker = ledger();
  const responses = [
    Response.json({ ...output, usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }),
    stream({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], usage: null },
      { choices: [], usage: { total_tokens: 109 } }, '[DONE]'),
    Response.json({ ...output, usage: { prompt_tokens: 20, completion_tokens: 7 } }),
    stream({ choices: [{ delta: { tool_calls: [{ index: 53 }] } }] },
      { choices: [], usage: { prompt_tokens: 8, completion_tokens: 7, total_tokens: 15 } }, '[DONE]'),
    Response.json({ choices: [{ message: { content: '' }, finish_reason: 'stop' }], usage: { total_tokens: 12 } }),
  ];
  const model = createModel({ ...configuration, usageMeter: tracker.meter, fetchImpl: async () => responses.shift()! });
  const step = () => model.step(messages, 10, undefined, 'none');
  assert.equal((await step()).usage?.total_tokens, 25);
  assert.equal((await step()).usage?.total_tokens, 109);
  assert.equal((await step()).usage?.total_tokens, 27);
  await assert.rejects(step(), { code: 'model_response_invalid' });
  await assert.rejects(step(), { code: 'model_response_invalid' });
  assert.ok(tracker.estimated[1] < 109);
  assert.deepEqual(tracker.actual, [25, 109, 27, 15, 12]);
  assert.equal(tracker.releases(), 0);
});

test('absent, inconsistent and truncated usage leave the original reservation intact', async () => {
  const tracker = ledger();
  const responses = [
    Response.json(output),
    Response.json({ ...output, usage: { total_tokens: 0 } }),
    Response.json({ ...output, usage: { prompt_tokens: 0, completion_tokens: 2, total_tokens: 2 } }),
    Response.json({ ...output, usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 24 } }),
    Response.json({ ...output, usage: { prompt_tokens: 20, completion_tokens: -1, total_tokens: 20 } }),
    stream({ choices: [{ delta: { content: 'ok' } }], usage: { total_tokens: 10 } },
      { choices: [], usage: { total_tokens: 11 } }, '[DONE]'),
    stream({ choices: [{ delta: { content: 'partial' }, finish_reason: 'stop' }] }, { choices: [], usage: { total_tokens: 33 } }),
    new Response('{', { headers: { 'content-type': 'application/json' } }),
    Response.json({ retry_after_seconds: 999 }, { status: 429, headers: { 'retry-after': '12' } }),
  ];
  const model = createModel({ ...configuration, usageMeter: tracker.meter, fetchImpl: async () => {
    if (responses.length) return responses.shift()!;
    throw new Error('mock unreachable');
  } });
  for (let index = 0; index < 6; index++) assert.equal((await model.step(messages, 6, undefined, 'none')).usage, undefined);
  await assert.rejects(model.step(messages, 6, undefined, 'none'), { code: 'model_response_interrupted' });
  await assert.rejects(model.step(messages, 6, undefined, 'none'), { code: 'model_response_invalid' });
  await assert.rejects(model.step(messages, 6, undefined, 'none'), error =>
    error instanceof ModelRateLimitError && error.code === 'model_rate_limited' && error.retryAfterSeconds === 12);
  await assert.rejects(model.step(messages, 6, undefined, 'none'), { code: 'model_unreachable' });
  assert.deepEqual(tracker.estimated, Array(10).fill(expectedInput + 6));
  assert.deepEqual(tracker.actual, []);
  assert.equal(tracker.releases(), 0);
});

test('model rate limits expose only a valid Retry-After delta and never retry the request', async () => {
  const cases = [
    { response: Response.json({ retry_after_seconds: 90 }, { status: 429, headers: { 'retry-after': '17' } }), expected: 17 },
    { response: Response.json({ retry_after_seconds: 17 }, { status: 429 }), expected: undefined },
    { response: new Response(null, { status: 429, headers: { 'retry-after': '0' } }), expected: 0 },
    { response: new Response(null, { status: 429, headers: { 'retry-after': `${'0'.repeat(100)}5` } }), expected: 5 },
    { response: new Response(null, { status: 429, headers: { 'retry-after': '-1' } }), expected: undefined },
    { response: new Response(null, { status: 429, headers: { 'retry-after': '1.5' } }), expected: undefined },
    { response: new Response(null, { status: 429, headers: { 'retry-after': 'not-a-date' } }), expected: undefined },
    { response: new Response(null, { status: 429, headers: { 'retry-after': '90000' } }), expected: 90_000 },
    { response: new Response(null, { status: 429, headers: { 'retry-after': '999999999999999999999999999' } }), expected: Number.MAX_SAFE_INTEGER },
  ];
  let posts = 0;
  const responses = [...cases.map(item => item.response)];
  const model = createModel({ ...configuration, fetchImpl: async () => {
    posts++;
    return responses.shift()!;
  } });

  for (const item of cases) {
    await assert.rejects(model.step(messages, 6, undefined, 'none'), error => {
      assert.ok(error instanceof ModelRateLimitError);
      assert.equal(error.code, 'model_rate_limited');
      assert.equal(error.status, 502);
      assert.equal(error.message, '模型 API 达到速率或用量限制。');
      assert.equal(error.retryAfterSeconds, item.expected);
      return true;
    });
  }
  assert.equal(posts, cases.length);
});

test('model rate limit accepts HTTP-date formats with upward rounding and clamps past dates to zero', async t => {
  const now = Date.parse('Mon, 01 Jan 2024 00:00:00 GMT') + 250;
  t.mock.method(Date, 'now', () => now);
  const headers = [
    { value: 'Mon, 01 Jan 2024 00:00:01 GMT', expected: 1 },
    { value: 'Monday, 01-Jan-24 00:00:03 GMT', expected: 3 },
    { value: 'Mon Jan  1 00:00:04 2024', expected: 4 },
    { value: 'Mon, 01 Jan 2024 00:00:00 GMT', expected: 0 },
  ];
  const responses = headers.map(({ value }) => new Response(null, { status: 429, headers: { 'retry-after': value } }));
  const model = createModel({ ...configuration, fetchImpl: async () => responses.shift()! });

  for (const item of headers) await assert.rejects(model.step(messages, 6, undefined, 'none'), error =>
    error instanceof ModelRateLimitError && error.retryAfterSeconds === item.expected);
});

test('Retry-After on other model failures does not change their error type', async () => {
  const responses = [401, 403, 408, 500, 503].map(status => new Response(null, { status, headers: { 'retry-after': '30' } }));
  const model = createModel({ ...configuration, fetchImpl: async () => responses.shift()! });
  for (const status of [401, 403, 408, 500, 503]) await assert.rejects(model.step(messages, 6, undefined, 'none'), error =>
    error instanceof AppError && !(error instanceof ModelRateLimitError) && error.code === 'model_request_failed');
});

test('ModelRequestNotSentError still releases the reservation before dispatch', async () => {
  const tracker = ledger();
  const original = new AppError('model_connection_changed', '连接已变更。', 409);
  const model = createModel({ ...configuration, usageMeter: tracker.meter, fetchImpl: async () => {
    throw new ModelRequestNotSentError(original);
  } });
  await assert.rejects(model.step(messages, 6, undefined, 'none'), error =>
    error instanceof ModelRequestNotSentError && error.code === original.code && error.status === original.status);
  assert.equal(tracker.releases(), 1);
  assert.deepEqual(tracker.actual, []);
});

test('cancellation before actual dispatch releases only the acquired reservation', async () => {
  const tracker = ledger();
  const permission = Promise.withResolvers<void>();
  const called = Promise.withResolvers<void>();
  const model = createModel({
    ...configuration,
    fetchImpl: async () => assert.fail('the local cancellation must prevent dispatch'),
    usageMeter: { async reserve(tokens) {
      called.resolve();
      await permission.promise;
      return tracker.meter.reserve(tokens);
    } },
  });
  const controller = new AbortController();
  const operation = model.step(messages, 10, controller.signal, 'none');
  await called.promise;
  controller.abort();
  permission.resolve();
  await assert.rejects(operation, { name: 'AbortError' });
  assert.equal(tracker.releases(), 1);
  await assert.rejects(model.step(messages, 10, controller.signal, 'none'), { name: 'AbortError' });
  assert.equal(tracker.releases(), 1);
  assert.deepEqual(tracker.estimated, [expectedInput + 10]);
});

test('the last send guard checks current authority after budget admission', async () => {
  const tracker = ledger();
  const admission = Promise.withResolvers<void>();
  const reserving = Promise.withResolvers<void>();
  const revoked = new AppError('external_access_revoked', '原接入已撤销或过期。', 403);
  let allowed = true, authorityChecks = 0;
  const model = createModel({
    ...configuration,
    fetchImpl: async () => assert.fail('the invalidated worker must not send the POST'),
    usageMeter: { async reserve(tokens) {
      reserving.resolve();
      await admission.promise;
      return tracker.meter.reserve(tokens);
    } },
    async beforeSend() {
      authorityChecks++;
      if (!allowed) throw revoked;
    },
  });
  const operation = model.step(messages, 10, undefined, 'none');
  await reserving.promise;
  assert.equal(authorityChecks, 0);
  allowed = false;
  admission.resolve();
  await assert.rejects(operation, error => error === revoked);
  assert.equal(authorityChecks, 1);
  assert.deepEqual(tracker.estimated, [expectedInput + 10]);
  assert.equal(tracker.releases(), 1);
});

test('caller cancellation during the last send guard prevents the POST', async () => {
  const tracker = ledger();
  const approval = Promise.withResolvers<void>();
  const checking = Promise.withResolvers<void>();
  const model = createModel({
    ...configuration,
    fetchImpl: async () => assert.fail('caller cancellation must prevent dispatch after a guard wait'),
    usageMeter: tracker.meter,
    beforeSend() {
      checking.resolve();
      return approval.promise;
    },
  });
  const controller = new AbortController();
  const operation = model.step(messages, 10, controller.signal, 'none');
  await checking.promise;
  controller.abort();
  approval.resolve();
  await assert.rejects(operation, { name: 'AbortError' });
  assert.equal(tracker.releases(), 1);
});

test('a request interrupted after dispatch keeps the estimate even when its caller cancels', async () => {
  const tracker = ledger();
  const started = Promise.withResolvers<void>();
  const model = createModel({ ...configuration, usageMeter: tracker.meter, fetchImpl: async (_url, init) => {
    const signal = init?.signal;
    assert.ok(signal);
    started.resolve();
    return new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const controller = new AbortController();
  const step = model.step(messages, 10, controller.signal, 'none');
  await started.promise;
  controller.abort();
  await assert.rejects(step, { name: 'AbortError' });
  assert.deepEqual(tracker.estimated, [expectedInput + 10]);
  assert.deepEqual(tracker.actual, []);
  assert.equal(tracker.releases(), 0);
});

test('ledger settlement errors leave the model response usable and diagnostics contain no private content', async t => {
  const report = t.mock.method(console, 'error', () => {});
  let posts = 0, writes = 0;
  const model = createModel({
    ...configuration,
    fetchImpl: async () => { posts++; return Response.json({ ...output, usage: { total_tokens: 41 } }); },
    usageMeter: { async reserve() {
      return {
        async record() { writes++; throw new Error('private database details'); },
        async release() { assert.fail('a dispatched request must not be refunded'); },
      };
    } },
  });
  assert.equal((await model.step(messages, 10)).content, 'fixture output');
  assert.equal(posts, 1);
  assert.equal(writes, 2);
  assert.deepEqual(report.mock.calls.map(call => call.arguments), [['model_usage_record_failed']]);
});

test('a temporary settlement failure retries the original receipt once without a second POST', async t => {
  const report = t.mock.method(console, 'error', () => {});
  const writes: number[] = [];
  let posts = 0;
  const model = createModel({
    ...configuration,
    fetchImpl: async () => { posts++; return Response.json({ ...output, usage: { total_tokens: 41 } }); },
    usageMeter: { async reserve() {
      return {
        async record(tokens) {
          writes.push(tokens);
          if (writes.length === 1) throw new Error('lost settlement connection');
        },
        async release() { assert.fail('a dispatched request must not be refunded'); },
      };
    } },
  });
  assert.equal((await model.step(messages, 10)).usage?.total_tokens, 41);
  assert.deepEqual(writes, [41, 41]);
  assert.equal(posts, 1);
  assert.equal(report.mock.callCount(), 0);
});
