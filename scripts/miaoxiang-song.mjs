import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { configuration, ConfigurationError } from './mcp-client-config.mjs';
import { MIAOXIANG_GENERATE_TOOL, MIAOXIANG_STATUS_TOOL, MIAOXIANG_STUDIO_URL,
  miaoxiangGenerationId, miaoxiangSongText } from '../packages/contracts/miaoxiang.ts';

const inputSchema = z.strictObject({ ...miaoxiangSongText,
  idempotencyKey: z.string().regex(/^[\x21-\x7e]{1,128}$/).refine(key => !/^(?:internal:|schedule-run:|collection-source:|publishing-run:)/.test(key)),
});
const terminal = new Set(['done', 'failed', 'unknown', 'cancelled']);
const uuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const digest = (text) => createHash('sha256').update(text).digest('hex');
const assetIdsValid = (values) => Array.isArray(values) && values.length === 2 && values[0] !== values[1] &&
  values.every(id => miaoxiangGenerationId.safeParse(id).success);
const notes = {
  done: '原生成组的两首歌曲已核对完成。',
  failed: '原创作页或输入读回未通过，生成未确认。',
  unknown: '原生成请求或作品读回待核对。',
  cancelled: '已请求取消本次工作流。',
};

export async function runMiaoxiangSong(call, rawInput, {
  sleep = delay, now = Date.now, timeoutMs = 10 * 60_000, onTask, onTabReady, onWait, signal,
} = {}) {
  const input = inputSchema.safeParse(rawInput);
  if (!input.success) throw new ConfigurationError('请提供有效的歌词、风格和唯一请求编号。');
  const { idempotencyKey } = input.data;
  const lyrics = input.data.lyrics.replace(/\r\n?/g, '\n'), style = input.data.style.replace(/\r\n?/g, '\n');
  const lyricsSha256 = digest(lyrics);
  const inputBinding = digest(JSON.stringify([lyrics, style]));
  signal?.throwIfAborted();
  const begun = await call('task_begin', { title: '妙响单曲创作', goal: '在原云会话完成妙响单曲生成和新资产核对（输入摘要 ' + inputBinding + '）',
    idempotencyKey });
  const taskId = begun?.task?.id;
  if (!begun?.ok || !uuid(taskId)) throw new ConfigurationError('未获得原任务编号。请先用原请求编号核对登记状态。');
  const statusOf = async () => {
    const response = await call('task_status', { externalTaskId: taskId });
    return response?.ok && response.task?.id === taskId ? response.task : undefined;
  };
  const releaseOf = (task) => task?.id === taskId && task.browser?.status === 'released' ? 'released'
    : task?.id === taskId && terminal.has(task.status) && (!task.browser || task.browser.status === 'failed') ? 'not_started' : 'unconfirmed';
  function reportSiteWait(wait, jobId) {
    if (wait?.reason !== 'site_busy' || !onWait) return;
    const retryTime = typeof wait.retryAt === 'string' ? Date.parse(wait.retryAt) : NaN;
    onWait({ taskId, reason: 'site_busy', ...(jobId ? { jobId } : {}),
      ...(Number.isFinite(retryTime) ? { retryAt: new Date(retryTime).toISOString() } : {}) });
  }
  if (begun.created !== true) {
    const task = await statusOf().catch(() => undefined) ?? begun.task;
    if (!terminal.has(task.status)) reportSiteWait(task.browserWait);
    return { taskId, status: terminal.has(task.status) ? task.status : 'unknown', release: releaseOf(task) };
  }

  async function waitJob(receipt, until, waitSignal) {
    if (receipt?.pending !== true) return receipt;
    const jobId = receipt.jobId;
    if (!uuid(jobId)) return undefined;
    let waiting = receipt;
    let reported = false;
    while (now() < until) {
      waitSignal?.throwIfAborted();
      if (!reported && waiting.browserWait?.reason === 'site_busy') {
        reportSiteWait(waiting.browserWait, jobId);
        reported = true;
      }
      await sleep(Math.min(500, until - now()), undefined, { signal: waitSignal });
      waitSignal?.throwIfAborted();
      const next = await call('job_status', { externalTaskId: taskId, jobId }, { signal: waitSignal });
      if (next?.jobId !== jobId) return undefined;
      if (next.pending !== true) return next;
      waiting = next;
    }
  }

  const workCall = (name, args) => call(name, args, { signal });
  let status = 'failed', release = 'unconfirmed', assetIds, enteredGeneration = false;
  try {
    await onTask?.(taskId);
    signal?.throwIfAborted();
    const opened = await waitJob(await workCall('tabs_create', { externalTaskId: taskId, requestId: 'miaoxiang:open-tab',
      url: MIAOXIANG_STUDIO_URL, reuse: false }), now() + timeoutMs, signal);
    const tabId = opened?.data?.tabId;
    if (opened?.ok && Number.isSafeInteger(tabId) && tabId > 0) {
      await onTabReady?.({ taskId, tabId });
      signal?.throwIfAborted();
      enteredGeneration = true;
      const queueDeadline = now() + timeoutMs;
      const requested = await waitJob(await workCall(MIAOXIANG_GENERATE_TOOL, { externalTaskId: taskId, requestId: 'miaoxiang:generate-single',
        tabId, lyrics, style }), queueDeadline, signal);
      if (requested?.ok && requested.data?.lyricsSha256 === lyricsSha256 &&
          miaoxiangGenerationId.safeParse(requested.data?.generationId).success) {
        const { generationId } = requested.data;
        const generationDeadline = now() + timeoutMs;
        status = 'unknown';
        while (now() < generationDeadline) {
          signal?.throwIfAborted();
          const observed = await waitJob(await workCall(MIAOXIANG_STATUS_TOOL, { externalTaskId: taskId, tabId, generationId, lyricsSha256 }),
            generationDeadline, signal);
          if (observed?.ok && observed.data?.generationId === generationId && observed.data.status === 'completed' &&
              assetIdsValid(observed.data.assetIds)) {
            assetIds = observed.data.assetIds;
            status = 'done';
            break;
          }
          await sleep(Math.max(0, Math.min(2_000, generationDeadline - now())), undefined, { signal });
        }
      } else if (requested?.code !== 'miaoxiang_preflight_failed') status = 'unknown';
    }
  } catch {
    status = signal?.aborted ? (enteredGeneration ? 'unknown' : 'cancelled') : (enteredGeneration ? 'unknown' : 'failed');
  } finally {
    const closeDeadline = now() + 60_000;
    try {
      await waitJob(await call('task_end', { externalTaskId: taskId, status, summary: notes[status], requestId: 'miaoxiang:finish' }), closeDeadline);
    } catch { /* The original status read can still confirm release. */ }
    try {
      do {
        const task = await statusOf();
        if (!assetIds && terminal.has(task?.status)) status = task.status;
        release = releaseOf(task);
        if (release !== 'unconfirmed') break;
        if (now() < closeDeadline) await sleep(Math.min(1_000, closeDeadline - now()));
      } while (now() < closeDeadline);
    } catch { /* Preserve the separate, unconfirmed cleanup result. */ }
  }
  return { taskId, status, release, ...(assetIds ? { assetIds } : {}) };
}

async function readInput(filename) {
  let file;
  try {
    file = await open(filename, 'r');
    const info = await file.stat();
    if (!info.isFile() || info.size > 32_768) throw new Error();
    const bytes = Buffer.alloc(32_769);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead >= bytes.length) throw new Error();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)));
  } catch {
    throw new ConfigurationError('请使用有效的 UTF-8 单曲任务 JSON 文件。');
  } finally { await file?.close(); }
}

async function main() {
  const [filename, flag, ...rest] = process.argv.slice(2);
  if (!filename || (flag && flag !== '--login') || rest.length || flag && !process.stdin.isTTY) {
    throw new ConfigurationError('用法 node scripts/miaoxiang-song.mjs <单曲任务.json> [--login]，登录模式需要交互终端。');
  }
  const { endpoint, token, timeout } = configuration(process.env);
  const input = await readInput(filename);
  const client = new Client({ name: 'jaryn-miaoxiang-song', version: '0.1.0' });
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
    const call = async (name, args, { signal } = {}) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout, signal });
      return result.structuredContent;
    };
    const outcome = await runMiaoxiangSong(call, input, {
      signal: abort.signal,
      onTask: taskId => process.stderr.write('工作台原任务 ' + taskId + '\n'),
      onWait: () => process.stderr.write('等待原妙响任务释放，随后继续核对当前请求。\n'),
      ...(flag ? { onTabReady: async () => {
        const terminal = createInterface({ input: process.stdin, output: process.stderr });
        try { await terminal.question('在工作台打开原任务的浏览器并完成登录，交还后按 Enter。\n', { signal: abort.signal }); }
        finally { terminal.close(); }
      } } : {}),
    });
    process.stdout.write(JSON.stringify(outcome) + '\n');
    if (outcome.status !== 'done' || outcome.release !== 'released') process.exitCode = 2;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await client.close().catch(() => {});
  }
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    process.stderr.write((error instanceof ConfigurationError ? error.message : '未收到原任务回执。请先查询原任务状态。') + '\n');
    process.exitCode = 1;
  }
}
