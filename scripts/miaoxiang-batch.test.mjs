import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { runMiaoxiangBatch } from './miaoxiang-batch.mjs';

const taskId = '3bfa88c1-57c2-4339-95fc-44e2bb54e56f';
const jobIds = ['b8f91c85-82dc-44a4-a4aa-a6e08aec40d4', '7823c036-284e-4c2b-8457-6d797445600a'];
const tabId = 8;
const input = { idempotencyKey: 'batch-fixture', songs: [
  { lyrics: '第一首\r\n下一行', style: '钢琴' },
  { lyrics: '第二首', style: '轻弦乐\r\n慢速' },
] };
const normalized = input.songs.map(({ lyrics, style }) => ({ lyrics: lyrics.replaceAll('\r\n', '\n'), style: style.replaceAll('\r\n', '\n') }));
const digest = text => createHash('sha256').update(text, 'utf8').digest('hex');
const manifest = normalized.map(song => ({ lyricsSha256: digest(song.lyrics), styleSha256: digest(song.style) }));

function fixture({ interrupt = false, unknown = false, cancelled = false } = {}) {
  const items = input.songs.map((_, position) => ({ songIndex: position + 1, status: 'waiting' }));
  const calls = [], observations = [0, 0];
  const task = { id: taskId, status: 'queued' };
  let registrations = 0, clock = 0;
  const readTask = () => structuredClone(task);
  function accept(item) {
    const { songIndex, jobId } = item;
    if (unknown) {
      item.status = 'unknown';
      return { ok: false, jobId, code: 'miaoxiang_generation_unknown' };
    }
    item.status = 'awaiting_assets';
    item.generationId = 'generation-' + songIndex;
    return { ok: true, jobId, data: { generationId: item.generationId, lyricsSha256: manifest[songIndex - 1].lyricsSha256 } };
  }
  return {
    calls, items,
    options: { timeoutMs: 10_000, now: () => clock, sleep: async ms => { clock += ms; } },
    async call(name, args) {
      calls.push({ name, args });
      if (name !== 'task_begin') assert.equal(args.externalTaskId, taskId);
      switch (name) {
        case 'task_begin':
          assert.equal(args.idempotencyKey, input.idempotencyKey);
          assert.deepEqual(args.miaoxiangBatch, manifest);
          assert.equal(Object.hasOwn(args, 'songs'), false);
          return { ok: true, created: registrations++ === 0, task: readTask() };
        case 'miaoxiang_batch_status':
          return { ok: true, task: readTask(), items: structuredClone(items) };
        case 'tabs_create':
          assert.deepEqual(args, { externalTaskId: taskId, requestId: 'miaoxiang:open-tab',
            url: 'https://music.douyin.com/studio/create', reuse: false });
          task.status = 'running';
          task.browser = { status: 'ready' };
          return { ok: true, data: { tabId } };
        case 'miaoxiang_generate': {
          const index = args.songIndex - 1;
          assert.deepEqual(args, { externalTaskId: taskId, requestId: 'miaoxiang:generate:' + args.songIndex,
            songIndex: args.songIndex, tabId, ...normalized[index] });
          assert.equal(items[index].status, 'waiting');
          assert.ok(items.slice(0, index).every(item => item.status === 'completed'));
          const item = Object.assign(items[index], { status: 'queued', jobId: jobIds[index], tabId });
          if (index === 0 && interrupt) throw new Error('connection interrupted after original enqueue');
          return index === 0 ? { ok: true, pending: true, jobId: item.jobId } : accept(item);
        }
        case 'job_status': {
          const item = items.find(item => item.jobId === args.jobId);
          assert.ok(item);
          return accept(item);
        }
        case 'miaoxiang_song_status': {
          assert.equal(args.tabId, tabId);
          const item = items.find(item => item.generationId === args.generationId);
          assert.ok(item);
          assert.equal(args.lyricsSha256, manifest[item.songIndex - 1].lyricsSha256);
          if (observations[item.songIndex - 1]++ === 0) {
            return { ok: true, data: { status: 'pending', generationId: item.generationId } };
          }
          const assetIds = ['song-a-' + item.songIndex, 'song-b-' + item.songIndex];
          Object.assign(item, { status: 'completed', assetIds });
          return { ok: true, data: { status: 'completed', generationId: item.generationId, assetIds } };
        }
        case 'task_end':
          assert.equal(args.requestId, 'miaoxiang:finish');
          task.status = cancelled ? 'cancelled' : args.status;
          task.browser = { status: 'released' };
          return { ok: true, cleanup: { status: 'released' } };
        case 'task_status':
          return { ok: true, task: readTask() };
        default:
          assert.fail('Unexpected tool ' + name);
      }
    },
  };
}
const named = (server, name) => server.calls.filter(call => call.name === name);

test('two ordered songs reuse one opened tab and finish only after both pairs of assets are verified', async () => {
  const server = fixture();
  const outcome = await runMiaoxiangBatch(server.call, input, server.options);
  assert.deepEqual(outcome, { taskId, status: 'done', release: 'released', items: server.items });
  assert.equal(named(server, 'tabs_create').length, 1);
  assert.deepEqual(named(server, 'miaoxiang_generate').map(call => call.args.songIndex), [1, 2]);
  assert.deepEqual(named(server, 'miaoxiang_song_status').map(call => call.args.generationId),
    ['generation-1', 'generation-1', 'generation-2', 'generation-2']);
  assert.equal(named(server, 'task_end').length, 1);
  assert.equal(named(server, 'task_status').length, 1);
});

test('after a lost enqueue reply the same manifest resumes the original job, and a terminal replay is read-only', async () => {
  const server = fixture({ interrupt: true });
  const interrupted = await runMiaoxiangBatch(server.call, input, server.options);
  assert.equal(interrupted.taskId, taskId);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.release, 'unconfirmed');
  assert.equal(named(server, 'task_end').length, 0);
  const continued = await runMiaoxiangBatch(server.call, input, server.options);
  assert.deepEqual(continued, { taskId, status: 'done', release: 'released', items: server.items });
  assert.equal(named(server, 'tabs_create').length, 1);
  assert.deepEqual(named(server, 'job_status').map(call => call.args.jobId), [jobIds[0]]);
  assert.deepEqual(named(server, 'miaoxiang_generate').map(call => call.args.songIndex), [1, 2]);
  const length = server.calls.length;
  assert.deepEqual(await runMiaoxiangBatch(server.call, input, server.options), continued);
  assert.deepEqual(server.calls.slice(length).map(call => call.name), ['task_begin', 'miaoxiang_batch_status']);
});

test('a definite unconfirmed generation stops the next song and checks release on the original task', async () => {
  const server = fixture({ unknown: true });
  const outcome = await runMiaoxiangBatch(server.call, input, server.options);
  assert.deepEqual(outcome, { taskId, status: 'unknown', release: 'released', items: server.items });
  assert.deepEqual(outcome.items.map(item => item.status), ['unknown', 'waiting']);
  assert.deepEqual(named(server, 'miaoxiang_generate').map(call => call.args.songIndex), [1]);
  assert.equal(named(server, 'miaoxiang_song_status').length, 0);
  assert.equal(named(server, 'task_end').length, 1);
  assert.equal(named(server, 'task_end')[0].args.status, 'unknown');
  assert.equal(named(server, 'task_status').length, 1);
});

test('a recorded unknown observation resumes by reading the same confirmed group', async () => {
  const server = fixture();
  Object.assign(server.items[0], { status: 'unknown', jobId: jobIds[0], tabId, generationId: 'generation-1' });
  const outcome = await runMiaoxiangBatch(server.call, input, server.options);
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.release, 'released');
  assert.equal(named(server, 'tabs_create').length, 0);
  assert.deepEqual(named(server, 'miaoxiang_generate').map(call => call.args.songIndex), [2]);
});

test('a concurrent cancellation stays cancelled even when all song evidence is complete', async () => {
  const server = fixture({ cancelled: true });
  const outcome = await runMiaoxiangBatch(server.call, input, server.options);
  assert.equal(outcome.status, 'cancelled');
  assert.equal(outcome.release, 'released');
  assert.ok(outcome.items.every(item => item.status === 'completed'));
});
