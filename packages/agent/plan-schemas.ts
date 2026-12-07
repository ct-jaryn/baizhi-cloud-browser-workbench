import { browserTools } from '../contracts/tools.ts';
import { agentPlanStepNames, MAX_AGENT_FILL_FIELDS, MAX_AGENT_PLAN_ACTIONS, MAX_AGENT_PLAN_STEPS, repeatAgentTools } from './plans.ts';

type Properties = Record<string, unknown>;

const object = (properties: Properties, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
const integer = (minimum: number, maximum: number, description: string) => ({ type: 'integer', minimum, maximum, description });

function browserSchema(name: string) {
  const tool = browserTools.find(tool => tool.name === name);
  if (!tool) throw new Error(`Missing browser tool schema for ${name}`);
  const { properties, ...shape } = tool.inputSchema;
  const compact = Object.fromEntries(Object.entries(properties).map(([key, value]) => {
    const { description: _description, ...constraints } = value as Record<string, unknown>;
    return [key, constraints];
  }));
  return { ...shape, properties: compact };
}

const input = browserSchema('type_text');
const click = browserSchema('click');
const { submit: _submit, ...fillable } = input.properties;
const fillInput = { ...input, properties: fillable, required: input.required.filter(key => key !== 'submit') };
const { tabId, ...fieldProperties } = fillable;
const fieldInput = { ...fillInput, properties: fieldProperties, required: fillInput.required.filter(key => key !== 'tabId') };
const stepArgs = { type: 'object', description: '所选工具的参数。使用步骤绑定时，省略相应的 tabId 或定位字段' };

export const agentPlanSchemas = [
  {
    name: 'run_plan',
    description: `顺序执行已确认的浏览器步骤。最多 ${MAX_AGENT_PLAN_STEPS} 步，展开最多 ${MAX_AGENT_PLAN_ACTIONS} 个动作。首个失败后停止；已派发且结果未确认时先读回原页面。确认页面效果后仍需独立核验提交回执。`,
    inputSchema: object({
      steps: { type: 'array', minItems: 1, maxItems: MAX_AGENT_PLAN_STEPS, items: object({
        tool: { type: 'string', enum: [...agentPlanStepNames] },
        args: stepArgs,
        tabIdFrom: integer(1, MAX_AGENT_PLAN_STEPS - 1, '从较早的 tabs_create 或 navigate 步骤取已就绪页签。编号从 1 开始'),
        refFrom: integer(1, MAX_AGENT_PLAN_STEPS - 1, '从较早步骤取唯一元素引用，编号从 1 开始。完整 read_page 或 observe 只取主文档，内嵌页用 query_elements 或 find 显式传 frame'),
      }, ['tool']) },
    }, ['steps']),
  },
  {
    name: 'repeat_over_items',
    description: '在同一页签上按顺序操作一组已定位元素。每个引用须来自当前页面且唯一。回执不明时停止并核对原页面。',
    inputSchema: object({
      tabId,
      refs: { type: 'array', minItems: 1, maxItems: MAX_AGENT_PLAN_ACTIONS, uniqueItems: true, items: { type: 'string', maxLength: 100, pattern: '\\S' } },
      tool: { type: 'string', enum: [...repeatAgentTools] },
      args: { type: 'object', description: '所有元素共用的工具参数，页签与元素由 tabId 和 refs 指定。输入工具可提供要写入的 text' },
      continueOnError: { type: 'boolean', description: '默认停止。仅在前一步明确未派发时可继续下一项' },
    }, ['tabId', 'refs', 'tool']),
  },
  { name: 'fill_and_verify', description: '填写单个输入控件并读回核验。', inputSchema: fillInput },
  {
    name: 'fill_form',
    description: '依次填写并读回每个字段，遇到失败停止。所有字段共用一个页签。',
    inputSchema: object({ tabId, fields: { type: 'array', minItems: 1, maxItems: MAX_AGENT_FILL_FIELDS, items: fieldInput } }, ['tabId', 'fields']),
  },
  {
    name: 'click_and_wait',
    description: '单次点击并等待可见页面条件。等待仅核验页面效果。until 和原生 expect 选其一，均省略时直接点击。',
    inputSchema: {
      ...click,
      properties: {
        ...click.properties,
        until: { type: 'string', maxLength: 1000, pattern: '\\S', description: '等待点击所在页面中的元素可见。传具体 CSS 选择器，或最多 250 字符的可见文字' },
        timeoutMs: integer(100, 15_000, '仅配合 until 使用，默认 8000 毫秒'),
      },
    },
  },
  { name: 'observe', description: '读取页面标题、可见正文和元素，参数同 read_page。', inputSchema: browserSchema('read_page') },
  { name: 'find', description: '按 CSS 选择器或文字读取元素，参数同 query_elements。', inputSchema: browserSchema('query_elements') },
];
