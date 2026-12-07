import { z } from 'zod';
import { isWritingPresetTemplate, writingPresetFunLevels, writingPresetPlatforms, writingPresetPromotions, writingPresetTones } from './writing-presets.ts';

const platforms = new Set(writingPresetPlatforms.map(platform => platform.id));
const validText = (value: string) => value.isWellFormed() && !value.includes('\0');
const wordCount = z.number().int().min(20).max(12_000);
export const writingPresetFields = z.strictObject({
  platformId: z.string().refine(id => platforms.has(id), '请选择有效的平台'),
  templateId: z.string().optional(),
  name: z.string().trim().min(1).max(40).refine(validText, '规则名称包含无效字符'),
  enabled: z.boolean(),
  tone: z.enum(writingPresetTones),
  fun: z.enum(writingPresetFunLevels),
  wordMin: wordCount,
  wordMax: wordCount,
  promotion: z.enum(writingPresetPromotions),
  topics: z.boolean(),
  topicMax: z.number().int().min(0).max(5),
  emoji: z.boolean(),
  emojiMax: z.number().int().min(0).max(10),
  supplement: z.string().max(3000).refine(validText, '补充要求包含无效字符'),
}).refine(rule => rule.wordMin <= rule.wordMax, { path: ['wordMax'], message: '最长篇幅不能小于最短篇幅' })
  .refine(rule => rule.templateId === undefined || isWritingPresetTemplate(rule.platformId, rule.templateId),
    { path: ['templateId'], message: '内置写作模板与平台不匹配' });

export type WritingPresetFields = z.infer<typeof writingPresetFields>;
