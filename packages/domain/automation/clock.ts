import { AppError } from '../../contracts/index.ts';

export type Cadence = { kind: 'cron'; expression: string }
  | { kind: 'interval'; minutes: number }
  | { kind: 'random'; start: string; end: string; count: number; minGap: number };

export type RandomPlan = { signature: string; day: string; times: number[]; usedDay: string; used: number; lastAt: number };

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
type WallTime = { year: number; month: number; day: number; hour: number; minute: number };

function invalid(message: string): never { throw new AppError('invalid_schedule', message, 400); }

export function normalizeTimezone(timezone: string): string {
  if (typeof timezone !== 'string' || !timezone.trim() || timezone.length > 80 || /^[+-]/.test(timezone.trim())) return invalid('请提供有效的 IANA 时区。');
  try { return new Intl.DateTimeFormat('en-US', { timeZone: timezone.trim() }).resolvedOptions().timeZone; }
  catch { return invalid('请提供有效的 IANA 时区。'); }
}

function zone(timezone: string) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
}

function wallTime(formatter: Intl.DateTimeFormat, at: number): WallTime {
  const values = Object.fromEntries(formatter.formatToParts(at).map(part => [part.type, Number(part.value)]));
  return { year: values.year, month: values.month, day: values.day, hour: values.hour, minute: values.minute };
}

function civilDay(time: WallTime) { return Date.UTC(time.year, time.month - 1, time.day); }
function dayName(day: number) { return new Date(day).toISOString().slice(0, 10); }

function offsetsAround(formatter: Intl.DateTimeFormat, day: number): number[] {
  const offsets = new Set<number>();
  for (let shift = -DAY; shift <= 2 * DAY; shift += DAY / 4) {
    const instant = day + shift;
    const wall = wallTime(formatter, instant);
    offsets.add(civilDay(wall) + (wall.hour * 60 + wall.minute) * MINUTE - instant);
  }
  return [...offsets].sort((left, right) => right - left);
}

// A wall time absent during spring-forward is skipped. An overlapped wall
// time is resolved to its first occurrence, so one cron slot never runs twice.
function instantFor(formatter: Intl.DateTimeFormat, day: number, minute: number, offsets: number[]): number | undefined {
  for (const offset of offsets) {
    const instant = day + minute * MINUTE - offset;
    const actual = wallTime(formatter, instant);
    if (civilDay(actual) === day && actual.hour * 60 + actual.minute === minute) return instant;
  }
  return undefined;
}

function cronField(source: string, min: number, max: number, sunday = false): Set<number> {
  const values = new Set<number>();
  for (const item of (source === '?' ? '*' : source).split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(item);
    if (!match) return invalid('cron 字段只能使用数字、*、?、范围、列表和步长。');
    const step = match[2] === undefined ? 1 : Number(match[2]);
    const [first, last = first] = match[1] === '*' ? [min, max] : match[1].split('-').map(Number);
    if (!Number.isSafeInteger(step) || step < 1 || first < min || last > max || first > last) {
      return invalid('cron 字段或步长超出范围。');
    }
    for (let value = first; value <= last; value += step) values.add(sunday && value === 7 ? 0 : value);
  }
  return values;
}

export function parseCron(expression: string) {
  const parts = typeof expression === 'string' && expression.length <= 160 ? expression.trim().split(/\s+/) : [];
  if (parts.length !== 5) return invalid('cron 需要五段：分、时、日、月、周。');
  const [minute, hour, day, month, weekday] = parts;
  return { minute: cronField(minute, 0, 59), hour: cronField(hour, 0, 23), day: cronField(day, 1, 31),
    month: cronField(month, 1, 12), weekday: cronField(weekday, 0, 7, true) };
}

export function nextCronFire(expression: string, timezone: string, from: number): number {
  const cron = parseCron(expression);
  const formatter = zone(timezone);
  const initial = wallTime(formatter, from);
  const daysAndWeeksRestricted = cron.day.size < 31 && cron.weekday.size < 7;
  const minutes = [...cron.hour].flatMap(hour => [...cron.minute].map(minute => hour * 60 + minute)).sort((a, b) => a - b);
  const start = civilDay(initial);
  const localMinute = initial.hour * 60 + initial.minute;
  for (let i = 0; i <= 8 * 366; i++) {
    const wallDay = start + i * DAY;
    const date = new Date(wallDay);
    if (!cron.month.has(date.getUTCMonth() + 1)) continue;
    const dayMatches = cron.day.has(date.getUTCDate()), weekMatches = cron.weekday.has(date.getUTCDay());
    if (!(daysAndWeeksRestricted ? dayMatches || weekMatches : dayMatches && weekMatches)) continue;
    const offsets = offsetsAround(formatter, wallDay);
    for (const minute of minutes) {
      if (i === 0 && minute <= localMinute) continue;
      const fire = instantFor(formatter, wallDay, minute, offsets);
      if (fire !== undefined && fire > from) return fire;
    }
  }
  return invalid('未来八年无可触发日期，请检查 cron。');
}

function parseTime(value: string): number {
  const match = typeof value === 'string' ? /^(\d{1,2}):(\d{2})$/.exec(value.trim()) : null;
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return invalid('时间需要为 HH:MM 格式。');
  return Number(match[1]) * 60 + Number(match[2]);
}

function utcOffsetAt(formatter: Intl.DateTimeFormat, at: number): number {
  const offset = formatter.formatToParts(at).find(part => part.type === 'timeZoneName')?.value;
  if (offset === 'GMT') return 0;
  const parts = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(offset ?? '');
  if (!parts) return invalid('无法读取日间调度时区偏移。');
  const [, sign, hours, minutes, seconds = '0'] = parts;
  return (sign === '-' ? -1 : 1) * ((Number(hours) * 60 + Number(minutes)) * MINUTE + Number(seconds) * 1000);
}

function nextOffsetChange(formatter: Intl.DateTimeFormat, from: number, until: number, offset: number): number {
  // IANA transitions have second precision, including historical offsets.
  let low = Math.floor(from / 1000), high = Math.floor(until / 1000);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (utcOffsetAt(formatter, middle * 1000) === offset) low = middle;
    else high = middle;
  }
  return high * 1000;
}

function nextOpenOnWallClock(local: number, start: number, end: number): number {
  const day = Math.floor(local / DAY) * DAY;
  const elapsed = local - day;
  if (start === end) return local;
  if (start < end) {
    if (elapsed < start) return day + start;
    return elapsed < end ? local : day + DAY + start;
  }
  return elapsed >= start || elapsed < end ? local : day + start;
}

export function dailyWindowAt(timezone: string, start: string | null, end: string | null, from: number): {
  day: string; nextDayAt: number; openAt: number;
} {
  const limit = from + 4 * DAY;
  if (!Number.isFinite(new Date(from).getTime()) || !Number.isFinite(new Date(limit).getTime())) return invalid('日间调度时间无效。');
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'longOffset' });
  const startAt = start === null || end === null ? 0 : parseTime(start) * MINUTE;
  const endAt = start === null || end === null ? 0 : parseTime(end) * MINUTE;
  let offset = utcOffsetAt(formatter, from);
  const today = Math.floor((from + offset) / DAY) * DAY;
  let nextDayAt: number | undefined;
  let openAt: number | undefined;

  // For each constant-offset interval, wall times translate directly to
  // instants. Search in time order so a repeated hour can open again, and let
  // the first real time after any forward jump stand in for a missing start.
  for (let cursor = from; cursor < limit;) {
    const probe = Math.min(cursor + DAY / 4, limit);
    const laterOffset = utcOffsetAt(formatter, probe);
    const boundary = laterOffset === offset ? probe : nextOffsetChange(formatter, cursor, probe, offset);
    if (nextDayAt === undefined) {
      const tomorrow = Math.max(cursor, today + DAY - offset);
      if (tomorrow < boundary) nextDayAt = tomorrow;
    }
    if (openAt === undefined) {
      const candidate = nextOpenOnWallClock(cursor + offset, startAt, endAt) - offset;
      if (candidate < boundary) openAt = candidate;
    }
    if (nextDayAt !== undefined && openAt !== undefined) return { day: dayName(today), nextDayAt, openAt };
    cursor = boundary;
    offset = boundary === probe ? laterOffset : utcOffsetAt(formatter, boundary);
  }
  return invalid('未来没有可触发的日间时段。');
}

function formatTime(value: number): string {
  return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
}

export function normalizeCadence(input: Cadence): Cadence {
  if (!input || typeof input !== 'object') return invalid('请选择执行频率。');
  if (input.kind === 'cron') {
    parseCron(input.expression);
    return { kind: 'cron', expression: input.expression.trim().split(/\s+/).join(' ') };
  }
  if (input.kind === 'interval') {
    if (!Number.isInteger(input.minutes) || input.minutes < 1 || input.minutes > 525_600) return invalid('执行间隔必须为 1 到 525600 分钟的整数。');
    return { kind: 'interval', minutes: input.minutes };
  }
  if (input.kind === 'random') {
    const start = parseTime(input.start), end = parseTime(input.end);
    if (end <= start || !Number.isInteger(input.count) || input.count < 1 || input.count > 1000 ||
        !Number.isInteger(input.minGap) || input.minGap < 1 || input.minGap > 1440 ||
        (input.count - 1) * input.minGap > end - start) {
      return invalid('随机时段须有有效起止时间、次数和间隔，且窗口能容纳全部执行。');
    }
    return { kind: 'random', start: formatTime(start), end: formatTime(end), count: input.count, minGap: input.minGap };
  }
  return invalid('未知的执行频率。');
}

type Moment = { instant: number; minute: number };
function separated(before: Moment, after: Moment, gap: number): boolean {
  return after.minute - before.minute >= gap && after.instant - before.instant >= gap * MINUTE;
}

// Greedily compute latest feasible positions and pick from each remaining
// interval. The elapsed and wall gaps both hold on DST transition days.
function chooseTimes(candidates: Moment[], count: number, gap: number, random: () => number): number[] {
  const latest: number[] = [];
  for (let i = candidates.length - 1; i >= 0 && latest.length < count; i--) {
    if (!latest.length || separated(candidates[i], candidates[latest.at(-1)!], gap)) latest.push(i);
  }
  let earliest = 0;
  const times: number[] = [];
  for (const max of latest.reverse()) {
    const choice = Math.min(max, Math.max(earliest, earliest + Math.floor(random() * (max - earliest + 1))));
    const chosen = candidates[choice];
    times.push(chosen.instant);
    earliest = choice + 1;
    while (earliest < candidates.length && !separated(chosen, candidates[earliest], gap)) earliest++;
  }
  return times;
}

export function nextRandomPlan(cadence: Extract<Cadence, { kind: 'random' }>, timezone: string, from: number,
  previous?: RandomPlan, consume = false, random = Math.random): RandomPlan {
  const formatter = zone(timezone);
  const today = civilDay(wallTime(formatter, from));
  const todayName = dayName(today);
  const signature = JSON.stringify([timezone, cadence.start, cadence.end, cadence.count, cadence.minGap]);
  const usedDay = consume ? todayName : previous?.usedDay ?? todayName;
  const used = consume ? (previous?.usedDay === todayName ? previous.used : 0) + 1 : previous?.used ?? 0;
  const lastAt = consume ? from : previous?.lastAt ?? 0;
  const lower = Math.max(from, lastAt + cadence.minGap * MINUTE - 1);
  if (previous?.signature === signature) {
    const saved = previous.times.filter(at => at > lower);
    if (saved.length) return { ...previous, times: saved, usedDay, used, lastAt };
  }
  const rangeStart = parseTime(cadence.start), rangeEnd = parseTime(cadence.end);
  for (let i = 0; i < 8; i++) {
    const day = today + i * DAY;
    const named = dayName(day);
    if (previous?.signature === signature && previous.day >= named) continue;
    const remaining = cadence.count - (usedDay === named ? used : 0);
    if (remaining <= 0) continue;
    const candidates: Moment[] = [];
    const offsets = offsetsAround(formatter, day);
    const previousWall = lastAt ? wallTime(formatter, lastAt) : undefined;
    const previousMinute = previousWall && civilDay(previousWall) === day ? previousWall.hour * 60 + previousWall.minute : -Infinity;
    for (let minute = Math.max(rangeStart, previousMinute + cadence.minGap); minute <= rangeEnd; minute++) {
      const instant = instantFor(formatter, day, minute, offsets);
      if (instant !== undefined && instant > lower) candidates.push({ instant, minute });
    }
    if (candidates.length) return { signature, day: named, times: chooseTimes(candidates, remaining, cadence.minGap, random), usedDay, used, lastAt };
  }
  return invalid('随机时段没有可触发的时刻。');
}

export function withinRandomWindow(cadence: Extract<Cadence, { kind: 'random' }>, timezone: string, scheduledAt: number, now: number): boolean {
  const formatter = zone(timezone);
  const actual = wallTime(formatter, now);
  const due = wallTime(formatter, scheduledAt);
  const minute = actual.hour * 60 + actual.minute;
  return civilDay(actual) === civilDay(due) && minute >= parseTime(cadence.start) && minute <= parseTime(cadence.end);
}

export function nextIntervalFire(minutes: number, from: number, previous?: number): number {
  const interval = minutes * MINUTE;
  if (previous === undefined) return from + interval;
  return previous + (Math.floor((from - previous) / interval) + 1) * interval;
}
