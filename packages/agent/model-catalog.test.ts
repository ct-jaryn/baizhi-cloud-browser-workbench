import assert from 'node:assert/strict';
import test from 'node:test';
import { browserToolNames, browserTools, observationalBrowserTools } from '../contracts/index.ts';
import { getSiteRules } from '../domain/site-rules/index.ts';
import { createModel, modelToolContextBytes, readNavigationBrowserTools } from './model.ts';
import { agentPlanNames, agentPlanStepNames, MAX_AGENT_FILL_FIELDS, MAX_AGENT_PLAN_ACTIONS, MAX_AGENT_PLAN_STEPS, repeatAgentTools } from './plans.ts';

type Schema = {
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  maxItems?: number;
  items?: Schema;
  enum?: string[];
  maximum?: number;
};
type ModelTool = { type: string; function: { name: string; parameters: Schema } };
type ModelRequest = { tools?: ModelTool[]; tool_choice?: string };

test('model tools publish compiler bounds only in the full tool mode', async () => {
  const requests: ModelRequest[] = [];
  const model = createModel({
    url: 'https://model.example.test',
    key: 'fixture',
    model: 'fixture',
    fetchImpl: async (_request, options) => {
      requests.push(JSON.parse(String(options?.body)));
      return Response.json({ choices: [{ message: { content: 'Fixture complete.' }, finish_reason: 'stop' }] });
    },
  });
  for (const mode of ['all', 'atomic', 'observational', 'read_navigation', 'none'] as const) {
    await model.step([{ role: 'user', content: 'Fixture' }], 16, undefined, mode);
  }
  const [full, atomic, observation, navigation, noTools] = requests;
  const names = (request: ModelRequest) => new Set(request.tools?.map(tool => tool.function.name));
  assert.deepEqual(names(full), new Set([...browserToolNames, ...agentPlanNames]));
  assert.deepEqual(atomic.tools, browserTools.map(({ name, description, inputSchema }) => ({
    type: 'function', function: { name, description, parameters: inputSchema },
  })));
  assert.deepEqual(names(observation), observationalBrowserTools);
  assert.deepEqual(names(navigation), readNavigationBrowserTools);
  assert.equal(Object.hasOwn(noTools, 'tools'), false);
  assert.equal(Object.hasOwn(noTools, 'tool_choice'), false);

  const fullTool = (name: string) => full.tools?.find(tool => tool.function.name === name)?.function.parameters;
  const steps = fullTool('run_plan')?.properties?.steps;
  assert.equal(steps?.maxItems, MAX_AGENT_PLAN_STEPS);
  assert.equal(steps?.items?.properties?.tabIdFrom?.maximum, MAX_AGENT_PLAN_STEPS - 1);
  assert.match(steps?.items?.properties?.refFrom?.description || '', /主文档.*内嵌页.*frame/);
  assert.deepEqual(new Set(steps?.items?.properties?.tool?.enum), agentPlanStepNames);
  assert.equal(steps?.items?.properties?.tool?.enum?.includes('run_plan'), false);
  assert.equal(steps?.items?.properties?.tool?.enum?.includes('repeat_over_items'), false);
  const repeat = fullTool('repeat_over_items')?.properties;
  assert.equal(repeat?.refs.maxItems, MAX_AGENT_PLAN_ACTIONS);
  assert.deepEqual(new Set(repeat?.tool.enum), repeatAgentTools);
  const fillFields = fullTool('fill_form')?.properties?.fields;
  assert.equal(fillFields?.maxItems, MAX_AGENT_FILL_FIELDS);
  assert.deepEqual(fillFields?.items?.required, ['text']);
  assert.equal(Object.hasOwn(fillFields?.items?.properties ?? {}, 'submit'), false);
  assert.equal(Object.hasOwn(fillFields?.items?.properties ?? {}, 'tabId'), false);
  const compact = (schema?: Schema) => {
    assert.ok(schema?.properties);
    const { properties, ...constraints } = schema;
    return { ...constraints, properties: Object.fromEntries(Object.entries(properties).map(([name, { description: _description, ...field }]) => [name, field])) };
  };
  assert.deepEqual(fullTool('observe'), compact(fullTool('read_page')));
  assert.deepEqual(fullTool('find'), compact(fullTool('query_elements')));
  const { properties: { submit: _submit, ...fillable }, ...input } = compact(fullTool('type_text'));
  assert.deepEqual(fullTool('fill_and_verify'), { ...input, properties: fillable });

  assert.equal(modelToolContextBytes.all, Buffer.byteLength(JSON.stringify(full.tools)));
  assert.equal(modelToolContextBytes.atomic, Buffer.byteLength(JSON.stringify(atomic.tools)));
  assert.ok(modelToolContextBytes.atomic < modelToolContextBytes.all);
  assert.equal(modelToolContextBytes.observational, Buffer.byteLength(JSON.stringify(observation.tools)));
  assert.equal(modelToolContextBytes.read_navigation, Buffer.byteLength(JSON.stringify(navigation.tools)));
});

test('Toutiao guidance keeps combined draft steps, managed authorization and actual receipts distinct', () => {
  const rules = getSiteRules('toutiao');
  assert.ok(rules);
  assert.match(rules.prompt, /run_plan 可串联已确认的草稿动作/);
  assert.match(rules.prompt, /明确核实站点提供独立确认步骤且获得授权/);
  assert.match(rules.prompt, /受控原稿的提交必须使用原稿工作台授权/);
  assert.match(rules.prompt, /只有重名旧稿或状态不确定，报告待核对/);
  assert.doesNotMatch(rules.prompt, /click text="确认发布"|URL 已变成[^。]+同样是成功/);
  assert.match(rules.externalNote, /外部 HTTP 和 MCP 按下列方式逐步调用/);
  assert.match(rules.externalNote, /写操作带稳定 requestId，回执未知时先只读核对/);
});
