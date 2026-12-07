import assert from 'node:assert/strict';
import test from 'node:test';
import {
  agentPlanNames, agentPlanStepNames, compileAgentPlan, MAX_AGENT_FILL_FIELDS,
  MAX_AGENT_PLAN_ACTIONS, MAX_AGENT_PLAN_STEPS, repeatAgentTools,
} from './plans.ts';

const example = { url: 'https://example.invalid/' };
const create = { tool: 'tabs_create', args: example };
const find = { tool: 'find', tabIdFrom: 1, args: { selector: 'button', text: '确认', visibleOnly: true } };
const observe = { tool: 'observe', args: { tabId: 3, light: true } };
const form = { tool: 'fill_form', args: { tabId: 3, fields: [{ field: '标题', text: '示例' }, { selector: '#body', text: '正文' }] } };

test('plans compile the documented aliases into native atoms with immutable arguments and one-based logical indices', () => {
  assert.deepEqual([...agentPlanNames], ['run_plan', 'repeat_over_items', 'observe', 'find', 'fill_and_verify', 'fill_form', 'click_and_wait']);
  assert.equal(agentPlanStepNames.has('read_page'), true);
  assert.equal(agentPlanStepNames.has('run_plan'), false);
  assert.equal(agentPlanStepNames.has('submit_and_confirm'), false);
  assert.deepEqual([...repeatAgentTools], ['click', 'hover', 'type_text', 'fill_editor']);

  const input = { ...example };
  const source = [{ ...create, args: input }, find,
    { tool: 'click_and_wait', tabIdFrom: 1, refFrom: 2, args: { until: '确认完毕' } }, form, observe];
  const compiled = compileAgentPlan('run_plan', { steps: source });
  input.url = 'https://changed.invalid/';
  assert.deepEqual(compiled, {
    continueOnError: false,
    actions: [
      { tool: 'tabs_create', step: 1, args: example },
      { tool: 'query_elements', step: 2, args: { selector: 'button', text: '确认', visibleOnly: true }, tabIdFrom: 1 },
      { tool: 'click', step: 3, args: { expect: { selector: ':text("确认完毕")', visible: true, timeoutMs: 8000 } }, tabIdFrom: 1, refFrom: 2 },
      { tool: 'type_text', step: 4, args: { tabId: 3, field: '标题', text: '示例' } },
      { tool: 'type_text', step: 4, args: { tabId: 3, selector: '#body', text: '正文' } },
      { tool: 'read_page', step: 5, args: { tabId: 3, light: true } },
    ],
  });
  assert.deepEqual(compileAgentPlan('fill_form', form.args).actions.map(action => action.step), [1, 2]);
  assert.deepEqual(compileAgentPlan('fill_and_verify', { tabId: 1, field: 'Name', text: 'Fixture' }).actions, [
    { tool: 'type_text', step: 1, args: { tabId: 1, field: 'Name', text: 'Fixture' } },
  ]);
});

test('plan bindings require valid previous result kinds and cannot be combined with alternate destinations', () => {
  const step = { tool: 'click', tabIdFrom: 1, refFrom: 2 };
  for (const steps of [
    [{ tool: 'read_page', tabIdFrom: 1 }],
    [create, { tool: 'read_page', tabIdFrom: 2 }],
    [create, { tool: 'read_page', tabIdFrom: '1' }],
    [create, { tool: 'read_page', tabIdFrom: { path: 'prior.tabId' } }],
    [{ tool: 'tabs_list' }, { tool: 'read_page', tabIdFrom: 1 }],
    [create, find, { ...step, args: { tabId: 1 } }],
    [create, find, { ...step, args: { ref: 'other' } }],
    [create, find, { ...step, args: { selector: '#other' } }],
    [create, find, { ...step, args: { field: 'other' } }],
    [create, find, { ...step, args: { text: 'other' } }],
    [create, observe, step],
    [create, form, step],
    [create, find, { ...step, tool: 'query_elements', args: { selector: 'button' } }],
    [create, find, { ...form, refFrom: 2 }],
  ]) assert.throws(() => compileAgentPlan('run_plan', { steps }), { code: 'invalid_args' });
  const withOutput = compileAgentPlan('run_plan', { steps: [
    create,
    { tool: 'navigate', tabIdFrom: 1, args: { url: 'https://example.invalid/other' } },
    { tool: 'read_page', tabIdFrom: 2 },
  ] });
  assert.deepEqual(withOutput.actions.map(action => [action.step, action.tabIdFrom]), [[1, undefined], [2, 1], [3, 2]]);
});

test('preflight rejects malformed later atoms, unsafe primitives, and unsupported recursive plans', () => {
  assert.throws(() => compileAgentPlan('run_plan', { steps: [create, { tool: 'type_text', args: { tabId: 1, text: 'missing target' } }] }),
    { code: 'invalid_args' });
  assert.throws(() => compileAgentPlan('run_plan', { steps: [create, { tool: 'evaluate_js', tabIdFrom: 1, args: { expression: 'document.cookie' } }] }),
    { code: 'policy_denied' });
  assert.throws(() => compileAgentPlan('run_plan', { steps: [create, { tool: 'fill_editor', tabIdFrom: 1,
    args: { selector: 'textarea', text: 'sample', html: '<script>sample</script>' } }] }),
  { code: 'editor_html_invalid' });
  for (const step of [
    { tool: 'run_plan' }, { tool: 'repeat_over_items' }, { tool: 'submit_and_confirm' }, { tool: 'finish_task' }, { tool: 'private.publish' },
    { tool: 'tabs_list', args: [] }, { tool: 'tabs_list', args: null }, { tool: 'tabs_list', continueOnError: true }, null,
  ]) assert.throws(() => compileAgentPlan('run_plan', { steps: [create, step] }), { code: 'invalid_args' });
  assert.throws(() => compileAgentPlan('submit_and_confirm', {}), { code: 'tool_not_allowed' });
});

test('compiled wait conditions remain scoped to the native click and preserve timeout and selector validation', () => {
  const base = { tabId: 2, frame: 'frame-7', ref: 'visible-ref' };
  const click = compileAgentPlan('click_and_wait', { ...base, until: '#current', timeoutMs: 100 });
  assert.deepEqual(click.actions, [{ tool: 'click', step: 1, args: {
    ...base, expect: { selector: '#current', visible: true, timeoutMs: 100 },
  } }]);
  for (const [until, selector] of [
    ['Saved.', ':text("Saved.")'],
    ['Status: ready.', ':text("Status: ready.")'],
    ['.receipt', '.receipt'],
    ['[role=status]', '[role=status]'],
    ['button.active', 'button.active'],
    ['main > button.active', 'main > button.active'],
  ]) {
    assert.deepEqual(compileAgentPlan('click_and_wait', { ...base, until }).actions[0].args.expect,
      { selector, visible: true, timeoutMs: 8000 });
  }
  for (const args of [
    { timeoutMs: 100 },
    { until: ' ' },
    { until: 'ok', timeoutMs: null },
    { until: 'ok', timeoutMs: 99 },
    { until: 'ok', timeoutMs: 15001 },
    { until: '字'.repeat(251) },
    { until: '#a >> css=#b' },
    { until: '已保存', expect: { selector: '#another' } },
  ]) assert.throws(() => compileAgentPlan('click_and_wait', { ...base, ...args }), { code: 'invalid_args' });
  assert.deepEqual(compileAgentPlan('click_and_wait', base).actions, [{ tool: 'click', step: 1, args: base }]);
});

test('repeat pins each normalized ref and tab and applies continuation policy without overridden targets', () => {
  const template = { tabId: 4, tool: 'type_text', refs: ['  ref-a', 'ref-b '], args: { text: '填入', mode: 'append' } };
  assert.deepEqual(compileAgentPlan('repeat_over_items', { ...template, continueOnError: true }), {
    continueOnError: true, actions: [
      { tool: 'type_text', step: 1, args: { tabId: 4, ref: 'ref-a', text: '填入', mode: 'append' } },
      { tool: 'type_text', step: 2, args: { tabId: 4, ref: 'ref-b', text: '填入', mode: 'append' } },
    ],
  });
  assert.equal(compileAgentPlan('repeat_over_items', template).continueOnError, false);
  for (const edits of [
    { tool: 'press_key' }, { tool: 'fill_and_verify' }, { tool: 'query_elements' },
    { refs: ['a', ' a '] }, { refs: ['a', 4] }, { refs: [] }, { refs: [' '] }, { continueOnError: 'true' },
    { args: { text: 'a', ref: 'another' } }, { args: { text: 'a', tabId: 1 } },
    { args: { text: 'a', selector: '#another' } }, { args: { text: 'a', field: 'another' } },
    { tool: 'click', args: { text: 'another' } },
  ]) assert.throws(() => compileAgentPlan('repeat_over_items', { ...template, ...edits }), { code: 'invalid_args' });
});

test('plan bounds reject oversize input and forms cannot submit or swap tabs', () => {
  const fields = Array.from({ length: MAX_AGENT_FILL_FIELDS }, (_, i) => ({ selector: '#field-' + i, text: 'example' }));
  const expanded = [{ tool: 'fill_form', args: { tabId: 1, fields } }, { tool: 'fill_form', args: { tabId: 1, fields } },
    { tool: 'fill_form', args: { tabId: 1, fields: fields.slice(0, 6) } }];
  assert.equal(compileAgentPlan('run_plan', { steps: expanded }).actions.length, MAX_AGENT_PLAN_ACTIONS);
  assert.throws(() => compileAgentPlan('run_plan', { steps: [...expanded, { tool: 'tabs_list' }] }), { code: 'invalid_args' });
  assert.throws(() => compileAgentPlan('run_plan', { steps: Array(MAX_AGENT_PLAN_STEPS + 1).fill(observe) }), { code: 'invalid_args' });
  assert.throws(() => compileAgentPlan('repeat_over_items', {
    tabId: 1, tool: 'hover', refs: Array.from({ length: MAX_AGENT_PLAN_ACTIONS + 1 }, (_, i) => 'ref-' + i),
  }), { code: 'invalid_args' });
  for (const invalid of [
    [], [...fields, fields[0]], [{ ...fields[0], submit: true }], [{ ...fields[0], tabId: 2 }], [fields[0], { text: 'missing target' }],
  ]) assert.throws(() => compileAgentPlan('fill_form', { tabId: 1, fields: invalid }), { code: 'invalid_args' });
  assert.throws(() => compileAgentPlan('find', { tabId: 1, ref: 'old' }), { code: 'invalid_args' });
});

test('fill aliases reject explicit submit while validated native type_text preserves deliberate submit', () => {
  const field = { tabId: 1, selector: '#name', text: 'value' };
  for (const submit of [true, false]) {
    const args = { ...field, submit };
    assert.throws(() => compileAgentPlan('fill_and_verify', args), { code: 'invalid_args' });
    assert.throws(() => compileAgentPlan('run_plan', { steps: [create, { tool: 'fill_and_verify', args }] }), { code: 'invalid_args' });
  }
  const args = { ...field, submit: true };
  assert.deepEqual(compileAgentPlan('run_plan', { steps: [{ tool: 'type_text', args }] }).actions,
    [{ tool: 'type_text', step: 1, args }]);
});

test('plan commands and targets come from own JSON properties', () => {
  const inherited = Object.create({ tabId: 1, tool: 'click', refs: ['untrusted'] }) as Record<string, unknown>;
  assert.throws(() => compileAgentPlan('repeat_over_items', inherited), { code: 'invalid_args' });
  assert.throws(() => compileAgentPlan('run_plan', { steps: [Object.create({ tool: 'tabs_list' })] }), { code: 'invalid_args' });
  for (const property of ['__proto__', 'constructor', 'prototype']) {
    const args = JSON.parse('{"tabId":1,"selector":"#name","text":"value","' + property + '":{"submit":true}}');
    assert.throws(() => compileAgentPlan('run_plan', { steps: [create, { tool: 'type_text', args }] }), { code: 'invalid_args' });
    assert.throws(() => compileAgentPlan('fill_and_verify', args), { code: 'invalid_args' });
  }
  assert.deepEqual(compileAgentPlan('find', Object.assign(Object.create(null), { tabId: 1, selector: '#name' })).actions,
    [{ tool: 'query_elements', step: 1, args: { tabId: 1, selector: '#name' } }]);
});
