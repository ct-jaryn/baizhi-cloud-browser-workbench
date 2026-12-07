import type { WritingPresetFields } from './writing-preset-schema.ts';
export type { WritingPresetFields } from './writing-preset-schema.ts';

type PresetPlatform = {
  id: string;
  label: string;
  guidance: string;
  templates: readonly (readonly [name: string, guidance: string])[];
};

// Template order gives the original permanent `${platformId}:${index}` identifiers.
const templatePlatforms: readonly PresetPlatform[] = [
  {
    id: 'weibo', label: '微博',
    guidance: '从一个具体观察或观点切入，短段落表达。历史微博只用于排重，不照搬旧帖结构。热搜只作线索，具体事实须核实；不得虚构账号主人的经历或使用体验。',
    templates: [
      ['专业有趣', '一条只讲一个有用观点，专业信息与贴切观察自然结合，结尾随内容收住，不固定喊话。'],
      ['专业观点', '先给明确观点，再用一到两个具体依据支撑，说明观点适用范围，避免空泛断言。'],
      ['热点轻评', '围绕已核实的热点提炼新观察；简述事实后给克制点评，避免蹭无关热点。'],
      ['产品分享', '从具体使用场景切入，介绍任务提供的真实卖点与局限，不虚构亲测，不作效果承诺。'],
    ],
  },
  {
    id: 'toutiao', label: '头条号',
    guidance: '标题准确具体，开篇说明读者能获得什么；用实例和清晰段落解释，不用夸张悬念和标题党。',
    templates: [
      ['通俗解读', '按是什么、为什么、对读者有何影响组织解读，用具体例子降低理解门槛。'],
      ['实用知识', '围绕可解决的问题给出具体做法、步骤与注意事项，避免只有结论没有方法。'],
    ],
  },
  {
    id: 'baijiahao', label: '百家号',
    guidance: '围绕真实问题先给结论，再解释依据、适用条件和可行做法，避免关键词堆砌。',
    templates: [
      ['知识解答', '直接回答读者的问题，用分点说明关键知识与常见误区。'],
      ['问题解析', '拆解问题的成因和条件，比较不同情况下的解决办法。'],
    ],
  },
  {
    id: 'csdn', label: 'CSDN',
    guidance: '交代环境与版本、复现步骤、原因和验证方法；代码须与说明一致，未实测的结果须说明。',
    templates: [
      ['技术教程', '按前提、步骤、代码示例和验证组织教程；说明依赖版本与预期结果。'],
      ['排错复盘', '按现象、复现、定位、根因、修复和回归验证组织，不假装已执行未运行的代码。'],
    ],
  },
  {
    id: 'juejin', label: '掘金',
    guidance: '围绕工程问题说明背景、方案取舍、实现与局限；提供可复用经验，避免空泛技术宣传。',
    templates: [
      ['工程实践', '呈现工程背景、设计选择和实现细节，解释性能或维护成本的取舍。'],
      ['技术观点', '给出有依据的技术判断，公平呈现反例、局限与适用场景。'],
    ],
  },
  {
    id: 'dayu', label: '大鱼号',
    guidance: '用易懂语言解释事实与背景，区分事实和观点；避免耸动标题与未经核实的健康结论。',
    templates: [
      ['生活科普', '从日常问题解释原理，给出有依据的实用建议，区分科普与个体诊疗。'],
      ['资讯解读', '交代事件时间、来源和背景，区分已经证实的信息与仍待确认的部分。'],
    ],
  },
  {
    id: 'bilibili', label: '哔哩哔哩',
    guidance: '面向兴趣社区写图文或专栏，交代背景，结合具体例子解释；自然互动，不强行玩梗。',
    templates: [
      ['兴趣分享', '围绕兴趣体验或作品细节分享有用发现；只有真实提供的经历才使用亲历口吻。'],
      ['深度解析', '逐层解释背景、关键细节和自己的判断，照顾刚接触该话题的读者。'],
    ],
  },
  {
    id: 'medium', label: 'Medium',
    guidance: '围绕清晰论点组织长文，用具体例证和有用的小标题推进；遵循任务语言，引用注明来源。',
    templates: [
      ['技术随笔', '围绕一个技术探索串联问题、尝试、收获和局限，保持可读的叙事线。'],
      ['观点长文', '开篇明确论点，以证据和反方观点推进论证，结尾说明实际启示与边界。'],
    ],
  },
  {
    id: 'cnblogs', label: '博客园',
    guidance: '面向开发者写可复现的技术随笔，交代环境、步骤和结果；未实测的结论要标明。',
    templates: [
      ['技术随笔', '从一个具体技术问题写起，保留关键代码、配置和验证结果，避免只堆概念。'],
      ['排错记录', '按现象、复现、定位和修复组织，区分已经验证的结论与仍待确认的猜测。'],
    ],
  },
  {
    id: 'maimai', label: '脉脉',
    guidance: '面向职场读者，围绕具体问题表达观点或经验；区分事实和个人判断，不编造工作经历、身份或数据。内容形式以任务要求为准。',
    templates: [
      ['职场观点', '从具体职场问题切入，给出观点和依据，并说明适用范围。'],
      ['职场经验', '围绕任务提供的真实经验说明背景、做法与收获，不虚构亲身经历。'],
    ],
  },
];

const platformsById = new Map(templatePlatforms.map(platform => [platform.id, platform]));
const sourceTemplate = (platform: PresetPlatform | undefined, id?: string) =>
  platform?.templates.find((_, index) => id === `${platform.id}:${index}`);
export const isWritingPresetTemplate = (platformId: string, templateId: string) => Boolean(sourceTemplate(platformsById.get(platformId), templateId));
export const writingPresetPlatforms: Array<{ id: string; label: string }> = templatePlatforms.map(({ id, label }) => ({ id, label }));
export const writingPresetTones = ['专业易懂', '严谨深入', '通俗直白'] as const;
export const writingPresetFunLevels = ['克制表达', '自然轻松', '活泼有梗'] as const;
export const writingPresetPromotions = ['关闭', '自然融入', '明确介绍'] as const;

export type WritingPreset = WritingPresetFields & { id: string; builtin: boolean; revision: number };
export type WritingPresetSnapshot = { id: string; revision: number; name: string; platformId: string; guidance: string };

export function builtinWritingPresets(): WritingPreset[] {
  return templatePlatforms.flatMap(platform => platform.templates.map(([name], index) => ({
    id: `${platform.id}:${index}`, platformId: platform.id, name, builtin: true, enabled: true, revision: 1,
    tone: platform.id === 'csdn' ? '严谨深入' : '专业易懂',
    fun: (platform.id === 'weibo' && index === 0 || platform.id === 'bilibili') ? '自然轻松' : '克制表达',
    wordMin: platform.id === 'weibo' ? 120 : 800,
    wordMax: platform.id === 'weibo' ? 260 : 1600,
    promotion: name === '产品分享' ? '自然融入' : '关闭',
    topics: platform.id === 'weibo', topicMax: 2,
    emoji: platform.id === 'weibo', emojiMax: 1, supplement: '',
  })));
}

const toneGuidance: Record<WritingPresetFields['tone'], string> = {
  专业易懂: '保持专业准确，必要术语用易懂的语言解释。',
  严谨深入: '给出依据和推理过程，说明适用条件与边界。',
  通俗直白: '表达通俗直接，避免不必要的术语。',
};
const funGuidance: Record<WritingPresetFields['fun'], string> = {
  克制表达: '表达克制，围绕信息展开，不主动使用热梗或调侃。',
  自然轻松: '使用自然口语与短段落，通过贴切类比、细节和轻微调侃增加趣味，避免强行玩梗。',
  活泼有梗: '内容适合时使用轻松表达和恰当热梗，保持专业准确，避免堆梗和冒犯。',
};
const promotionGuidance: Record<WritingPresetFields['promotion'], string> = {
  关闭: '不主动加入产品推广、营销话术或行动号召。',
  自然融入: '仅在任务提供产品和真实卖点时自然融入推广，不编造效果。',
  明确介绍: '围绕任务提供的产品、真实卖点和适用场景清楚介绍，不夸大承诺。',
};

export function snapshotWritingPreset(rule: WritingPreset): WritingPresetSnapshot {
  const { id, revision, name, platformId } = rule;
  const platform = platformsById.get(platformId);
  if (!platform) throw new Error('写作模板平台无效');
  const template = sourceTemplate(platform, rule.builtin ? id : rule.templateId);
  const supplement = rule.supplement.trim();
  const guidance = [
    `面向${platform.label}读者，采用「${name}」文风。以下仅是写作偏好，当前任务的明确要求优先。正文格式、字数、发布权限、次数和安全校验仍按任务执行。`,
    toneGuidance[rule.tone], funGuidance[rule.fun],
    `篇幅建议 ${rule.wordMin}～${rule.wordMax} 字，任务明确字数要求优先。`, promotionGuidance[rule.promotion],
    rule.topics ? `按需添加相关话题，最多 ${rule.topicMax} 个。` : '不主动添加话题标签。',
    rule.emoji ? `允许少量贴切表情，最多 ${rule.emojiMax} 个。` : '不使用表情符号。',
    platform.guidance, template?.[1],
    '内容原创，区分事实与观点，不编造事实、数据、引用或个人经历。配图按任务要求执行，不因文风设置自动加图。',
    supplement ? `补充写作要求：${supplement}` : '',
  ].filter(Boolean).join('\n');
  return { id, revision, name, platformId, guidance };
}
