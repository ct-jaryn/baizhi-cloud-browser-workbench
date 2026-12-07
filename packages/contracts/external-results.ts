import { z } from 'zod';

const itemStates = ['done', 'failed', 'unknown'] as const;
const resultUrl = z.string().trim().min(1).max(2048).refine(value => {
  const url = URL.parse(value);
  return Boolean(url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password);
}).describe('外部助手报告的 HTTP(S) 地址，不能包含凭据');

export const externalTaskItems = z.array(z.strictObject({
  title: z.string().trim().min(1).max(160),
  status: z.enum(itemStates),
  url: resultUrl.optional(),
  note: z.string().trim().max(200).optional(),
})).max(50);

export type ExternalTaskReport = {
  source: 'assistant';
  items: z.infer<typeof externalTaskItems>;
  counts: Record<typeof itemStates[number], number>;
};
