import { validatePublicBrowserTool } from '../browser/tool-arguments.ts';
import { AppError, browserToolNames } from '../contracts/index.ts';
import type { JsonObject } from '../contracts/index.ts';

export const MAX_AGENT_PLAN_ACTIONS = 30;
export const MAX_AGENT_PLAN_STEPS = 8;
export const MAX_AGENT_FILL_FIELDS = 12;

const aliasTools = new Map([
  ['observe', 'read_page'],
  ['find', 'query_elements'],
  ['fill_and_verify', 'type_text'],
  ['fill_form', 'type_text'],
  ['click_and_wait', 'click'],
]);

export const agentPlanNames: ReadonlySet<string> = new Set(['run_plan', 'repeat_over_items', ...aliasTools.keys()]);
export const agentPlanStepNames: ReadonlySet<string> = new Set([...browserToolNames, ...aliasTools.keys()]);
export const repeatAgentTools: ReadonlySet<string> = new Set(['click', 'hover', 'type_text', 'fill_editor']);

export type PlanAction = {
  tool: string;
  args: JsonObject;
  step: number;
  tabIdFrom?: number;
  refFrom?: number;
};

export type CompiledAgentPlan = { actions: PlanAction[]; continueOnError: boolean };

type Binding = Pick<PlanAction, 'tabIdFrom' | 'refFrom'>;
const refConsumers = new Set([...repeatAgentTools, 'upload_file']);
const tabProducers = new Set(['tabs_create', 'navigate']);
const refProducers = new Set(['read_page', 'query_elements']);
const invalid = (message = '请按组合工具目录填写计划参数。') => new AppError('invalid_args', message);

function object(input: unknown): JsonObject {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw invalid();
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) throw invalid();
  return Object.assign(Object.create(null) as JsonObject, input);
}

function members(args: JsonObject, allowed: string[]) {
  if (Object.keys(args).some(key => !allowed.includes(key))) throw invalid();
}

function locatesByRef(tool: string, args: JsonObject) {
  return Object.hasOwn(args, 'ref') || Object.hasOwn(args, 'selector') || Object.hasOwn(args, 'field') ||
    (tool === 'click' || tool === 'hover' || tool === 'upload_file') && Object.hasOwn(args, 'text');
}

function atom(tool: string, args: JsonObject, step: number, binding: Binding = {}): PlanAction {
  const { tabIdFrom, refFrom } = binding;
  if (tabIdFrom !== undefined && Object.hasOwn(args, 'tabId')) throw invalid('引用上一步页签时不能同时指定 tabId。');
  if (refFrom !== undefined && (!refConsumers.has(tool) || locatesByRef(tool, args))) {
    throw invalid('引用上一步元素时只能使用该元素引用定位。');
  }
  validatePublicBrowserTool(tool, {
    ...args, ...(tabIdFrom === undefined ? {} : { tabId: 1 }), ...(refFrom === undefined ? {} : { ref: 'plan-element-ref' }),
  });
  return { tool, args: structuredClone(args), step, ...binding };
}

function clickAndWait(args: JsonObject) {
  const { until, timeoutMs, ...click } = args;
  if (until === undefined) {
    if (Object.hasOwn(args, 'timeoutMs')) throw invalid('请为等待操作指定 until。');
    return click;
  }
  if (typeof until !== 'string' || !until.trim() || Object.hasOwn(click, 'expect')) throw invalid('请指定唯一的等待条件。');
  const condition = until.trim();
  if (condition.length > 1_000) throw invalid('等待条件过长。');
  // A qualifier needs a CSS token, so sentence punctuation such as "Saved."
  // remains text. Native expect.selector accepts explicit CSS when ambiguous.
  const isSelector = /^(?:[.#][-\p{L}_]|\[[^\]]+\])/u.test(condition) ||
    /^[a-z][\w-]*(?:\s+[a-z][\w-]*|\s*[>+~]\s*[a-z][\w-]*)*\s*(?:[.#:][-\p{L}_]|\[[^\]]+\])/iu.test(condition);
  if (!isSelector && condition.length > 250) throw invalid('等待条件过长。');
  // Text is quoted as CSS data. Native click observes the actual target frame.
  const selector = isSelector ? condition : ':text(' + JSON.stringify(condition.replace(/\s+/g, ' ')) + ')';
  return { ...click, expect: { selector, visible: true, timeoutMs: Object.hasOwn(args, 'timeoutMs') ? timeoutMs : 8_000 } };
}

function expand(tool: string, args: JsonObject, step: number, binding: Binding = {}, standalone = false): PlanAction[] {
  if (tool === 'fill_form') {
    members(args, ['tabId', 'fields']);
    const { fields } = args;
    if (binding.refFrom !== undefined || !Array.isArray(fields) || !fields.length || fields.length > MAX_AGENT_FILL_FIELDS) {
      throw invalid('表单须包含 1 至 12 个独立输入字段。');
    }
    const tab = Object.hasOwn(args, 'tabId') ? { tabId: args.tabId } : {};
    return fields.map((field, index) => {
      const input = object(field);
      if (Object.hasOwn(input, 'tabId') || Object.hasOwn(input, 'submit')) throw invalid('表单字段不能覆盖页签或提交页面。');
      return atom('type_text', { ...tab, ...input }, standalone ? index + 1 : step, binding);
    });
  }
  if (tool === 'fill_and_verify' && Object.hasOwn(args, 'submit')) throw invalid('填写并核对不接受提交参数。');
  if (tool === 'find' && Object.hasOwn(args, 'ref')) throw invalid('查找须提供 CSS 选择器或文字。');
  const nativeTool = aliasTools.get(tool) ?? tool;
  return [atom(nativeTool, tool === 'click_and_wait' ? clickAndWait(args) : args, step, binding)];
}

function earlier(value: unknown, step: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value >= step) {
    throw invalid('计划引用须指向较早的步骤编号。');
  }
  return value;
}

function compileRun(args: JsonObject): CompiledAgentPlan {
  members(args, ['steps']);
  const { steps } = args;
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_AGENT_PLAN_STEPS) {
    throw invalid('计划须包含 1 至 8 个步骤。');
  }
  const actions: PlanAction[] = [];
  const previous: PlanAction[][] = [];
  for (const [index, raw] of steps.entries()) {
    const step = index + 1;
    const input = object(raw);
    members(input, ['tool', 'args', 'tabIdFrom', 'refFrom']);
    if (typeof input.tool !== 'string' || !agentPlanStepNames.has(input.tool)) {
      throw invalid('计划只能包含当前浏览器工具或支持的简单组合工具。');
    }
    const binding: Binding = {};
    if (Object.hasOwn(input, 'tabIdFrom')) {
      const source = earlier(input.tabIdFrom, step);
      const outputs = previous[source - 1];
      if (outputs.length !== 1 || !tabProducers.has(outputs[0].tool)) throw invalid('引用的步骤须返回一个明确页签。');
      binding.tabIdFrom = source;
    }
    if (Object.hasOwn(input, 'refFrom')) {
      const source = earlier(input.refFrom, step);
      const outputs = previous[source - 1];
      if (outputs.length !== 1 || !refProducers.has(outputs[0].tool) || outputs[0].args.light === true) {
        throw invalid('引用的步骤须读取当前元素引用。');
      }
      binding.refFrom = source;
    }
    const compiled = expand(input.tool, Object.hasOwn(input, 'args') ? object(input.args) : {}, step, binding);
    if (actions.length + compiled.length > MAX_AGENT_PLAN_ACTIONS) throw invalid('展开后的计划最多包含 30 个浏览器操作。');
    actions.push(...compiled);
    previous.push(compiled);
  }
  return { actions, continueOnError: false };
}

function compileRepeat(args: JsonObject): CompiledAgentPlan {
  members(args, ['tabId', 'refs', 'tool', 'args', 'continueOnError']);
  const { tabId, refs, tool, continueOnError } = args;
  if (typeof tool !== 'string' || !repeatAgentTools.has(tool) || !Array.isArray(refs) ||
      !refs.length || refs.length > MAX_AGENT_PLAN_ACTIONS || continueOnError !== undefined && typeof continueOnError !== 'boolean') {
    throw invalid('逐项操作须有受支持的原子工具和 1 至 30 个元素引用。');
  }
  const fields = Object.hasOwn(args, 'args') ? object(args.args) : {};
  if (Object.hasOwn(fields, 'tabId') || locatesByRef(tool, fields)) throw invalid('逐项操作的参数不能覆盖页签或元素引用。');
  const unique = new Set<string>();
  const actions = refs.map((value, index) => {
    if (typeof value !== 'string' || value.length > 100 || !value.trim() || unique.has(value.trim())) {
      throw invalid('请提供有效且不重复的元素引用。');
    }
    const ref = value.trim();
    unique.add(ref);
    return atom(tool, { ...fields, tabId, ref }, index + 1);
  });
  return { actions, continueOnError: continueOnError === true };
}

export function compileAgentPlan(name: string, args: JsonObject): CompiledAgentPlan {
  const input = object(args);
  if (name === 'run_plan') return compileRun(input);
  if (name === 'repeat_over_items') return compileRepeat(input);
  if (!agentPlanNames.has(name)) throw new AppError('tool_not_allowed', '当前组合工具不可用。');
  return { actions: expand(name, input, 1, {}, true), continueOnError: false };
}
