import type { IncomingMessage, ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z, ZodError } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import { externalTaskItems } from '../../packages/contracts/external-results.ts';
import { externalWriteReviewOutcomes } from '../../packages/contracts/external-write-review.ts';
import { externalBrowserTools, observationalExternalBrowserTools } from '../../packages/contracts/tools.ts';
import { MIAOXIANG_BATCH_STATUS_COMMAND, miaoxiangBatchManifest } from '../../packages/contracts/miaoxiang.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { Repository } from '../../packages/storage/index.ts';
import { getSiteRules, listSiteRules } from '../../packages/domain/site-rules/index.ts';
import { attemptNumber, catalog, dispatch, externalTaskCursorLength, externalTaskEventsLimit, externalTaskListLimit, externalTaskStatuses } from './external.ts';
import type { DelegatedModelRuntime } from './external.ts';
import {
  browserDownloadId,
  browserDownloadIdPattern,
  browserDownloadPath,
  taskBrowserDownloads,
  withBrowserDownloadTransfer,
} from './browser-downloads.ts';
import type { BrowserDownloadProvider } from './browser-downloads.ts';

const MCP_JOB_REPLY_WAIT_MS = 5_000;
const taskId = { type: 'string', format: 'uuid' };
const key = { type: 'string', minLength: 1, maxLength: 128 };
const expectedAttempt = { type: 'integer', minimum: 1, maximum: 100 };
const downloadListInput = z.strictObject({ externalTaskId: z.uuid(), expectedAttempt: attemptNumber.optional() });
const downloadContentInput = downloadListInput.extend({ downloadId: browserDownloadId });
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: 'object' as const, properties, required, additionalProperties: false });
const managementTools = [
  { name: 'site_rules', description: '查询站点规则索引或读取指定规则和验证范围。', inputSchema: object({ id: { type: 'string' } }) },
  { name: 'browser_targets', description: '查询当前云浏览器目标。', inputSchema: object({}) },
  { name: 'task_begin', description: '登记外部浏览器任务。浏览器在首次有效工具调用时启动。', inputSchema: object({
    title: { type: 'string' }, goal: { type: 'string' }, idempotencyKey: key,
    miaoxiangBatch: z.toJSONSchema(miaoxiangBatchManifest),
  }, ['title', 'idempotencyKey']) },
  { name: 'task_resume', description: '在上一轮已安全结束后续跑同一普通外部任务。每轮使用新的 attempt，上一轮待核对结果须明确确认。', inputSchema: object({
    externalTaskId: taskId, expectedAttempt, requestId: key, reviewedPreviousOutcome: { type: 'boolean' },
  }, ['externalTaskId', 'expectedAttempt', 'requestId']) },
  { name: 'agent_run', description: '将智能任务交给工作区模型和云浏览器。须由管理员开启模型委托。返回原任务 ID，通过 task_status 查询执行和释放状态。', inputSchema: object({
    title: { type: 'string', minLength: 1, maxLength: 180 },
    goal: { type: 'string', minLength: 1, maxLength: 16000 },
    idempotencyKey: key,
  }, ['title', 'goal', 'idempotencyKey']) },
  { name: 'task_start', description: '为原任务建立可控云浏览器会话，不新开页签。回执若仍在等待，请查询原 jobId。', inputSchema: object({
    externalTaskId: taskId, requestId: key, expectedAttempt,
  }, ['externalTaskId']) },
  { name: 'task_status', description: '查询任务、智能任务执行阶段、云浏览器等待原因与原会话释放状态。', inputSchema: object({ externalTaskId: taskId }, ['externalTaskId']) },
  { name: 'miaoxiang_batch_status', description: '读取原妙响批次逐首回执和云会话释放状态。可以在会话结束后查询。', inputSchema: object({ externalTaskId: taskId }, ['externalTaskId']) },
  { name: 'tasks_list', description: '分页列出当前身份的外部任务。业务结果、原云会话状态与结算状态分别返回。使用 nextCursor 读取下一页。', inputSchema: object({
    status: { type: 'string', enum: ['all', ...externalTaskStatuses] },
    mode: { type: 'string', enum: ['external', 'agent', 'all'], default: 'external' },
    limit: { type: 'integer', minimum: 1, maximum: externalTaskListLimit },
    before: { type: 'string', minLength: 1, maxLength: externalTaskCursorLength },
  }) },
  { name: 'task_events', description: '按事件编号递增读取当前身份外部任务的事件摘要。用 nextAfter 作为下次读取的 after。', inputSchema: object({
    externalTaskId: taskId,
    after: { type: 'string', pattern: '^\\d{1,19}$' },
    limit: { type: 'integer', minimum: 1, maximum: externalTaskEventsLimit },
  }, ['externalTaskId']) },
  { name: 'task_verify_action', description: '先在原任务中只读核对页面，再把原写动作与后续只读回执关联留档。服务端核对任务和回执关系，不替代人工判断。', inputSchema: object({
    externalTaskId: taskId, jobId: taskId, readJobId: taskId,
    outcome: { type: 'string', enum: [...externalWriteReviewOutcomes] }, expectedAttempt,
  }, ['externalTaskId', 'jobId', 'readJobId', 'outcome']) },
  { name: 'task_end', description: '记录任务结果并释放原云会话。普通外部任务可用 items 逐项报告。收尾等待时按原 jobId 查询。', inputSchema: object({
    externalTaskId: taskId, status: { type: 'string', enum: ['done', 'failed', 'cancelled', 'unknown'] }, summary: { type: 'string' }, requestId: key,
    expectedAttempt,
    items: z.toJSONSchema(externalTaskItems),
  }, ['externalTaskId', 'status']) },
  { name: 'task_stop', description: '取消原任务并等待浏览器收尾。通过原任务或动作回执核对资源释放。', inputSchema: object({
    externalTaskId: taskId, summary: { type: 'string' }, requestId: key, expectedAttempt,
  }, ['externalTaskId']) },
  { name: 'job_status', description: '查询原浏览器动作回执。收尾等待时，browserWait 提供原因和最早检查时间。', inputSchema: object({ externalTaskId: taskId, jobId: taskId }, ['externalTaskId', 'jobId']) },
  { name: 'task_downloads', description: '列出指定执行轮次原云会话中的文件。续跑后请提供 expectedAttempt。', inputSchema: object({
    externalTaskId: taskId, expectedAttempt,
  }, ['externalTaskId']) },
  { name: 'task_download', description: '从当前任务原云浏览器会话取回指定下载文件。较大文件请使用 downloadPath 通过 HTTP 下载。', inputSchema: object({
    externalTaskId: taskId, expectedAttempt, downloadId: { type: 'string', pattern: browserDownloadIdPattern.source },
  }, ['externalTaskId', 'downloadId']) },
];
const commands: Record<string, string> = {
  task_begin: 'external.task.begin', task_resume: 'external.task.resume', agent_run: 'agent.run', task_start: 'external.task.start', task_status: 'external.task.get',
  tasks_list: 'external.task.list', task_events: 'external.task.events', task_verify_action: 'external.task.verify_action',
  task_end: 'external.task.end',
  miaoxiang_batch_status: MIAOXIANG_BATCH_STATUS_COMMAND,
  task_stop: 'external.task.stop', job_status: 'external.job.get',
};

export async function handleMcp(req: IncomingMessage, res: ServerResponse, body: unknown, repo: Repository, principal: Principal,
  browserConfigured: boolean, provider?: BrowserDownloadProvider, delegatedModel?: DelegatedModelRuntime) {
  const server = new Server({ name: 'baizhi-cloud-browser-workbench', version: '0.1.0' }, { capabilities: { tools: {} } });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once('close', () => { void server.close(); });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    // 未启用外部模型委托时（例如内部自用形态）不对外宣传 agent_run。
    tools: [...managementTools.filter(tool => delegatedModel || tool.name !== 'agent_run'),
      ...externalBrowserTools.map(tool => ({
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: { ...tool.inputSchema.properties, externalTaskId: taskId, requestId: key, expectedAttempt },
        required: [...tool.inputSchema.required, 'externalTaskId', ...(!observationalExternalBrowserTools.has(tool.name) ? ['requestId'] : [])],
      },
    }))],
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    try {
      const { name, arguments: raw = {} } = params;
      if (name === 'site_rules') {
        const id = typeof raw.id === 'string' ? raw.id : '';
        const pack = id ? getSiteRules(id) : null;
        if (id && !pack) throw new AppError('site_pack_not_found', '未找到站点规则。', 404);
        const output = id ? { sitePack: pack } : { sitePacks: listSiteRules() };
        return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
      }
      if (name === 'browser_targets') {
        const result = catalog(browserConfigured).browserTargets;
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { browserTargets: result } };
      }
      if (name === 'task_downloads' || name === 'task_download') {
        if (!browserConfigured || !provider) throw new AppError('cloud_browser_unavailable', '请先配置百智云凭据。', 503);
        const input = name === 'task_downloads' ? downloadListInput.parse(raw) : downloadContentInput.parse(raw);
        const { externalTaskId, expectedAttempt: attempt = 1 } = input;
        const physicalId = await repo.externalTaskRunId(principal, externalTaskId, attempt);
        if (!physicalId) throw new AppError('task_not_found', '未找到指定任务轮次。', 404);
        const publicTask = { id: externalTaskId, attempt };
        if (!('downloadId' in input) || typeof input.downloadId !== 'string') {
          const result = await taskBrowserDownloads({ repo, provider, principal, taskId: physicalId, publicTask, signal });
          const output = { ok: true, downloads: result.data!.downloads };
          return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
        }
        const downloadId = input.downloadId;
        let result;
        try {
          result = await withBrowserDownloadTransfer(res, () => taskBrowserDownloads({
            repo, provider, principal, taskId: physicalId, publicTask, downloadId, inline: true, signal,
          }));
        } catch (error) {
          if (error instanceof AppError && error.code === 'download_http_required') {
            const output = { ok: false, code: error.code, message: error.message,
              downloadPath: browserDownloadPath(externalTaskId, downloadId, attempt) };
            return { isError: true, content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
          }
          throw error;
        }
        const download = result.download!;
        const metadata = {
          id: downloadId,
          filename: download.filename,
          bytes: download.bytes.byteLength,
          sha256: download.sha256,
          downloadPath: browserDownloadPath(externalTaskId, downloadId, attempt),
        };
        const output = { ok: true, download: metadata };
        return {
          content: [{ type: 'text', text: JSON.stringify(output) }, {
            type: 'resource',
            resource: {
              uri: `jaryn-browser-download://${externalTaskId}/${downloadId}${attempt > 1 ? `?attempt=${attempt}` : ''}`,
              mimeType: 'application/octet-stream',
              blob: download.bytes.toString('base64'),
            },
          }],
          structuredContent: output,
        };
      }
      const { externalTaskId, requestId, expectedAttempt: attempt, ...args } = raw;
      const command = commands[name];
      const response = await dispatch(repo, principal, command ?? 'agent.tool',
        command ? raw : { externalTaskId, name, args, requestId, expectedAttempt: attempt },
        { browserConfigured, delegatedModel, timeoutMs: MCP_JOB_REPLY_WAIT_MS, signal });
      const { image, ...output } = response as Record<string, unknown>;
      const artifact = image as { mimeType: string; data: string } | undefined;
      return {
        isError: output.ok === false,
        content: [
          { type: 'text' as const, text: typeof output.text === 'string' ? output.text : JSON.stringify(output) },
          ...(artifact ? [{ type: 'image' as const, mimeType: artifact.mimeType, data: artifact.data }] : []),
        ],
        structuredContent: output,
      };
    } catch (error) {
      const message = error instanceof AppError ? error.message : error instanceof ZodError ? '工具参数有误。' : '调用未完成。';
      const code = error instanceof AppError ? error.code : error instanceof ZodError ? 'invalid_args' : 'tool_call_failed';
      return { isError: true, content: [{ type: 'text', text: message }], structuredContent: { ok: false, code, message } };
    }
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
