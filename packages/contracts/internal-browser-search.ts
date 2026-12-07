import { z } from 'zod';

export const webSearchName = 'web_search';
export const webSearchLimit = 2;
export type BrowserSearchEngine = 'bing' | 'baidu';
export type BrowserSearchTarget = { sessionId: string; targetId: string };

export function isBrowserSearchTargetId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
}

export const webSearchArgs = z.strictObject({
  query: z.string().trim().min(1).max(120).refine(value => value.isWellFormed() && !value.includes('\0')).describe('公开网页检索词，最多 120 字'),
  recency: z.enum(['day', 'week', 'month']).optional().describe('时效偏好。搜索引擎不保证严格过滤，须核对来源日期'),
});
export type WebSearchArgs = z.infer<typeof webSearchArgs>;
export const webSearchTool = {
  name: webSearchName,
  description: '通过本任务的云浏览器在临时页搜索公开网页。只读标题、链接和简短摘要。验证码出现时停止搜索。查询词会发送给工作区选定的搜索引擎，不要包含私密数据。结果仅供核对来源。',
  inputSchema: z.toJSONSchema(webSearchArgs),
};
