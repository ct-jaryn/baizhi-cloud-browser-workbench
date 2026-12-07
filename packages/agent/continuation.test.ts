import assert from 'node:assert/strict';
import test from 'node:test';
import type { JsonObject, ToolResult } from '../contracts/index.ts';
import { runAgent } from './index.ts';
import type { AgentExecutionHooks } from './index.ts';

type Run = Parameters<typeof runAgent>[0];
type Response = Awaited<ReturnType<Run['model']['step']>>;
const signal = new AbortController().signal;
const event = async () => {};
const ok: ToolResult = { ok: true, text: 'Current page read receipt' };
const firstContinuationId = '11111111-1111-4111-8111-111111111111';
const secondContinuationId = '22222222-2222-4222-8222-222222222222';
const response = (tools: Response['tools'], total_tokens: number, content = ''): Response => ({ tools, content, usage: { total_tokens } });
const tool = (id: string, name: string) => ({ id, type: 'function' as const, function: { name, arguments: '{}' } });

function completedCheckpoint(): JsonObject {
  return {
    version: 1,
    steps: 1,
    spent: 10,
    browserActions: 1,
    messages: [
      { role: 'system', content: 'Original system context' },
      { role: 'user', content: 'Original user goal' },
      { role: 'assistant', content: null, tool_calls: [tool('old-read', 'read_page')] },
      { role: 'tool', tool_call_id: 'old-read', content: JSON.stringify({ ok: true, pageData: 'Previously confirmed page state' }) },
    ],
    outcome: { status: 'done', summary: 'Old task outcome must be reconsidered' },
  };
}

function pendingCheckpoint(): JsonObject {
  return {
    version: 1,
    steps: 3,
    spent: 20,
    browserActions: 2,
    messages: [
      { role: 'system', content: 'Original system context' },
      { role: 'user', content: 'Original user goal' },
      { role: 'assistant', content: null, tool_calls: [tool('confirmed-call', 'click'), tool('old-tail-call', 'type_text')] },
      { role: 'tool', tool_call_id: 'confirmed-call', content: JSON.stringify({ ok: true, pageData: 'Earlier click was confirmed' }) },
    ],
    batch: { assistant: 2, nextTool: 1 },
  };
}

test('continuation replaces a terminal outcome, appends the new request, and keeps cumulative counters', async () => {
  let saved: JsonObject | undefined;
  const pauseBeforeModel = new Error('resume continuation after its first checkpoint');
  let firstBoundary = true;
  const execution: AgentExecutionHooks = {
    checkpoint: completedCheckpoint(),
    boundary: async state => {
      saved = state;
      if (firstBoundary) {
        firstBoundary = false;
        throw pauseBeforeModel;
      }
    },
    afterTool: async () => assert.fail('the continuation asks for no browser action'),
  };
  const options = {
    goal: 'Revise the request using the existing browser task',
    continuationPrompt: 'Check the current page and summarize the latest status.',
    continuationId: firstContinuationId,
    context: 'Reference note: verify the latest status.',
    signal, event, execution, tokenBudget: 100, maxSteps: 4,
    model: { vision: false, step: async (messages, budget) => {
      assert.equal(budget, 90);
      assert.match(String(messages[0].content), /网页任务执行助手/);
      assert.match(String(messages[1].content), /Original user goal/);
      const newest = String(messages.at(-1)?.content);
      assert.match(newest, /新的用户要求：[\s\S]+Check the current page/);
      assert.match(newest, /参考资料[\s\S]+Reference note/);
      assert.doesNotMatch(JSON.stringify(messages), /Old task outcome must be reconsidered/);
      return response([], 3, 'Updated status from the current page');
    } },
    execute: async () => assert.fail('the continuation asks for no browser action'),
  } satisfies Run;
  await assert.rejects(runAgent(options), error => error === pauseBeforeModel);
  assert.ok(saved);
  assert.equal(saved.continuationId, firstContinuationId);
  assert.deepEqual(saved.continuationBase, { steps: 1, spent: 10 });
  assert.equal((saved.messages as Array<{ role: string }>).filter(message => message.role === 'user').length, 2);

  const outcome = await runAgent({ ...options, execution: { ...execution, checkpoint: saved } });

  assert.deepEqual(outcome, { status: 'done', summary: 'Updated status from the current page' });
  assert.ok(saved);
  assert.equal(saved.continuationId, firstContinuationId);
  assert.equal(saved.steps, 2);
  assert.equal(saved.spent, 13);
  assert.deepEqual(saved.continuationBase, { steps: 1, spent: 10 });
  assert.equal(saved.browserActions, 1);
  assert.equal((saved.outcome as { summary: string }).summary, 'Updated status from the current page');

  const savedMessageCount = (saved.messages as unknown[]).length;
  assert.deepEqual(await runAgent({
    goal: 'Retry the same child task',
    continuationPrompt: 'Check the current page and summarize the latest status.',
    continuationId: firstContinuationId,
    signal, event, execution: { ...execution, checkpoint: saved },
    model: { vision: false, step: async () => assert.fail('a repeated child task must not run a second time') },
    execute: async () => assert.fail('a repeated child task must not run browser actions'),
  }), outcome);
  assert.equal((saved.messages as unknown[]).length, savedMessageCount);

  const next = await runAgent({
    goal: 'Another child with identical text',
    continuationPrompt: 'Check the current page and summarize the latest status.',
    continuationId: secondContinuationId,
    signal, event, execution: { ...execution, checkpoint: saved }, tokenBudget: 113, maxSteps: 22,
    model: { vision: false, step: async messages => {
      assert.equal(messages.filter(message => message.role === 'user').length, 3);
      return response([], 1, 'The second continuation ran');
    } },
    execute: async () => assert.fail('the second continuation asks for no browser action'),
  });
  assert.deepEqual(next, { status: 'done', summary: 'The second continuation ran' });
  assert.equal(saved.continuationId, secondContinuationId);
  assert.equal(saved.steps, 3);
  assert.equal(saved.spent, 14);
  assert.deepEqual(saved.continuationBase, { steps: 2, spent: 13 });
  assert.equal((saved.messages as unknown[]).length, savedMessageCount + 1);
});

test('continuation closes an old pending tool tail and preserves delivery IDs and prior receipts', async () => {
  let saved: JsonObject | undefined;
  const delivered: string[] = [];
  const execution: AgentExecutionHooks = {
    checkpoint: pendingCheckpoint(),
    boundary: async (state, edge) => { if (edge === 'terminal') saved = state; },
    afterTool: async (callId, state) => {
      delivered.push(callId);
      saved = state;
    },
  };
  let modelCalls = 0;
  const outcome = await runAgent({
    goal: 'Continue by checking the current page',
    continuationPrompt: 'Read the current page and confirm the updated value.',
    continuationId: firstContinuationId,
    signal, event, execution, tokenBudget: 100, maxSteps: 5,
    model: { vision: false, step: async messages => {
      modelCalls++;
      const oldCalls = messages.filter(message => message.role === 'tool').slice(0, 2);
      assert.equal(oldCalls[0].tool_call_id, 'confirmed-call');
      assert.match(String(oldCalls[0].content), /Earlier click was confirmed/);
      assert.equal(oldCalls[1].tool_call_id, 'old-tail-call');
      assert.match(String(oldCalls[1].content), /tool_not_replayed/);
      if (modelCalls === 1) {
        assert.equal(messages.at(-1)?.role, 'user');
        return response([tool('new-read', 'read_page')], 2);
      }
      assert.equal(messages.at(-1)?.role, 'tool');
      return response([], 3, 'The current value was verified');
    } },
    execute: async (name, _args, _signal, delivery) => {
      assert.equal(name, 'read_page');
      assert.equal(delivery?.callId, 'step/4/tool/0');
      assert.ok(delivery);
      await delivery.finish(ok);
      return ok;
    },
  });

  assert.deepEqual(outcome, { status: 'done', summary: 'The current value was verified' });
  assert.deepEqual(delivered, ['step/4/tool/0']);
  assert.equal(saved?.continuationId, firstContinuationId);
  assert.equal(saved?.steps, 5);
  assert.equal(saved?.spent, 25);
  assert.deepEqual(saved?.continuationBase, { steps: 3, spent: 20 });
  assert.equal(saved?.browserActions, 3);
  assert.equal(saved?.batch, undefined);
});

test('continuation requires a checkpoint and a matching prompt ID', async () => {
  const model: Run['model'] = { vision: false, step: async () => response([], 1, 'unused') };
  const execute: Run['execute'] = async () => assert.fail('validation fails before browser use');
  await assert.rejects(runAgent({ goal: 'new goal', continuationPrompt: 'new request', signal, event, model, execute }),
    { code: 'task_checkpoint_invalid' });
  await assert.rejects(runAgent({ goal: 'new goal', continuationPrompt: 'new request', continuationId: 'not-a-child-task-id',
    signal, event, model, execute, execution: { checkpoint: completedCheckpoint(), boundary: async () => {}, afterTool: async () => {} } }),
  { code: 'task_checkpoint_invalid' });
  const unresolved = { ...completedCheckpoint(), outcome: { status: 'unknown', summary: 'The earlier write may have applied' } };
  await assert.rejects(runAgent({ goal: 'new goal', continuationPrompt: 'new request', continuationId: firstContinuationId,
    signal, event, model, execute, execution: { checkpoint: unresolved, boundary: async () => {}, afterTool: async () => {} } }),
  { code: 'task_checkpoint_invalid' });
});
