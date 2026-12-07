import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { Repository } from '../../packages/storage/index.ts';
import type { TaskExecutionStore } from '../../packages/domain/task-execution/index.ts';
import { idempotencyKey } from './external.ts';

const input = z.strictObject({
  goal: z.string().trim().min(1).max(16_000),
  idempotencyKey,
});

export async function taskContinuationRoute({ method, principal, taskId, repo, executions, body }: {
  method: string | undefined;
  principal: Principal;
  taskId: string;
  repo: Repository;
  executions?: TaskExecutionStore;
  body: () => Promise<unknown>;
}) {
  if (method !== 'POST') return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '只有工作区管理员可以继续智能任务。', 403);
  if (!executions) throw new AppError('task_continuation_unavailable', '任务续跑需要启用加密任务检查点。', 503);
  const request = input.parse(await body());
  await executions.assertContinuationAvailable(principal, taskId);
  const result = await repo.createContinuationTask(principal, taskId, {
    goal: request.goal,
    idempotencyKey: request.idempotencyKey,
  });
  return { status: result.created ? 201 : 200, data: result };
}
