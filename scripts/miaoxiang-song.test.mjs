import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { runMiaoxiangSong } from './miaoxiang-song.mjs';

const taskId = '3bfa88c1-57c2-4339-95fc-44e2bb54e56f';
const tabId = 7;
const generateJobId = 'b8f91c85-82dc-44a4-a4aa-a6e08aec40d4';
const closeJobId = '81bfeb37-8308-45c4-a8ac-f7f9de577922';
const generationId = 'mx-generation-fixture-001';
const assetIds = ['mx-asset-fixture-a', 'mx-asset-fixture-b'];
const lyrics = '[verse]\n月光落在旧站台\n风把远行的信吹开\n[chorus]\n等一束星火照亮归来';
const style = '温暖的独立流行，钢琴与轻柔弦乐，女声，慢速';
const idempotencyKey = 'miaoxiang-single-song-fixture';
const lyricsSha256 = createHash('sha256').update(lyrics, 'utf8').digest('hex');

function task(status, browserStatus) {
  return { id: taskId, status, browser: { status: browserStatus } };
}

function stubCall(routes) {
  const calls = [];
  return {
    calls,
    async call(name, params, options) {
      calls.push({ name, params });
      const route = routes[name];
      assert.ok(route, `unexpected MCP call ${name}`);
      return route(params, calls, options);
    },
  };
}

function named(calls, name) {
  return calls.filter(entry => entry.name === name);
}

function assertDistinctWriteKeys(calls) {
  const writes = calls.filter(entry => ['tabs_create', 'miaoxiang_generate', 'task_end'].includes(entry.name));
  const keys = writes.map(entry => entry.params.requestId);
  assert.ok(keys.every(key => typeof key === 'string' && key.length > 0 && key.length <= 128));
  assert.equal(new Set(keys).size, keys.length);
}

test('one song keeps exact lyrics and style, verifies completion on the same task, then confirms release', async () => {
  let now = 1_000;
  let statusReads = 0;
  const fixture = stubCall({
    task_begin: async params => {
      assert.equal(params.idempotencyKey, idempotencyKey);
      assert.equal(typeof params.title, 'string');
      assert.ok(params.title.length > 0);
      assert.equal(typeof params.goal, 'string');
      assert.ok(params.goal.length > 0);
      return { ok: true, event: 'external.task', created: true, task: task('queued', 'starting') };
    },
    tabs_create: async params => {
      assert.equal(params.externalTaskId, taskId);
      assert.equal(params.url, 'https://music.douyin.com/studio/create');
      return { ok: true, event: 'agent.tool', data: { tabId, url: params.url } };
    },
    miaoxiang_generate: async params => {
      assert.equal(params.externalTaskId, taskId);
      assert.equal(params.tabId, tabId);
      assert.equal(params.lyrics, lyrics);
      assert.equal(params.style, style);
      return { ok: true, event: 'agent.tool', data: { generationId, lyricsSha256 } };
    },
    miaoxiang_song_status: async params => {
      assert.deepEqual(params, { externalTaskId: taskId, tabId, generationId, lyricsSha256 });
      statusReads++;
      return { ok: true, event: 'agent.tool', data: { status: statusReads === 1 ? 'pending' : 'completed', generationId,
        ...(statusReads === 1 ? {} : { assetIds }) } };
    },
    task_end: async params => {
      assert.equal(params.externalTaskId, taskId);
      assert.equal(params.status, 'done');
      return { ok: true, event: 'external.task', pending: true, jobId: closeJobId, status: 'queued' };
    },
    job_status: async params => {
      assert.deepEqual(params, { externalTaskId: taskId, jobId: closeJobId });
      return { ok: true, event: 'external.job', jobId: closeJobId, cleanup: { status: 'released' } };
    },
    task_status: async params => {
      assert.deepEqual(params, { externalTaskId: taskId });
      return { ok: true, event: 'external.task', task: task('done', 'released') };
    },
  });
  const seenTasks = [];
  const result = await runMiaoxiangSong(fixture.call, { lyrics, style, idempotencyKey }, {
    timeoutMs: 5_000,
    now: () => now,
    sleep: async ms => { now += ms; },
    onTask: id => seenTasks.push(id),
  });

  assert.deepEqual(result, { taskId, status: 'done', release: 'released', assetIds });
  assert.deepEqual(seenTasks, [taskId]);
  assert.equal(named(fixture.calls, 'miaoxiang_generate').length, 1);
  assert.equal(named(fixture.calls, 'miaoxiang_song_status').length, 2);
  assert.equal(named(fixture.calls, 'task_end').length, 1);
  assert.equal(named(fixture.calls, 'job_status').length, 1);
  assertDistinctWriteKeys(fixture.calls);
  assert.ok(fixture.calls.findIndex(entry => entry.name === 'miaoxiang_song_status') <
    fixture.calls.findIndex(entry => entry.name === 'task_end'));
  assert.ok(fixture.calls.findIndex(entry => entry.name === 'job_status') <
    fixture.calls.findIndex(entry => entry.name === 'task_status'));
});

test('site waiting reports the original job once, keeps a full observation window, and makes replay read-only', async () => {
  let generationJobReads = 0;
  let statusReads = 0;
  let beginCount = 0;
  const wait = { reason: 'site_busy', retryAt: '2026-11-19T03:00:00.000Z' };
  const waiting = [];
  const fixture = stubCall({
    task_begin: async () => {
      beginCount++;
      return beginCount === 1
        ? { ok: true, event: 'external.task', created: true, task: task('queued', 'starting') }
        : { ok: true, event: 'external.task', created: false, task: task('done', 'released') };
    },
    tabs_create: async () => ({ ok: true, data: { tabId } }),
    miaoxiang_generate: async params => {
      assert.equal(params.externalTaskId, taskId);
      assert.equal(params.lyrics, lyrics);
      assert.equal(params.style, style);
      return { ok: true, event: 'agent.tool', pending: true, jobId: generateJobId, status: 'queued', browserWait: wait };
    },
    job_status: async params => {
      assert.deepEqual(params, { externalTaskId: taskId, jobId: generateJobId });
      generationJobReads++;
      return generationJobReads === 1
        ? { ok: true, event: 'external.job', pending: true, jobId: generateJobId, status: 'queued', browserWait: wait }
        : { ok: true, event: 'external.job', jobId: generateJobId, data: { generationId, lyricsSha256 } };
    },
    miaoxiang_song_status: async params => {
      assert.deepEqual(params, { externalTaskId: taskId, tabId, generationId, lyricsSha256 });
      statusReads++;
      return { ok: true, data: { status: statusReads === 1 ? 'pending' : 'completed', generationId,
        ...(statusReads === 1 ? {} : { assetIds }) } };
    },
    task_end: async () => ({ ok: true, cleanup: { status: 'released' } }),
    task_status: async () => ({ ok: true, task: task('done', 'released') }),
  });
  let now = 1_000;
  const options = { timeoutMs: 2_500, sleep: async ms => { now += ms; }, now: () => now, onWait: event => waiting.push(event) };

  const first = await runMiaoxiangSong(fixture.call, { lyrics, style, idempotencyKey }, options);
  assert.deepEqual(first, { taskId, status: 'done', release: 'released', assetIds });
  assert.equal(generationJobReads, 2);
  assert.equal(statusReads, 2);
  assert.deepEqual(waiting, [{ taskId, jobId: generateJobId, ...wait }]);
  const writesBeforeReplay = fixture.calls.filter(entry => ['tabs_create', 'miaoxiang_generate', 'task_end'].includes(entry.name)).length;

  const replay = await runMiaoxiangSong(fixture.call, { lyrics, style, idempotencyKey }, options);
  assert.deepEqual(replay, { taskId, status: 'done', release: 'released' });
  assert.equal(named(fixture.calls, 'miaoxiang_generate').length, 1);
  assert.equal(fixture.calls.filter(entry => ['tabs_create', 'miaoxiang_generate', 'task_end'].includes(entry.name)).length,
    writesBeforeReplay);
  const replayCalls = fixture.calls.slice(fixture.calls.findIndex(entry => entry.name === 'task_status') + 1);
  assert.ok(replayCalls.every(entry => entry.name === 'task_begin' || entry.name === 'task_status'));
});

test('interrupting the queued generation stops the original wait and still polls the close job', async () => {
  const stop = new AbortController();
  let now = 0;
  const fixture = stubCall({
    task_begin: async () => ({ ok: true, created: true, task: task('queued', 'starting') }),
    tabs_create: async () => ({ ok: true, data: { tabId } }),
    miaoxiang_generate: async () => ({ ok: true, pending: true, jobId: generateJobId, status: 'queued', browserWait: { reason: 'site_busy' } }),
    job_status: async (params, _calls, options) => {
      if (params.jobId === generateJobId) {
        assert.equal(options.signal, stop.signal);
        stop.abort();
        options.signal.throwIfAborted();
      }
      assert.deepEqual(params, { externalTaskId: taskId, jobId: closeJobId });
      assert.equal(options.signal, undefined);
      return { ok: true, jobId: closeJobId, cleanup: { status: 'released' } };
    },
    task_end: async params => {
      assert.equal(params.externalTaskId, taskId);
      assert.equal(params.status, 'unknown');
      return { ok: true, pending: true, jobId: closeJobId, status: 'queued' };
    },
    task_status: async () => ({ ok: true, task: task('unknown', 'released') }),
  });
  const result = await runMiaoxiangSong(fixture.call, { lyrics, style, idempotencyKey }, {
    signal: stop.signal, timeoutMs: 2_500, now: () => now, sleep: async ms => { now += ms; },
  });
  assert.deepEqual(result, { taskId, status: 'unknown', release: 'released' });
  assert.equal(named(fixture.calls, 'miaoxiang_generate').length, 1);
  assert.deepEqual(named(fixture.calls, 'job_status').map(entry => entry.params.jobId), [generateJobId, closeJobId]);
  assert.equal(named(fixture.calls, 'task_end').length, 1);
});

test('generation timeout exits as unknown, never resubmits, and still requests task cleanup', async () => {
  let now = 0;
  const fixture = stubCall({
    task_begin: async () => ({ ok: true, created: true, task: task('queued', 'starting') }),
    tabs_create: async () => ({ ok: true, data: { tabId } }),
    miaoxiang_generate: async () => ({ ok: true, data: { generationId, lyricsSha256 } }),
    miaoxiang_song_status: async () => ({ ok: true, data: { status: 'pending', generationId } }),
    task_end: async params => {
      assert.equal(params.status, 'unknown');
      return { ok: true, cleanup: { status: 'released' } };
    },
    task_status: async () => ({ ok: true, task: task('unknown', 'released') }),
  });
  const result = await runMiaoxiangSong(fixture.call, { lyrics, style, idempotencyKey }, {
    timeoutMs: 900, now: () => now, sleep: async ms => { now += ms; },
  });

  assert.deepEqual(result, { taskId, status: 'unknown', release: 'released' });
  assert.equal(named(fixture.calls, 'miaoxiang_generate').length, 1);
  assert.ok(named(fixture.calls, 'miaoxiang_song_status').length >= 1);
  assert.equal(named(fixture.calls, 'task_end').length, 1);
});

test('mismatched generation evidence is unknown and an explicit generate failure is failed', async t => {
  await t.test('does not accept a different generation ID as confirmation', async () => {
    const fixture = stubCall({
      task_begin: async () => ({ ok: true, created: true, task: task('queued', 'starting') }),
      tabs_create: async () => ({ ok: true, data: { tabId } }),
      miaoxiang_generate: async () => ({ ok: true, data: { generationId, lyricsSha256 } }),
      miaoxiang_song_status: async () => ({ ok: true, data: { status: 'completed', generationId: 'other-generation', assetIds } }),
      task_end: async params => {
        assert.equal(params.status, 'unknown');
        return { ok: true, cleanup: { status: 'released' } };
      },
      task_status: async () => ({ ok: true, task: task('unknown', 'released') }),
    });
    const result = await runMiaoxiangSong(fixture.call, { lyrics, style, idempotencyKey }, { timeoutMs: 1_000, sleep: async () => {} });
    assert.deepEqual(result, { taskId, status: 'unknown', release: 'released' });
    assert.equal(named(fixture.calls, 'miaoxiang_generate').length, 1);
    assert.equal(named(fixture.calls, 'task_end').length, 1);
  });

  await t.test('does not accept a generation receipt whose lyric digest differs from the input', async () => {
    const fixture = stubCall({
      task_begin: async () => ({ ok: true, created: true, task: task('queued', 'starting') }),
      tabs_create: async () => ({ ok: true, data: { tabId } }),
      miaoxiang_generate: async () => ({ ok: true, data: { generationId, lyricsSha256: '0'.repeat(64) } }),
      task_end: async params => {
        assert.equal(params.status, 'unknown');
        return { ok: true, cleanup: { status: 'released' } };
      },
      task_status: async () => ({ ok: true, task: task('unknown', 'released') }),
    });
    const result = await runMiaoxiangSong(fixture.call, { lyrics, style, idempotencyKey }, { timeoutMs: 1_000, sleep: async () => {} });
    assert.deepEqual(result, { taskId, status: 'unknown', release: 'released' });
    assert.equal(named(fixture.calls, 'miaoxiang_song_status').length, 0);
    assert.equal(named(fixture.calls, 'miaoxiang_generate').length, 1);
    assert.equal(named(fixture.calls, 'task_end').length, 1);
  });

  await t.test('closes as failed when the generate command returns a definitive failure', async () => {
    const fixture = stubCall({
      task_begin: async () => ({ ok: true, created: true, task: task('queued', 'starting') }),
      tabs_create: async () => ({ ok: true, data: { tabId } }),
      miaoxiang_generate: async () => ({ ok: false, code: 'miaoxiang_preflight_failed' }),
      task_end: async params => {
        assert.equal(params.status, 'failed');
        return { ok: true, cleanup: { status: 'not_started' } };
      },
      task_status: async () => ({ ok: true, task: task('failed', 'failed') }),
    });
    const result = await runMiaoxiangSong(fixture.call, { lyrics, style, idempotencyKey }, { timeoutMs: 1_000, sleep: async () => {} });
    assert.deepEqual(result, { taskId, status: 'failed', release: 'not_started' });
    assert.equal(named(fixture.calls, 'miaoxiang_song_status').length, 0);
    assert.equal(named(fixture.calls, 'task_end').length, 1);
  });
});

test('a pending close remains unconfirmed until the same close receipt and task status prove release', async () => {
  let now = 0;
  let closeReads = 0;
  const fixture = stubCall({
    task_begin: async () => ({ ok: true, created: true, task: task('queued', 'starting') }),
    tabs_create: async () => ({ ok: true, data: { tabId } }),
    miaoxiang_generate: async () => ({ ok: true, data: { generationId, lyricsSha256 } }),
    miaoxiang_song_status: async () => ({ ok: true, data: { status: 'completed', generationId, assetIds } }),
    task_end: async () => ({ ok: true, pending: true, jobId: closeJobId, status: 'queued' }),
    job_status: async params => {
      assert.deepEqual(params, { externalTaskId: taskId, jobId: closeJobId });
      closeReads++;
      return { ok: true, pending: true, jobId: closeJobId, status: 'queued' };
    },
    task_status: async () => ({ ok: true, task: task('cancelled', 'release_pending') }),
  });
  const result = await runMiaoxiangSong(fixture.call, { lyrics, style, idempotencyKey }, {
    timeoutMs: 700, now: () => now, sleep: async ms => { now += ms; },
  });

  assert.deepEqual(result, { taskId, status: 'done', release: 'unconfirmed', assetIds });
  assert.ok(closeReads >= 1);
  assert.equal(named(fixture.calls, 'task_end').length, 1);
  assert.equal(named(fixture.calls, 'miaoxiang_generate').length, 1);
  assert.ok(named(fixture.calls, 'task_status').length >= 1);
});
