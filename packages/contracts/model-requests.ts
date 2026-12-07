import { modelIncompleteMessages } from './model-progress.ts';
import type { ModelPricing } from './model-pricing.ts';

export const modelRequestSources = [
  'agent', 'collection', 'goal_polish', 'knowledge_analysis', 'memory_tidy', 'publication_writing', 'connection_test',
] as const;
export const modelRequestOutcomes = ['pending', 'completed', 'incomplete', 'failed', 'rate_limited', 'unconfirmed', 'not_sent'] as const;
export const modelRequestReasons = {
  ...modelIncompleteMessages,
  model_response_invalid: '模型返回的执行结果无法解析。',
  model_response_interrupted: '本次模型响应未完整送达。',
  model_rate_limited: '模型 API 达到速率或用量限制。',
  model_unreachable: '模型连接中断或超时。',
  model_request_failed: '模型服务返回请求失败。',
  model_request_not_sent: '请求在发送前结束。',
} as const;

export const MODEL_REQUEST_PAGE_SIZE = 50;
export type ModelRequestSource = typeof modelRequestSources[number];
export type ModelRequestOutcome = typeof modelRequestOutcomes[number];
export type ModelRequestReason = keyof typeof modelRequestReasons;

export interface ModelRequestContext {
  source: ModelRequestSource;
  model: string;
  connection?: { id: string; revision: number; name?: string };
  pricing?: ModelPricing;
  taskId?: string;
}

export interface ModelRequestUsage {
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
}

export interface ModelRequestFinish {
  outcome: Exclude<ModelRequestOutcome, 'pending'>;
  durationMs: number;
  httpStatus?: number;
  reason?: ModelRequestReason;
  usage?: ModelRequestUsage;
}

export interface ModelUsageReceipt {
  record(tokens: number): Promise<void>;
  release(): Promise<void>;
  finish?(result: ModelRequestFinish): Promise<void>;
}

export interface ModelRequestEntry extends ModelRequestContext, Partial<Omit<ModelRequestFinish, 'outcome'>> {
  id: string;
  createdAt: string;
  outcome: ModelRequestOutcome;
  estimatedTokens: number;
  reservedTokens: number;
  estimatedCostCny?: string;
}

export interface ModelRequestQuery {
  source?: ModelRequestSource;
  outcome?: ModelRequestOutcome;
  model?: string;
  before?: string;
  limit?: number;
}

export interface ModelRequestPage {
  requests: ModelRequestEntry[];
  nextBefore?: string;
}
