import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { Repository } from '../../packages/storage/index.ts';
import type { Job } from '../../packages/contracts/index.ts';
import { BROWSER_TARGET } from '../../packages/contracts/index.ts';

const id = z.string().uuid();
const stableKey = z.string().min(8).max(128).regex(/^[!-~]+$/);
const startUrl = z.string().url().max(2048).refine(value => {
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
}, '请提供 https 网址');

/** 管理员手动打开的云浏览器会话；只接受可选入口网址和浏览器绑定。 */
export const manualSessionInput = z.strictObject({
  idempotencyKey: stableKey.optional(),
  url: startUrl.optional(),
  profileId: z.string().trim().min(1).max(128).optional(),
  egressLineId: z.string().trim().min(1).max(128).optional(),
});

const END_KEY_PREFIX = 'manual-session:end:';

/** 内嵌接管允许的输入：归一化坐标点击、文字、白名单按键、滚动。 */
export const manualInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('click'), x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
  z.strictObject({ kind: z.literal('text'), text: z.string().min(1).max(4000) }),
  z.strictObject({ kind: z.literal('key'), key: z.enum(['Enter','Tab','Backspace','Delete','Escape',
    'ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown','Space']) }),
  z.strictObject({ kind: z.literal('scroll'), x: z.number().min(0).max(1), y: z.number().min(0).max(1),
    deltaY: z.number().min(-3000).max(3000) }),
]);

export async function manualSessionRoutes(
  repo: Repository, principal: Principal, method: string | undefined, pathname: string, body: () => Promise<unknown>,
  { browserConfigured }: { browserConfigured: boolean },
) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '手动会话由工作台管理员管理。', 403);
  if (!browserConfigured) throw new AppError('cloud_browser_unavailable', '请先配置百智云凭据。', 503);

  if (pathname === '/api/browser/manual-sessions' && method === 'GET') {
    return { status: 200, data: { sessions: await repo.listManualSessions(principal) } };
  }

  if (pathname === '/api/browser/manual-sessions' && method === 'POST') {
    const input = manualSessionInput.parse(await body());
    const idempotencyKey = input.idempotencyKey ?? `manual-session:${randomUUID()}`;
    const { task, created } = await repo.createManualSession(principal, {
      idempotencyKey,
      title: input.url ? `手动会话 · ${hostOf(input.url)}` : '手动会话',
      goal: input.url ? `手动打开的云浏览器：${input.url}` : '手动打开的云浏览器会话，等待人工观看或接管。',
      ...(input.profileId ? { profileId: input.profileId } : {}),
      ...(input.egressLineId ? { egressLineId: input.egressLineId } : {}),
    });
    if (created) {
      // 先准备会话，再按需打开入口页；两个动作都由 Worker 在原任务内执行。
      await repo.enqueue(principal, task.id, {
        kind: 'tool', requestId: 'manual-session:start', payload: { name: 'browser_start', args: {}, target: BROWSER_TARGET },
      });
      if (input.url) {
        await repo.enqueue(principal, task.id, {
          kind: 'tool', requestId: 'manual-session:open',
          payload: { name: 'tabs_create', args: { url: input.url, reuse: false }, target: BROWSER_TARGET },
        });
      }
    }
    return { status: created ? 201 : 200, data: { task, created, viewPath: `#/tasks/${task.id}` } };
  }

  const open = /^\/api\/browser\/manual-sessions\/([^/]+)\/open$/.exec(pathname);
  if (open && method === 'POST') {
    const taskId = id.parse(open[1]);
    const { url } = z.strictObject({ url: startUrl }).parse(await body());
    await repo.openManualSessionPage(principal, taskId, url);
    return { status: 202, data: { task: await repo.getTask(principal, taskId), url } };
  }

  const expectTask = async (taskId: string) => {
    const task = await repo.getTask(principal, taskId);
    if (!task || task.purpose !== 'manual_session') throw new AppError('task_not_found', '未找到可操作的手动会话。', 404);
    if (task.browser?.status !== 'ready') throw new AppError('browser_not_ready', '会话尚未就绪，请稍后再试。', 409);
    return task;
  };

  const frame = /^\/api\/browser\/manual-sessions\/([^/]+)\/frame$/.exec(pathname);
  if (frame && method === 'POST') {
    const taskId = id.parse(frame[1]);
    await expectTask(taskId);
    const result = await runManualTool(repo, principal, taskId, 'manual_frame', {}, 20_000);
    if (!result.done) return pendingManual(principal, repo, taskId, result.job?.id, '画面还在生成，几秒后再试。');
    const failure = toolFailure(result.result);
    if (failure) throw failure;
    const value = result.result as {
      image?: { mimeType?: string; data?: string };
      data?: { tabId?: number; url?: string; title?: string; viewport?: { width: number; height: number } };
    };
    if (!value?.image?.data || !value.image.mimeType) {
      throw new AppError('screenshot_unavailable', '本会话暂时无法读取画面。', 409);
    }
    return { status: 200, data: { image: { mimeType: value.image.mimeType, data: value.image.data },
      tab: value.data ?? {}, task: await repo.getTask(principal, taskId) } };
  }

  const input = /^\/api\/browser\/manual-sessions\/([^/]+)\/input$/.exec(pathname);
  if (input && method === 'POST') {
    const taskId = id.parse(input[1]);
    await expectTask(taskId);
    const parsed = manualInputSchema.parse(await body());
    // 输入立即返回 202：Worker 侧点击/按键很快，但不需要让页面等待回执。
    const job = await repo.enqueue(principal, taskId, {
      kind: 'tool', requestId: `manual-session:input:${randomUUID()}`,
      payload: { name: 'manual_input', args: parsed, target: BROWSER_TARGET },
    });
    return { status: 202, data: { jobId: job.id } };
  }

  const shot = /^\/api\/browser\/manual-sessions\/([^/]+)\/screenshot$/.exec(pathname);
  if (shot && method === 'POST') {
    const taskId = id.parse(shot[1]);
    await expectTask(taskId);
    const result = await runManualTool(repo, principal, taskId, 'manual_frame', {}, 20_000);
    if (!result.done) return pendingManual(principal, repo, taskId, result.job?.id, '画面还在生成，几秒后再试。');
    const failure = toolFailure(result.result);
    if (failure) throw failure;
    const image = (result.result as { image?: { mimeType?: string; data?: string } } | undefined)?.image;
    if (!image?.data || !image.mimeType) {
      throw new AppError('screenshot_unavailable', '本会话暂时无法读取画面，请用「接管浏览器」直接查看。', 409);
    }
    return { status: 200, data: { image: { mimeType: image.mimeType, data: image.data },
      task: await repo.getTask(principal, taskId) } };
  }

  const end = /^\/api\/browser\/manual-sessions\/([^/]+)\/end$/.exec(pathname);
  if (end && method === 'POST') {
    const taskId = id.parse(end[1]);
    const task = await repo.getTask(principal, taskId);
    if (!task || task.purpose !== 'manual_session') throw new AppError('task_not_found', '未找到可结束的手动会话。', 404);
    if (['done', 'failed', 'cancelled'].includes(task.status)) return { status: 200, data: { task } };
    const requestId = END_KEY_PREFIX + randomUUID();
    await repo.enqueue(principal, taskId, {
      kind: 'close', requestId,
      payload: { status: 'done', summary: '手动会话已由管理员结束' },
    });
    return { status: 202, data: { task: await repo.getTask(principal, taskId), requestId } };
  }

  return null;
}

function hostOf(value: string) {
  try { return new URL(value).hostname.slice(0, 80); } catch { return '云浏览器'; }
}


/** 已排队/运行中的同类作业直接复用，避免手动会话的命令队列堆叠。 */
async function runManualTool(repo: Repository, principal: Principal, taskId: string, name: string,
  args: Record<string, unknown>, timeoutMs: number) {
  const pending = await repo.pendingManualToolJob(principal, taskId, [name]).catch(() => null);
  const job = pending ?? await repo.enqueue(principal, taskId, {
    kind: 'tool', requestId: `manual-session:${name}:${randomUUID()}`, payload: { name, args, target: BROWSER_TARGET },
  });
  const finished = await waitForJob(repo, principal, job, timeoutMs);
  return { done: finished.status === 'done', job: finished, result: finished.result as unknown };
}

function pendingManual(principal: Principal, repo: Repository, taskId: string, jobId: string | undefined, message: string) {
  void repo; void principal;
  return { status: 202, data: { pending: true as const, jobId: jobId ?? null, message } };
}

/** 把工具失败回执转成可读错误，而不是统一报“超时”。 */
function toolFailure(result: unknown): AppError | null {
  if (!result || typeof result !== 'object') return null;
  const value = result as { ok?: boolean; code?: string; text?: string };
  if (value.ok !== false) return null;
  if (value.code === 'device_command_unconfirmed') {
    return new AppError('page_state_unconfirmed', '上一次浏览器操作的回执未确认，请稍后再抓一次画面核对页面。', 409);
  }
  return new AppError(value.code && /^[a-z_]{3,60}$/.test(value.code) ? value.code : 'screenshot_unavailable',
    value.text?.slice(0, 300) || '本次浏览器操作未完成。', 409);
}

async function waitForJob(repo: Repository, principal: Principal, first: Job, timeoutMs: number): Promise<Job> {
  const deadline = Date.now() + timeoutMs;
  let job = first;
  while ((job.status === 'queued' || job.status === 'running') && Date.now() < deadline) {
    await delay(300);
    const refreshed = await repo.getJob(principal, job.taskId, job.id).catch(() => null);
    if (refreshed) job = refreshed;
  }
  return job;
}
