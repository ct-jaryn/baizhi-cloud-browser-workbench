import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { runExternalBrowserCohort } from './external-browser-cohort.mjs';
import { SMOKE_PAGE } from './external-browser-smoke.mjs';

const options = { count: 2, windowMs: 60, intervalMs: 15, launchIntervalMs: 0,
  startupTimeoutMs: 2_500, cleanupTimeoutMs: 1_000 };

function fixture({ changeObservation, loseCloseReceipt = false, existingSecondTask = false } = {}) {
  const lanes = new Map();
  const trace = [];
  let observations = 0;

  function task(lane) {
    return { id: lane.taskId, attempt: 1, status: lane.status, browser: { status: lane.state } };
  }

  function receipt(data, jobId = randomUUID()) {
    return { ok: true, jobId, attempt: 1, data };
  }

  async function call(transport, name, args, { signal }) {
    signal.throwIfAborted();
    if (name === 'task_begin' || name === 'external.task.begin') {
      const runId = args.idempotencyKey.replace(/^browser-smoke:/, '');
      const existing = [...lanes.values()].find(lane => lane.runId === runId);
      if (existing) return { ok: true, created: false, task: task(existing) };
      assert.equal(transport, 'mcp');
      const taskId = randomUUID();
      const alreadyRegistered = existingSecondTask && lanes.size === 1;
      const lane = { taskId, runId, documentId: 'doc-' + taskId, index: lanes.size,
        state: alreadyRegistered ? 'released' : 'starting', status: alreadyRegistered ? 'done' : 'queued',
        text: '', clicks: 0, closeJobId: randomUUID() };
      lanes.set(taskId, lane);
      trace.push({ event: alreadyRegistered ? 'existing' : 'register', taskId });
      return { ok: true, created: !alreadyRegistered, task: task(lane) };
    }

    const lane = lanes.get(args.externalTaskId);
    assert.ok(lane, 'each call must bind a registered original task');
    const { taskId, runId } = lane;
    if (name === 'external.task.get' || name === 'task_status') return { ok: true, task: task(lane) };
    if (name === 'external.job.get' || name === 'job_status') {
      assert.equal(args.jobId, lane.closeJobId);
      trace.push({ event: 'close_receipt_unavailable', taskId });
      throw new Error('original close receipt unavailable');
    }
    assert.equal(args.expectedAttempt, 1);
    if (name === 'task_start') {
      assert.equal(lane.state, 'starting');
      lane.state = 'ready';
      lane.status = 'running';
      trace.push({ event: 'start', taskId });
      return receipt();
    }
    if (['task_end', 'task_stop', 'external.task.end', 'external.task.stop'].includes(name)) {
      assert.notEqual(lane.state, 'released', 'do not enqueue a second close');
      lane.state = 'released';
      lane.status = name.endsWith('end') ? 'done' : 'cancelled';
      trace.push({ event: 'close', taskId });
      if (loseCloseReceipt && lane.index === 1) {
        return { ...receipt(undefined, lane.closeJobId), pending: true };
      }
      return { ...receipt(undefined, lane.closeJobId), cleanup: { status: 'released' } };
    }

    assert.equal(lane.state, 'ready');
    const tool = name === 'agent.tool' ? args.name : name;
    const input = name === 'agent.tool' ? args.args : args;
    switch (tool) {
      case 'tabs_create':
        assert.equal(input.url, SMOKE_PAGE);
        return receipt({ tabId: 1, url: SMOKE_PAGE, documentId: lane.documentId });
      case 'wait_for':
        assert.equal(input.tabId, 1);
        return receipt({ visible: true });
      case 'type_text':
        assert.equal(input.text, 'jaryn-smoke-' + runId);
        assert.equal(lane.text, '');
        lane.text = input.text;
        return receipt();
      case 'click':
        assert.equal(input.ref, 'g1:e2');
        assert.equal(++lane.clicks, 1);
        return receipt();
      case 'query_elements':
        assert.equal(input.tabId, 1);
        trace.push({ event: 'query', taskId, requestId: args.requestId, afterClick: lane.clicks > 0 });
        return receipt({ url: SMOKE_PAGE, documentId: lane.documentId, truncated: false, total: 2, returned: 2,
          elements: [
            { name: 'text_input', tag: 'input', ref: 'g1:e1', visible: true, value: lane.text, states: {} },
            { name: 'checkbox_input', tag: 'input', ref: 'g1:e2', visible: true, value: 'on', states: { checked: !lane.clicks } },
          ] });
      default:
        assert.fail(`Unexpected operation ${name} (${tool})`);
    }
  }

  async function observe(expected, signal) {
    signal.throwIfAborted();
    const sessions = expected.map(({ taskId, runId }) => {
      const lane = lanes.get(taskId);
      assert.equal(runId, lane?.runId);
      return { taskId, runId, state: lane.state, continuity: 'a'.repeat(64),
        fingerprint: createHash('sha256').update(taskId).digest('hex') };
    });
    const number = ++observations;
    trace.push({ event: 'observe', states: sessions.map(({ state }) => state) });
    return { observedAt: new Date().toISOString(), sessions: changeObservation?.(sessions, number) ?? sessions };
  }

  return { call, observe, lanes, trace };
}

function assertOriginalCloses(server, result, count = 2) {
  const originalIds = [...server.lanes.keys()].sort();
  assert.equal(originalIds.length, count);
  assert.deepEqual(result.tasks.map(task => task.taskId).sort(), originalIds);
  assert.deepEqual(server.trace.filter(entry => entry.event === 'close').map(entry => entry.taskId).sort(), originalIds);
  assert.ok([...server.lanes.values()].every(lane => lane.clicks === 1));
}

for (const count of [2, 100]) {
  test(`${count} original tasks prove a shared observation window before any closes`, async () => {
    const server = fixture();
    const result = await runExternalBrowserCohort(server.call, server.observe, { ...options, count });
    assert.equal(result.status, 'passed', result.failure);
    assert.equal(result.count, count);
    assert.equal(result.verifiedReleased, count);
    assert.equal(result.target100WindowMet, false, 'a short rehearsal never satisfies the 300-second target');
    assert.equal(result.window.requiredMs, options.windowMs);
    assert.ok(result.window.observedMs >= options.windowMs);
    assert.ok(result.window.samples >= 2);
    assertOriginalCloses(server, result, count);

    const firstClose = server.trace.findIndex(entry => entry.event === 'close');
    const work = server.trace.slice(0, firstClose);
    const ready = work.filter(entry => entry.event === 'observe');
    assert.ok(ready.length >= 2);
    assert.ok(ready.every(entry => entry.states.length === count && entry.states.every(state => state === 'ready')));
    const firstSample = work.findIndex(entry => entry.event === 'observe');
    assert.equal(work.slice(0, firstSample).filter(entry => entry.event === 'start').length, count);
    for (const taskId of server.lanes.keys()) {
      const probes = work.filter(entry => entry.event === 'query' && entry.taskId === taskId && entry.afterClick);
      assert.ok(probes.length >= 3, 'initial readback and multiple fresh window probes');
      assert.equal(new Set(probes.map(entry => entry.requestId)).size, probes.length, 'no replay of cached query receipts');
    }
  });
}

const brokenObservations = {
  'the observer repeats a provider fingerprint'(sessions) {
    return [sessions[0], { ...sessions[1], fingerprint: sessions[0].fingerprint }];
  },
  'a single original session disappears in a later sample'(sessions) {
    return sessions.slice(0, 1);
  },
  'the observation omits the original task and run binding'(sessions) {
    return [sessions[0], { ...sessions[1], taskId: undefined, runId: undefined }];
  },
  'an original session loses continuity'(sessions) {
    return [sessions[0], { ...sessions[1], continuity: 'b'.repeat(64) }];
  },
  'an original task maps to a different provider session'(sessions) {
    return [sessions[0], { ...sessions[1], fingerprint: 'a'.repeat(64) }];
  },
};

for (const [description, breakSample] of Object.entries(brokenObservations)) {
  test(`all original tasks close when ${description}`, async () => {
    const server = fixture({ changeObservation: (sessions, number) => number === 2 ? breakSample(sessions) : sessions });
    const result = await runExternalBrowserCohort(server.call, server.observe, options);
    assert.equal(result.status, 'failed');
    assert.ok(result.failure);
    assertOriginalCloses(server, result);
  });
}

test('a pending original close receipt cannot count as verified release even if both status reads say released', async () => {
  const server = fixture({ loseCloseReceipt: true });
  const result = await runExternalBrowserCohort(server.call, server.observe, options);
  assert.equal(result.status, 'failed');
  assert.equal(result.verifiedReleased, 1);
  assertOriginalCloses(server, result);
  assert.ok(result.tasks.every(task => task.providerRelease === 'released'));
  assert.ok(server.trace.some(entry => entry.event === 'close_receipt_unavailable'));
});

test('a close receipt cannot replace missing provider release confirmation', async () => {
  const server = fixture({ changeObservation: sessions => sessions.filter(session => session.state !== 'released' ||
    server.lanes.get(session.taskId).index === 0) });
  const result = await runExternalBrowserCohort(server.call, server.observe, options);
  assert.equal(result.status, 'failed');
  assert.equal(result.verifiedReleased, 1);
  assertOriginalCloses(server, result);
});

test('a released supplier receipt for a different fingerprint does not prove release of the original session', async () => {
  const server = fixture({ changeObservation: sessions => sessions.map((session, index) =>
    index === 1 && session.state === 'released' ? { ...session, fingerprint: 'e'.repeat(64) } : session) });
  const result = await runExternalBrowserCohort(server.call, server.observe, options);
  assert.equal(result.status, 'failed');
  assert.equal(result.failure, 'release_unconfirmed');
  assert.equal(result.verifiedReleased, 1);
  assertOriginalCloses(server, result);
});

test('an existing task ends the cohort but only a newly registered original can be closed', async () => {
  const server = fixture({ existingSecondTask: true });
  const result = await runExternalBrowserCohort(server.call, server.observe, options);
  assert.equal(result.status, 'failed');
  const owned = server.trace.find(entry => entry.event === 'register').taskId;
  const existing = server.trace.find(entry => entry.event === 'existing').taskId;
  assert.notEqual(existing, owned);
  assert.deepEqual(server.trace.filter(entry => entry.event === 'close').map(entry => entry.taskId), [owned]);
  assert.ok(!server.trace.some(entry => entry.event === 'start' && entry.taskId === existing));
});

test('an interrupted window still closes every registered original with a separate cleanup signal', async () => {
  const interrupt = new AbortController();
  const server = fixture({ changeObservation: (sessions, number) => {
    if (number === 1) interrupt.abort();
    return sessions;
  } });
  const result = await runExternalBrowserCohort(server.call, server.observe, { ...options, signal: interrupt.signal });
  assert.equal(result.status, 'failed');
  assert.equal(result.failure, 'interrupted');
  assertOriginalCloses(server, result);
});
