import { z } from 'zod';
import { AppError } from '../../../contracts/index.ts';
import { normalizeTimezone } from '../../automation/clock.ts';

const MINUTE_MS = 60_000;
export const PLAN_START_GRACE_MS = 10 * MINUTE_MS;
export const PLAN_SCHEDULE_MIN_LEAD_MS = MINUTE_MS;
export const PLAN_SCHEDULE_MAX_LEAD_MS = 30 * 24 * 60 * MINUTE_MS;
export const planWriteWindowError = () => new AppError('publishing_plan_schedule_expired', '首篇稿件已错过预约启动时段。', 409);

// JavaScript Date and the dispatch window use millisecond precision.
const utcSchedule = z.iso.datetime().refine(value => /:\d{2}(?:\.\d{1,3})?Z$/.test(value));

export const dailyPlanScheduleInput = z.strictObject({
  timezone: z.string(), start: z.string().nullable(), end: z.string().nullable(), dailyCap: z.number(),
});
export type DailyPlanSchedule = z.infer<typeof dailyPlanScheduleInput>;

export function normalizeDailyPlanSchedule(input: DailyPlanSchedule | undefined): DailyPlanSchedule | null {
  if (input === undefined) return null;
  const { start, end, dailyCap } = input;
  const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  const invalid = () => new AppError('publishing_plan_daily_schedule_invalid', '请选择有效时区、每日起止时间和 1 至 100 篇的每日上限。', 409);
  if (!Number.isInteger(dailyCap) || dailyCap < 1 || dailyCap > 100 ||
      !((start === null && end === null) || (start !== null && end !== null && time.test(start) && time.test(end)))) throw invalid();
  let timezone: string;
  try { timezone = normalizeTimezone(input.timezone); } catch { throw invalid(); }
  return { timezone, start: start === end ? null : start, end: start === end ? null : end, dailyCap };
}

export function normalizePlanSchedule(scheduledAt: string | undefined, nowMs: number): Date | null {
  if (scheduledAt === undefined) return null;
  const parsed = utcSchedule.safeParse(scheduledAt);
  if (parsed.success) {
    const time = new Date(parsed.data);
    const lead = time.getTime() - nowMs;
    if (time.getUTCFullYear() >= 1 && lead >= PLAN_SCHEDULE_MIN_LEAD_MS && lead <= PLAN_SCHEDULE_MAX_LEAD_MS) return time;
  }
  throw new AppError('publishing_plan_schedule_invalid', '预约时间须为当前时间起 1 分钟至 30 天内的 UTC 时间。', 409);
}

export function planStartExpired(scheduledAt: Date | null, nowMs: number): boolean {
  return scheduledAt !== null && nowMs - scheduledAt.getTime() >= PLAN_START_GRACE_MS;
}

export function nextPlanDispatchAt(minIntervalMinutes: number, settledAt: Date): Date {
  return new Date(settledAt.getTime() + minIntervalMinutes * MINUTE_MS);
}
