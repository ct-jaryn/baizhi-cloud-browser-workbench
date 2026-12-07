import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser } from '../../browser/capybrowser.ts';
import { browserObservation } from '../../../apps/api/browser-observation.ts';
import { requestTaskControl } from '../../../apps/api/task-execution.ts';
import { createBrowsers } from '../../../apps/worker/browser.ts';
import { createHumanControl } from '../../browser/human-control.ts';
import type { Principal } from '../../contracts/index.ts';
import { migrate, Repository } from '../../storage/index.ts';
import { BrowserBudgetStore } from '../browser-budget/index.ts';
import { assertEgressNotPending, hasActiveEgressMutation, TaskEgressStore } from './egress.ts';
import { TaskExecutionStore } from './index.ts';
import { TaskHandoffStore } from './handoff.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { role: 'admin', orgId: 'egress-fixture', actorId: 'fixture-admin' };
const sessionId = 'sess_fixture_network';
const targetLine = 'dev_fixture_line';
const until = new Date(Date.now() + 5 * 60_000).toISOString();
const ready = { session_id: sessionId, status: 'ready', control_state: 'agent', human_action_status: 'none', expires_at: until };
const initialLine = { line_id: 'default', version: 1, additional_fee_centipoints: 0, address: 'private.fixture.invalid' };
const initial = { session_id: sessionId, session_status: 'ready', status: 'confirmed', last_confirmed: initialLine, creation: initialLine };
const expectedOperation = { id: 'switch_original', status: 'succeeded', target_line_id: targetLine, expected_version: 1 };
const switched = { ...initial, operation: expectedOperation,
  last_confirmed: { line_id: targetLine, version: 2, additional_fee_centipoints: 4, password: 'fixture-private-credential' } };

function ok(data: unknown) { return Response.json({ code: 'ok', data }); }

async function fixture(t: TestContext, fetchImpl: typeof fetch) {
  const schema = `task_egress_${randomUUID().replaceAll('-', '')}`;
  const postgres = new Pool({ connectionString });
  await postgres.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await postgres.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await postgres.end(); }
  });
  await migrate(pool);
  await pool.query(await readFile(new URL('./018-task-egress.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('../browser-budget/044-workspace-browser-budget.sql', import.meta.url), 'utf8'));
  const provider = new CapyBrowser({ apiKey: 'egress_fixture_key_only', fetchImpl });
  const repo = new Repository(pool);
  const execution = new TaskExecutionStore(pool);
  const { task } = await repo.createTask(owner, { mode: 'agent', title: 'Fixture', goal: 'Check egress', idempotencyKey: 'fixture-task' });
  const job = await repo.claimJob('egress-worker', 30, 2);
  assert.ok(job);
  await repo.reserveBrowser(job, 100, 120);
  await repo.updateBrowser(job, { status: 'ready', sessionId, expiresAt: until });
  await execution.requestPause(owner, task.id, { requestId: 'egress-pause', expectedRevision: 0 });
  const parked = await execution.park(job);
  return { pool, task, repo, execution, provider, store: new TaskEgressStore(pool, provider), revision: parked.revision };
}

test('one durable same-session switch reserves old route and immutable provider CAS before POST', { skip }, async t => {
  const sent = Promise.withResolvers<{ key: string | null; body: unknown; path: string }>(), reply = Promise.withResolvers<void>();
  let sends = 0;
  const { pool, store, task, provider, revision, repo, execution } = await fixture(t, async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === 'GET') return ok(path.endsWith('/egress') ? initial : ready);
    sends++;
    sent.resolve({ key: new Headers(init?.headers).get('idempotency-key'), body: JSON.parse(String(init?.body)), path });
    await reply.promise;
    return ok(switched);
  });
  const payload = { requestId: 'network-switch', expectedRevision: revision, expectedVersion: 1, egressLineId: targetLine };
  const scope = { repo, provider, executions: execution, egressSwitches: store, principal: owner, taskId: task.id };
  const read = await browserObservation({ ...scope, action: 'egress', method: 'GET', body: async () => assert.fail('GET has no body') });
  assert.equal(read?.status, 200);
  assert.ok(read?.data && 'egress' in read.data && read.data.egress && 'lineId' in read.data.egress);
  assert.equal(read.data.egress.lineId, 'default');
  assert.equal(read.data.egress.version, 1);
  const sending = browserObservation({ ...scope, action: 'egress', method: 'POST', body: async () => payload });
  try {
    const wire = await Promise.race([sent.promise, sending.then(() => assert.fail('provider POST was not dispatched'))]);
    assert.equal(wire.path, `/openapi/v1/browser/sessions/${sessionId}/egress`);
    assert.deepEqual(wire.body, { egress_line_id: targetLine, expected_version: 1 });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='400ms'");
      await client.query('SELECT id FROM cloud_tasks WHERE id=$1 FOR UPDATE', [task.id]);
      const { rows: [row] } = await client.query('SELECT provider_key,previous_line_id,status FROM cloud_task_egress_requests WHERE task_id=$1', [task.id]);
      assert.deepEqual(row, { provider_key: wire.key, previous_line_id: 'default', status: 'pending' });
      assert.equal(await hasActiveEgressMutation(client, task.id), true);
      await assert.rejects(assertEgressNotPending(client, task.id, { allowUnknown: true }), { code: 'task_egress_pending' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    const anotherApi = new TaskEgressStore(pool, provider);
    const concurrent = await anotherApi.switch(owner, task.id, payload);
    assert.equal(concurrent.replayed, true);
    assert.equal(concurrent.operation.status, 'pending');
    await assert.rejects(anotherApi.switch(owner, task.id, { ...payload, requestId: 'alternate-network' }), { code: 'task_egress_pending' });
    await assert.rejects(requestTaskControl({ ...scope, action: 'resume', body: async () => ({
      requestId: 'resume-during-egress', expectedRevision: revision,
    }) }), { code: 'task_egress_pending' });
    const handoffs = new TaskHandoffStore(pool, createHumanControl(provider));
    await assert.rejects(browserObservation({ ...scope, handoffs, method: 'POST', action: 'handoff', body: async () => ({
      requestId: 'handoff-during-egress', expectedRevision: revision, expectedStatus: 'none', action: 'begin',
    }) }), { code: 'task_egress_pending' });
    await assert.rejects(repo.enqueue(owner, task.id, { kind: 'close', requestId: 'stop-during-egress', payload: { status: 'cancelled' } }),
      { code: 'task_egress_pending' });
  } finally { reply.resolve(); }
  const response = await sending;
  assert.equal(response?.status, 200);
  assert.ok(response?.data && 'operation' in response.data && 'egress' in response.data);
  const completed = response.data;
  assert.ok(completed.operation && 'previous' in completed.operation);
  assert.equal(completed.operation.status, 'applied');
  assert.deepEqual(completed.operation.previous, { lineId: 'default', version: 1, additionalFeeCentipoints: 0 });
  assert.deepEqual(completed.operation.confirmed, { lineId: targetLine, version: 2, additionalFeeCentipoints: 4 });
  assert.equal(completed.egress?.creation?.lineId, 'default');
  assert.equal(JSON.stringify(completed).includes('fixture-private'), false);
  assert.equal(JSON.stringify(completed).includes('private.fixture'), false);
  assert.equal((await store.switch(owner, task.id, payload)).operation.status, 'applied');
  await assert.rejects(store.switch(owner, task.id, { ...payload, egressLineId: 'other_target' }), { code: 'idempotency_conflict' });
  assert.equal(sends, 1);
});

test('lost result stays unresolved on historical route and reconciles only matching target, version, and operation', { skip }, async t => {
  let observed: unknown = initial, writes = 0;
  const { store, pool, task, revision } = await fixture(t, async (url, init) => {
    const path = new URL(String(url)).pathname;
    assert.ok(path.includes(sessionId));
    if (init?.method === 'GET') return ok(path.endsWith('/egress') ? observed : ready);
    writes++;
    // A 200 unknown projection can provide a stable provider operation ID.
    return ok({ ...initial, status: 'unknown', operation: { ...expectedOperation, status: 'unknown' } });
  });
  const input = { requestId: 'network-unknown', expectedRevision: revision, expectedVersion: 1, egressLineId: targetLine };
  const ambiguous = await store.switch(owner, task.id, input);
  assert.equal(ambiguous.operation.status, 'unknown');
  assert.equal(ambiguous.operation.confirmed, null);
  assert.equal(ambiguous.egress?.lastConfirmed?.lineId, 'default');
  const previous = await store.read(owner, task.id);
  assert.equal(previous.operation?.status, 'unknown');
  assert.equal(previous.available, false);
  assert.equal((await store.switch(owner, task.id, input)).replayed, true);
  await assert.rejects(store.switch(owner, task.id, { ...input, requestId: 'network-other', egressLineId: 'another_line' }),
    { code: 'task_egress_unconfirmed' });
  const lock = await pool.connect();
  try {
    await assertEgressNotPending(lock, task.id, { allowUnknown: true });
    await assert.rejects(assertEgressNotPending(lock, task.id), { code: 'task_egress_unconfirmed' });
  } finally { lock.release(); }
  observed = { ...switched, last_confirmed: { ...switched.last_confirmed, version: 1 } };
  assert.equal((await store.read(owner, task.id)).operation?.status, 'unknown');
  observed = switched;
  const reconciled = await store.read(owner, task.id);
  assert.equal(reconciled.operation?.status, 'applied');
  assert.equal(reconciled.egress?.lastConfirmed?.version, 2);
  assert.equal(reconciled.available, true);
  assert.equal(writes, 1);
});

const endedSession = { session_status: 'released', status: 'ended' };
const previousOperation = { ...expectedOperation, id: 'previous_operation', target_line_id: initialLine.line_id };
const inFlightOperation = { ...expectedOperation, status: 'switching' };
const endedHistories: Array<{ name: string; snapshots: Record<string, unknown>[]; status: 'applied' | 'rejected' | 'unknown';
  confirmedVersion: number | undefined; failureCode?: string; bindBeforeClose?: boolean }> = [
  { name: 'matching success', snapshots: [{ ...switched, ...endedSession }], status: 'applied', confirmedVersion: 2 },
  { name: 'matching failure with the original version', snapshots: [
    { ...initial, ...endedSession, operation: { ...expectedOperation, status: 'failed' } },
  ], status: 'rejected', confirmedVersion: 1, failureCode: 'egress_switch_failed' },
  { name: 'incomplete or mismatched evidence', snapshots: [
    { ...switched, ...endedSession, operation: null },
    { ...switched, ...endedSession, operation: { ...expectedOperation, target_line_id: 'another-line' } },
    { ...switched, ...endedSession, operation: { ...expectedOperation, expected_version: 2 } },
    { ...switched, ...endedSession, operation: { ...expectedOperation, id: previousOperation.id } },
    { ...switched, ...endedSession, last_confirmed: { ...switched.last_confirmed, version: 1 } },
    { ...switched, ...endedSession, operation: { ...expectedOperation, id: 'different_operation' } },
  ], status: 'unknown', confirmedVersion: undefined, failureCode: 'egress_switch_unconfirmed' },
  { name: 'unbound same-target and same-CAS history', bindBeforeClose: false, snapshots: [
    { ...switched, ...endedSession }, { ...switched, ...endedSession },
  ], status: 'unknown', confirmedVersion: undefined, failureCode: 'cloud_browser_provider_unreachable' },
];
for (const history of endedHistories) {
  test(`a lost switch response and an ended session reconcile ${history.name}`, { skip }, async t => {
    const runPath = `/openapi/v1/browser/sessions/${sessionId}`;
    const egressPath = runPath + '/egress';
    const mutations: string[] = [];
    let released = false;
    let bindOperation = false;
    let snapshot = history.snapshots[0];
    const { pool, repo, provider, store, execution, task, revision } = await fixture(t, async (url, init) => {
      const path = new URL(String(url)).pathname;
      const method = init?.method;
      const run = () => released ? { ...ready, status: 'released', control_state: 'none' } : ready;
      if (method === 'GET' && path === egressPath) return ok(released ? snapshot : {
        ...initial, operation: bindOperation ? inFlightOperation : previousOperation,
      });
      if (method === 'GET' && path === runPath) return ok(run());
      mutations.push(`${method} ${path}`);
      if (method === 'DELETE' && path === runPath) { released = true; return ok(run()); }
      assert.equal(method, 'POST');
      assert.equal(path, egressPath);
      assert.deepEqual(JSON.parse(String(init?.body)), { egress_line_id: targetLine, expected_version: 1 });
      throw new TypeError('Fixture lost the provider switch response');
    });
    const input = { requestId: 'network-close-after-loss', expectedRevision: revision, expectedVersion: 1, egressLineId: targetLine };
    const ambiguous = await store.switch(owner, task.id, input);
    assert.equal(ambiguous.operation.status, 'unknown');
    assert.equal(ambiguous.operation.failureCode, 'cloud_browser_provider_unreachable');
    assert.equal(ambiguous.egress, null);
    const { rows: [record] } = await pool.query(`SELECT session_id,provider_operation_id FROM cloud_task_egress_requests WHERE task_id=$1`, [task.id]);
    assert.deepEqual(record, { session_id: sessionId, provider_operation_id: null });
    if (history.bindBeforeClose !== false) {
      bindOperation = true;
      const beforeClose = await store.read(owner, task.id, AbortSignal.timeout(5_000));
      assert.equal(beforeClose.operation?.status, 'unknown');
      assert.equal(beforeClose.available, false);
      const { rows: [bound] } = await pool.query(`SELECT provider_operation_id FROM cloud_task_egress_requests WHERE task_id=$1`, [task.id]);
      assert.equal(bound.provider_operation_id, expectedOperation.id);
    }
    await assert.rejects(execution.requestResume(owner, task.id, { requestId: 'blocked-resume-before-close', expectedRevision: revision }),
      { code: 'task_egress_unconfirmed' });

    const close = await repo.enqueue(owner, task.id, { kind: 'close', requestId: 'close-original', payload: { status: 'cancelled' } });
    const claimed = await repo.claimJob('egress-close-worker', 30, 2);
    assert.ok(claimed);
    assert.equal(claimed.id, close.id);
    const browsers = createBrowsers(repo, provider, { providerLimit: 2, maxSeconds: 120,
      activeActor: async () => true, connect: async () => assert.fail('a close must not open a browser connection') });
    await browsers.closeTask(claimed, new AbortController().signal);
    const originalRun = await repo.getBrowser(task.id);
    assert.equal(originalRun?.sessionId, sessionId);
    assert.equal(originalRun.status, 'released');
    assert.equal((await repo.capacity()).used, 0);

    for (snapshot of history.snapshots) {
      const result = await store.read(owner, task.id);
      assert.equal(result.available, false);
      assert.equal(result.egress?.status, 'ended');
      assert.equal(result.operation?.status, history.status);
      assert.equal(result.operation?.confirmed?.version, history.confirmedVersion);
      if (history.bindBeforeClose === false) {
        const { rows: [unbound] } = await pool.query(`SELECT provider_operation_id FROM cloud_task_egress_requests WHERE task_id=$1`, [task.id]);
        assert.equal(unbound.provider_operation_id, null);
      }
    }
    await assert.rejects(execution.requestResume(owner, task.id, { requestId: 'blocked-resume-after-close', expectedRevision: revision }),
      { code: 'task_closed' });
    await assert.rejects(store.switch(owner, task.id, { ...input, requestId: 'cannot-switch-closed-session' }),
      { code: 'task_egress_unavailable' });
    const replayed = await store.switch(owner, task.id, input);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.operation.status, history.status);
    assert.equal(replayed.operation.failureCode, history.failureCode);
    assert.deepEqual(mutations, ['POST ' + egressPath, 'DELETE ' + runPath]);
  });
}

test('human takeover, changed old version, and queued closing never send a provider switch', { skip }, async t => {
  let operator: unknown = { ...ready, control_state: 'human', human_action_status: 'in_progress' };
  let running: unknown = initial, sends = 0;
  const { pool, store, task, revision } = await fixture(t, async (url, init) => {
    if (init?.method !== 'GET') sends++;
    return ok(new URL(String(url)).pathname.endsWith('/egress') ? running : operator);
  });
  const input = { requestId: 'network-human', expectedRevision: revision, expectedVersion: 1, egressLineId: targetLine };
  await assert.rejects(store.read({ ...owner, role: 'external' }, task.id), { code: 'permission_denied' });
  await assert.rejects(store.read({ ...owner, orgId: 'other' }, task.id), { code: 'task_not_found' });
  assert.equal((await store.switch(owner, task.id, input)).operation.failureCode, 'human_control_active');
  operator = ready;
  running = { ...initial, ...endedSession };
  const ended = await store.switch(owner, task.id, { ...input, requestId: 'network-ended-before-dispatch' });
  assert.equal(ended.operation.status, 'rejected');
  assert.equal(ended.operation.failureCode, 'egress_session_ended');
  running = { ...initial, last_confirmed: { line_id: 'different_line', version: 2 } };
  assert.equal((await store.switch(owner, task.id, { ...input, requestId: 'network-stale' })).operation.failureCode, 'egress_version_conflict');
  await pool.query("INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload) VALUES($1,$2,'close','fixture-close','{}')", [randomUUID(), task.id]);
  await assert.rejects(store.switch(owner, task.id, { ...input, requestId: 'network-closing' }), { code: 'task_egress_unavailable' });
  assert.equal(sends, 0);
});

test('a capped workspace rejects paid and unconfirmed quotes before recording an outbound switch', { skip }, async t => {
  let sends = 0;
  const { pool, task, provider, revision, repo } = await fixture(t, async (url, init) => {
    if (init?.method !== 'GET') sends++;
    return ok(new URL(String(url)).pathname.endsWith('/egress') ? initial : ready);
  });
  await new BrowserBudgetStore(pool).set(owner, 0, 100);
  const payload = { requestId: 'network-budget', expectedRevision: revision, expectedVersion: 1, egressLineId: targetLine };
  let calls = 0;
  const blockedQuotes = [
    async () => ({ additionalFeeCentipoints: 4, pricingVersion: 'egress-v1' }),
    async () => undefined,
    async () => ({ additionalFeeCentipoints: 0, pricingVersion: '' }),
    async () => { throw new Error('fixture unavailable'); },
  ];
  for (const [index, quote] of blockedQuotes.entries()) {
    const store = new TaskEgressStore(pool, provider, { quoteEgress: async (line, signal) => {
      assert.equal(line, targetLine);
      assert.ok(signal && !signal.aborted);
      calls++;
      return quote();
    } });
    const input = { ...payload, requestId: `${payload.requestId}-${index}` };
    const first = await store.switch(owner, task.id, input);
    assert.equal(first.operation.status, 'rejected');
    assert.equal(first.operation.failureCode, 'workspace_browser_budget_egress_unpriced');
    assert.equal(first.operation.previous, null);
    assert.equal(first.operation.confirmed?.lineId, 'default');
    const replay = await store.switch(owner, task.id, input);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.operation, first.operation);
    const read = await store.read(owner, task.id);
    assert.equal(read.available, true);
    assert.equal(read.operation?.failureCode, 'workspace_browser_budget_egress_unpriced');
  }
  assert.equal(calls, blockedQuotes.length);
  assert.equal(sends, 0);
  const close = await repo.enqueue(owner, task.id, { kind: 'close', requestId: 'budget-stop', payload: { status: 'cancelled' } });
  assert.equal(close.kind, 'close');
});

test('zero-fee quote admits one switch even on a capped existing session and returns the actual provider fee', { skip }, async t => {
  let sends = 0, calls = 0;
  const { pool, task, provider, revision } = await fixture(t, async (url, init) => {
    if (init?.method === 'GET') return ok(new URL(String(url)).pathname.endsWith('/egress') ? initial : ready);
    sends++;
    assert.deepEqual(JSON.parse(String(init?.body)), { egress_line_id: targetLine, expected_version: 1 });
    return ok(switched);
  });
  await new BrowserBudgetStore(pool).set(owner, 0, 0);
  const store = new TaskEgressStore(pool, provider, { quoteEgress: async () => {
    calls++;
    return { additionalFeeCentipoints: 0, pricingVersion: 'egress-v1' };
  } });
  const payload = { requestId: 'network-free-switch', expectedRevision: revision, expectedVersion: 1, egressLineId: targetLine };
  const result = await store.switch(owner, task.id, payload);
  assert.equal(result.operation.status, 'applied');
  assert.equal(result.operation.confirmed?.additionalFeeCentipoints, 4);
  const replay = await store.switch(owner, task.id, payload);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.operation, result.operation);
  assert.equal(sends, 1);
  assert.equal(calls, 1);
});

test('the dispatch transaction enforces a budget enabled during a switch lookup', { skip }, async t => {
  let sends = 0;
  const { pool, task, provider, revision } = await fixture(t, async (url, init) => {
    if (init?.method !== 'GET') sends++;
    return ok(new URL(String(url)).pathname.endsWith('/egress') ? initial : ready);
  });
  const lookup = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const store = new TaskEgressStore(pool, provider, { quoteEgress: async () => {
    lookup.resolve();
    await finish.promise;
    return undefined;
  } });
  const payload = { requestId: 'network-enable-budget', expectedRevision: revision, expectedVersion: 1, egressLineId: targetLine };
  const pending = store.switch(owner, task.id, payload);
  try {
    await Promise.race([lookup.promise, pending.then(() => assert.fail('quote lookup was skipped'))]);
    await new BrowserBudgetStore(pool).set(owner, 0, 100);
  } finally { finish.resolve(); }
  assert.equal((await pending).operation.failureCode, 'workspace_browser_budget_egress_unpriced');
  assert.equal(sends, 0);
});

test('a quote timeout leaves the original switch window open when there is no budget', { skip }, async t => {
  let sends = 0, quoteExpired = false;
  const { pool, task, provider, revision } = await fixture(t, async (url, init) => {
    if (init?.method === 'GET') return ok(new URL(String(url)).pathname.endsWith('/egress') ? initial : ready);
    sends++;
    assert.equal(init?.signal?.aborted, false);
    return ok(switched);
  });
  const store = new TaskEgressStore(pool, provider, { quoteEgress: async (_line, signal) => {
    assert.ok(signal);
    return new Promise(resolve => signal.addEventListener('abort', () => {
      quoteExpired = true;
      resolve(undefined);
    }, { once: true }));
  } });
  const result = await store.switch(owner, task.id, {
    requestId: 'network-quote-timeout', expectedRevision: revision, expectedVersion: 1, egressLineId: targetLine,
  });
  assert.equal(quoteExpired, true);
  assert.equal(result.operation.status, 'applied');
  assert.equal(sends, 1);
});
