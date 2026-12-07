import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { CapyBrowser } from '../packages/browser/capybrowser.ts';
import { BROWSER_DEPLOYMENT_LIMIT } from '../packages/contracts/browser-capacity.ts';
import { isCliEntryPoint } from '../packages/contracts/runtime.ts';
import { createBrowserCohortObserver } from './browser-cohort-evidence.ts';
import { openExternalBrowserClient, runExternalBrowserSmoke } from './external-browser-smoke.mjs';
import { ConfigurationError } from './mcp-client-config.mjs';

const targetWindowMs = 300_000;
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const isDuration = (value, min) => Number.isSafeInteger(value) && value >= min && value <= 7_000_000;

function bindSnapshot(snapshot, expected, complete = true) {
  const time = Date.parse(snapshot?.observedAt);
  if (!Number.isFinite(time) || !Array.isArray(snapshot?.sessions) || snapshot.sessions.length > expected.length ||
      (complete && snapshot.sessions.length !== expected.length)) {
    throw new Error('Incomplete cohort snapshot');
  }
  const sessions = new Map();
  const fingerprints = new Set();
  const expectedRuns = new Map(expected.map(({ runId, taskId }) => [taskId, runId]));
  for (const { taskId, runId, fingerprint, state, continuity } of snapshot.sessions) {
    const unknown = state === 'other' && fingerprint === undefined && continuity === undefined;
    const validFingerprint = /^[a-f0-9]{64}$/.test(fingerprint) && /^[a-f0-9]{64}$/.test(continuity) && !fingerprints.has(fingerprint);
    if (!expectedRuns.has(taskId) || expectedRuns.get(taskId) !== runId || sessions.has(taskId) ||
        !['ready', 'released', 'other'].includes(state) ||
        (!unknown && !validFingerprint)) {
      throw new Error('Unbound or duplicate session observation');
    }
    if (!unknown) fingerprints.add(fingerprint);
    sessions.set(taskId, { fingerprint, state, continuity });
  }
  return { time, sessions };
}

export async function runExternalBrowserCohort(call, observe, {
  count, batchId = randomUUID(), windowMs = targetWindowMs, intervalMs = 10_000,
  launchIntervalMs = 1_000, startupTimeoutMs = 240_000, cleanupTimeoutMs = 60_000, signal, pause = delay, onTask,
} = {}) {
  if (!Number.isInteger(count) || count < 2 || count > BROWSER_DEPLOYMENT_LIMIT || !uuid(batchId) ||
      !isDuration(windowMs, 1) || !isDuration(intervalMs, 1) || !isDuration(launchIntervalMs, 0) ||
      !isDuration(startupTimeoutMs, 1) || !isDuration(cleanupTimeoutMs, 1) ||
      (count - 1) * launchIntervalMs >= startupTimeoutMs) {
    throw new ConfigurationError('并发数须为 2–100，且所有启动间隔须落在准备时限内。');
  }
  const work = new AbortController();
  const gate = Promise.withResolvers();
  const participants = new Map();
  const ownedTasks = new Set();
  const seen = new Map();
  const window = { requiredMs: windowMs, observedMs: 0, samples: 0 };
  let failure;
  let accepted = false;
  const fail = reason => {
    if (failure) return;
    failure = reason;
    work.abort();
  };
  const interrupt = () => fail('interrupted');
  const startupTimer = setTimeout(() => fail('startup_timeout'), startupTimeoutMs);
  if (signal?.aborted) interrupt();
  else signal?.addEventListener('abort', interrupt, { once: true });

  const lanes = Array.from({ length: count }, (_, index) => {
    const runId = randomUUID();
    let taskId;
    let launched = false;
    return (async () => {
      if (index > 0 && launchIntervalMs > 0) await pause(index * launchIntervalMs, undefined, { signal: work.signal });
      work.signal.throwIfAborted();
      launched = true;
      const task = await runExternalBrowserSmoke(call, {
        runId, signal: work.signal, pause, timeoutMs: startupTimeoutMs + windowMs + 2 * intervalMs, cleanupTimeoutMs,
        onTask: id => {
          taskId = id;
          ownedTasks.add(id);
          onTask?.({ batchId, runId, taskId });
        },
        onFailure: () => fail('task_failed'),
        hold: async participant => {
          participants.set(participant.taskId, participant);
          if (!await gate.promise) throw new Error('Cohort verification did not complete');
        },
      });
      if (task.status !== 'passed') fail(accepted ? 'task_cleanup_unconfirmed' : 'task_failed');
      return task;
    })().catch(() => {
      fail('task_failed');
      return { runId, status: 'failed', ...(taskId ? { taskId, attempt: 1 } : {}),
        stage: launched ? 'lane_failed' : 'not_started', release: launched ? 'unconfirmed' : 'not_started' };
    });
  });

  let round = 0;
  let firstTime;
  let firstClock;
  let priorTime;
  let priorClock;
  try {
    while (!work.signal.aborted) {
      if (participants.size === 0) {
        await pause(Math.min(250, intervalMs), undefined, { signal: work.signal });
        continue;
      }
      const current = [...participants.values()];
      try {
        const sequence = ++round;
        await Promise.all(current.map(({ probe }) => probe(sequence)));
      } catch {
        fail('page_probe_failed');
        break;
      }

      let sample;
      try {
        const expected = current.map(({ runId, taskId }) => ({ runId, taskId }));
        sample = bindSnapshot(await observe(expected, work.signal), expected);
        for (const [taskId, session] of sample.sessions) {
          const previous = seen.get(taskId);
          if (session.state !== 'ready' || previous &&
              (previous.fingerprint !== session.fingerprint || previous.continuity !== session.continuity)) {
            throw new Error('Original session no longer ready and continuous');
          }
          seen.set(taskId, session);
        }
      } catch {
        fail('session_observation_failed');
        break;
      }

      if (current.length === count && !work.signal.aborted) {
        const clock = performance.now();
        if (firstTime === undefined) {
          clearTimeout(startupTimer);
          firstTime = sample.time;
          firstClock = clock;
          window.startedAt = new Date(firstTime).toISOString();
        } else {
          const maximumGap = Math.max(30_000, 3 * intervalMs);
          if (sample.time < priorTime || Math.max(sample.time - priorTime, clock - priorClock) > maximumGap) {
            fail('sample_gap');
            break;
          }
        }
        priorTime = sample.time;
        priorClock = clock;
        window.samples++;
        window.endedAt = new Date(sample.time).toISOString();
        window.observedMs = Math.floor(Math.min(sample.time - firstTime, clock - firstClock));
        if (window.samples >= 2 && window.observedMs >= windowMs) {
          accepted = true;
          break;
        }
      }
      await pause(intervalMs, undefined, { signal: work.signal });
    }
  } catch {
    if (!failure) fail('window_interrupted');
  } finally {
    clearTimeout(startupTimer);
    gate.resolve(accepted && !failure);
  }
  const tasks = await Promise.all(lanes);
  signal?.removeEventListener('abort', interrupt);

  const candidates = tasks.filter(task => ownedTasks.has(task.taskId));
  let released = new Map();
  if (candidates.length) {
    try {
      const expected = candidates.map(({ runId, taskId }) => ({ runId, taskId }));
      released = bindSnapshot(await observe(expected, AbortSignal.timeout(cleanupTimeoutMs)), expected, false).sessions;
    } catch {
      fail('release_observation_failed');
    }
  }
  let verifiedReleased = 0;
  for (const task of tasks) {
    const original = seen.get(task.taskId);
    const final = released.get(task.taskId);
    if (original) task.sessionFingerprint = original.fingerprint;
    if (final?.state === 'released' && (!original || final.fingerprint === original.fingerprint)) {
      task.sessionFingerprint = final.fingerprint;
      task.providerRelease = 'released';
      if (task.release === 'released' && task.closeReceipt === 'released') verifiedReleased++;
    }
  }
  if (!accepted || verifiedReleased !== count) fail('release_unconfirmed');
  return { batchId, count, window, tasks, verifiedReleased, status: failure ? 'failed' : 'passed',
    ...(failure ? { failure } : {}),
    target100WindowMet: !failure && count === BROWSER_DEPLOYMENT_LIMIT && window.observedMs >= targetWindowMs };
}

function options(argv) {
  try {
    const { values } = parseArgs({ args: argv, options: {
      count: { type: 'string' }, 'window-seconds': { type: 'string', default: '300' },
      'launch-interval-ms': { type: 'string', default: '1000' }, 'startup-seconds': { type: 'string', default: '240' },
    } });
    if (!/^\d+$/.test(values.count ?? '')) throw new Error();
    const result = {
      count: Number(values.count), windowMs: Number(values['window-seconds']) * 1000,
      launchIntervalMs: Number(values['launch-interval-ms']), startupTimeoutMs: Number(values['startup-seconds']) * 1000,
    };
    if (result.count < 2 || result.count > BROWSER_DEPLOYMENT_LIMIT || !isDuration(result.windowMs, 1_000) ||
        !isDuration(result.launchIntervalMs, 0) || !isDuration(result.startupTimeoutMs, 1_000) ||
        (result.count - 1) * result.launchIntervalMs >= result.startupTimeoutMs) throw new Error();
    return result;
  } catch {
    throw new ConfigurationError('用法 npm run --silent deployment:browser-cohort -- --count 2–100 [--window-seconds 秒] [--launch-interval-ms 毫秒] [--startup-seconds 秒]。');
  }
}

async function main() {
  const settings = options(process.argv.slice(2));
  const databaseUrl = process.env.JARYN_COHORT_DATABASE_URL?.trim();
  const providerKey = process.env.CAPYBROWSER_API_KEY?.trim();
  if (!databaseUrl || !providerKey || !/^[\x21-\x7e]+$/.test(providerKey)) {
    throw new ConfigurationError('请配置本部署的只读 JARYN_COHORT_DATABASE_URL 和 CAPYBROWSER_API_KEY。');
  }
  const batchId = randomUUID();
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000, query_timeout: 8000 });
  const provider = new CapyBrowser({ apiKey: providerKey });
  const observe = createBrowserCohortObserver(pool, provider, batchId);
  const abort = new AbortController();
  const stop = () => abort.abort();
  pool.on('error', stop);
  let client;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stderr.write('并发验收批次 ' + batchId + '\n');
  try {
    client = await openExternalBrowserClient();
    const report = await runExternalBrowserCohort(client.call, observe, { ...settings, batchId, signal: abort.signal,
      onTask: ({ runId, taskId }) => process.stderr.write('验收运行 ' + runId + ' 工作台任务 ' + taskId + '\n') });
    process.stdout.write(JSON.stringify(report) + '\n');
    if (report.status !== 'passed') process.exitCode = 2;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await client?.close();
    await pool.end().catch(() => {});
  }
}

if (isCliEntryPoint(import.meta)) {
  try { await main(); }
  catch (error) {
    process.stderr.write((error instanceof ConfigurationError ? error.message : '未完成并发验收，请用已记录的工作台任务编号继续核对。') + '\n');
    process.exitCode = 1;
  }
}
