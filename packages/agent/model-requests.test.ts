import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../contracts/index.ts';
import { createModel, ModelRequestNotSentError } from './model.ts';
import type { ModelRequestFinish } from '../contracts/model-requests.ts';
import type { ModelUsageMeter } from './model.ts';

const configuration = { url: 'http://127.0.0.1:1/v1', key: 'fixture-secret-key', model: 'fixture-model' };
const messages = [{ role: 'user' as const, content: 'fixture request that must not be logged' }];
const complete = (usage?: object, finishReason = 'stop') => Response.json({
  choices: [{ message: { content: 'fixture response must not be logged' }, finish_reason: finishReason }],
  ...(usage ? { usage } : {}),
});

function meterFixture({ finishError }: { finishError?: boolean } = {}) {
  const estimates: number[] = [], actual: number[] = [], finishes: ModelRequestFinish[] = [];
  let releases = 0, finishCalls = 0;
  const meter: ModelUsageMeter = {
    async reserve(estimated) {
      estimates.push(estimated);
      return {
        async record(tokens) { actual.push(tokens); },
        async release() { releases++; },
        async finish(result) {
          finishCalls++;
          finishes.push(result);
          if (finishError) throw new Error('private database error');
        },
      };
    },
  };
  return { meter, estimates, actual, finishes, releases: () => releases, finishCalls: () => finishCalls };
}

test('a completed HTTP response records safe status, duration and full trusted token usage', async () => {
  const fixture = meterFixture();
  const model = createModel({ ...configuration, usageMeter: fixture.meter,
    fetchImpl: async () => complete({ prompt_tokens: 21, completion_tokens: 8, total_tokens: 29 }) });

  const result = await model.step(messages, 16, undefined, 'none');

  assert.equal(result.content, 'fixture response must not be logged');
  assert.deepEqual(fixture.actual, [29]);
  assert.equal(fixture.finishCalls(), 1);
  assert.equal(fixture.finishes.length, 1);
  assert.equal(fixture.finishes[0].outcome, 'completed');
  assert.equal(fixture.finishes[0].httpStatus, 200);
  assert.ok(Number.isSafeInteger(fixture.finishes[0].durationMs) && fixture.finishes[0].durationMs >= 0);
  assert.deepEqual(fixture.finishes[0].usage, { totalTokens: 29, inputTokens: 21, outputTokens: 8 });
  assert.doesNotMatch(JSON.stringify(fixture.finishes), /fixture-secret-key|fixture request|fixture response/);
});

test('explicit incomplete finish reasons and a refused tool response are recorded without changing the model response', async () => {
  const fixture = meterFixture();
  const responses = [
    complete({ prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }, 'length'),
    Response.json({ choices: [{ message: { tool_calls: [{ id: 'call-1', type: 'function', function: {
      name: 'tabs_create', arguments: '{}',
    } }] }, finish_reason: 'tool_calls' }], usage: { total_tokens: 18 } }),
  ];
  const model = createModel({ ...configuration, usageMeter: fixture.meter, fetchImpl: async () => responses.shift()! });

  const partial = await model.step(messages, 16, undefined, 'none');
  const refused = await model.step(messages, 16, undefined, 'none');

  assert.equal(partial.finishReason, 'length');
  assert.equal(refused.tools.length, 1);
  assert.deepEqual(fixture.finishes.map(({ outcome, reason }) => ({ outcome, reason })), [
    { outcome: 'incomplete', reason: 'model_output_length' },
    { outcome: 'incomplete', reason: 'model_calls_incomplete' },
  ]);
  assert.deepEqual(fixture.finishes[0].usage, { totalTokens: 16, inputTokens: 12, outputTokens: 4 });
});

test('completed usage is retained when response content validation fails', async () => {
  const fixture = meterFixture();
  const model = createModel({ ...configuration, usageMeter: fixture.meter, fetchImpl: async () => Response.json({
    choices: [{ message: { tool_calls: [{ index: -1, id: 'bad', type: 'function', function: { name: 'bad', arguments: '{}' } }] } }],
    usage: { prompt_tokens: 31, completion_tokens: 5, total_tokens: 36 },
  }) });

  await assert.rejects(model.step(messages, 16, undefined, 'all'), { code: 'model_response_invalid' });

  assert.deepEqual(fixture.actual, [36]);
  assert.deepEqual(fixture.finishes, [{ outcome: 'failed', reason: 'model_response_invalid', durationMs: fixture.finishes[0].durationMs,
    httpStatus: 200, usage: { totalTokens: 36, inputTokens: 31, outputTokens: 5 } }]);
});

test('rate limits and ordinary HTTP failures have fixed classifications and retain status', async () => {
  const fixture = meterFixture();
  const responses = [new Response('private rate-limit body', { status: 429 }), new Response('private failure body', { status: 503 })];
  const model = createModel({ ...configuration, usageMeter: fixture.meter, fetchImpl: async () => responses.shift()! });

  await assert.rejects(model.step(messages, 16, undefined, 'none'), { code: 'model_rate_limited' });
  await assert.rejects(model.step(messages, 16, undefined, 'none'), { code: 'model_request_failed' });

  assert.deepEqual(fixture.finishes.map(({ outcome, reason, httpStatus }) => ({ outcome, reason, httpStatus })), [
    { outcome: 'rate_limited', reason: 'model_rate_limited', httpStatus: 429 },
    { outcome: 'failed', reason: 'model_request_failed', httpStatus: 503 },
  ]);
  assert.doesNotMatch(JSON.stringify(fixture.finishes), /private rate-limit body|private failure body/);

  const cancelledResponse = meterFixture();
  const controller = new AbortController();
  const rejected = createModel({ ...configuration, usageMeter: cancelledResponse.meter, fetchImpl: async () => {
    controller.abort(new AppError('worker_task_cancelled', 'private cancellation', 409));
    return new Response(null, { status: 503 });
  } });
  await assert.rejects(rejected.step(messages, 16, controller.signal, 'none'), { code: 'model_request_failed' });
  assert.deepEqual(cancelledResponse.finishes.map(({ outcome, reason, httpStatus }) => ({ outcome, reason, httpStatus })), [
    { outcome: 'failed', reason: 'model_request_failed', httpStatus: 503 },
  ]);
});

test('408 and a dispatched transport interruption remain unconfirmed', async () => {
  const fixture = meterFixture();
  const model = createModel({ ...configuration, usageMeter: fixture.meter, fetchImpl: async () => new Response(null, { status: 408 }) });
  await assert.rejects(model.step(messages, 16, undefined, 'none'), { code: 'model_request_failed' });
  assert.deepEqual(fixture.finishes[0], {
    outcome: 'unconfirmed', reason: 'model_unreachable', durationMs: fixture.finishes[0].durationMs, httpStatus: 408,
  });

  const streamFixture = meterFixture();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n' +
        'data: {"choices":[],"usage":{"total_tokens":44}}\n\n'));
      controller.error(new Error('private socket details'));
    },
  });
  const streamModel = createModel({ ...configuration, usageMeter: streamFixture.meter, fetchImpl: async () => new Response(body, {
    headers: { 'content-type': 'text/event-stream' },
  }) });
  await assert.rejects(streamModel.step(messages, 16, undefined, 'all'), { code: 'model_response_invalid' });
  assert.deepEqual(streamFixture.finishes.map(({ outcome, reason }) => ({ outcome, reason })), [
    { outcome: 'unconfirmed', reason: 'model_response_interrupted' },
  ]);
  assert.equal(streamFixture.finishes[0].usage, undefined);
});

test('timeouts, caller cancellation and post-dispatch network loss remain unconfirmed', async () => {
  const network = meterFixture();
  const networkModel = createModel({ ...configuration, usageMeter: network.meter, fetchImpl: async () => {
    throw new TypeError('private network details');
  } });
  await assert.rejects(networkModel.step(messages, 16, undefined, 'none'), { code: 'model_unreachable' });
  assert.deepEqual(network.finishes.map(({ outcome, reason }) => ({ outcome, reason })), [
    { outcome: 'unconfirmed', reason: 'model_unreachable' },
  ]);

  const callerAbort = meterFixture();
  const started = Promise.withResolvers<void>();
  const controller = new AbortController();
  const workerCancel = new AppError('worker_task_cancelled', 'private cancellation details', 409);
  const abortModel = createModel({ ...configuration, usageMeter: callerAbort.meter, fetchImpl: async (_url, init) => {
    const requestSignal = init?.signal;
    assert.ok(requestSignal);
    started.resolve();
    return new Promise<Response>((_resolve, reject) => requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true }));
  } });
  const request = abortModel.step(messages, 16, controller.signal, 'none');
  await started.promise;
  controller.abort(workerCancel);
  await assert.rejects(request, error => error === workerCancel);
  assert.deepEqual(callerAbort.finishes.map(({ outcome, reason }) => ({ outcome, reason })), [
    { outcome: 'unconfirmed', reason: 'model_unreachable' },
  ]);
  assert.doesNotMatch(JSON.stringify(callerAbort.finishes), /worker_task_cancelled|private cancellation/);

  const timeout = meterFixture();
  const timeoutStarted = Promise.withResolvers<void>();
  // AbortSignal.timeout uses an unref'ed timer; keep this isolated test alive
  // long enough for the production timeout to cancel the fixture request.
  const timeoutKeepAlive = setTimeout(() => {}, 100);
  const timeoutModel = createModel({ ...configuration, timeoutMs: 1, usageMeter: timeout.meter,
    fetchImpl: async (_url, init) => {
      const requestSignal = init?.signal;
      assert.ok(requestSignal);
      timeoutStarted.resolve();
      return new Promise<Response>((_resolve, reject) => requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true }));
    } });
  const timed = timeoutModel.step(messages, 16, undefined, 'none');
  await timeoutStarted.promise;
  try {
    await assert.rejects(timed, { code: 'model_unreachable' });
    assert.deepEqual(timeout.finishes.map(({ outcome, reason }) => ({ outcome, reason })), [
      { outcome: 'unconfirmed', reason: 'model_unreachable' },
    ]);
  } finally { clearTimeout(timeoutKeepAlive); }
});

test('preflight and ModelRequestNotSent release budget and record not_sent', async () => {
  const preflight = meterFixture();
  const model = createModel({ ...configuration, usageMeter: preflight.meter,
    fetchImpl: async () => assert.fail('preflight must not dispatch'),
    beforeSend: async () => { throw new AppError('model_connection_changed', 'private connection details', 409); },
  });
  await assert.rejects(model.step(messages, 16, undefined, 'none'), { code: 'model_connection_changed' });
  assert.equal(preflight.releases(), 1);
  assert.deepEqual(preflight.finishes.map(({ outcome, reason }) => ({ outcome, reason })), [
    { outcome: 'not_sent', reason: 'model_request_not_sent' },
  ]);

  const notSent = meterFixture();
  const notSentModel = createModel({ ...configuration, usageMeter: notSent.meter, fetchImpl: async () => {
    throw new ModelRequestNotSentError(new AppError('model_connection_changed', 'private connection details', 409));
  } });
  await assert.rejects(notSentModel.step(messages, 16, undefined, 'none'), error =>
    error instanceof ModelRequestNotSentError && error.code === 'model_connection_changed');
  assert.equal(notSent.releases(), 1);
  assert.deepEqual(notSent.finishes.map(({ outcome, reason }) => ({ outcome, reason })), [
    { outcome: 'not_sent', reason: 'model_request_not_sent' },
  ]);
});

test('finish receipt failures retry once with a fixed diagnostic and do not change a successful result', async t => {
  const fixture = meterFixture({ finishError: true });
  const diagnostics = t.mock.method(console, 'error', () => {});
  const model = createModel({ ...configuration, usageMeter: fixture.meter, fetchImpl: async () => complete() });

  const result = await model.step(messages, 16, undefined, 'none');

  assert.equal(result.content, 'fixture response must not be logged');
  assert.equal(fixture.finishCalls(), 2);
  assert.deepEqual(diagnostics.mock.calls.map(call => call.arguments), [['model_request_finish_failed']]);
});
