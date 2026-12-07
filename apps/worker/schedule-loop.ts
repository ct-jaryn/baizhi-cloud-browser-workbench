import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { ClaimedJob } from '../../packages/contracts/index.ts';
import { SCHEDULE_LOOP_MAX_TOKENS, SCHEDULE_LOOP_MIN_TOKENS } from '../../packages/contracts/schedule-loop.ts';
import type { ScheduleLoop } from '../../packages/contracts/schedule-loop.ts';
import type { AutomationStore } from '../../packages/domain/automation/index.ts';
import type { ExecutionCheckpoint } from '../../packages/domain/task-execution/index.ts';
import type { Repository } from '../../packages/storage/index.ts';
import type { createBrowsers } from './browser.ts';

export const scheduleLoopSource = z.strictObject({ scheduleId: z.uuid(), runId: z.uuid(),
  tokenBudget: z.number().int().min(SCHEDULE_LOOP_MIN_TOKENS).max(SCHEDULE_LOOP_MAX_TOKENS),
  trigger: z.enum(['automatic', 'manual']), revision: z.number().int().positive() });

const savedBoundary = z.object({ ending: z.literal(true).optional(), stopped: z.string().optional() });

export function completedScheduleLoopBoundary(journal?: ExecutionCheckpoint) {
  if (!journal?.checkpoint || journal.verification || journal.interrupted || journal.checkpoint.batch !== undefined) return false;
  const saved = savedBoundary.safeParse(journal.checkpoint.scheduleLoop);
  return saved.success && Boolean(saved.data.ending || saved.data.stopped);
}

export async function assertActiveScheduleLoop(job: ClaimedJob, source: ScheduleLoop, automation: AutomationStore) {
  if (!await automation.loopActive(job, source)) throw new AppError('task_cancelled', '所属抖音计划已停止循环。', 409);
}

export function scheduleLoopHooks(job: ClaimedJob, source: ScheduleLoop, signal: AbortSignal, automation: AutomationStore,
  repo: Repository, browsers: ReturnType<typeof createBrowsers>) {
  return {
    async beforeNextRound({ zeroProgress }: { zeroProgress: boolean }) {
      if (await repo.cancellationRequested(job)) throw new AppError('task_cancelled', '任务已请求停止。', 409);
      if (!await automation.loopActive(job, source)) return 'schedule_stopped' as const;
      const browserAvailable = await browsers.canContinueScheduleLoop(job, signal);
      if (!await automation.loopActive(job, source)) return 'schedule_stopped' as const;
      if (!browserAvailable) return 'session_ended' as const;
      if (zeroProgress) {
        await automation.pauseIdleLoop(job, source);
        return 'no_progress' as const;
      }
      return 'continue' as const;
    },
  };
}
