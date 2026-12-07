export const modelIncompleteMessages = {
  model_output_length: '模型达到输出长度上限，未完整返回本轮结果。',
  model_output_filtered: '模型服务过滤了本轮输出，未完整返回结果。',
  model_calls_incomplete: '模型未完整返回本轮工具调用。',
  model_finish_unconfirmed: '模型未确认本轮输出完整。',
} as const;

export type ModelIncompleteCode = keyof typeof modelIncompleteMessages;
