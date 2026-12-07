export const DOUYIN_LOOP_MODE = 'douyin';
export const SCHEDULE_LOOP_MIN_TOKENS = 10_000;
export const SCHEDULE_LOOP_MAX_TOKENS = 1_000_000_000;

export type ScheduleLoop = {
  scheduleId: string;
  runId: string;
  tokenBudget: number;
  trigger: 'automatic' | 'manual';
  revision: number;
};
