import type { IncomingMessage, ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z, ZodError } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import { browserRunStatuses } from '../../packages/contracts/browser-runs.ts';
import type { BrowserRunListItem } from '../../packages/contracts/browser-runs.ts';
import { TASK_LIST_CURSOR_PATTERN, TASK_LIST_MAX_QUERY_LENGTH } from '../../packages/contracts/task-list.ts';
import type { Repository } from '../../packages/storage/index.ts';
import type { WorkerRuntimeStore } from '../../packages/storage/worker-runtime.ts';
import { browserRuns } from './browser-runs.ts';

const noArguments = z.strictObject({});
const runArguments = z.strictObject({
  scope: z.enum(['current', 'history', 'review']).default('current'),
  status: z.enum(['all', ...new Set(Object.values(browserRunStatuses).flat())]).optional(),
  q: z.string().max(TASK_LIST_MAX_QUERY_LENGTH).refine(value => value.isWellFormed()).optional(),
  cursor: z.string().regex(TASK_LIST_CURSOR_PATTERN).optional(),
});

function readTool(name: string, description: string, input: z.ZodObject): Tool {
  return { name, description, inputSchema: ToolSchema.shape.inputSchema.parse(z.toJSONSchema(input, { io: 'input' })),
    annotations: { readOnlyHint: true, openWorldHint: false } };
}

const tools = [
  readTool('browser_capacity', '读取当前工作区和部署的云浏览器名额使用情况，以及配置的供应商上限。', noArguments),
  readTool('browser_runtime', '读取 Worker 心跳、连接额度及当前工作区的排队和释放情况。', noArguments),
  readTool('browser_runs', '读取当前工作区的云浏览器运行。按 scope 选择当前运行、历史记录或启动待核对。历史记录使用 nextCursor 翻页。', runArguments),
];

function runView({ id, title, browser, review }: BrowserRunListItem) {
  const { status, expiresAt, saveStatus, billingStatus, actualChargeCentipoints } = browser;
  return { taskId: id, title, browser: { status, expiresAt, saveStatus, billingStatus, actualChargeCentipoints },
    ...(review ? { review: {
      reservedAt: review.reservedAt, createChecks: review.createChecks, maxSeconds: review.maxSeconds,
      lastDispatchRecordedAt: review.lastDispatchRecordedAt, lastUnconfirmedAt: review.lastUnconfirmedAt,
      closeStatus: review.closeStatus,
    } } : {}) };
}

export async function handleBrowserObserverMcp(req: IncomingMessage, res: ServerResponse, body: unknown,
  observer: { orgId: string; actorId: string }, { repo, workerRuntime, browserProviderLimit }: {
    repo: Pick<Repository, 'workspaceBrowserCapacity' | 'listBrowserRuns'>;
    workerRuntime: Pick<WorkerRuntimeStore, 'get'>;
    browserProviderLimit: number | null;
  }) {
  const server = new Server({ name: 'baizhi-browser-observer', version: '0.1.0' }, { capabilities: { tools: {} } });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once('close', () => { void server.close(); });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: args = {} } }) => {
    try {
      let result: Record<string, unknown>;
      switch (name) {
        case 'browser_capacity': {
          noArguments.parse(args);
          const { limit, used, revision, updatedAt, deploymentLimit, deploymentUsed } = await repo.workspaceBrowserCapacity(observer.orgId);
          result = { capacity: { limit, used, revision, updatedAt, deploymentLimit, deploymentUsed, providerLimit: browserProviderLimit, canEdit: false } };
          break;
        }
        case 'browser_runtime': {
          noArguments.parse(args);
          const { observedAt, lastHeartbeatAt, onlineWorkers, browserWorkers, acceptingBrowserWorkers, browserConnectionLimit,
            availableBrowserConnections, workspaceWaitingForCapacity, workspaceReleasePending } = await workerRuntime.get(observer.orgId);
          result = { runtime: { observedAt, lastHeartbeatAt, onlineWorkers, browserWorkers, acceptingBrowserWorkers, browserConnectionLimit,
            availableBrowserConnections, workspaceWaitingForCapacity, workspaceReleasePending } };
          break;
        }
        case 'browser_runs': {
          const options = runArguments.parse(args);
          const url = new URL('http://localhost/api/browser/runs');
          for (const [key, value] of Object.entries(options)) {
            if (value !== undefined) url.searchParams.set(key, value);
          }
          // The admin projection is scoped to the approved workspace and used only for this read query.
          const { runs, nextCursor } = await browserRuns(repo, { ...observer, role: 'admin' }, url);
          result = { runs: runs.map(runView), ...(nextCursor !== undefined ? { nextCursor } : {}) };
          break;
        }
        default:
          throw new AppError('tool_not_allowed', '此观察入口仅支持云浏览器运维查询。', 403);
      }
      const output = { ok: true, ...result };
      return { content: [{ type: 'text' as const, text: JSON.stringify(output) }], structuredContent: output };
    } catch (error) {
      const code = error instanceof AppError ? error.code : error instanceof ZodError ? 'invalid_args' : 'tool_call_failed';
      const message = error instanceof AppError ? error.message : error instanceof ZodError ? '工具参数有误。' : '查询未完成。';
      return { isError: true, content: [{ type: 'text' as const, text: message }], structuredContent: { ok: false, code, message } };
    }
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
