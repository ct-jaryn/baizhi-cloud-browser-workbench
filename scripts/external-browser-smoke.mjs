import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { isCliEntryPoint } from '../packages/contracts/runtime.ts';
import { configuration, ConfigurationError } from './mcp-client-config.mjs';

export const SMOKE_PAGE = 'https://www.selenium.dev/selenium/web/inputs.html';
const textField = 'text_input';
const checkboxField = 'checkbox_input';
const pageSelectors = 'input[name="text_input"], input[name="checkbox_input"]';
const terminal = new Set(['done', 'failed', 'cancelled', 'unknown']);
const billingStates = new Set(['preparing', 'reserved', 'settling', 'settled', 'waived', 'review_required']);
const maxJobPollMs = 2_000;
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

function awaitingCreateReceipt(wait) {
  return wait?.reason === 'release_confirmation' && wait.awaitingCreateReceipt === true;
}

function requireObservation(value) {
  if (!value) throw new Error('验收回执或观测结果不符合本次请求。');
}

function selectedFields(receipt, documentId) {
  const { data } = receipt;
  requireObservation(data?.url === SMOKE_PAGE && data.documentId === documentId && data.total === 2 &&
    Array.isArray(data.elements) && data.elements.length === 2);
  const find = name => data.elements.find(element => element?.name === name && element.tag === 'input' &&
    element.visible === true && typeof element.ref === 'string' && element.ref.length > 0);
  const field = find(textField), checkbox = find(checkboxField);
  requireObservation(field && checkbox && field.ref !== checkbox.ref);
  return { field, checkbox };
}

export async function runExternalBrowserSmoke(call, {
  runId = randomUUID(), timeoutMs = 120_000, cleanupTimeoutMs = 60_000, pause = delay, signal, onTask, hold, onFailure,
} = {}) {
  if (!uuid(runId)) throw new ConfigurationError('验收运行编号须为 UUID。');
  const workSignal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  const input = {
    title: '外部云浏览器验收',
    goal: '在 Selenium 公开测试页写入并读回测试文本，核对复选框变化并释放原会话。',
    idempotencyKey: 'browser-smoke:' + runId,
  };
  const checks = { sameTask: false, ready: false, text: false, checkbox: false };
  const report = { runId, status: 'failed', stage: 'register', release: 'unconfirmed', checks };
  let ownsTask = false;
  let verifiedPage = false;
  let externalTaskId;

  function requestArgs(extra) {
    return { externalTaskId, expectedAttempt: 1, ...extra };
  }
  async function request(transport, name, args, activeSignal = workSignal) {
    activeSignal.throwIfAborted();
    return call(transport, name, args, { signal: activeSignal });
  }
  async function readReceipt(httpName, mcpName, args, activeSignal) {
    try {
      return await request('http', httpName, args, activeSignal);
    } catch {
      return request('mcp', mcpName, args, activeSignal);
    }
  }
  async function waitForJob(first, activeSignal = workSignal, onPending) {
    const jobId = first?.jobId;
    requireObservation(uuid(jobId));
    let reply = first;
    while (true) {
      activeSignal.throwIfAborted();
      requireObservation(reply?.jobId === jobId && reply.attempt === 1 && reply.ok === true);
      if (reply.pending !== true) return reply;
      await onPending?.();
      const retryIn = Date.parse(reply.browserWait?.retryAt) - Date.now();
      const waitMs = awaitingCreateReceipt(reply.browserWait) ? maxJobPollMs
        : Number.isFinite(retryIn) ? Math.max(250, Math.min(retryIn, maxJobPollMs)) : 250;
      await pause(waitMs, undefined, { signal: activeSignal });
      reply = await readReceipt('external.job.get', 'job_status', { externalTaskId, jobId }, activeSignal);
    }
  }
  async function tool(transport, name, args, requestId = 'browser-smoke:' + name +
    (name === 'query_elements' && transport === 'http' ? ':readback' : '')) {
    return waitForJob(transport === 'mcp'
      ? await request('mcp', name, requestArgs({ ...args, requestId }))
      : await request('http', 'agent.tool', requestArgs({ name, args, requestId })));
  }
  async function readTask(activeSignal) {
    const observed = await readReceipt('external.task.get', 'task_status', { externalTaskId }, activeSignal);
    requireObservation(observed?.ok === true && observed.task?.id === externalTaskId && observed.task.attempt === 1);
    const { task } = observed;
    if (billingStates.has(task.browser?.billingStatus)) report.billingStatus = task.browser.billingStatus;
    if (terminal.has(task.status)) report.taskStatus = task.status;
    if (task.browser?.status === 'released') report.release = 'released';
    return task;
  }
  async function cleanup() {
    const cleanupSignal = AbortSignal.timeout(cleanupTimeoutMs);
    const action = verifiedPage ? 'end' : 'stop';
    const args = requestArgs(verifiedPage ? { status: 'done', requestId: 'browser-smoke:close',
      summary: '公开测试页文本和复选框已独立读回。' } : { requestId: 'browser-smoke:close',
      summary: '验收中断，停止同一任务并核对原会话释放。' });
    try {
      let receipt;
      try {
        receipt = await request('mcp', 'task_' + action, args, cleanupSignal);
      } catch {
        receipt = await request('http', 'external.task.' + action, args, cleanupSignal);
      }
      if (uuid(receipt?.jobId) && receipt.attempt === 1) report.closeJobId = receipt.jobId;
      const closed = await waitForJob(receipt, cleanupSignal, () => readTask(cleanupSignal).catch(() => undefined));
      if (closed.cleanup?.status === 'released' || closed.cleanup?.status === 'not_started') {
        report.closeReceipt = closed.cleanup.status;
      }
    } catch { /* The original task can still provide confirmed release. */ }

    while (!cleanupSignal.aborted) {
      // A temporary failure in status polling does not change the original cleanup request.
      const current = await readTask(cleanupSignal).catch(() => undefined);
      if (terminal.has(current?.status)) {
        if (current.browser?.status === 'released') break;
        if (report.closeReceipt === 'not_started' && (!current.browser || current.browser.status === 'failed')) {
          if (!checks.ready) report.release = 'not_started';
          break;
        }
      }
      try { await pause(awaitingCreateReceipt(current?.browserWait) ? maxJobPollMs : 500, undefined, { signal: cleanupSignal }); }
      catch { break; }
    }
  }

  try {
    const started = await request('mcp', 'task_begin', input);
    requireObservation(started?.ok === true && uuid(started.task?.id) && started.task.attempt === 1 &&
      typeof started.created === 'boolean');
    externalTaskId = started.task.id;
    ownsTask = started.created;
    report.taskId = externalTaskId;
    report.attempt = 1;
    if (!ownsTask) {
      report.stage = 'existing_task';
      await readTask(workSignal);
      return report;
    }
    onTask?.(externalTaskId);
    report.stage = 'verify_task';
    const duplicate = await request('http', 'external.task.begin', input);
    requireObservation(duplicate?.ok === true && duplicate.created === false &&
      duplicate.task?.id === externalTaskId && duplicate.task.attempt === 1);
    checks.sameTask = true;
    report.stage = 'start';
    await waitForJob(await request('mcp', 'task_start', requestArgs({ requestId: 'browser-smoke:start' })));
    checks.ready = true;

    report.stage = 'open';
    const opened = await tool('http', 'tabs_create', { url: SMOKE_PAGE, reuse: false });
    const { tabId, url, documentId } = opened.data ?? {};
    requireObservation(url === SMOKE_PAGE && Number.isSafeInteger(tabId) && tabId > 0 &&
      typeof documentId === 'string' && documentId.length > 0);

    report.stage = 'observe';
    await tool('mcp', 'wait_for', { tabId, selector: 'input[name="text_input"]', timeoutMs: 8000 });
    const query = { tabId, selector: pageSelectors, limit: 3 };
    const before = selectedFields(await tool('mcp', 'query_elements', query), documentId);
    requireObservation(before.checkbox.states?.checked === true);

    report.stage = 'type';
    const text = 'jaryn-smoke-' + runId;
    await tool('mcp', 'type_text', { tabId, ref: before.field.ref, text, mode: 'replace', submit: false });
    report.stage = 'click';
    await tool('http', 'click', { tabId, ref: before.checkbox.ref });

    report.stage = 'read_back';
    const after = selectedFields(await tool('http', 'query_elements', query), documentId);
    checks.text = after.field.value === text;
    checks.checkbox = after.checkbox.states?.checked === false;
    requireObservation(checks.text && checks.checkbox);
    if (hold) {
      report.stage = 'hold';
      await hold({ taskId: externalTaskId, runId, probe: async sequence => {
        const current = selectedFields(await tool('http', 'query_elements', query, 'browser-smoke:hold:' + sequence), documentId);
        requireObservation(current.field.value === text && current.checkbox.states?.checked === false);
      } });
      workSignal.throwIfAborted();
    }
    verifiedPage = true;
    report.stage = 'release';
  } catch {
    if (signal?.aborted && report.stage !== 'existing_task') report.stage = 'interrupted';
    onFailure?.();
  } finally {
    if (ownsTask) await cleanup();
  }

  if (verifiedPage && report.closeReceipt === 'released' && report.release === 'released' && report.taskStatus === 'done') {
    report.status = 'passed';
    delete report.stage;
  }
  return report;
}

export async function openExternalBrowserClient(env = process.env) {
  const { endpoint, token, timeout } = configuration(env);
  if (!endpoint.pathname.endsWith('/mcp')) throw new ConfigurationError('JARYN_MCP_URL 须指向工作台的 /mcp 路径。');
  const http = new URL(endpoint);
  http.pathname = endpoint.pathname.slice(0, -4) + '/api/agent/call';
  const headers = { authorization: 'Bearer ' + token };
  const client = new Client({ name: 'jaryn-external-browser-smoke', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers, redirect: 'error' },
    reconnectionOptions: { initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
    fetch: (address, init = {}) => {
      if (new URL(address).href !== endpoint.href) throw new Error('MCP 地址已变化。');
      return fetch(address, { ...init, redirect: 'error',
        signal: AbortSignal.any([init.signal, AbortSignal.timeout(timeout)].filter(Boolean)) });
    },
  });
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
  const call = async (channel, name, params, { signal }) => {
    if (channel === 'mcp') {
      const response = await client.callTool({ name, arguments: params }, undefined, { timeout, signal });
      return response.structuredContent;
    }
    const response = await fetch(http, { method: 'POST', redirect: 'error', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ type: name, params, timeoutMs: 0 }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
    if (!response.ok) throw new Error('工作台 HTTP 请求失败。');
    return response.json();
  };
  return { call, close: () => client.close().catch(() => {}) };
}

async function main() {
  let runId;
  try {
    const args = parseArgs({ options: { 'run-id': { type: 'string' } } });
    runId = args.values['run-id'] ?? randomUUID();
    if (!uuid(runId)) throw new Error();
  } catch {
    throw new ConfigurationError('用法 npm run --silent deployment:browser-smoke -- [--run-id UUID]。');
  }
  const abort = new AbortController();
  const stop = () => abort.abort();
  let client;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stderr.write('本次验收运行编号 ' + runId + '\n');
  try {
    client = await openExternalBrowserClient();
    const result = await runExternalBrowserSmoke(client.call, { runId, signal: abort.signal,
      onTask: taskId => process.stderr.write('工作台原任务 ' + taskId + '\n') });
    process.stdout.write(JSON.stringify(result) + '\n');
    if (result.status !== 'passed') process.exitCode = 2;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await client?.close();
  }
}

if (isCliEntryPoint(import.meta)) {
  try { await main(); }
  catch (error) {
    process.stderr.write((error instanceof ConfigurationError ? error.message : '未完成外部浏览器验收，请复查本次运行编号。') + '\n');
    process.exitCode = 1;
  }
}
