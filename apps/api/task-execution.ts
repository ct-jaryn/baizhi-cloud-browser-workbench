import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import { readyBeforeSessionDeadline } from '../../packages/contracts/browser-runs.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { CapyBrowser } from '../../packages/browser/index.ts';
import { createHumanControl } from '../../packages/browser/human-control.ts';
import type { TaskExecutionStore } from '../../packages/domain/task-execution/index.ts';
import type { Repository } from '../../packages/storage/index.ts';
import { providerFailure } from './browser-management.ts';

export const controlInput = z.strictObject({
  requestId: z.string().regex(/^[!-~]{8,128}$/), expectedRevision: z.number().int().min(0).max(2147483646),
});

export const handoffInput = controlInput.extend({
  action: z.enum(['begin', 'reissue', 'cancel', 'revoke']),
  expectedStatus: z.enum(['none', 'waiting', 'in_progress', 'completed', 'cancelled', 'expired', 'revoked']),
  expectedExpiresAt: z.number().int().positive().optional(), userRequested: z.literal(true).optional(),
});

const verificationInput = controlInput.extend({
  expectedCallId: z.string().regex(/^[!-~]{1,192}$/),
  action: z.enum(['continue_read_only', 'close']),
  outcome: z.enum(['applied', 'not_applied', 'unresolved']),
  note: z.string().trim().min(1).max(500).refine(note => !note.includes('\0')).optional(),
}).refine(input => input.action !== 'continue_read_only' || input.outcome !== 'unresolved', { path: ['outcome'] })
  .refine(input => input.outcome === 'unresolved' || input.note !== undefined, { path: ['note'] });

export async function taskVerificationRoute({ method, executions, principal, taskId, body }: {
  method: 'GET' | 'POST'; executions?: Pick<TaskExecutionStore, 'getVerification' | 'resolveVerification'>;
  principal: Principal; taskId: string; body(): Promise<unknown>;
}) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '只有工作区管理员可以处理待核对的智能任务。', 403);
  if (!executions) throw new AppError('task_control_unavailable', '部署尚未配置任务检查点密钥。', 503);
  if (method === 'GET') return { status: 200, data: { verification: await executions.getVerification(principal, taskId) } };
  const data = await executions.resolveVerification(principal, taskId, verificationInput.parse(await body()));
  return { status: data.replayed ? 200 : 202, data };
}

export async function requestTaskControl({ action, executions, repo, provider, principal, taskId, body, signal }: {
  action: 'pause' | 'resume'; executions?: Pick<TaskExecutionStore, 'get' | 'requestPause' | 'requestResume'>;
  repo: Pick<Repository, 'getBrowser'>; provider?: CapyBrowser;
  principal: Principal; taskId: string; body(): Promise<unknown>; signal?: AbortSignal;
}) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '只有工作区管理员可以暂停或恢复智能任务。', 403);
  if (!executions) throw new AppError('task_control_unavailable', '部署尚未配置任务检查点密钥。', 503);
  const input = controlInput.parse(await body());
  if (action === 'pause') return executions.requestPause(principal, taskId, input);

  // The store handles idempotent replays and rejects stale versions. Only a new
  // eligible resume needs an upstream check, and the worker checks it again.
  const current = await executions.get(principal, taskId);
  if (current?.phase === 'paused' && current.revision === input.expectedRevision) {
    const browser = await repo.getBrowser(taskId);
    if (browser?.sessionId) {
      if (!provider) throw new AppError('cloud_browser_unavailable', '请配置百智云 API 凭据。', 503);
      try {
        const control = await createHumanControl(provider).read(browser.sessionId, signal);
        if (control.controlState === 'human' || control.controlState === 'human_action_pending' ||
            control.status === 'waiting' || control.status === 'in_progress') {
          throw new AppError('cloud_browser_handoff', '请先完成或撤销原会话的人工处理。', 409);
        }
        if (!readyBeforeSessionDeadline(control) || !['agent', 'none'].includes(control.controlState) || control.status === 'unknown') {
          throw new AppError('cloud_browser_not_ready', '尚未确认原会话可交还自动化。', 409);
        }
      } catch (error) { providerFailure(error); }
    }
  }
  return executions.requestResume(principal, taskId, input);
}
