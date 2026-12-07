import assert from 'node:assert/strict';
import test from 'node:test';
import type { JsonObject, ToolResult } from '../contracts/index.ts';
import { runAgent } from './index.ts';
import { createModel } from './model.ts';
import type { ModelMessage, ModelUsageMeter } from './model.ts';

const endpoint = { url: 'http://127.0.0.1:1/v1', key: 'local-fixture-key', model: 'fixture-model' };
const signal = new AbortController().signal;
const goal = '打开页面并检查表单。';

function sse(...events: Array<Record<string, unknown> | '[DONE]'>): Response {
  const body = events.map(event => `data: ${event === '[DONE]' ? '[DONE]' : JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function usageMeter() {
  const estimates: number[] = [], actual: number[] = [];
  let releases = 0;
  const meter: ModelUsageMeter = { async reserve(tokens) {
    estimates.push(tokens);
    return { async record(tokens) { actual.push(tokens); }, async release() { releases++; } };
  } };
  return { meter, estimates, actual, releases: () => releases };
}

function agent(model: ReturnType<typeof createModel>, events: Array<{ type: string; data: JsonObject }>, execute: Parameters<typeof runAgent>[0]['execute']) {
  return runAgent({ goal, model, signal, maxSteps: 2, requestMaxTokens: 64,
    event: async (type, data) => { events.push({ type, data }); }, execute });
}

test('a trailing length reason overrides an early tool finish marker before dispatch', { timeout: 5_000 }, async () => {
  const events: Array<{ type: string; data: JsonObject }> = [];
  const meter = usageMeter();
  const fetchStarted = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const model = createModel({ ...endpoint, usageMeter: meter.meter, fetchImpl: async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: ModelMessage[] };
    assert.match(String(body.messages.at(-1)?.content), /表单/);
    fetchStarted.resolve();
    return response.promise;
  } });
  let toolExecutions = 0;
  const operation = agent(model, events, async () => {
    toolExecutions++;
    return { ok: true, text: 'unexpected' } satisfies ToolResult;
  });

  await fetchStarted.promise;
  assert.deepEqual(events[0], { type: 'agent.model.started', data: { step: 1 } },
    'the start event is durable before the model response resolves');
  const privatePartial = 'partial-private-tool-payload';
  response.resolve(sse(
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'partial-call', type: 'function', function: {
      name: 'type_text', arguments: JSON.stringify({ tabId: 1, ref: 'g-fixture:e1', text: privatePartial }),
    } }] }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [{ delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 11, completion_tokens: 6, total_tokens: 17 } },
    '[DONE]',
  ));

  const outcome = await operation;
  assert.equal(outcome.status, 'failed');
  assert.equal(toolExecutions, 0);
  assert.deepEqual(events.find(item => item.type === 'agent.model.incomplete'), {
    type: 'agent.model.incomplete', data: { step: 1, code: 'model_output_length' },
  });
  assert.deepEqual(events.find(item => item.type === 'agent.usage')?.data, {
    step: 1, tokens: 17, usage: { prompt_tokens: 11, completion_tokens: 6, total_tokens: 17 },
  });
  assert.deepEqual(meter.actual, [17]);
  assert.equal(meter.releases(), 0);
  assert.doesNotMatch(JSON.stringify({ outcome, events }), new RegExp(privatePartial));
  assert.ok(events.findIndex(item => item.type === 'agent.model.started') < events.findIndex(item => item.type === 'agent.model.incomplete'));
});

test('empty content_filter output remains incomplete but still settles its usage receipt', async () => {
  const events: Array<{ type: string; data: JsonObject }> = [];
  const meter = usageMeter();
  const model = createModel({ ...endpoint, usageMeter: meter.meter, fetchImpl: async () => sse(
    { choices: [{ delta: { content: '' }, finish_reason: 'content_filter' }], usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 9 } },
    '[DONE]',
  ) });
  let toolExecutions = 0;
  const outcome = await agent(model, events, async () => {
    toolExecutions++;
    return { ok: true, text: 'unexpected' };
  });

  assert.equal(outcome.status, 'failed');
  assert.equal(toolExecutions, 0);
  assert.deepEqual(events.find(item => item.type === 'agent.model.incomplete'), {
    type: 'agent.model.incomplete', data: { step: 1, code: 'model_output_filtered' },
  });
  assert.deepEqual(events.find(item => item.type === 'agent.usage')?.data, {
    step: 1, tokens: 9, usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 9 },
  });
  assert.deepEqual(meter.actual, [9]);
  assert.equal(meter.releases(), 0);
});

test('a completed response with no finish_reason remains compatible', async () => {
  const events: Array<{ type: string; data: JsonObject }> = [];
  const meter = usageMeter();
  const model = createModel({ ...endpoint, usageMeter: meter.meter, fetchImpl: async () => sse(
    { choices: [{ delta: { content: '页面检查完成。' } }], usage: { total_tokens: 5 } },
    '[DONE]',
  ) });
  const outcome = await agent(model, events, async () => assert.fail('no tool was requested'));

  assert.deepEqual(outcome, { status: 'done', summary: '页面检查完成。' });
  assert.equal(events.some(item => item.type === 'agent.model.incomplete'), false);
  assert.deepEqual(events.find(item => item.type === 'agent.usage')?.data, {
    step: 1, tokens: 5, usage: { total_tokens: 5 },
  });
  assert.deepEqual(meter.actual, [5]);
});

for (const [reason, code] of [
  ['tool_calls', 'model_calls_incomplete'],
  ['provider_private_finish_reason', 'model_finish_unconfirmed'],
]) {
  test(`finish reason ${reason} yields only a stable incomplete code`, async () => {
    const events: Array<{ type: string; data: JsonObject }> = [];
    const model = createModel({ ...endpoint, fetchImpl: async () => sse(
      { choices: [{ delta: { content: 'private partial text' }, finish_reason: reason }] }, '[DONE]',
    ) });
    const outcome = await agent(model, events, async () => assert.fail('no completed tool call was returned'));
    assert.equal(outcome.status, 'failed');
    assert.deepEqual(events.find(item => item.type === 'agent.model.incomplete')?.data, { step: 1, code });
    assert.doesNotMatch(JSON.stringify({ outcome, events }), /private partial text|provider_private_finish_reason/);
  });
}

test('unsupported tool fragments invalidate an otherwise usable tool prefix', async () => {
  for (const fragment of [
    { tool_calls: { private: 'private tool fragment' } },
    { function_call: { name: 'navigate', arguments: 'private tool fragment' } },
    { tool_calls: [{ index: 0, type: 'custom', custom: { input: 'private tool fragment' } }] },
    { tool_calls: [{ index: 0, function: { arguments: { input: 'private tool fragment' } } }] },
  ]) {
    const events: Array<{ type: string; data: JsonObject }> = [];
    const meter = usageMeter();
    const model = createModel({ ...endpoint, usageMeter: meter.meter, fetchImpl: async () => sse(
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'partial-call', type: 'function', function: {
        name: 'tabs_list', arguments: '{}',
      } }] } }] },
      { choices: [{ delta: fragment, finish_reason: 'tool_calls' }], usage: { total_tokens: 13 } },
      '[DONE]',
    ) });
    const outcome = await agent(model, events, async () => assert.fail('the batch contains unsupported tool fragments'));
    assert.equal(outcome.status, 'failed');
    assert.deepEqual(events.find(item => item.type === 'agent.model.incomplete')?.data, { step: 1, code: 'model_calls_incomplete' });
    assert.deepEqual(meter.actual, [13]);
    assert.doesNotMatch(JSON.stringify({ outcome, events }), /private tool fragment/);
  }
});
