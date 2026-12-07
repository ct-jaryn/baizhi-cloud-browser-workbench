import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { CapyBrowser } from '../../packages/browser/index.ts';
import { createHumanControl } from '../../packages/browser/human-control.ts';
import type { Repository } from '../../packages/storage/index.ts';
import { providerFailure } from './browser-management.ts';
import { taskBrowserDownloads } from './browser-downloads.ts';
import type { TaskExecutionStore } from '../../packages/domain/task-execution/index.ts';
import type { TaskHandoffStore } from '../../packages/domain/task-execution/handoff.ts';
import type { TaskEgressStore } from '../../packages/domain/task-execution/egress.ts';
import { handoffInput } from './task-execution.ts';

type ObjectData = Record<string, unknown>;
const object = (value: unknown): ObjectData => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectData : {};
const string = (value: unknown) => typeof value === 'string' ? value : undefined;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const egressInput = z.strictObject({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/), expectedRevision: z.number().int().min(0).max(2147483646),
  expectedVersion: z.number().int().positive(), egressLineId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/),
});

function firstString(...values: unknown[]) { return values.map(string).find(Boolean); }

function viewGrant(value: ObjectData) {
  const data = object(value.grant ?? value);
  const grantId = firstString(data.grant_id, data.id);
  const address = firstString(data.page_url, data.url, data.view_url, data.viewer_url, data.link, value.page_url, value.url, value.view_url);
  let url: URL | undefined;
  if (address) { try { url = new URL(address); } catch { /* Validated below. */ } }
  if (!grantId || !url || url.protocol !== 'https:' || !url.hostname.endsWith('.baizhi.cloud') || url.port || url.username || url.password) {
    throw new AppError('cloud_browser_invalid_response', '无法确认百智云的观看链接。原请求可能已经签发。', 502);
  }
  return { grantId, url: url.href, expiresAt: firstString(data.access_expires_at, data.expires_at, data.open_before, data.claim_before, data.claim_expires_at) };
}

export async function browserObservation({
  repo, provider, executions, handoffs, egressSwitches, principal, taskId, action, resourceId, method, body, signal,
}: {
  repo: Pick<Repository, 'getTask' | 'getBrowser'>;
  provider: CapyBrowser;
  executions?: TaskExecutionStore;
  handoffs?: TaskHandoffStore;
  egressSwitches?: TaskEgressStore;
  principal: Principal;
  taskId: string;
  action: string;
  resourceId?: string;
  method?: string;
  body(): Promise<unknown>;
  signal?: AbortSignal;
}) {
  if (action === 'downloads' && method === 'GET') {
    const result = await taskBrowserDownloads({ repo, provider, principal, taskId, downloadId: resourceId, signal });
    return result.download ? { status: result.status, download: result.download } : { status: result.status, data: result.data };
  }
  if (principal.role !== 'admin') throw new AppError('permission_denied', '云浏览器实时查看由工作台管理员操作。', 403);
  const task = await repo.getTask(principal, taskId);
  if (!task) throw new AppError('task_not_found', '未找到任务。', 404);
  if (task.purpose === 'knowledge_preview') {
    throw new AppError('knowledge_preview_control_reserved', '请在原知识项目中查看网页预览与释放状态。', 409);
  }
  const run = await repo.getBrowser(taskId);
  if (!run?.sessionId) throw new AppError('browser_not_started', '当前任务尚无可查询的云会话。', 409);

  try {
    if (action === 'handoff' && !resourceId) {
      const execution = await executions?.get(principal, taskId);
      if (method === 'GET') {
        const state = execution && await handoffs?.read(principal, taskId, signal);
        if (state && (state.handoff || state.operation || execution.phase === 'paused')) {
          return { status: 200, data: { human: state.handoff, operation: state.operation, available: state.available,
            revision: state.revision, closing: state.closing } };
        }
        return { status: 200, data: { human: await createHumanControl(provider).read(run.sessionId, signal), available: false } };
      }
      if (method === 'POST') {
        if (!handoffs) throw new AppError('task_handoff_unavailable', '部署尚未配置受控人工接管。', 503);
        const result = await handoffs.mutate(principal, taskId, handoffInput.parse(await body()), signal);
        return { status: result.operation.status === 'pending' || result.operation.status === 'unknown' ? 202 : 200, data: result };
      }
    }
    if (action === 'state' && method === 'GET') {
      const current = await provider.getRun(run.sessionId, signal);
      return { status: 200, data: { browser: current } };
    }
    if (action === 'view' && method === 'POST' && !resourceId) {
      const { requestId, scope } = z.object({ requestId: z.string().regex(/^[\x21-\x7e]{8,128}$/),
        scope: z.enum(['view', 'view_takeover']).default('view'),
      }).parse(await body());
      if (scope === 'view_takeover') {
        // 手动会话就是给人工登录用的，允许直接接管；其它受控任务只开放实时观看。
        if (task.purpose && task.purpose !== 'manual_session') {
          throw new AppError('publishing_control_reserved', '受控发文任务只开放实时观看。', 409);
        }
        if (await executions?.get(principal, taskId)) throw new AppError('task_handoff_requires_pause', '请暂停智能任务后由原会话签发接管。', 409);
      }
      return { status: 201, data: { grant: viewGrant(await provider.createViewLink(run.sessionId, scope, requestId, signal)) } };
    }
    if (action === 'view' && method === 'DELETE' && resourceId) {
      await provider.revokeViewLink(run.sessionId, resourceId, signal);
      return { status: 204 };
    }
    if (action === 'egress' && !resourceId && method === 'POST') {
      if (!executions || !egressSwitches) throw new AppError('task_egress_unavailable', '请先启用任务暂停与恢复。', 503);
      const result = await egressSwitches.switch(principal, taskId, egressInput.parse(await body()), signal);
      return { status: result.operation.status === 'unknown' || result.operation.status === 'pending' ? 202 : 200, data: result };
    }
    if (action === 'egress' && !resourceId && method === 'GET') {
      if (egressSwitches) {
        const result = await egressSwitches.read(principal, taskId, signal);
        const egress = result.egress && { ...result.egress, ...result.egress.lastConfirmed };
        return { status: 200, data: { ...result, egress } };
      }
      const result = await provider.getRunEgress(run.sessionId, signal);
      const current = object(result.last_confirmed ?? result.current ?? result);
      return { status: 200, data: { egress: {
        lineId: string(current.line_id), status: string(current.status) ?? string(result.state), version: count(current.version),
        additionalFeeCentipoints: count(current.additional_fee_centipoints),
      } } };
    }
    return null;
  } catch (error) {
    return providerFailure(error);
  }
}
