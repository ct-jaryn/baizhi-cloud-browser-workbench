import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { configuration, ConfigurationError } from './mcp-client-config.mjs';
import { MIAOXIANG_BATCH_OPEN_REQUEST_ID, MIAOXIANG_GENERATE_TOOL, MIAOXIANG_MAX_BATCH_SONGS, MIAOXIANG_STATUS_TOOL, MIAOXIANG_STUDIO_URL,
  miaoxiangGenerationId, miaoxiangSongText, normalizeMiaoxiangText } from '../packages/contracts/miaoxiang.ts';

const inputSchema = z.strictObject({
  idempotencyKey: z.string().regex(/^[\x21-\x7e]{1,128}$/).refine(key =>
    !/^(?:internal:|schedule-run:|collection-source:|publishing-run:)/.test(key)),
  songs: z.array(z.strictObject(miaoxiangSongText)).min(1).max(MIAOXIANG_MAX_BATCH_SONGS),
});
const terminal = new Set(['done', 'failed', 'unknown', 'cancelled']);
const itemStatuses = new Set(['waiting', 'queued', 'running', 'awaiting_assets', 'completed', 'failed', 'unknown']);
const browserEnded = new Set(['stopping', 'release_pending', 'released', 'failed']);
const lostBrowser = new Set(['cloud_browser_ended', 'cloud_browser_not_ready', 'browser_not_started',
  'miaoxiang_batch_tab_unbound', 'no_tab', 'task_closed', 'task_closing']);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const positiveTab = value => Number.isSafeInteger(value) && value > 0;
const generationIdValid = id => miaoxiangGenerationId.safeParse(id).success;
const assetIdsValid = ids => Array.isArray(ids) && ids.length === 2 && ids[0] !== ids[1] && ids.every(generationIdValid);
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const notes = {
  done: '已按原清单核对每首妙响歌曲的两版作品。',
  failed: '当前稿件或原会话无法继续，批次已停止。',
  unknown: '当前生成或作品待核对，批次已停止。',
};

function batchItems(value, length) {
  if (!Array.isArray(value) || value.length !== length) return null;
  const items = [];
  for (const [position, item] of value.entries()) {
    if (item?.songIndex !== position + 1 || !itemStatuses.has(item.status)) return null;
    const { songIndex, status, jobId, tabId, generationId, assetIds } = item;
    if (jobId !== undefined && !uuid(jobId) || tabId !== undefined && !positiveTab(tabId) ||
        generationId !== undefined && !generationIdValid(generationId) || assetIds !== undefined && !assetIdsValid(assetIds) ||
        status === 'completed' && (!generationId || !assetIds)) return null;
    items.push({ songIndex, status, ...(jobId ? { jobId } : {}), ...(tabId ? { tabId } : {}),
      ...(generationId ? { generationId } : {}), ...(assetIds ? { assetIds } : {}) });
  }
  return items;
}

export async function runMiaoxiangBatch(call, rawInput, {
  now = Date.now, sleep = delay, timeoutMs = 10 * 60_000, onTask, onTabReady, onWait, signal,
} = {}) {
  const parsed = inputSchema.safeParse(rawInput);
  if (!parsed.success) throw new ConfigurationError('请提供唯一请求编号及 1 至 10 首歌曲的歌词和风格。');
  const { idempotencyKey } = parsed.data;
  const songs = parsed.data.songs.map(song => ({ lyrics: normalizeMiaoxiangText(song.lyrics), style: normalizeMiaoxiangText(song.style) }));
  const manifest = songs.map(song => ({ lyricsSha256: sha256(song.lyrics), styleSha256: sha256(song.style) }));

  signal?.throwIfAborted();
  const begun = await call('task_begin', {
    title: '妙响批量创作', goal: '在原云会话按确认顺序创作并核对妙响歌曲。',
    idempotencyKey, miaoxiangBatch: manifest,
  });
  const taskId = begun?.task?.id;
  if (!begun?.ok || !uuid(taskId)) {
    throw new ConfigurationError(begun?.code === 'idempotency_conflict' ?
      '该请求编号已关联另一份歌曲清单。请核对原输入。' : '未获得原任务编号。请用原请求编号核对登记状态。');
  }

  let task = begun.task, items = [], tabId, loginOffered = false;
  const reported = new Set();
  const work = (name, args) => call(name, { externalTaskId: taskId, ...args }, { signal });
  const releaseOf = () => task.browser?.status === 'released' ? 'released' :
    terminal.has(task.status) && (!task.browser || task.browser.status === 'failed') ? 'not_started' : 'unconfirmed';
  const outcome = status => ({ taskId, status, release: releaseOf(), items });
  const terminalOutcome = () => outcome(task.status === 'done' &&
    (items.length !== songs.length || items.some(item => item.status !== 'completed')) ? 'unknown' : task.status);
  function reportWaiting(receipt) {
    const { jobId, browserWait } = receipt;
    if (browserWait?.reason !== 'site_busy' || !uuid(jobId) || reported.has(jobId)) return;
    reported.add(jobId);
    onWait?.({ taskId, jobId, reason: 'site_busy' });
  }
  async function readBatch(readSignal) {
    const result = await call('miaoxiang_batch_status', { externalTaskId: taskId }, { signal: readSignal });
    const current = result?.ok && result.task?.id === taskId && batchItems(result.items, songs.length);
    if (!current) throw new Error('Unconfirmed original batch');
    task = result.task;
    items = current;
  }
  async function waitJob(receipt, deadline, waitSignal) {
    if (receipt?.pending !== true) return receipt;
    const { jobId } = receipt;
    if (!uuid(jobId)) return null;
    let current = receipt;
    while (current.pending === true) {
      waitSignal?.throwIfAborted();
      reportWaiting(current);
      if (now() >= deadline) return undefined;
      await sleep(Math.min(500, deadline - now()), undefined, { signal: waitSignal });
      waitSignal?.throwIfAborted();
      current = await call('job_status', { externalTaskId: taskId, jobId }, { signal: waitSignal });
      if (current?.jobId !== jobId) return null;
    }
    return current;
  }
  async function finish(status) {
    const closeDeadline = now() + 60_000;
    try {
      await waitJob(await call('task_end', { externalTaskId: taskId, requestId: 'miaoxiang:finish',
        status, summary: notes[status] }), closeDeadline);
    } catch { /* The original task can still confirm release. */ }
    do {
      try {
        const result = await call('task_status', { externalTaskId: taskId });
        if (result?.ok && result.task?.id === taskId) task = result.task;
      } catch { break; }
      if (releaseOf() !== 'unconfirmed' || now() >= closeDeadline) break;
      await sleep(Math.min(1_000, closeDeadline - now()));
    } while (now() < closeDeadline);
    if (now() < closeDeadline) await readBatch().catch(() => {});
    return terminal.has(task.status) ? terminalOutcome() : outcome(status);
  }

  try {
    await onTask?.(taskId);
    await readBatch(signal);
    while (!terminal.has(task.status)) {
      signal?.throwIfAborted();
      const item = items.find(current => current.status !== 'completed');
      if (!item) return finish('done');
      if (item.status === 'failed' || item.status === 'unknown' && !item.generationId) return finish(item.status);
      const boundTabs = new Set(items.flatMap(current => current.tabId ? [current.tabId] : []));
      if (tabId) boundTabs.add(tabId);
      if (boundTabs.size > 1 || browserEnded.has(task.browser?.status)) return finish('unknown');
      tabId = boundTabs.values().next().value;
      if (!tabId) {
        if (item.songIndex !== 1 || item.status !== 'waiting') return finish('unknown');
        const opened = await waitJob(await work('tabs_create', { requestId: MIAOXIANG_BATCH_OPEN_REQUEST_ID, url: MIAOXIANG_STUDIO_URL, reuse: false }),
          now() + timeoutMs, signal);
        if (opened === undefined) return outcome('pending');
        if (!opened?.ok || !positiveTab(opened.data?.tabId)) return finish(opened?.code ? 'failed' : 'unknown');
        tabId = opened.data.tabId;
      }
      const { songIndex } = item;
      const { lyricsSha256 } = manifest[songIndex - 1];
      let { generationId } = item;
      if (item.status !== 'awaiting_assets' && item.status !== 'unknown') {
        const queueDeadline = now() + timeoutMs;
        let receipt;
        if (item.status === 'waiting') {
          if (!loginOffered) {
            await onTabReady?.({ taskId, tabId });
            loginOffered = true;
          }
          signal?.throwIfAborted();
          receipt = await work(MIAOXIANG_GENERATE_TOOL, { requestId: `miaoxiang:generate:${songIndex}`, tabId,
            songIndex, ...songs[songIndex - 1] });
        } else {
          if (!uuid(item.jobId)) return finish('unknown');
          const original = await work('job_status', { jobId: item.jobId });
          if (original?.jobId !== item.jobId) return finish('unknown');
          receipt = original;
        }
        const accepted = await waitJob(receipt, queueDeadline, signal);
        if (accepted === undefined) return outcome('pending');
        if (!accepted?.ok || accepted.data?.lyricsSha256 !== lyricsSha256 || !generationIdValid(accepted.data.generationId)) {
          return finish(['miaoxiang_preflight_failed', 'miaoxiang_batch_tab_unbound'].includes(accepted?.code) ? 'failed' : 'unknown');
        }
        generationId = accepted.data.generationId;
      }
      if (!generationIdValid(generationId)) return finish('unknown');

      const assetsDeadline = now() + timeoutMs;
      let assetIds;
      while (now() < assetsDeadline) {
        signal?.throwIfAborted();
        const observed = await waitJob(await work(MIAOXIANG_STATUS_TOOL, { tabId, generationId, lyricsSha256 }), assetsDeadline, signal);
        if (lostBrowser.has(observed?.code)) break;
        if (observed?.ok && observed.data?.generationId === generationId && observed.data.status === 'completed') {
          if (assetIdsValid(observed.data.assetIds)) assetIds = observed.data.assetIds;
          break;
        }
        if (now() < assetsDeadline) await sleep(Math.min(2_000, assetsDeadline - now()), undefined, { signal });
      }
      signal?.throwIfAborted();
      if (!assetIds) return finish('unknown');
      await readBatch(signal);
      const confirmed = items[songIndex - 1];
      if (confirmed.status !== 'completed' || confirmed.generationId !== generationId ||
          !assetIds.every(id => confirmed.assetIds.includes(id))) return outcome('interrupted');
    }
    return terminalOutcome();
  } catch {
    return terminal.has(task.status) ? terminalOutcome() : outcome('interrupted');
  }
}

async function readInput(filename) {
  const maximum = 512 * 1024;
  let file;
  try {
    file = await open(filename, 'r');
    const info = await file.stat();
    if (!info.isFile() || info.size > maximum) throw new Error();
    const bytes = Buffer.alloc(maximum + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > maximum) throw new Error();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)));
  } catch {
    throw new ConfigurationError('请使用有效的 UTF-8 批量任务 JSON 文件。');
  } finally { await file?.close(); }
}

async function main() {
  const [filename, flag, ...rest] = process.argv.slice(2);
  if (!filename || flag && flag !== '--login' || rest.length || flag && !process.stdin.isTTY) {
    throw new ConfigurationError('用法 node scripts/miaoxiang-batch.mjs <批量任务.json> [--login]，登录模式需要交互终端。');
  }
  const { endpoint, token, timeout } = configuration(process.env);
  const input = await readInput(filename);
  const client = new Client({ name: 'jaryn-miaoxiang-batch', version: '0.1.0' });
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: 'Bearer ' + token }, redirect: 'error' },
    reconnectionOptions: { initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
    fetch: (address, init = {}) => {
      if (new URL(address).href !== endpoint.href) throw new Error('MCP 地址已变化。');
      return fetch(address, { ...init, redirect: 'error', signal: AbortSignal.any([init.signal, AbortSignal.timeout(timeout)].filter(Boolean)) });
    },
  });
  try {
    await client.connect(transport);
    const call = async (name, args, { signal } = {}) =>
      (await client.callTool({ name, arguments: args }, undefined, { timeout, signal })).structuredContent;
    const result = await runMiaoxiangBatch(call, input, {
      signal: abort.signal,
      onTask: id => process.stderr.write('工作台原任务 ' + id + '\n'),
      onWait: () => process.stderr.write('等待原妙响任务释放，随后继续核对当前请求。\n'),
      ...(flag ? { onTabReady: async () => {
        const terminal = createInterface({ input: process.stdin, output: process.stderr });
        try { await terminal.question('在工作台打开原任务的浏览器并完成登录，交还后按 Enter。\n', { signal: abort.signal }); }
        finally { terminal.close(); }
      } } : {}),
    });
    process.stdout.write(JSON.stringify(result) + '\n');
    if (result.status !== 'done' || result.release !== 'released') process.exitCode = 2;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await client.close().catch(() => {});
  }
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    process.stderr.write((error instanceof ConfigurationError ? error.message : '未收到原任务回执。请用原请求编号核对。') + '\n');
    process.exitCode = 1;
  }
}
