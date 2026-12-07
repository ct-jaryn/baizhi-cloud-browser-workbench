import assert from 'node:assert/strict';
import test from 'node:test';
import { dailyWindowAt } from './clock.ts';

const at = Date.parse;

test('daily windows use half-open wall-clock ranges and preserve the current instant', () => {
  const check = (from: string, expected: string) => {
    assert.deepEqual(dailyWindowAt('Asia/Shanghai', '09:00', '18:00', at(from)), {
      day: '2026-11-18', nextDayAt: at('2026-11-18T16:00:00Z'), openAt: at(expected),
    });
  };
  check('2026-11-18T00:59:59.999Z', '2026-11-18T01:00:00Z');
  check('2026-11-18T01:00:00Z', '2026-11-18T01:00:00Z');
  check('2026-11-18T09:59:59.999Z', '2026-11-18T09:59:59.999Z');
  check('2026-11-18T10:00:00Z', '2026-11-19T01:00:00Z');
});

test('overnight ranges include the early hours of the new local day and equal or absent boundaries mean all day', () => {
  const early = at('2026-11-19T01:45:12.512+08:00');
  const day = '2026-11-19', nextDayAt = at('2026-11-20T00:00:00+08:00');
  const check = (start: string | null, end: string | null, from: number, openAt: number) => {
    assert.deepEqual(dailyWindowAt('Asia/Shanghai', start, end, from), { day, nextDayAt, openAt });
  };
  check('23:00', '02:00', early, early);
  check('23:00', '02:00', at('2026-11-19T02:00:00+08:00'), at('2026-11-19T23:00:00+08:00'));
  check(null, null, early, early);
  check(null, '23:30', early, early);
  check('23:30', null, early, early);
  check('23:00', '23:00', early, early);
});

test('a spring gap opens at the first existing in-window instant, or the next day if the full range was skipped', () => {
  const from = at('2026-03-08T06:55:00Z');
  const result = { day: '2026-03-08', nextDayAt: at('2026-03-09T04:00:00Z') };
  assert.deepEqual(dailyWindowAt('America/New_York', '02:20', '03:10', from), { ...result, openAt: at('2026-03-08T07:00:00Z') });
  assert.deepEqual(dailyWindowAt('America/New_York', '02:20', '03:00', from), { ...result, openAt: at('2026-03-09T06:20:00Z') });
  assert.deepEqual(dailyWindowAt('Australia/Lord_Howe', '02:10', '02:45', at('2026-10-03T15:15:00Z')), {
    day: '2026-10-04', nextDayAt: at('2026-10-04T13:00:00Z'), openAt: at('2026-10-03T15:30:00Z'),
  });
});

test('fall overlap uses the first future opening even when an earlier opening shared its wall time', () => {
  const check = (from: string, expected: string) => {
    assert.deepEqual(dailyWindowAt('America/New_York', '01:10', '01:20', at(from)), {
      day: '2026-11-01', nextDayAt: at('2026-11-02T05:00:00Z'), openAt: at(expected),
    });
  };
  check('2026-11-01T04:55:00Z', '2026-11-01T05:10:00Z');
  check('2026-11-01T05:20:00Z', '2026-11-01T06:10:00Z');
  check('2026-11-01T06:19:59.999Z', '2026-11-01T06:19:59.999Z');
});

test('the next local date starts at the first future instant after a skipped midnight or an entire skipped date', () => {
  assert.deepEqual(dailyWindowAt('America/Sao_Paulo', '00:30', '01:30', at('2018-11-04T02:59:59Z')), {
    day: '2018-11-03', nextDayAt: at('2018-11-04T03:00:00Z'), openAt: at('2018-11-04T03:00:00Z'),
  });
  assert.deepEqual(dailyWindowAt('Pacific/Apia', '09:00', '17:00', at('2011-12-30T09:59:59Z')), {
    day: '2011-12-29', nextDayAt: at('2011-12-30T10:00:00Z'), openAt: at('2011-12-30T19:00:00Z'),
  });
  assert.deepEqual(dailyWindowAt('Africa/Monrovia', '00:00', '01:00', at('1972-01-07T00:44:29.995Z')), {
    day: '1972-01-06', nextDayAt: at('1972-01-07T00:44:30Z'), openAt: at('1972-01-07T00:44:30Z'),
  });
});

test('a local date that reappears after a backwards transition still has a future new-day boundary', () => {
  assert.deepEqual(dailyWindowAt('America/St_Johns', '23:15', '23:20', at('2009-11-01T02:31:00Z')), {
    day: '2009-10-31', nextDayAt: at('2009-11-01T03:30:00Z'), openAt: at('2009-11-01T02:45:00Z'),
  });
});
