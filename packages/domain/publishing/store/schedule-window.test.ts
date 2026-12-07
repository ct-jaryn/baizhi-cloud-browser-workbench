import assert from 'node:assert/strict';
import test from 'node:test';
import { nextPlanDispatchAt, normalizeDailyPlanSchedule, normalizePlanSchedule, planStartExpired,
  PLAN_SCHEDULE_MAX_LEAD_MS, PLAN_SCHEDULE_MIN_LEAD_MS, PLAN_START_GRACE_MS } from './schedule-window.ts';

const now = Date.parse('2026-11-18T23:55:00.000Z');
const instant = (distance: number) => new Date(now + distance);
const invalid = { code: 'publishing_plan_schedule_invalid', status: 409 };

test('plan start validates exactly one instant within the inclusive scheduling lead limits', () => {
  assert.equal(normalizePlanSchedule(undefined, now), null);
  assert.equal(PLAN_SCHEDULE_MIN_LEAD_MS, 60_000);
  assert.equal(PLAN_SCHEDULE_MAX_LEAD_MS, 30 * 86_400_000);
  for (const distance of [PLAN_SCHEDULE_MIN_LEAD_MS, PLAN_SCHEDULE_MAX_LEAD_MS]) {
    assert.deepEqual(normalizePlanSchedule(instant(distance).toISOString(), now), instant(distance));
  }
  for (const distance of [-1, 0, PLAN_SCHEDULE_MIN_LEAD_MS - 1, PLAN_SCHEDULE_MAX_LEAD_MS + 1]) {
    assert.throws(() => normalizePlanSchedule(instant(distance).toISOString(), now), invalid);
  }
});

test('schedule uses UTC seconds and explicit millisecond precision', () => {
  const expected = new Date('2026-11-18T23:57:00.000Z');
  assert.deepEqual(normalizePlanSchedule('2026-11-18T23:57:00Z', now), expected);
  assert.deepEqual(normalizePlanSchedule('2026-11-18T23:57:00.0Z', now), expected);
  for (const value of ['', '2026-11-18T23:57Z', '2026-11-18T23:57:00', '2026-11-19T07:57:00+08:00',
    '2026-11-18T23:57:00.0001Z', '2026-02-30T23:57:00Z', '2026-11-18T23:57:60Z', '2026-11-18T23:57:00z']) {
    assert.throws(() => normalizePlanSchedule(value, now), invalid);
  }
  assert.throws(() => normalizePlanSchedule(expected.toISOString(), Number.NaN), invalid);
});

test('an unstarted scheduled run expires at ten minutes while a manual run stays eligible', () => {
  assert.equal(PLAN_START_GRACE_MS, 600_000);
  const scheduled = instant(PLAN_SCHEDULE_MIN_LEAD_MS);
  assert.equal(planStartExpired(null, now + 86_400_000), false);
  assert.equal(planStartExpired(scheduled, scheduled.getTime() - 1), false);
  assert.equal(planStartExpired(scheduled, scheduled.getTime()), false);
  assert.equal(planStartExpired(scheduled, scheduled.getTime() + PLAN_START_GRACE_MS - 1), false);
  assert.equal(planStartExpired(scheduled, scheduled.getTime() + PLAN_START_GRACE_MS), true);
});

test('the next draft interval starts at settlement and works across the UTC day boundary', () => {
  const settledAt = instant(0);
  assert.deepEqual(nextPlanDispatchAt(0, settledAt), settledAt);
  assert.equal(nextPlanDispatchAt(10, settledAt).toISOString(), '2026-11-19T00:05:00.000Z');
  assert.equal(nextPlanDispatchAt(1_440, settledAt).toISOString(), '2026-11-19T23:55:00.000Z');
  assert.equal(settledAt.getTime(), now);
});

test('daily schedule validates timezone, paired clock times and per-day quota', () => {
  const overnight = { timezone: 'Asia/Shanghai', start: '22:00', end: '03:00', dailyCap: 2 };
  assert.equal(normalizeDailyPlanSchedule(undefined), null);
  assert.deepEqual(normalizeDailyPlanSchedule(overnight), overnight);
  assert.deepEqual(normalizeDailyPlanSchedule({ ...overnight, end: '22:00' }), { ...overnight, start: null, end: null });
  for (const patch of [{ end: null }, { end: '3:00' }, { end: '24:00' }, { timezone: '+08:00' },
    { timezone: 'China/Unknown' }, { dailyCap: 0 }, { dailyCap: 1.5 }, { dailyCap: 101 }]) {
    assert.throws(() => normalizeDailyPlanSchedule({ ...overnight, ...patch }), { code: 'publishing_plan_daily_schedule_invalid' });
  }
});
