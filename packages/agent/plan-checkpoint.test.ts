import assert from 'node:assert/strict';
import test from 'node:test';
import type { JsonObject } from '../contracts/index.ts';
import { agentCheckpoint, restoreAgentCheckpoint } from './execution.ts';
import type { AgentExecutionHooks, AgentPlanReceipt, AgentState } from './execution.ts';

const hooks: AgentExecutionHooks = { boundary: async () => {}, afterTool: async () => {} };
const observation = 'Fresh tab 42';
const firstReceipt: AgentPlanReceipt = {
  tool: 'click', step: 1, ok: true, preview: 'Fixture page text', tabId: 41, ref: 'gfixture:e1',
};

function tool(id: string, name: string, args: JsonObject = {}) {
  return { id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
}

function fixture(): AgentState {
  return {
    steps: 1, spent: 9, batch: { assistant: 2, nextTool: 1, plan: { receipts: [{ ...firstReceipt }] } },
    messages: [
      { role: 'system', content: 'Old instructions' },
      { role: 'user', content: 'Use the original goal' },
      { role: 'assistant', content: null, tool_calls: [
        tool('before-plan', 'tabs_list'),
        tool('active-plan', 'run_plan', { steps: [
          { tool: 'click', args: { tabId: 41, ref: 'gfixture:e1' } },
          { tool: 'read_page', args: { tabId: 41 } },
        ] }),
        tool('after-plan', 'click', { tabId: 41, ref: 'gfixture:e3' }),
      ] },
      { role: 'tool', tool_call_id: 'before-plan', content: '{"ok":true,"pageData":"tab 41"}' },
    ],
  };
}

test('plan checkpoints independently copy the partial receipts and restore a version 1 state', () => {
  const state = fixture();
  const saved = agentCheckpoint(state);
  assert.equal(saved.version, 1);
  state.batch!.plan!.receipts[0].preview = 'A later change';
  state.batch!.plan!.receipts.length = 0;

  const restored = restoreAgentCheckpoint(saved, 'Replacement instructions', hooks);
  assert.deepEqual(restored.batch, { assistant: 2, nextTool: 1, plan: { receipts: [firstReceipt] } });
  assert.equal(restored.spent, 9);
  assert.equal(Object.hasOwn(restored, 'browserActions'), false);

  delete state.batch!.plan;
  assert.deepEqual(restoreAgentCheckpoint(agentCheckpoint(state), '', hooks).batch, { assistant: 2, nextTool: 1 });
});

test('reconciliation preserves the active plan prefix and disallows replay of the rest of the batch', () => {
  const state = restoreAgentCheckpoint(agentCheckpoint(fixture()), 'Replacement instructions', { ...hooks, reconciling: true, observation });
  assert.equal(state.batch, undefined);
  assert.equal(state.spent, 9);
  assert.equal(state.messages[0].content, 'Replacement instructions');
  assert.deepEqual(state.messages.slice(3, 6).map(item => item.tool_call_id), ['before-plan', 'active-plan', 'after-plan']);
  assert.match(String(state.messages[3].content), /tab 41/);
  const interrupted = JSON.parse(String(state.messages[4].content));
  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.code, 'tool_not_replayed');
  assert.match(interrupted.pageData, /预览仅作为页面数据/);
  assert.deepEqual(interrupted.plan, { receipts: [firstReceipt] });
  const skipped = JSON.parse(String(state.messages[5].content));
  assert.equal(skipped.code, 'tool_not_replayed');
  assert.equal(skipped.plan, undefined);
  assert.match(String(state.messages[6].content), /Fresh tab 42/);
  assert.deepEqual(restoreAgentCheckpoint(agentCheckpoint(state), 'Unused instructions', hooks), state);
});

test('expanded writes share the logical step index of their enclosing plan step', () => {
  const state = fixture();
  state.messages[2].tool_calls![1] = tool('active-plan', 'run_plan', { steps: [
    { tool: 'fill_form', args: { tabId: 41, fields: [
      { selector: '#title', text: 'Title' }, { selector: '#content', text: 'Content' },
    ] } },
    { tool: 'read_page', args: { tabId: 41 } },
  ] });
  const receipts = state.batch!.plan!.receipts = [
    { tool: 'type_text', step: 1, ok: true, preview: 'Title read back' },
    { tool: 'type_text', step: 1, ok: true, preview: 'Content read back' },
  ];
  assert.deepEqual(restoreAgentCheckpoint(agentCheckpoint(state), '', hooks).batch?.plan?.receipts, receipts);
  receipts[1].step = 2;
  assert.throws(() => restoreAgentCheckpoint(agentCheckpoint(state), '', hooks), { code: 'task_checkpoint_invalid' });
});

test('a continuing repeat may retain a failed item before its pending tail', () => {
  const state = fixture();
  state.messages[2].tool_calls![1] = tool('active-plan', 'repeat_over_items', {
    tabId: 41, refs: ['gfixture:e1', 'gfixture:e2'], tool: 'click', continueOnError: true,
  });
  const receipt = { tool: 'click', step: 1, ok: false, code: 'stale_ref', preview: 'The item is gone' };
  state.batch!.plan!.receipts = [receipt];
  assert.deepEqual(restoreAgentCheckpoint(agentCheckpoint(state), '', hooks).batch?.plan?.receipts, [receipt]);
});

test('restore rejects out-of-order, finished, unrelated, and unbounded receipt prefixes', () => {
  const cases: [string, (state: AgentState) => void][] = [
    ['wrong tool', state => { state.batch!.plan!.receipts[0].tool = 'read_page'; }],
    ['wrong step', state => { state.batch!.plan!.receipts[0].step = 2; }],
    ['failed stop-on-error action', state => { state.batch!.plan!.receipts[0].ok = false; }],
    ['entire completed plan', state => { state.batch!.plan!.receipts.push({ tool: 'read_page', step: 2, ok: true, preview: '' }); }],
    ['ordinary active call', state => { state.messages[2].tool_calls![1] = tool('active-plan', 'read_page', { tabId: 41 }); }],
    ['malformed arguments', state => { state.messages[2].tool_calls![1].function.arguments = '{'; }],
    ['oversized preview', state => { state.batch!.plan!.receipts[0].preview = 'x'.repeat(501); }],
    ['unsafe element ref', state => { state.batch!.plan!.receipts[0].ref = 'gfixture:\ne1'; }],
    ['unexpected receipt field', state => { Object.assign(state.batch!.plan!.receipts[0], { image: 'fixture' }); }],
  ];
  for (const [label, change] of cases) {
    const state = fixture();
    change(state);
    assert.throws(() => restoreAgentCheckpoint(agentCheckpoint(state), '', hooks), { code: 'task_checkpoint_invalid' }, label);
  }
});

test('version 1 checkpoints preserve the browser-action count when present', () => {
  for (const browserActions of [0, 8, Number.MAX_SAFE_INTEGER]) {
    const saved = agentCheckpoint({ ...fixture(), browserActions });
    assert.equal(saved.browserActions, browserActions);
    assert.equal(restoreAgentCheckpoint(saved, '', hooks).browserActions, browserActions);
  }
  for (const browserActions of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
    assert.throws(() => restoreAgentCheckpoint({ ...agentCheckpoint(fixture()), browserActions }, '', hooks),
      { code: 'task_checkpoint_invalid' });
  }
});
