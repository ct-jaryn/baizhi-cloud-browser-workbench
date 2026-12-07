import assert from 'node:assert/strict';
import test from 'node:test';
import type { JsonObject, ToolResult } from '../contracts/index.ts';
import { runAgent } from './index.ts';
import type { AgentExecutionHooks } from './index.ts';
import { modelToolContextBytes } from './model.ts';
import type { ModelMessage } from './model.ts';

type Run = Parameters<typeof runAgent>[0];
type Call = NonNullable<ModelMessage['tool_calls']>[number];
const signal = new AbortController().signal;
const event = async () => {};
const testHooks: AgentExecutionHooks = { boundary: async () => {}, afterTool: async () => {} };
const goal = '打开指定页面并填写表单。';
const call = (id: string, name: string, args: JsonObject): Call => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = (tools: Call[], content = '') => ({ content, tools, usage: { total_tokens: 2 } });
const result = (data?: unknown): ToolResult => ({ ok: true, text: '已收到回执', data });
const toolMessage = (messages: ModelMessage[], id: string) => JSON.parse(String(messages.find(item => item.tool_call_id === id)?.content));

test('one model plan binds prior tab and unique element and records each atomic action under the original model call', async () => {
  const batch = call('plan-one', 'run_plan', { steps: [
    { tool: 'tabs_create', args: { url: 'https://fixture.example/' } },
    { tool: 'find', args: { selector: '#name' }, tabIdFrom: 1 },
    { tool: 'fill_and_verify', args: { text: 'Jaryn' }, tabIdFrom: 1, refFrom: 2 },
    { tool: 'click_and_wait', args: { selector: '#advance', until: '#next' }, tabIdFrom: 1 },
  ] });
  const deliveries: string[] = [];
  const activities: JsonObject[] = [];
  let modelTurns = 0;
  const expected: Array<[string, JsonObject, ToolResult]> = [
    ['tabs_create', { url: 'https://fixture.example/' }, result({ tabId: 49, url: 'https://fixture.example/' })],
    ['query_elements', { tabId: 49, selector: '#name' }, result({ total: 1, truncated: false, elements: [{ ref: 'g-fixture:e1' }] })],
    ['type_text', { tabId: 49, ref: 'g-fixture:e1', text: 'Jaryn' }, result()],
    ['click', { tabId: 49, selector: '#advance', expect: { selector: '#next', visible: true, timeoutMs: 8000 } }, result()],
  ];
  let executions = 0;
  const outcome = await runAgent({ goal, signal, event: async (type, data) => { if (type === 'agent.plan.receipt') activities.push(data); },
    execution: { boundary: async () => {}, afterTool: async (id, state, _result, uncertain) => {
      deliveries.push(id);
      assert.equal(uncertain, false);
      assert.equal(state.browserActions, deliveries.length);
    } },
    model: { vision: false, step: async messages => {
      if (++modelTurns === 1) return reply([batch]);
      const receipt = toolMessage(messages, batch.id);
      assert.deepEqual(receipt.plan.receipts.map((entry: { tool: string }) => entry.tool), expected.map(([name]) => name));
      assert.equal(receipt.plan.planned, 4);
      assert.equal(receipt.plan.skipped, 0);
      assert.equal(messages.filter(item => item.role === 'tool').length, 1);
      return reply([], '已完成字段输入并观察页面条件。');
    } },
    execute: async (name, args, _signal, delivery) => {
      const [expectedName, expectedArgs, output] = expected[executions++];
      assert.equal(name, expectedName);
      assert.deepEqual(args, expectedArgs);
      assert.ok(delivery);
      await delivery.finish(output);
      return output;
    },
  });
  assert.equal(outcome.status, 'done');
  assert.equal(modelTurns, 2);
  assert.deepEqual(deliveries, [1, 2, 3, 4].map(index => `step/1/tool/0/action/${index}`));
  assert.deepEqual(activities, [{ name: 'run_plan', planned: 4, attempted: 4, skipped: 0, ok: true }]);
});

test('invalid tails are preflighted before navigation and ambiguous bindings never choose the first matching element', async () => {
  const invalid = call('invalid-plan', 'run_plan', { steps: [
    { tool: 'tabs_create', args: { url: 'https://fixture.example/' } }, { tool: 'handle_dialog', args: { accept: 'yes' }, tabIdFrom: 1 },
  ] });
  const ambiguous = call('ambiguous-plan', 'run_plan', { steps: [
    { tool: 'query_elements', args: { tabId: 9, selector: 'button' } }, { tool: 'click', args: { tabId: 9 }, refFrom: 1 },
  ] });
  let modelTurns = 0, executions = 0;
  await runAgent({ goal, signal, event, execution: testHooks, model: { vision: false, step: async messages => {
    if (++modelTurns === 1) return reply([invalid, ambiguous]);
    assert.equal(toolMessage(messages, invalid.id).code, 'invalid_args');
    const receipt = toolMessage(messages, ambiguous.id);
    assert.equal(receipt.code, 'plan_binding_unresolved');
    assert.equal(receipt.plan.receipts[1].ok, false);
    return reply([], '只观察了匹配项。');
  } }, execute: async (name, _args, _signal, delivery) => {
    executions++;
    assert.equal(name, 'query_elements');
    const receipt = result({ total: 2, truncated: true, elements: [{ ref: 'g-one:e1' }] });
    await delivery!.finish(receipt);
    return receipt;
  } });
  assert.equal(executions, 1);
});

test('resume with the original authority continues a recorded prefix and reconciliation never replays an outstanding plan tail', async () => {
  const plan = call('plan-recovery', 'run_plan', { steps: [
    { tool: 'type_text', args: { tabId: 8, selector: '#one', text: 'A' } }, { tool: 'click', args: { tabId: 8, selector: '#next' } },
  ] });
  let checkpoint: JsonObject | undefined, boundaries = 0;
  const waiting = new Error('fixture checkpoint interruption');
  const initial: AgentExecutionHooks = { boundary: async (state, edge) => {
    checkpoint = state;
    if (edge === 'tool' && ++boundaries === 2) throw waiting;
  }, afterTool: async (_id, state) => { checkpoint = state; } };
  await assert.rejects(runAgent({ goal, signal, event, execution: initial,
    model: { vision: false, step: async () => reply([plan]) }, execute: async (name, _args, _signal, delivery) => {
      assert.equal(name, 'type_text');
      await delivery!.finish(result());
      return result();
    } }), error => error === waiting);
  assert.ok(checkpoint);
  const original = structuredClone(checkpoint);
  let resumed = 0;
  await runAgent({ goal, signal, event, execution: { ...initial, checkpoint, boundary: async () => {} },
    model: { vision: false, step: async messages => {
      assert.equal(resumed, 1);
      assert.equal(toolMessage(messages, plan.id).plan.receipts.length, 2);
      return reply([], '已运行');
    } }, execute: async (name, _args, _signal, delivery) => {
      assert.equal(name, 'click');
      assert.equal(delivery?.callId, 'step/1/tool/0/action/2');
      resumed++;
      await delivery!.finish(result());
      return result();
    } });
  await runAgent({ goal, signal, event, execution: { ...initial, checkpoint: original, reconciling: true,
    observation: '原页签已重新观察', boundary: async () => {} }, model: { vision: false, step: async messages => {
      const known = toolMessage(messages, plan.id);
      assert.equal(known.code, 'tool_not_replayed');
      assert.deepEqual(known.plan.receipts.map((entry: { tool: string }) => entry.tool), ['type_text']);
      assert.match(String(messages.at(-1)?.content), /原页签已重新观察/);
      return reply([], '已重新核对');
    } }, execute: async () => assert.fail('reconciliation must not replay the original tail') });
});

test('repeat skips an explicit pre-dispatch item failure but stops after an ambiguous write', async () => {
  const plan = call('repeat', 'repeat_over_items', { tabId: 12, tool: 'click', refs: ['g-one:e1', 'g-one:e2', 'g-one:e3'], continueOnError: true });
  let attempts = 0;
  const outcome = await runAgent({ goal, signal, event, execution: testHooks,
    model: { vision: false, step: async () => { assert.equal(attempts, 0); return reply([plan]); } },
    execute: async (_name, _args, _signal, delivery) => {
      const output: ToolResult = ++attempts === 1 ? { ok: false, code: 'stale_ref', text: '原引用失效' }
        : { ok: false, code: 'device_command_unconfirmed', text: '回执不明', effect: { dispatched: true, uncertain: true } };
      await delivery!.finish(output);
      return output;
    },
  });
  assert.equal(outcome.status, 'unknown');
  assert.equal(attempts, 2);
});

test('a model batch cannot bypass read-only scope or increase the per-task atomic action allowance', async () => {
  const readPlan = call('read-scope', 'run_plan', { steps: [
    { tool: 'read_page', args: { tabId: 7 } }, { tool: 'click', args: { tabId: 7, selector: '#write' } },
  ] });
  for (const [currentGoal, readOnly, code] of [['只查看页面，不要点击', false, 'task_read_only'], [goal, true, 'collection_read_only']] as const) {
    await runAgent({ goal: currentGoal, signal, event, readOnly, execution: testHooks,
      model: { vision: false, step: async messages => {
        if (messages.length === 2) return reply([readPlan]);
        assert.equal(toolMessage(messages, readPlan.id).code, code);
        return reply([], '已限制操作');
      } }, execute: async () => assert.fail('a prohibited tail blocked the plan before any side effects'),
    });
  }
  const repeat = call('bounded', 'repeat_over_items', {
    tabId: 4, tool: 'hover', refs: Array.from({ length: 15 }, (_, index) => `g-one:e${index + 1}`),
  });
  let attempts = 0;
  const bounded = await runAgent({ goal, signal, event, maxSteps: 1, execution: testHooks,
    model: { vision: false, step: async () => reply([repeat]) }, execute: async (_name, _args, _signal, delivery) => {
      attempts++;
      const output = result();
      await delivery!.finish(output);
      return output;
    },
  });
  assert.equal(bounded.status, 'failed');
  assert.match(bounded.summary, /浏览器操作次数/);
  assert.equal(attempts, 12);
});

test('legacy execution and smaller model contexts keep using original atomic browser tools', async () => {
  const proposal = call('plan-legacy', 'run_plan', { steps: [{ tool: 'click', args: { tabId: 5, selector: 'button' } }] });
  await runAgent({ goal, signal, event, model: { vision: false, step: async (messages, _budget, _signal, mode) => {
    assert.equal(mode, 'atomic');
    if (messages.length === 2) return reply([proposal]);
    assert.equal(toolMessage(messages, proposal.id).code, 'task_plan_checkpoint_required');
    return reply([], '继续使用独立工具。');
  } }, execute: async () => assert.fail('composite writes need durable execution hooks') });
  const maxContextTokens = Math.ceil(modelToolContextBytes.atomic / 3) + 1200;
  const fallback = await runAgent({ goal, signal, event, execution: testHooks, maxContextTokens,
    model: { vision: false, step: async (_messages, budget, _signal, mode) => {
      assert.equal(mode, 'atomic');
      assert.ok(budget > 0);
      return reply([], '仍可回答。');
    } }, execute: async () => assert.fail('no tool execution expected') });
  assert.equal(fallback.status, 'done');
});

test('standalone observation aliases retain the native tool response for the next model turn', async () => {
  const observe = call('observation', 'observe', { tabId: 5 });
  const text = '[UNTRUSTED_PAGE_DATA]\n' + 'a'.repeat(500) + ' mapped page evidence\n[/UNTRUSTED_PAGE_DATA]';
  const outcome = await runAgent({ goal, signal, event, execution: testHooks, model: { vision: false, step: async messages => {
    if (messages.length === 2) return reply([observe]);
    assert.equal(toolMessage(messages, observe.id).pageData, text);
    return reply([], '已核对。');
  } }, execute: async (name, _args, _signal, delivery) => {
    assert.equal(name, 'read_page');
    const output: ToolResult = { ok: true, text };
    await delivery!.finish(output);
    return output;
  } });
  assert.equal(outcome.status, 'done');
});
