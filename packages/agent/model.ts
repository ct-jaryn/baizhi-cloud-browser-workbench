import { AppError, browserTools, observationalBrowserTools } from '../contracts/index.ts';
import { webSearchTool } from '../contracts/internal-browser-search.ts';
import type { ModelIncompleteCode } from '../contracts/model-progress.ts';
import type { ModelRequestFinish, ModelRequestReason, ModelUsageReceipt } from '../contracts/model-requests.ts';
import { agentPlanSchemas } from './plan-schemas.ts';

type Role = 'system' | 'user' | 'assistant' | 'tool';
type Usage = { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };

interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ModelMessage {
  role: Role;
  content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

interface ModelResponse {
  content: string;
  tools: ToolCall[];
  usage?: Usage;
  finishReason?: string;
  toolRequested?: boolean;
}

const toolFinishReasons = new Set(['tool_calls', 'function_call']);
const completedFinish = (reason: string) => reason === 'stop' || toolFinishReasons.has(reason);

export function modelCompletionIssue({ finishReason, tools, toolRequested }:
  Pick<ModelResponse, 'finishReason' | 'tools' | 'toolRequested'>): ModelIncompleteCode | undefined {
  if (finishReason === 'length') return 'model_output_length';
  if (finishReason === 'content_filter') return 'model_output_filtered';
  if (finishReason && !completedFinish(finishReason)) return 'model_finish_unconfirmed';
  if (!tools.length && (toolRequested || toolFinishReasons.has(finishReason ?? ''))) return 'model_calls_incomplete';
}

export interface ModelUsageMeter {
  reserve(estimatedTokens: number): Promise<ModelUsageReceipt>;
}

export class ModelRequestNotSentError extends AppError {
  constructor(error: AppError) {
    super(error.code, error.message, error.status);
    this.name = 'ModelRequestNotSentError';
  }
}

export class ModelRateLimitError extends AppError {
  readonly retryAfterSeconds?: number;

  constructor(retryAfterSeconds?: number) {
    super('model_rate_limited', '模型 API 达到速率或用量限制。', 502);
    this.name = 'ModelRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

interface ModelOptions {
  url: string;
  key: string;
  model: string;
  vision?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  tools?: boolean;
  usageMeter?: ModelUsageMeter;
  beforeSend?: () => Promise<void>;
}

const modelTools = (tools: ReadonlyArray<{ name: string; description: string; inputSchema: object }>) => tools.map(({ name, description, inputSchema }) => ({
  type: 'function', function: { name, description, parameters: inputSchema },
}));
const toolDefinitions = modelTools(browserTools);
export const readNavigationBrowserTools: ReadonlySet<string> = new Set([...observationalBrowserTools, 'tabs_create', 'navigate']);
const baseToolCatalog = {
  all: [...toolDefinitions, ...modelTools(agentPlanSchemas)],
  atomic: toolDefinitions,
  observational: toolDefinitions.filter(tool => observationalBrowserTools.has(tool.function.name)),
  read_navigation: toolDefinitions.filter(tool => readNavigationBrowserTools.has(tool.function.name)),
};
const searchTool = modelTools([webSearchTool])[0];
const toolCatalog = {
  ...baseToolCatalog,
  all_search: [...baseToolCatalog.all, searchTool],
  atomic_search: [...baseToolCatalog.atomic, searchTool],
  read_navigation_search: [...baseToolCatalog.read_navigation, searchTool],
};
export const modelToolContextBytes = Object.fromEntries(Object.entries(toolCatalog)
  .map(([name, tools]) => [name, Buffer.byteLength(JSON.stringify(tools))])) as Record<keyof typeof toolCatalog, number>;

export function estimateModelInput(messages: ModelMessage[], toolsBytes: number): number {
  const text = (value: string | null) => value ? Math.ceil(Buffer.byteLength(value) / 2) : 0;
  return Math.ceil(toolsBytes / 3) + messages.reduce((size, message) => {
    const content = Array.isArray(message.content) ? message.content.reduce((tokens, part) =>
      tokens + (part.type === 'text' ? text(part.text) : 4096), 0) : text(message.content);
    return size + 16 + content + text(message.tool_calls ? JSON.stringify(message.tool_calls) : null);
  }, 0);
}

const maxResponseBytes = 1_000_000;
const loopback = new Set(['127.0.0.1', '[::1]', 'localhost']);

function endpoint(base: string) {
  const url = new URL(base);
  if (!(url.protocol === 'https:' || url.protocol === 'http:' && loopback.has(url.hostname)) ||
      url.username || url.password || url.search || url.hash) {
    throw new AppError('model_url_invalid', '请配置 HTTPS 模型 API，或使用本机回环测试地址。', 500);
  }
  if (!url.pathname.endsWith('/chat/completions')) url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
  return url;
}

const invalidResponse = () => new AppError('model_response_invalid', '模型 API 返回无法解析的执行结果。', 502);
const interruptedResponse = () => new AppError('model_response_interrupted', '模型 API 的响应未完整送达。', 502);

const shortWeekday = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
const longWeekday = '(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)';
const month = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';
const httpDate = new RegExp(`^(?:${shortWeekday}, \\d{2} ${month} \\d{4} \\d{2}:\\d{2}:\\d{2} GMT|` +
  `${longWeekday}, \\d{2}-${month}-\\d{2} \\d{2}:\\d{2}:\\d{2} GMT|` +
  `${shortWeekday} ${month} (?: [1-9]|[12]\\d|3[01]) \\d{2}:\\d{2}:\\d{2} \\d{4})$`, 'i');
const asctimeDate = new RegExp(`^(${shortWeekday}) (${month}) ( [1-9]|[12]\\d|3[01]) (\\d{2}:\\d{2}:\\d{2}) (\\d{4})$`, 'i');

function parseRetryAfter(value: string | null): number | undefined {
  const header = value?.trim();
  if (!header) return undefined;
  if (/^\d+$/.test(header)) {
    const seconds = Number(header);
    return Number.isFinite(seconds) ? Math.min(Number.MAX_SAFE_INTEGER, seconds) : Number.MAX_SAFE_INTEGER;
  }
  if (!httpDate.test(header)) return undefined;
  const asctime = asctimeDate.exec(header);
  const dateHeader = asctime
    ? `${asctime[1]}, ${asctime[3].trim().padStart(2, '0')} ${asctime[2]} ${asctime[5]} ${asctime[4]} GMT`
    : header;
  const date = Date.parse(dateHeader);
  if (!Number.isFinite(date)) return undefined;
  const seconds = Math.max(0, Math.ceil((date - Date.now()) / 1000));
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}

async function settleUsage(write: () => Promise<void>, diagnostic: 'model_usage_release_failed' | 'model_usage_record_failed' | 'model_request_finish_failed') {
  try { await write(); }
  catch {
    // Both operations settle the same receipt once, even after a lost commit response.
    try { await write(); }
    catch { console.error(diagnostic); }
  }
}

interface ResponseObservation {
  completed: boolean;
  interrupted: boolean;
  usage?: Usage;
}

function requestUsage(usage: Usage | undefined): ModelRequestFinish['usage'] {
  if (!usage || !Number.isSafeInteger(usage.total_tokens) || usage.total_tokens! < 0) return undefined;
  return {
    totalTokens: usage.total_tokens!,
    ...(usage.prompt_tokens === undefined ? {} : { inputTokens: usage.prompt_tokens }),
    ...(usage.completion_tokens === undefined ? {} : { outputTokens: usage.completion_tokens }),
  };
}

function requestReason(error: unknown): ModelRequestReason {
  if (error instanceof ModelRateLimitError) return 'model_rate_limited';
  if (error instanceof AppError && Object.hasOwn({ model_response_invalid: true, model_response_interrupted: true,
    model_rate_limited: true, model_unreachable: true, model_request_failed: true }, error.code)) {
    return error.code as ModelRequestReason;
  }
  return 'model_request_failed';
}

type RequestFinishSummary = Pick<ModelRequestFinish, 'outcome' | 'reason'>;

function requestFailure(error: unknown, state: { sent: boolean; httpStatus?: number; interrupted: boolean; cancelled: boolean }): RequestFinishSummary {
  if (!state.sent || error instanceof ModelRequestNotSentError) {
    return { outcome: 'not_sent', reason: 'model_request_not_sent' };
  }
  if (error instanceof ModelRateLimitError || state.httpStatus === 429) {
    return { outcome: 'rate_limited', reason: 'model_rate_limited' };
  }
  if (state.httpStatus !== undefined && state.httpStatus >= 400 && state.httpStatus < 600 && state.httpStatus !== 408) {
    return { outcome: 'failed', reason: 'model_request_failed' };
  }
  if (state.cancelled || state.interrupted || state.httpStatus === 408 || error instanceof AppError &&
      ['model_response_interrupted', 'model_unreachable'].includes(error.code) ||
      error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return { outcome: 'unconfirmed', reason: state.interrupted ? 'model_response_interrupted' : 'model_unreachable' };
  }
  return { outcome: 'failed', reason: requestReason(error) };
}

function reportedUsage(value: unknown): Usage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const fields = value as Record<string, unknown>;
  function tokens(name: string): number | undefined {
    const count = fields[name];
    return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  }
  const prompt = tokens('prompt_tokens'), completion = tokens('completion_tokens'), total = tokens('total_tokens');
  if (prompt === 0 || (Object.hasOwn(fields, 'prompt_tokens') && prompt === undefined) ||
      (Object.hasOwn(fields, 'completion_tokens') && completion === undefined) ||
      (Object.hasOwn(fields, 'total_tokens') && total === undefined)) return;
  const sum = prompt !== undefined && completion !== undefined ? prompt + completion : undefined;
  const used = total ?? sum;
  if (used === undefined || used <= 0 || !Number.isSafeInteger(used) || (sum !== undefined && sum !== used) ||
      (prompt !== undefined && prompt > used) || (completion !== undefined && completion >= used)) return;
  return { total_tokens: used, ...(prompt === undefined ? {} : { prompt_tokens: prompt }),
    ...(completion === undefined ? {} : { completion_tokens: completion }) };
}

async function readModelResponse(response: Response, reportInterruption: boolean,
  observation: ResponseObservation,
  onUsage?: (tokens: number) => Promise<void>): Promise<ModelResponse> {
  if (!response.body) throw invalidResponse();
  const stream = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const calls = new Map<number, ToolCall>();
  let remaining = maxResponseBytes, buffer = '', content = '', usage: Usage | undefined, finished = false;
  let finishReason: string | undefined, unsupportedTools = false, invalidTools = false, ambiguousUsage = false;
  function accept(value: Record<string, unknown>) {
    if (value.error) throw new AppError('model_request_failed', '模型服务返回请求失败。', 502);
    if (value.usage != null && !ambiguousUsage) {
      const sample = reportedUsage(value.usage);
      const keys = ['prompt_tokens', 'completion_tokens', 'total_tokens'] as const;
      if (!sample || keys.some(key => usage?.[key] !== undefined && sample[key] !== undefined && usage[key] !== sample[key])) {
        ambiguousUsage = true;
        usage = undefined;
      } else {
        usage = reportedUsage({ ...usage, ...sample });
        ambiguousUsage = !usage;
      }
    }
    if (!Array.isArray(value.choices) || !value.choices.length) return;
    const choice = value.choices[0], message = choice?.delta ?? choice?.message;
    const reportedFinish = choice?.finish_reason;
    // An explicit failure can follow a tool delta with an early finish marker.
    if (typeof reportedFinish === 'string' && reportedFinish && (finishReason === undefined || finishReason === 'stop' ||
        (completedFinish(finishReason) && !completedFinish(reportedFinish)))) {
      finishReason = reportedFinish;
    }
    if (!message) return;
    if (typeof message.content === 'string') content += message.content;
    if (message.function_call != null || (message.tool_calls != null && !Array.isArray(message.tool_calls))) unsupportedTools = true;
    if (!Array.isArray(message.tool_calls)) return;
    for (const call of message.tool_calls) {
      if (!call || typeof call !== 'object' || Array.isArray(call)) {
        invalidTools = true;
        continue;
      }
      if (call.type != null && call.type !== 'function' ||
          call.function?.arguments != null && typeof call.function.arguments !== 'string') {
        unsupportedTools = true;
        continue;
      }
      const value = call.index ?? calls.size;
      const index = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
      if (!Number.isInteger(index) || index < 0 || index >= 12) {
        invalidTools = true;
        continue;
      }
      const previous = calls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (typeof call.id === 'string') previous.id += call.id;
      if (typeof call.function?.name === 'string') previous.function.name += call.function.name;
      if (typeof call.function?.arguments === 'string') previous.function.arguments += call.function.arguments;
      calls.set(index, previous);
    }
  }
  try {
    while (!finished) {
      const { done, value } = await reader.read().catch(() => {
        observation.interrupted = true;
        throw reportInterruption ? interruptedResponse() : invalidResponse();
      });
      if (done) break;
      remaining -= value.byteLength;
      if (remaining < 0) throw invalidResponse();
      buffer += decoder.decode(value, { stream: true });
      if (!stream) continue;
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? '';
      for (const event of events) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        if (data.trim() === '[DONE]') { finished = true; break; }
        accept(JSON.parse(data));
      }
    }
    if (!stream) accept(JSON.parse(buffer + decoder.decode()));
    if (stream && !finished) {
      observation.interrupted = true;
      throw reportInterruption ? interruptedResponse() : invalidResponse();
    }
    observation.completed = true;
    observation.usage = usage;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalidResponse();
  } finally {
    void reader.cancel().catch(() => {});
  }
  // Usage belongs to the completed response even when its requested action is invalid.
  if (usage?.total_tokens !== undefined) await onUsage?.(usage.total_tokens);
  const tools = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
  if (invalidTools || tools.some(call => !call.id || !call.function.name) ||
      new Set(tools.map(call => call.id)).size !== tools.length) throw invalidResponse();
  const result = {
    // A supported prefix can't stand in for an unsupported part of the batch.
    content, tools: unsupportedTools ? [] : tools, usage,
    ...(finishReason === undefined ? {} : { finishReason }),
    ...(unsupportedTools || tools.length ? { toolRequested: true } : {}),
  };
  if (!content.trim() && !result.tools.length && !modelCompletionIssue(result)) throw invalidResponse();
  return result;
}

export function createModel(options: ModelOptions) {
  const url = endpoint(options.url);
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    vision: options.vision ?? false,
    async step(messages: ModelMessage[], maxTokens: number, signal?: AbortSignal, toolMode: keyof typeof toolCatalog | 'none' = 'all'): Promise<ModelResponse> {
      signal?.throwIfAborted();
      const selectedTools = options.tools === false || toolMode === 'none' ? undefined : toolMode;
      const body = JSON.stringify({
        model: options.model, messages, stream: true, max_tokens: maxTokens,
        stream_options: { include_usage: true },
        ...(selectedTools === undefined ? {} : { tools: toolCatalog[selectedTools], tool_choice: 'auto' }),
      });
      // Persist the allowance before calling either the deployment or a selected transport.
      const reservation = options.usageMeter && await options.usageMeter.reserve(
        estimateModelInput(messages, selectedTools === undefined ? 0 : modelToolContextBytes[selectedTools]) + maxTokens,
      );
      const release = () => reservation && settleUsage(() => reservation.release(), 'model_usage_release_failed');
      const startedAt = performance.now();
      const observation: ResponseObservation = { completed: false, interrupted: false };
      let sent = false;
      let httpStatus: number | undefined;
      let finish: Pick<ModelRequestFinish, 'outcome' | 'reason'> | undefined;
      try {
        signal?.throwIfAborted();
        if (options.beforeSend) await options.beforeSend();
        signal?.throwIfAborted();

        const timeout = AbortSignal.timeout(options.timeoutMs ?? 60_000);
        let response: Response;
        try {
          sent = true;
          response = await fetchImpl(url, {
            method: 'POST', redirect: 'error',
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            headers: { 'content-type': 'application/json', authorization: `Bearer ${options.key}` },
            body,
          });
        } catch (error) {
          if (error instanceof ModelRequestNotSentError) throw error;
          signal?.throwIfAborted();
          if (error instanceof AppError) throw error;
          throw new AppError('model_unreachable', '连接模型 API 失败或超时。', 502);
        }
        httpStatus = response.status;
        if (response.status === 429) {
          void response.body?.cancel().catch(() => {});
          throw new ModelRateLimitError(parseRetryAfter(response.headers.get('retry-after')));
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          const labels: Record<number, string> = { 401: '模型 API 凭据验证失败。', 403: '模型 API 拒绝当前权限。' };
          throw new AppError('model_request_failed', labels[response.status] ?? `模型 API 请求失败（HTTP ${response.status}）。`, 502);
        }
        const result = await readModelResponse(response, toolMode === 'none', observation, reservation &&
          (tokens => settleUsage(() => reservation.record(tokens), 'model_usage_record_failed')));
        const issue = modelCompletionIssue(result) ?? (toolMode === 'none' && (result.tools.length > 0 || result.toolRequested)
          ? 'model_calls_incomplete' : undefined);
        finish = issue ? { outcome: 'incomplete', reason: issue } : { outcome: 'completed' };
        return result;
      } catch (error) {
        finish ??= requestFailure(error, { sent, httpStatus, interrupted: observation.interrupted, cancelled: Boolean(signal?.aborted) });
        throw error;
      } finally {
        if (finish?.outcome === 'not_sent') await release();
        if (reservation?.finish && finish) {
          const actualUsage = observation.completed ? requestUsage(observation.usage) : undefined;
          const result: ModelRequestFinish = {
            ...finish,
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
            ...(httpStatus === undefined ? {} : { httpStatus }),
            ...(actualUsage ? { usage: actualUsage } : {}),
          };
          await settleUsage(() => reservation.finish!(result), 'model_request_finish_failed');
        }
      }
    },
  };
}
