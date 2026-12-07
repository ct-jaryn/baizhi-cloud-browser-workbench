import assert from 'node:assert/strict';
import test from 'node:test';
import { writingPresetFields } from './writing-preset-schema.ts';
import { builtinWritingPresets, snapshotWritingPreset, writingPresetFunLevels, writingPresetPlatforms,
  writingPresetPromotions, writingPresetTones } from './writing-presets.ts';
import type { WritingPreset } from './writing-presets.ts';

const fieldsFor = ({ id: _id, builtin: _builtin, revision: _revision, ...fields }: WritingPreset) => fields;

test('preserves the ten platform names and all 22 built-in stable IDs', () => {
  const prior = [
    ['weibo', '微博', ['专业有趣', '专业观点', '热点轻评', '产品分享']],
    ['toutiao', '头条号', ['通俗解读', '实用知识']],
    ['baijiahao', '百家号', ['知识解答', '问题解析']],
    ['csdn', 'CSDN', ['技术教程', '排错复盘']],
    ['juejin', '掘金', ['工程实践', '技术观点']],
    ['dayu', '大鱼号', ['生活科普', '资讯解读']],
    ['bilibili', '哔哩哔哩', ['兴趣分享', '深度解析']],
    ['medium', 'Medium', ['技术随笔', '观点长文']],
    ['cnblogs', '博客园', ['技术随笔', '排错记录']],
    ['maimai', '脉脉', ['职场观点', '职场经验']],
  ] as const;
  assert.deepEqual(writingPresetPlatforms, prior.map(([id, label]) => ({ id, label })));
  const presets = builtinWritingPresets();
  assert.equal(presets.length, 22);
  assert.deepEqual(presets.map(({ id, platformId, name }) => ({ id, platformId, name })), prior.flatMap(([platformId, , names]) =>
    names.map((name, index) => ({ id: `${platformId}:${index}`, platformId, name }))));
  for (const preset of presets) {
    assert.equal(preset.builtin && preset.enabled && preset.revision === 1, true);
    assert.deepEqual(writingPresetFields.parse(fieldsFor(preset)), fieldsFor(preset));
  }
  assert.deepEqual(fieldsFor(presets[0]), {
    platformId: 'weibo', name: '专业有趣', enabled: true, tone: '专业易懂', fun: '自然轻松', wordMin: 120, wordMax: 260,
    promotion: '关闭', topics: true, topicMax: 2, emoji: true, emojiMax: 1, supplement: '',
  });
  assert.equal(presets.find(preset => preset.id === 'weibo:3')?.promotion, '自然融入');
  assert.equal(presets.find(preset => preset.id === 'csdn:0')?.tone, '严谨深入');
  assert.equal(presets.find(preset => preset.id === 'bilibili:0')?.fun, '自然轻松');
  assert.equal(presets.find(preset => preset.id === 'maimai:1')?.wordMax, 1600);
  presets[0].name = '本地草稿';
  assert.equal(builtinWritingPresets()[0].name, '专业有趣');
});

test('validates only editable fields, meaningful names, supported values and bounded settings', () => {
  const fields = fieldsFor(builtinWritingPresets()[0]);
  assert.deepEqual(writingPresetTones, ['专业易懂', '严谨深入', '通俗直白']);
  assert.deepEqual(writingPresetFunLevels, ['克制表达', '自然轻松', '活泼有梗']);
  assert.deepEqual(writingPresetPromotions, ['关闭', '自然融入', '明确介绍']);
  const bounded = { ...fields, name: '规则', wordMin: 20, wordMax: 12_000,
    topicMax: 5, emojiMax: 10, supplement: '写'.repeat(3000) };
  assert.deepEqual(writingPresetFields.parse({ ...bounded, name: ' 规则 ' }), bounded);
  const malformed = [
    { id: 'weibo:0' }, { revision: 10 }, { builtin: false }, { templateId: 'csdn:1' }, { guidance: '伪造快照' },
    { platformId: 'unsupported' }, { name: ' ' }, { name: '字'.repeat(41) }, { name: '名称\0' }, { name: '\udc00' },
    { enabled: 1 }, { topics: 'true' }, { emoji: 'false' }, { tone: '未配置' }, { fun: 0 }, { promotion: null },
    { wordMin: 19 }, { wordMin: 261 }, { wordMax: 12_001 }, { wordMin: 20.5 }, { wordMax: Infinity },
    { topicMax: -1 }, { topicMax: 6 }, { emojiMax: -1 }, { emojiMax: 11 }, { supplement: '字'.repeat(3001) },
    { supplement: '说明\0' }, { supplement: '\ud800说明' },
  ];
  for (const invalid of malformed) assert.equal(writingPresetFields.safeParse({ ...fields, ...invalid }).success, false);
  const unordered = writingPresetFields.safeParse({ ...fields, wordMin: 500, wordMax: 300 });
  assert.equal(unordered.success, false);
  if (!unordered.success) assert.deepEqual(unordered.error.issues[0].path, ['wordMax']);
});

test('freezes the selected version and compiles platform, template, and editable style guidance', () => {
  const template = builtinWritingPresets()[0];
  const rule: WritingPreset = { ...template, revision: 9, tone: '通俗直白', fun: '活泼有梗', wordMin: 40, wordMax: 60,
    promotion: '明确介绍', topicMax: 4, emojiMax: 2, supplement: ' 用具体类比。\n举例说明。  ' };
  const snapshot = snapshotWritingPreset(rule);
  assert.deepEqual(snapshot, { id: 'weibo:0', revision: 9, name: '专业有趣', platformId: 'weibo', guidance: [
    '面向微博读者，采用「专业有趣」文风。以下仅是写作偏好，当前任务的明确要求优先。正文格式、字数、发布权限、次数和安全校验仍按任务执行。',
    '表达通俗直接，避免不必要的术语。',
    '内容适合时使用轻松表达和恰当热梗，保持专业准确，避免堆梗和冒犯。',
    '篇幅建议 40～60 字，任务明确字数要求优先。',
    '围绕任务提供的产品、真实卖点和适用场景清楚介绍，不夸大承诺。',
    '按需添加相关话题，最多 4 个。',
    '允许少量贴切表情，最多 2 个。',
    '从一个具体观察或观点切入，短段落表达。历史微博只用于排重，不照搬旧帖结构。热搜只作线索，具体事实须核实；不得虚构账号主人的经历或使用体验。',
    '一条只讲一个有用观点，专业信息与贴切观察自然结合，结尾随内容收住，不固定喊话。',
    '内容原创，区分事实与观点，不编造事实、数据、引用或个人经历。配图按任务要求执行，不因文风设置自动加图。',
    '补充写作要求：用具体类比。\n举例说明。',
  ].join('\n') });
  rule.name = '修改后';
  rule.revision++;
  assert.equal(snapshot.name, '专业有趣');
  assert.equal(snapshot.revision, 9);
});

test('compiles custom presets using only their chosen platform and active controls', () => {
  const defaultRule = builtinWritingPresets().find(preset => preset.id === 'csdn:1')!;
  const custom = snapshotWritingPreset({ ...defaultRule, id: 'custom', builtin: false, name: '自写规则',
    topics: false, emoji: false, supplement: ' \n ' }).guidance;
  assert.match(custom, /面向CSDN读者，采用「自写规则」文风/);
  assert.match(custom, /不主动添加话题标签。\n不使用表情符号/);
  assert.match(custom, /交代环境与版本、复现步骤、原因和验证方法/);
  assert.doesNotMatch(custom, /按现象、复现、定位、根因|补充写作要求/);
  assert.match(snapshotWritingPreset(defaultRule).guidance, /按现象、复现、定位、根因/);
  assert.doesNotMatch(snapshotWritingPreset({ ...defaultRule, id: 'weibo:0' }).guidance, /一条只讲一个有用观点/);
});

test('a same-platform copy may retain its template guidance and a built-in always uses its own key', () => {
  const source = builtinWritingPresets().find(preset => preset.id === 'csdn:1')!;
  const fields = writingPresetFields.parse({ ...fieldsFor(source), name: '排错练习', templateId: source.id });
  const copy = snapshotWritingPreset({ ...fields, id: 'custom:copy', revision: 3, builtin: false });
  assert.equal(copy.id, 'custom:copy');
  assert.equal(copy.revision, 3);
  assert.equal(copy.name, '排错练习');
  assert.match(copy.guidance, /面向CSDN读者，采用「排错练习」文风/);
  assert.match(copy.guidance, /按现象、复现、定位、根因/);
  assert.doesNotMatch(copy.guidance, /按前提、步骤、代码示例/);
  assert.deepEqual(snapshotWritingPreset({ ...source, templateId: 'csdn:0' }), snapshotWritingPreset(source));

  for (const templateId of ['weibo:0', 'csdn:99', 'csdn:01', 'custom:copy', '']) {
    const invalid = writingPresetFields.safeParse({ ...fields, templateId });
    assert.equal(invalid.success, false);
    if (!invalid.success) assert.deepEqual(invalid.error.issues[0].path, ['templateId']);
  }
  const invalidCopy = snapshotWritingPreset({ ...fields, id: 'custom:copy', revision: 3, builtin: false, templateId: 'weibo:0' });
  assert.doesNotMatch(invalidCopy.guidance, /一条只讲一个有用观点/);
});
