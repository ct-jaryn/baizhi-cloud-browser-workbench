import { z } from 'zod';
import { MIAOXIANG_GENERATE_TOOL, MIAOXIANG_STATUS_TOOL, miaoxiangGenerationId, miaoxiangLyricsSha256, miaoxiangSongIndex, miaoxiangSongText } from './miaoxiang.ts';

export const FILL_EDITOR_TEXT_LIMIT = 100_000;
export const FILL_EDITOR_HTML_LIMIT = 100_000;

const tabId = z.number().int().min(1).describe('由 tabs_list 或 tabs_create 返回的当前会话页签编号');
const url = z.string().max(4096).refine(value => {
  const parsed = URL.parse(value);
  return Boolean(parsed && ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password);
}).describe('要访问的 HTTP(S) 网页 URL');
const selector = z.string().max(1000).refine(value => !value.includes('>>')).describe('当前页面中的 CSS 选择器');
const ref = z.string().max(100).regex(/\S/).describe('当前快照返回的元素引用');
const frame = z.string().max(40).describe('read_page 返回的 iframes[].sessionId。留空使用主文档，ref 定位时也可由引用确定');
const textMatch = z.string().max(250).describe('用于匹配元素的可见文本');
const field = z.string().max(250).describe('输入控件的 label 或 placeholder，用于定位');
const entryText = z.string().max(50_000).describe('要写入并读回核验的纯文本');
const editorTextValid = (value: string) => value.isWellFormed() && !value.includes('\0');
const expect = z.strictObject({
  selector: selector.regex(/\S/),
  visible: z.boolean().optional().describe('默认 true，等待唯一匹配的元素可见。false 等待所有匹配隐藏'),
  timeoutMs: z.number().int().min(100).max(15_000).optional(),
}).describe('点击后的页面条件，只用于核验页面状态');
const locator = { tabId, frame: frame.optional(), ref: ref.optional(), selector: selector.optional() };
const pointerLocator = { ...locator, text: textMatch.optional(), field: field.optional() };
const inputLocator = { ...locator, field: field.optional(), text: entryText,
  mode: z.enum(['replace', 'append']).optional().describe('默认 replace，append 将文本追加到末尾') };
const readLocator = { tabId, frame: frame.optional(), selector: selector.optional(), text: textMatch.optional() };
const webKey = z.string().max(80).refine(value => /^(?:(?:Alt|Control|Ctrl|Meta|Shift)\+){0,4}(?:[a-zA-Z0-9]+|[+\-._,;:/?=])$/.test(value.trim()));
const expression = z.string().max(4096).regex(/\S/);

type ArgumentRecord = Record<string, unknown>;
type ValidatorOptions = {
  locateBy?: string[];
  compatible?: z.ZodRawShape;
  verify?: (args: ArgumentRecord) => boolean;
};
type InputSchema = {
  type: 'object';
  properties: Record<string, unknown>;
  required: string[];
  additionalProperties: false;
  anyOf?: { required: string[]; properties: Record<string, { pattern: string }> }[];
};

function tool(name: string, description: string, shape: z.ZodRawShape = {}, options: ValidatorOptions = {}) {
  const advertised = z.strictObject(shape);
  const schema = options.compatible ? advertised.extend(options.compatible) : advertised;
  const validator = schema.refine(args => {
    const located = !options.locateBy || options.locateBy.some(key => typeof args[key] === 'string' && args[key].trim());
    return located && (!options.verify || options.verify(args));
  });
  const json = z.toJSONSchema(advertised);
  const inputSchema: InputSchema = {
    type: 'object', properties: json.properties ?? {}, required: json.required ?? [], additionalProperties: false,
    ...(options.locateBy ? { anyOf: options.locateBy.map(key => ({ required: [key], properties: { [key]: { pattern: '\\S' } } })) } : {}),
  };
  return { name, description, inputSchema, validator };
}

function agreeingAliases(first: string, second: string) {
  return (args: ArgumentRecord) => args[first] === undefined || args[second] === undefined || args[first] === args[second];
}

// Earlier Web catalogs included ref on reads that already require a
// selector/text search. Accept it alongside a valid query for replay of a
// previously enqueued payload, while withholding it from discovery.
const compatibleRead = { locateBy: ['selector', 'text'], compatible: { ref: z.string().max(100).optional() } };
const pointerOptions = { locateBy: ['ref', 'selector', 'text', 'field'] };
const inputOptions = { locateBy: ['ref', 'selector', 'field'] };

const definitions = [
  tool('tabs_list', '列出本任务云会话里的页签。首次调用会启动云浏览器。'),
  tool('tabs_create', '在本任务的云浏览器里打开网页。首次调用会启动云浏览器。', {
    url, reuse: z.boolean().optional().describe('默认复用已打开的相同页面。false 创建新页签'),
  }),
  tool('tabs_activate', '激活页签。', { tabId }),
  tool('tabs_close', '关闭本任务的指定页签。', { tabId }),
  tool('navigate', '在原页签导航，保留任务会话。', { tabId, url }),
  tool('account_identity', '只读识别指定平台的当前登录账号，区分稳定账号 ID 和页面可见身份。', {
    tabId, platformId: z.enum(['toutiao', 'csdn', 'weibo', 'baijiahao', 'juejin', 'dayu', 'bilibili', 'medium', 'cnblogs', 'x', 'maimai'])
      .optional().describe('省略时读取头条号身份'),
  }),
  tool('read_page', '读取页面标题、可见正文和可交互元素。', {
    tabId, maxChars: z.number().int().min(200).max(20_000).optional(),
    light: z.boolean().optional().describe('只读标题、URL 和页面状态，省略可交互元素'),
  }),
  tool('query_elements', '按 CSS 选择器和文字读取元素的文本、值、选中状态和可见性。', {
    ...readLocator,
    within: ref.optional().describe('只在该元素引用对应的容器内查询'),
    limit: z.number().int().min(1).max(100).optional(),
    visibleOnly: z.boolean().optional(),
  }, compatibleRead),
  tool('hover', '将指针移到目标元素上。', pointerLocator, pointerOptions),
  tool('click', '点击已定位元素。回执不确定时先读回原页面。', {
    ...pointerLocator, resolveTarget: z.boolean().optional().describe('显式允许解析关联标签或唯一交互目标，仍须满足可见、可用和无遮挡条件'),
    expect: expect.optional(),
  }, pointerOptions),
  tool('type_text', '填写并读回文本。submit=true 会在读回成功后发送回车。', {
    ...inputLocator, charByChar: z.boolean().optional().describe('逐字输入，完整输入最多 500 个字符'),
    submit: z.boolean().optional(),
  }, { ...inputOptions, verify: args => args.charByChar !== true || typeof args.text === 'string' && args.text.length <= 500 }),
  tool('fill_editor', '填写并读回编辑器正文。', {
    ...inputLocator,
    text: z.string().max(FILL_EDITOR_TEXT_LIMIT).refine(editorTextValid).describe('要写入并读回核验的纯文本'),
    method: z.enum(['auto', 'paste', 'insert_text']).optional().describe('auto 自动选择，paste 使用粘贴路径，insert_text 直接插入纯文本'),
    charByChar: z.boolean().optional().describe('逐字输入兼容选项，纯文本最多 500 个字符'),
    html: z.string().max(FILL_EDITOR_HTML_LIMIT).regex(/\S/).refine(editorTextValid)
      .optional().describe('可选的结构化粘贴 HTML，使用 auto 或 paste。仍以 text 核验读回内容'),
  }, { ...inputOptions, verify: args => (args.html === undefined || args.method !== 'insert_text') &&
    (args.charByChar !== true || args.html === undefined && args.method !== 'paste' && typeof args.text === 'string' && args.text.length <= 500) }),
  tool('press_key', '向当前页签发送指定键或组合键。key 与 text 同时提供时须相同。', {
    tabId, frame: frame.optional(), key: webKey.optional(), text: webKey.optional().describe('key 的兼容别名'),
  }, { locateBy: ['key', 'text'], verify: agreeingAliases('key', 'text') }),
  tool('wait_for', '等到指定元素可见，超时返回失败。', {
    ...readLocator, timeoutMs: z.number().int().min(500).max(15_000).optional(),
  }, compatibleRead),
  tool('upload_file', '把原任务有权读取的素材交给页面的文件输入控件。可省略定位，页面须有唯一匹配的文件输入控件。', {
    ...pointerLocator,
    files: z.array(z.guid()).min(1).max(9).describe('素材库文件 UUID，最多 9 个'),
  }),
  tool('screenshot', '截取当前页签的 JPEG 截图。', { tabId }),
  tool('dialog_status', '查看当前页签的 JavaScript 弹窗。', { tabId }),
  tool('handle_dialog', '接受或关闭已打开的 JavaScript 弹窗。', {
    tabId, accept: z.boolean(), promptText: z.string().max(2000).optional(),
  }),
  tool('evaluate_js', '只读查询有限的内置表达式。例如 document.title、location.href、window.innerWidth、document.querySelector("h1").textContent 或 document.querySelectorAll("article").length。优先用 read_page 或 query_elements 读取网页。', {
    tabId, frame: frame.optional(), expression: expression.optional().describe('有限的内置只读表达式'),
    script: expression.optional().describe('expression 的兼容别名。两者同时提供时须相同'),
  }, { locateBy: ['expression', 'script'], verify: agreeingAliases('expression', 'script') }),
];

const externalDefinitions = [
  ...definitions,
  tool(MIAOXIANG_GENERATE_TOOL, '在当前任务打开的妙响原标签页填入歌词和风格，完整读回并发起一次生成。未确认时查询原任务回执。', {
    tabId, songIndex: miaoxiangSongIndex.optional(), ...miaoxiangSongText,
  }),
  tool(MIAOXIANG_STATUS_TOOL, '只读核对妙响原生成组及同组两首歌曲。使用原生成回执的组编号和歌词摘要。', {
    tabId, generationId: miaoxiangGenerationId, lyricsSha256: miaoxiangLyricsSha256,
  }),
];
const advertised = ({ name, description, inputSchema }: typeof definitions[number]) => ({ name, description, inputSchema });
export const browserTools = definitions.map(advertised);
export const externalBrowserTools = externalDefinitions.map(advertised);
const validators = new Map(externalDefinitions.map(({ name, validator }) => [name, validator]));
export const browserToolNames = new Set(browserTools.map(tool => tool.name));
export const externalBrowserToolNames = new Set(validators.keys());

export const observationalBrowserTools: ReadonlySet<string> = new Set([
  'tabs_list', 'account_identity', 'read_page', 'query_elements', 'wait_for', 'screenshot', 'dialog_status', 'evaluate_js',
]);

export const observationalExternalBrowserTools: ReadonlySet<string> = new Set([...observationalBrowserTools, MIAOXIANG_STATUS_TOOL]);

export function browserToolArgsValid(name: string, args: unknown): boolean {
  return validators.get(name)?.safeParse(args).success ?? false;
}
