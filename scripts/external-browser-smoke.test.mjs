import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { runExternalBrowserSmoke, SMOKE_PAGE } from './external-browser-smoke.mjs';

const runIds = {
  success: '40000000-0000-4000-8000-000000000001',
  mismatch: '40000000-0000-4000-8000-000000000002',
  closeLost: '40000000-0000-4000-8000-000000000003',
  replay: '40000000-0000-4000-8000-000000000004',
  releaseWait: '40000000-0000-4000-8000-000000000005',
  missingCreate: '40000000-0000-4000-8000-000000000007',
  lateCreate: '40000000-0000-4000-8000-000000000008',
};
const taskId = '50000000-0000-4000-8000-000000000001';
const openJobId = '60000000-0000-4000-8000-000000000001';
const startJobId = '60000000-0000-4000-8000-000000000002';
const closeJobId = '60000000-0000-4000-8000-000000000003';
const documentId = 'doc-1';
const selector = 'input[name="text_input"], input[name="checkbox_input"]';

function task(status, browserStatus) {
  return { id: taskId, attempt: 1, status, browser: { status: browserStatus } };
}

function elements(text, checked) {
  return [
    { name: 'text_input', tag: 'input', ref: 'g1:e1', visible: true, value: text, states: {} },
    { name: 'checkbox_input', tag: 'input', ref: 'g1:e2', visible: true, value: 'on', states: { checked } },
  ];
}

function toolReceipt(data, jobId = openJobId) {
  return { ok: true, event: 'agent.tool', jobId, attempt: 1, data };
}

function queryReceipt(text, checked, jobId = openJobId) {
  return toolReceipt({ elements: elements(text, checked), total: 2, returned: 2, truncated: false,
    url: SMOKE_PAGE, documentId }, jobId);
}

function fixture({
  runId = runIds.success,
  existing = false,
  loseMcpClose = false,
  releaseWait = false,
  awaitingCreateReceipt = false,
  recoverAfterClosePolls = Infinity,
  notStartedAfterReady = false,
  afterText,
  failHttpTaskRead = false,
} = {}) {
  const calls = [];
  let queryCount = 0;
  let closePolls = 0;
  let lostClose = false;
  let currentTask = existing ? task('done', 'released') : task('queued', 'starting');
  const storedClose = { ok: true, event: 'external.task', jobId: closeJobId, attempt: 1, cleanup: { status: 'released' } };
  const closePending = { ok: true, event: 'external.task', pending: true, jobId: closeJobId, attempt: 1,
    status: 'queued', browserWait: awaitingCreateReceipt ? { reason: 'release_confirmation', awaitingCreateReceipt: true }
      : { reason: 'release_confirmation', retryAt: '2099-01-01T00:00:00.000Z' } };
  const record = (transport, name, args) => calls.push({ transport, name, args: structuredClone(args) });

  async function call(transport, name, args) {
    record(transport, name, args);
    if (transport === 'mcp' && name === 'task_begin') {
      return { ok: true, event: 'external.task', created: !existing, task: currentTask };
    }
    if (transport === 'http' && name === 'external.task.begin') {
      return { ok: true, event: 'external.task', created: false, task: currentTask };
    }
    if (existing && transport === 'http' && name === 'external.task.get' && failHttpTaskRead) {
      throw new Error('HTTP status read unavailable');
    }
    if (transport === 'http' && name === 'external.task.get') {
      assert.deepEqual(args, { externalTaskId: taskId });
      return { ok: true, event: 'external.task', task: currentTask };
    }
    if (transport === 'mcp' && name === 'task_status') {
      assert.deepEqual(args, { externalTaskId: taskId });
      return { ok: true, event: 'external.task', task: currentTask };
    }
    if (transport === 'mcp' && name === 'task_start') {
      assert.equal(args.externalTaskId, taskId);
      if (awaitingCreateReceipt) {
        currentTask = task('running', 'starting');
        throw new Error('create response lost after dispatch');
      }
      currentTask = task('running', 'ready');
      return { ok: true, event: 'external.task', jobId: startJobId, attempt: 1, task: task('running', 'ready') };
    }
    if (transport === 'http' && name === 'agent.tool') {
      assert.equal(args.externalTaskId, taskId);
      assert.equal(args.expectedAttempt, 1);
      if (args.name === 'tabs_create') {
        assert.deepEqual(args.args, { url: SMOKE_PAGE, reuse: false });
        return { ok: true, event: 'agent.tool', pending: true, jobId: openJobId, attempt: 1, status: 'queued' };
      }
      if (args.name === 'click') {
        assert.equal(args.args.tabId, 1);
        assert.equal(args.args.ref, 'g1:e2');
        return toolReceipt(undefined, openJobId);
      }
      if (args.name === 'query_elements') {
        assert.equal(args.args.selector, selector);
        queryCount++;
        return queryReceipt(afterText ?? 'jaryn-smoke-' + runId, false, openJobId);
      }
      assert.fail('Unexpected HTTP browser tool ' + args.name);
    }
    if (transport === 'mcp' && name === 'wait_for') {
      assert.equal(args.externalTaskId, taskId);
      assert.equal(args.selector, 'input[name="text_input"]');
      return toolReceipt({ visible: true }, openJobId);
    }
    if (transport === 'mcp' && name === 'query_elements') {
      assert.equal(args.externalTaskId, taskId);
      assert.equal(args.selector, selector);
      queryCount++;
      return queryReceipt('', true, openJobId);
    }
    if (transport === 'mcp' && name === 'type_text') {
      assert.equal(args.externalTaskId, taskId);
      assert.equal(args.tabId, 1);
      assert.equal(args.ref, 'g1:e1');
      assert.equal(args.text, 'jaryn-smoke-' + runId);
      return toolReceipt(undefined, openJobId);
    }
    if (transport === 'http' && name === 'external.job.get') {
      assert.equal(args.externalTaskId, taskId);
      if (awaitingCreateReceipt && args.jobId === closeJobId) {
        if (++closePolls < recoverAfterClosePolls) return closePending;
        currentTask = task('cancelled', 'released');
        return storedClose;
      }
      assert.equal(args.jobId, openJobId);
      return toolReceipt({ tabId: 1, url: SMOKE_PAGE, documentId });
    }
    if (transport === 'mcp' && name === 'task_end' || transport === 'http' && name === 'external.task.end') {
      assert.equal(args.externalTaskId, taskId);
      assert.equal(args.status, 'done');
      if (transport === 'mcp' && loseMcpClose && !lostClose) {
        lostClose = true;
        currentTask = task('done', 'released'); // accepted upstream; only the receipt is lost
        throw new Error('close response lost after acceptance');
      }
      if (releaseWait) {
        currentTask = task('done', 'release_pending');
        return closePending;
      }
      if (notStartedAfterReady) {
        currentTask = task('done', 'failed');
        return { ok: true, event: 'external.task', jobId: closeJobId, attempt: 1, cleanup: { status: 'not_started' } };
      }
      currentTask = task('done', 'released');
      return storedClose;
    }
    if (transport === 'mcp' && name === 'task_stop' || transport === 'http' && name === 'external.task.stop') {
      assert.equal(args.externalTaskId, taskId);
      if (awaitingCreateReceipt) {
        currentTask = { ...task('cancelled', 'release_pending'), browserWait: closePending.browserWait };
        return closePending;
      }
      currentTask = task('cancelled', 'released');
      return { ok: true, event: 'external.task', jobId: closeJobId, attempt: 1, cleanup: { status: 'released' } };
    }
    assert.fail(`Unexpected ${transport} call ${name}`);
  }

  return { calls, call, get task() { return currentTask; } };
}

function named(calls, transport, name) {
  return calls.filter(entry => entry.transport === transport && entry.name === name);
}

const fastOptions = { timeoutMs: 2_000, cleanupTimeoutMs: 2_000, pause: async () => {} };

test('MCP registration, HTTP idempotency replay, browser actions, independent page readback, and release all use one task', async () => {
  const server = fixture({ runId: runIds.success });
  const seenTasks = [];
  const result = await runExternalBrowserSmoke(server.call, { ...fastOptions, runId: runIds.success,
    onTask: id => seenTasks.push(id) });

  assert.equal(result.status, 'passed');
  assert.equal(result.release, 'released');
  assert.deepEqual(result.checks, { sameTask: true, ready: true, text: true, checkbox: true });
  assert.deepEqual(seenTasks, [taskId]);
  assert.equal(result.taskId, taskId);
  assert.equal(result.attempt, 1);

  const mcpBegin = named(server.calls, 'mcp', 'task_begin')[0];
  const httpBegin = named(server.calls, 'http', 'external.task.begin')[0];
  assert.deepEqual(httpBegin.args, mcpBegin.args);
  assert.equal(mcpBegin.args.idempotencyKey, 'browser-smoke:' + runIds.success);
  assert.equal(named(server.calls, 'mcp', 'task_start').length, 1);
  assert.deepEqual(named(server.calls, 'http', 'external.job.get').map(call => call.args), [
    { externalTaskId: taskId, jobId: openJobId },
  ]);
  assert.equal(named(server.calls, 'http', 'agent.tool').filter(call => call.args.name === 'tabs_create').length, 1);
  assert.equal(named(server.calls, 'mcp', 'type_text').length, 1);
  assert.equal(named(server.calls, 'http', 'agent.tool').filter(call => call.args.name === 'click').length, 1);
  assert.equal(named(server.calls, 'http', 'agent.tool').filter(call => call.args.name === 'query_elements').length, 1);
  assert.equal(named(server.calls, 'mcp', 'task_end').length, 1);
  assert.equal(named(server.calls, 'http', 'external.task.get').length, 1);
});

test('a mismatched page readback fails the run and stops only the same task', async () => {
  const badText = 'wrong value';
  const server = fixture({ runId: runIds.mismatch, afterText: badText });
  const result = await runExternalBrowserSmoke(server.call, { ...fastOptions, runId: runIds.mismatch });

  assert.equal(result.status, 'failed');
  assert.equal(result.release, 'released');
  assert.equal(result.taskId, taskId);
  assert.equal(result.checks.sameTask, true);
  assert.equal(result.checks.ready, true);
  assert.equal(result.checks.text, false);
  assert.equal(named(server.calls, 'mcp', 'task_end').length, 0);
  assert.equal(named(server.calls, 'http', 'agent.tool').filter(call => call.args.name === 'click').length, 1);
  const stop = named(server.calls, 'mcp', 'task_stop');
  assert.equal(stop.length, 1);
  assert.equal(stop[0].args.externalTaskId, taskId);
  assert.equal(named(server.calls, 'http', 'external.task.get').at(-1).args.externalTaskId, taskId);
});

test('a lost MCP close receipt is reconciled over HTTP with the exact same close key and payload', async () => {
  const server = fixture({ runId: runIds.closeLost, loseMcpClose: true });
  const result = await runExternalBrowserSmoke(server.call, { ...fastOptions, runId: runIds.closeLost });

  assert.equal(result.status, 'passed');
  assert.equal(result.release, 'released');
  const mcpClose = named(server.calls, 'mcp', 'task_end');
  const httpClose = named(server.calls, 'http', 'external.task.end');
  assert.equal(mcpClose.length, 1);
  assert.equal(httpClose.length, 1);
  assert.deepEqual(httpClose[0].args, mcpClose[0].args);
  assert.equal(mcpClose[0].args.requestId, 'browser-smoke:close');
  assert.equal(named(server.calls, 'http', 'agent.tool').length, 3);
  assert.equal(named(server.calls, 'mcp', 'type_text').length, 1);
});

test('an existing task is read only and cannot be reported as a passed smoke run', async () => {
  const server = fixture({ runId: runIds.replay, existing: true, failHttpTaskRead: true });
  const result = await runExternalBrowserSmoke(server.call, { ...fastOptions, runId: runIds.replay });

  assert.equal(result.status, 'failed');
  assert.equal(result.release, 'released');
  assert.equal(result.taskId, taskId);
  assert.equal(result.attempt, 1);
  assert.equal(named(server.calls, 'http', 'external.task.begin').length, 0);
  assert.equal(named(server.calls, 'mcp', 'task_status').length, 1, 'HTTP status failure falls back to read-only MCP status');
  assert.equal(named(server.calls, 'mcp', 'task_start').length, 0);
  assert.equal(named(server.calls, 'http', 'agent.tool').length, 0);
  assert.equal(named(server.calls, 'mcp', 'task_end').length, 0);
  assert.equal(named(server.calls, 'mcp', 'task_stop').length, 0);
});

test('release_confirmation stays unconfirmed when cleanup polling times out', async () => {
  const server = fixture({ runId: runIds.releaseWait, releaseWait: true });
  const result = await runExternalBrowserSmoke(server.call, {
    runId: runIds.releaseWait, timeoutMs: 2_000, cleanupTimeoutMs: 35,
    pause: (ms, value, options) => delay(ms, value, options),
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.release, 'unconfirmed');
  assert.equal(result.taskStatus, 'done');
  assert.equal(result.closeJobId, closeJobId);
  assert.equal(named(server.calls, 'mcp', 'task_end').length, 1);
  assert.equal(named(server.calls, 'http', 'external.job.get').filter(call => call.args.jobId === closeJobId).length, 0,
    'cleanup timeout before retryAt must not invent a release receipt');
  assert.equal(server.task.browser.status, 'release_pending');
});

test('waiting for an original create receipt respects the independent cleanup deadline', async () => {
  const server = fixture({ runId: runIds.missingCreate, awaitingCreateReceipt: true });
  const work = new AbortController();
  const waits = [];
  const result = await runExternalBrowserSmoke(server.call, {
    runId: runIds.missingCreate, timeoutMs: 2_000, cleanupTimeoutMs: 35, signal: work.signal,
    onFailure: () => work.abort(),
    pause: (ms, value, options) => { waits.push(ms); return delay(ms, value, options); },
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.release, 'unconfirmed');
  assert.equal(result.closeJobId, closeJobId);
  assert.equal(result.closeReceipt, undefined);
  assert.deepEqual(waits, [2_000]);
  assert.equal(named(server.calls, 'mcp', 'task_stop').length, 1);
  assert.equal(named(server.calls, 'http', 'external.job.get').length, 0);
  assert.equal(server.task.browser.status, 'release_pending');
});

test('a late create receipt can lead to confirmation for the original close without resubmitting', async () => {
  const server = fixture({ runId: runIds.lateCreate, awaitingCreateReceipt: true, recoverAfterClosePolls: 2 });
  const waits = [];
  const result = await runExternalBrowserSmoke(server.call, {
    ...fastOptions, runId: runIds.lateCreate, pause: async ms => { waits.push(ms); },
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.stage, 'start');
  assert.equal(result.release, 'released');
  assert.equal(result.closeReceipt, 'released');
  assert.equal(result.closeJobId, closeJobId);
  assert.deepEqual(waits, [2_000, 2_000]);
  assert.equal(named(server.calls, 'mcp', 'task_stop').length, 1);
  assert.equal(named(server.calls, 'mcp', 'task_start').length, 1);
  assert.deepEqual(named(server.calls, 'http', 'external.job.get').map(call => call.args), [
    { externalTaskId: taskId, jobId: closeJobId }, { externalTaskId: taskId, jobId: closeJobId },
  ]);
});

test('a ready original session with not_started cleanup evidence is not reported as released', async () => {
  const runId = '40000000-0000-4000-8000-000000000006';
  const server = fixture({ runId, notStartedAfterReady: true });
  const result = await runExternalBrowserSmoke(server.call, { ...fastOptions, runId });

  assert.equal(result.status, 'failed');
  assert.equal(result.closeReceipt, 'not_started');
  assert.equal(result.release, 'unconfirmed');
  assert.equal(result.taskStatus, 'done');
  assert.equal(server.task.browser.status, 'failed');
});
