import { BUILTIN_MODES, isReadOnlyIntent } from './builtin-modes.ts';
import { BUILTIN_PACKS } from './builtin-packs.ts';
import { DOUYIN_MUSIC_MODE, DOUYIN_MUSIC_PACK, X_POST_MODE, X_POST_PACK } from './scenarios.ts';
import type { SitePackDefinition, SiteRulesContext, TaskModeDefinition } from './types.ts';

export type { SiteRulesContext } from './types.ts';
export { isReadOnlyIntent } from './builtin-modes.ts';

export const SITE_RULES_BASELINE = 'd062bbeafb58609250ef8d6c083f1892ab9efadb';
const BASE_URL = `https://github.com/ct-jaryn/jaryn-browser-agent/blob/${SITE_RULES_BASELINE}/management/relay`;
const PACKS: readonly SitePackDefinition[] = [...BUILTIN_PACKS, X_POST_PACK, DOUYIN_MUSIC_PACK];
const MODES: readonly TaskModeDefinition[] = [...BUILTIN_MODES, X_POST_MODE, DOUYIN_MUSIC_MODE];
const packs = new Map(PACKS.map(pack => [pack.id, pack]));
const modes = new Map(MODES.map(mode => [mode.id, mode]));
const packModes = new Map(MODES.filter(mode => mode.pack).map(mode => [mode.pack!, mode]));

const baselinePlatform: ReadonlyMap<string, PlatformVerification['baseline']> = new Map([
  ['toutiao', 'verified'], ['mock', 'verified'], ['csdn', 'adapted'], ['weibo', 'adapted'], ['medium', 'adapted'],
  ['baijiahao', 'adapted'], ['juejin', 'adapted'], ['dayu', 'adapted'], ['bilibili', 'adapted'], ['cnblogs', 'adapted'],
  ['maimai', 'experimental'], ['x', 'experimental'],
] as const);

export type PlatformVerification = {
  baseline: 'verified' | 'adapted' | 'experimental' | 'guide_only';
  cloud: 'pending' | 'fixture_only';
  scope: 'publishing' | 'page_observable' | 'fixture' | 'guidance';
};

function verification(platform: string): PlatformVerification {
  const id = platform === 'x-post' ? 'x' : platform;
  const baseline = baselinePlatform.get(id) ?? 'guide_only';
  if (id === 'mock') return { baseline, cloud: 'fixture_only', scope: 'fixture' };
  if (id === 'x') return { baseline, cloud: 'pending', scope: platform === 'x-post' ? 'guidance' : 'page_observable' };
  return { baseline, cloud: 'pending', scope: baseline === 'verified' || baseline === 'adapted' ? 'publishing' : 'guidance' };
}

const scenarioPath = (id: string) => id === 'x-post' ? 'plugins/x/pack.json' : id === 'douyin-music' ? 'plugins/douyin-music/pack.json' : null;
const packSource = (id: string) => `${BASE_URL}/${scenarioPath(id) ?? 'lib/agent/site-packs.js'}`;
const modeSource = (id: string) => `${BASE_URL}/${scenarioPath(id) ?? 'lib/agent/mode-plugins.js'}`;

const EXTERNAL_TOOLS: readonly (readonly [readonly string[], string])[] = [
  [['done'], 'done → 先核对真实页面，再用 MCP task_end 或 HTTP external.task.end 报告结果'],
  [['run_plan', 'repeat_over_items'], 'run_plan、repeat_over_items → 逐个调用目录中的原子工具，每步用当前页签和元素引用。写操作带稳定 requestId，回执未知时先只读核对'],
  [['find', 'observe', 'extract_collection'], 'find、extract_collection → query_elements；observe → read_page'],
  [['fill_and_verify', 'fill_form'], 'fill_and_verify → type_text；fill_form → 逐字段调用 type_text，再核对每个字段的读回结果'],
  [['submit_and_confirm', 'click_and_wait'], 'submit_and_confirm、click_and_wait → 明确获授权后单次 click，可用 expect 或接续 wait_for 核对页面条件，并独立核实平台回执'],
  [['wait_for_event'], 'wait_for_event → wait_for'],
  [['memory_search', 'memory_remember'], 'memory_search、memory_remember → 按当前客户端的记忆能力处理'],
  [['web_search'], 'web_search → 使用当前可访问的检索方式'],
  [['evaluate_js'], 'evaluate_js → 有限的只读属性与可见元素计数，常规页面观察用 read_page 或 query_elements'],
  [['upload_file'], 'upload_file → 在实际 frame 用 query_elements(visibleOnly=false) 定位文件控件，按当前 ref 传本任务授权的素材 UUID，上传后核对页面反馈'],
];

const TOOL_NOTE = '以下规则沿用原项目站点经验并适配 Web 工具。旧版实测内容需要在当前页面复核。当前操作受任务权限和 Web 能力目录约束，发布、提交、发送、生成等操作只在本任务授权范围内执行，回执未知时先只读核对原结果。';
function externalNote(prompt: string) {
  const notes = EXTERNAL_TOOLS.filter(([names]) => names.some(name =>
    new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(prompt))).map(([, note]) => `${note}。`);
  return `${TOOL_NOTE}${notes.length ? `\n外部 HTTP 和 MCP 按下列方式逐步调用，内置模型按当前工具目录使用组合工具。\n${notes.join('\n')}` : ''}`;
}

function summarize(pack: SitePackDefinition) {
  return { id: pack.id, version: pack.version, domains: [...pack.domains],
    summary: (packModes.get(pack.id)?.hint || pack.prompt.split('\n').find(line => line.trim()) || '').slice(0, 160),
    chars: pack.prompt.length, source: packSource(pack.id), verification: verification(pack.id) };
}

export function listSiteRules() { return PACKS.map(summarize); }

export function getSiteRules(id: string) {
  const pack = packs.get(id);
  return pack ? { ...summarize(pack), prompt: pack.prompt, externalNote: externalNote(pack.prompt), locators: structuredClone(pack.locators) } : null;
}

function projectMode({ match: _match, ...mode }: TaskModeDefinition) {
  return { ...mode, usageNote: mode.usageNote ?? '', group: mode.group ?? '', infiniteLoop: mode.infiniteLoop === true,
    publishing: mode.publishing === true, source: modeSource(mode.id), verification: verification(mode.id) };
}

export function listTaskModes() { return MODES.map(projectMode); }

export function getTaskMode(id: string) {
  const mode = modes.get(id);
  return mode ? projectMode(mode) : null;
}

function parseUrl(value: string) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch { return null; }
}

function hostMatches(host: string, domain: string) { return host === domain || host.endsWith(`.${domain}`); }

function bestPack(url: URL) {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  let hit: SitePackDefinition | null = null;
  let specificity = 0;
  for (const pack of PACKS) {
    for (const domain of pack.domains) {
      if (domain.length > specificity && hostMatches(host, domain)) {
        hit = pack;
        specificity = domain.length;
      }
    }
  }
  return hit;
}

function readOnlyIntent(input: SiteRulesContext) {
  return input.readOnly === true || isReadOnlyIntent(input.task ?? '');
}

export function resolveSiteRules(input: SiteRulesContext = {}) {
  if (readOnlyIntent(input)) return null;
  const mode = input.mode ? modes.get(input.mode) : undefined;
  if (input.url !== undefined) {
    const url = parseUrl(input.url);
    if (!url) return null;
    const pack = bestPack(url);
    if (!pack || mode && mode.pack !== pack.id) return null;
    if (pack.id === 'x-post' && mode?.id !== 'x-post' && !/^\/compose\/post\/?$/.test(url.pathname)) return null;
    return getSiteRules(pack.id);
  }
  return mode?.pack ? getSiteRules(mode.pack) : null;
}

export function resolveTaskMode(input: SiteRulesContext = {}) {
  const generic = MODES[0];
  const explicit = input.mode !== undefined ? modes.get(input.mode) : undefined;
  if (input.readOnly === true && explicit?.publishing) return projectMode(generic);
  if (explicit) return projectMode(explicit);
  const readOnly = readOnlyIntent(input);
  if (input.url !== undefined) {
    const url = parseUrl(input.url);
    const pack = url && bestPack(url);
    if (pack?.id === 'x-post') {
      return projectMode(!readOnly && /^\/compose\/post\/?$/.test(url!.pathname) ? X_POST_MODE : modes.get('x')!);
    }
    const selected = pack && packModes.get(pack.id);
    return projectMode(selected && !(readOnly && selected.publishing) ? selected : generic);
  }
  const text = input.task ?? '';
  const scenario = !readOnly && text.match(/妙响|music\.douyin\.com/i) && DOUYIN_MUSIC_MODE.match?.test(text) ? DOUYIN_MUSIC_MODE : null;
  return projectMode(scenario ?? MODES.find(mode => !scenarioPath(mode.id) && !(readOnly && mode.publishing) && mode.match?.test(text)) ?? generic);
}
