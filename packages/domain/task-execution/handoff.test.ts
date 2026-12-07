import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser } from '../../browser/capybrowser.ts';
import { createHumanControl } from '../../browser/human-control.ts';
import type { Principal } from '../../contracts/index.ts';
import { migrate, Repository } from '../../storage/index.ts';
import { assertHandoffNotPending, TaskHandoffStore } from './handoff.ts';
import { TaskExecutionStore } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { role: 'admin', orgId: 'fixture-org', actorId: 'fixture-admin' };
const sessionId = 'sess_fixture_original';
const enterBefore = new Date(Date.now() + 10 * 60_000).toISOString();
const runDeadline = new Date(Date.now() + 20 * 60_000).toISOString();
const url = 'https://capybrowser.app.baizhi.cloud/handoff#fixture-sensitive-one-time-capability';
const idle = { session_id: sessionId, status: 'ready', control_state: 'agent', human_action_status: 'none', expires_at: runDeadline };
const pending = { ...idle, control_state: 'human_action_pending', human_action_status: 'waiting', human_action: { expires_at: enterBefore, url: null } };
const power = { session_id: sessionId, control_state: 'human_action_pending', human_action: { expires_at: enterBefore, url } };

async function fixture(t: TestContext, fetchImpl: typeof fetch) {
  const schema = `handoff_${randomUUID().replaceAll('-', '')}`;
  const owner = new Pool({ connectionString });
  await owner.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await owner.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await owner.end(); }
  });
  await migrate(pool);
  await pool.query(await readFile(new URL('./017-task-handoff.sql', import.meta.url), 'utf8'));
  const repo = new Repository(pool);
  const execution = new TaskExecutionStore(pool);
  const { task } = await repo.createTask(admin, { mode: 'agent', title: 'Fixture', goal: 'Use original run', idempotencyKey: 'fixture-task' });
  const job = await repo.claimJob('fixture-worker', 30, 2);
  assert.ok(job);
  await repo.reserveBrowser(job, 100, 120);
  await repo.updateBrowser(job, { status: 'ready', sessionId, expiresAt: runDeadline });
  await execution.requestPause(admin, task.id, { requestId: 'fixture-pause', expectedRevision: 0 });
  const parked = await execution.park(job);
  const browser = new CapyBrowser({ apiKey: 'fixture_key_only', fetchImpl });
  const provider = createHumanControl(browser);
  return { pool, repo, task, execution, provider, handoff: new TaskHandoffStore(pool, provider), revision: parked.revision };
}

function ok(data: unknown) { return Response.json({ code: 'ok', data }); }

const inProgress = { ...idle, control_state: 'human', human_action_status: 'in_progress',
  human_action: { expires_at: enterBefore } };
const cancelled = { ...idle, human_action_status: 'cancelled' };
const revoked = { ...idle, human_action_status: 'revoked' };

async function lostTerminalFixture(t: TestContext, action: 'cancel' | 'revoke', result: unknown) {
  let current: unknown = idle;
  let beforeNextRead: (() => Promise<void>) | undefined;
  const mutations: string[] = [];
  const setup = await fixture(t, async (request, init) => {
    const path = new URL(String(request)).pathname;
    assert.ok(path.includes(sessionId));
    if (init?.method === 'GET') {
      const response = ok(current);
      const hook = beforeNextRead;
      beforeNextRead = undefined;
      await hook?.();
      return response;
    }
    if (init?.method === 'POST' && path.endsWith('/handoff')) {
      current = pending;
      mutations.push('POST begin');
      return ok(power);
    }
    if (action === 'cancel' && init?.method === 'DELETE' && path.endsWith('/handoff')) {
      current = result;
      mutations.push('DELETE cancel');
      throw new Error('Fixture lost the cancel response');
    }
    if (action === 'revoke' && init?.method === 'POST' && path.endsWith('/handoff/revoke')) {
      current = result;
      mutations.push('POST revoke');
      throw new Error('Fixture lost the revoke response');
    }
    assert.fail(`Unexpected fixture request ${init?.method} ${path}`);
  });
  const issued = await setup.handoff.mutate(admin, setup.task.id, { action: 'begin', requestId: 'fixture-reconcile-begin',
    expectedRevision: setup.revision, expectedStatus: 'none' });
  assert.equal(issued.operation.status, 'applied');
  current = action === 'cancel' ? pending : inProgress;
  const input = action === 'cancel' ? { action, expectedStatus: 'waiting' as const } : {
    action, expectedStatus: 'in_progress' as const, userRequested: true as const,
  };
  const lost = await setup.handoff.mutate(admin, setup.task.id, { ...input, requestId: `fixture-lost-${action}`,
    expectedRevision: setup.revision, expectedExpiresAt: Date.parse(enterBefore) });
  assert.equal(lost.operation.status, 'unknown');
  return { ...setup, mutations, setBeforeNextRead(hook: () => Promise<void>) { beforeNextRead = hook; } };
}

test('pending intent commits before dispatch and serializes API instances without keeping the task lock', { skip }, async t => {
  const out = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let dispatched = 0;
  const setup = await fixture(t, async (request, init) => {
    assert.ok(new URL(String(request)).pathname.includes(sessionId));
    if (init?.method === 'GET') return ok(idle);
    dispatched++;
    out.resolve();
    await release.promise;
    return ok(power);
  });
  const { pool, task, handoff, provider, revision } = setup;
  const otherApi = new TaskHandoffStore(pool, provider);
  const input = { action: 'begin' as const, expectedStatus: 'none' as const, requestId: 'fixture-begin', expectedRevision: revision };
  const sending = handoff.mutate(admin, task.id, input);
  try {
    await Promise.race([out.promise, sending]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='500ms'");
      await client.query('SELECT id FROM cloud_tasks WHERE id=$1 FOR UPDATE', [task.id]);
      await assert.rejects(assertHandoffNotPending(client, task.id), { code: 'task_handoff_pending' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    assert.equal((await otherApi.read({ ...admin, actorId: 'other-admin' }, task.id)).operation?.status, 'pending');
    const lostRace = await otherApi.mutate(admin, task.id, input);
    assert.equal(lostRace.replayed, true);
    assert.equal(lostRace.operation.status, 'pending');
    assert.equal(lostRace.url, undefined);
    await assert.rejects(otherApi.mutate(admin, task.id, { ...input, requestId: 'fixture-competing' }), { code: 'task_handoff_pending' });
  } finally { release.resolve(); }
  const result = await sending;
  assert.equal(result.operation.status, 'applied');
  assert.equal(result.url, url);
  assert.equal(dispatched, 1);
  const replay = await otherApi.mutate(admin, task.id, input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.url, undefined);
  assert.deepEqual(replay.operation, result.operation);
  await assert.rejects(otherApi.mutate({ ...admin, actorId: 'other-admin' }, task.id, input), { code: 'idempotency_conflict' });
  const rows = await pool.query('SELECT to_jsonb(h) AS request FROM cloud_task_handoff_requests h WHERE task_id=$1', [task.id]);
  const events = await pool.query('SELECT data FROM cloud_task_events WHERE task_id=$1', [task.id]);
  assert.equal(JSON.stringify([rows.rows, events.rows]).includes('fixture-sensitive-one-time-capability'), false);
});

test('lost signed reply stays unknown and only a fresh explicit reissue queries the same wait state', { skip }, async t => {
  let current: unknown = idle;
  const writes: string[] = [];
  const { handoff, task, revision } = await fixture(t, async (request, init) => {
    const path = new URL(String(request)).pathname;
    assert.ok(path.includes(sessionId));
    if (init?.method === 'GET') return ok(current);
    writes.push(path);
    if (path.endsWith('/handoff')) {
      current = pending;
      throw new Error(url);
    }
    return ok(power);
  });
  const issue = { action: 'begin' as const, expectedStatus: 'none' as const, requestId: 'fixture-first', expectedRevision: revision };
  const lost = await handoff.mutate(admin, task.id, issue);
  assert.equal(lost.operation.status, 'unknown');
  assert.equal(lost.url, undefined);
  assert.equal(JSON.stringify(lost).includes('fixture-sensitive-one-time-capability'), false);
  const updated = await handoff.read(admin, task.id);
  assert.equal(updated.handoff?.status, 'waiting');
  assert.equal(updated.handoff?.expiresAt, Date.parse(enterBefore));
  assert.equal(updated.operation?.status, 'unknown');
  assert.equal((await handoff.mutate(admin, task.id, issue)).replayed, true);
  await assert.rejects(handoff.mutate(admin, task.id, { ...issue, requestId: 'fixture-duplicate' }), { code: 'task_handoff_unconfirmed' });
  const replacement = await handoff.mutate(admin, task.id, { action: 'reissue', expectedStatus: 'waiting', expectedRevision: revision,
    requestId: 'fixture-reissue', expectedExpiresAt: Date.parse(enterBefore) });
  assert.equal(replacement.operation.status, 'applied');
  assert.equal(replacement.url, url);
  assert.deepEqual(writes.map(path => path.split('/').at(-1)), ['handoff', 'reissue']);
});

test('lost cancel/revoke replies reconcile only from the exact live result on the latest original session', { skip }, async t => {
  await t.test('cancelled waiting state confirms cancellation and permits a new begin', async sub => {
    const { pool, task, handoff, revision, mutations } = await lostTerminalFixture(sub, 'cancel', cancelled);
    const read = await handoff.read(admin, task.id);
    assert.equal(read.handoff?.sessionStatus, 'ready');
    assert.equal(read.handoff?.sessionExpiresAt, Date.parse(runDeadline));
    assert.equal(read.handoff?.status, 'cancelled');
    assert.equal(read.handoff?.controlState, 'agent');
    assert.equal(read.operation?.action, 'cancel');
    assert.equal(read.operation?.status, 'applied');
    assert.equal(read.operation?.resultStatus, 'cancelled');
    assert.equal(read.operation?.controlState, 'agent');
    assert.equal(read.operation?.failureCode, undefined);
    assert.equal(JSON.stringify(read).includes(url), false);
    assert.deepEqual(mutations, ['POST begin', 'DELETE cancel']);
    const events = await pool.query<{ type: string; data: { action?: string; status?: string } }>(
      `SELECT type,data FROM cloud_task_events WHERE task_id=$1 AND type IN ('task.handoff.unknown','task.handoff.applied')`, [task.id]);
    assert.ok(events.rows.some(event => event.type === 'task.handoff.unknown' && event.data.action === 'cancel'));
    assert.ok(events.rows.some(event => event.type === 'task.handoff.applied' && event.data.action === 'cancel'));

    const next = await handoff.mutate(admin, task.id, { action: 'begin', requestId: 'fixture-rebegin-after-cancel',
      expectedRevision: revision, expectedStatus: 'cancelled' });
    assert.equal(next.operation.status, 'applied');
    assert.deepEqual(mutations, ['POST begin', 'DELETE cancel', 'POST begin']);
  });

  await t.test('revoked in-progress state confirms explicit revocation on the original session', async sub => {
    const { pool, task, handoff, mutations } = await lostTerminalFixture(sub, 'revoke', revoked);
    const read = await handoff.read(admin, task.id);
    assert.equal(read.handoff?.status, 'revoked');
    assert.equal(read.handoff?.controlState, 'agent');
    assert.equal(read.operation?.action, 'revoke');
    assert.equal(read.operation?.status, 'applied');
    assert.equal(read.operation?.resultStatus, 'revoked');
    assert.equal(read.operation?.controlState, 'agent');
    assert.equal(read.operation?.expiresAt, undefined);
    assert.deepEqual(mutations, ['POST begin', 'POST revoke']);
    const events = await pool.query<{ type: string; data: { action?: string; status?: string } }>(
      `SELECT type,data FROM cloud_task_events WHERE task_id=$1 AND type='task.handoff.applied'`, [task.id]);
    assert.ok(events.rows.some(event => event.data.action === 'revoke' && event.data.status === 'applied'));
  });

  for (const [name, action, result] of [
    ['ordinary return cannot prove revoke', 'revoke', { ...idle, human_action_status: 'completed' }],
    ['cancel must match cancelled', 'cancel', revoked],
    ['revoke must match revoked', 'revoke', cancelled],
    ['agent control must be confirmed', 'cancel', { ...cancelled, control_state: 'none' }],
    ['the original provider session must be ready and live', 'revoke', { ...revoked, status: 'stopping' }],
    ['the provider session identifier must match', 'cancel', { ...cancelled, session_id: 'fixture-other-session' }],
    ['the provider session must not be expired', 'revoke', { ...revoked, expires_at: new Date(Date.now() - 1_000).toISOString() }],
  ] as const) await t.test(name, async sub => {
    const { task, handoff, mutations } = await lostTerminalFixture(sub, action, result);
    const read = await handoff.read(admin, task.id);
    assert.equal(read.operation?.status, 'unknown');
    assert.equal(read.operation?.resultStatus, undefined);
    assert.equal(read.operation?.failureCode, 'cloud_browser_provider_unreachable');
    assert.deepEqual(mutations, action === 'cancel' ? ['POST begin', 'DELETE cancel'] : ['POST begin', 'POST revoke']);
  });

  await t.test('a newer ledger entry prevents reconciling the older cancellation', async sub => {
    const { pool, task, handoff, revision, mutations, setBeforeNextRead } = await lostTerminalFixture(sub, 'cancel', cancelled);
    setBeforeNextRead(async () => {
      await pool.query(`INSERT INTO cloud_task_handoff_requests
        (task_id,request_id,actor_id,session_id,action,expected_revision,expected_status,deadline_at,status,failure_code)
        VALUES($1,'fixture-newer-action',$2,$3,'begin',$4,'cancelled',clock_timestamp()+interval '22 seconds','unknown','task_handoff_unconfirmed')`,
      [task.id, admin.actorId, sessionId, revision]);
    });
    const read = await handoff.read(admin, task.id);
    assert.equal(read.operation?.requestId, 'fixture-newer-action');
    assert.equal(read.operation?.status, 'unknown');
    const old = await pool.query<{ status: string }>(`SELECT status FROM cloud_task_handoff_requests
      WHERE task_id=$1 AND request_id='fixture-lost-cancel'`, [task.id]);
    assert.deepEqual(old.rows, [{ status: 'unknown' }]);
    assert.deepEqual(mutations, ['POST begin', 'DELETE cancel']);
  });

  await t.test('a released local reservation prevents reconciling a stale provider cancellation', async sub => {
    const { pool, task, handoff, mutations } = await lostTerminalFixture(sub, 'cancel', cancelled);
    await pool.query("UPDATE cloud_browser_runs SET status='release_pending' WHERE task_id=$1", [task.id]);
    const read = await handoff.read(admin, task.id);
    assert.equal(read.operation?.status, 'unknown');
    assert.equal(read.handoff?.status, 'cancelled');
    assert.deepEqual(mutations, ['POST begin', 'DELETE cancel']);
  });
});

test('expired pending reservation is reconciled from the original session and local scope and lifecycle are fenced', { skip }, async t => {
  let reads = 0;
  const { pool, task, handoff, revision } = await fixture(t, async (request, init) => {
    assert.equal(init?.method, 'GET');
    assert.equal(new URL(String(request)).pathname.split('/').at(-1), sessionId);
    reads++;
    return ok(pending);
  });
  const input = { action: 'begin' as const, expectedStatus: 'none' as const, requestId: 'fixture-orphan', expectedRevision: revision };
  await pool.query(`INSERT INTO cloud_task_handoff_requests
    (task_id,request_id,actor_id,session_id,action,expected_revision,expected_status,deadline_at)
    VALUES($1,$2,$3,$4,'begin',$5,'none',clock_timestamp()-interval '1 second')`,
  [task.id, input.requestId, admin.actorId, sessionId, revision]);
  await assert.rejects(handoff.read({ ...admin, role: 'external' }, task.id), { code: 'permission_denied' });
  await assert.rejects(handoff.read({ ...admin, orgId: 'different' }, task.id), { code: 'task_not_found' });
  assert.equal(reads, 0);
  const view = await handoff.read(admin, task.id);
  assert.equal(view.handoff?.status, 'waiting');
  assert.equal(view.operation?.status, 'unknown');
  assert.equal((await handoff.mutate(admin, task.id, input)).url, undefined);
  await assert.rejects(handoff.mutate(admin, task.id, { ...input, requestId: 'fixture-wrong-version', expectedRevision: revision + 1 }),
    { code: 'task_execution_changed' });
  await assert.rejects(handoff.mutate(admin, task.id, { ...input, action: 'revoke', expectedStatus: 'in_progress', requestId: 'fixture-no-consent' }),
    { code: 'invalid_args' });
  await pool.query(`INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload) VALUES($1,$2,'close','fixture-close','{}')`, [randomUUID(), task.id]);
  await assert.rejects(handoff.mutate(admin, task.id, { ...input, requestId: 'fixture-conflict' }), { code: 'task_closing' });
  assert.equal(reads, 1);
});

test('an expired unsent cancellation stays unknown despite a prior cancellation on the same session', { skip }, async t => {
  let reads = 0;
  const { pool, task, handoff, revision } = await fixture(t, async (request, init) => {
    assert.equal(init?.method, 'GET');
    assert.equal(new URL(String(request)).pathname, `/openapi/v1/browser/sessions/${sessionId}`);
    reads++;
    return ok(cancelled);
  });
  const previous = await handoff.read(admin, task.id);
  assert.equal(previous.handoff?.status, 'cancelled');
  assert.equal(previous.operation, null);

  const requestId = 'fixture-unsent-cancellation';
  await pool.query(`INSERT INTO cloud_task_handoff_requests
    (task_id,request_id,actor_id,session_id,action,expected_revision,expected_status,expected_expires_at,deadline_at)
    VALUES($1,$2,$3,$4,'cancel',$5,'waiting',$6,clock_timestamp()-interval '1 second')`,
  [task.id, requestId, admin.actorId, sessionId, revision, Date.parse(enterBefore)]);

  for (let attempt = 0; attempt < 2; attempt++) {
    const view = await handoff.read(admin, task.id);
    assert.equal(view.handoff?.status, 'cancelled');
    assert.equal(view.operation?.requestId, requestId);
    assert.equal(view.operation?.status, 'unknown');
    assert.equal(view.operation?.failureCode, 'task_handoff_unconfirmed');
    assert.equal(view.operation?.resultStatus, undefined);
  }
  assert.equal(reads, 3);
  const events = await pool.query(`SELECT type FROM cloud_task_events WHERE task_id=$1
    AND type IN ('task.handoff.unknown','task.handoff.applied')`, [task.id]);
  assert.deepEqual(events.rows, [{ type: 'task.handoff.unknown' }]);
});

test('a successful mutation response is not a cancel or revoke receipt without fresh original-session evidence', { skip }, async t => {
  for (const action of ['cancel', 'revoke'] as const) await t.test(action, async sub => {
    const originalPath = `/openapi/v1/browser/sessions/${sessionId}`;
    const mutationPath = `${originalPath}/handoff${action === 'revoke' ? '/revoke' : ''}`;
    const active = action === 'cancel' ? pending : inProgress;
    const unconfirmed = action === 'cancel' ? active : { ...idle, human_action_status: 'completed' };
    const terminal = action === 'cancel' ? cancelled : revoked;
    let current: unknown = active;
    let loseConfirmation = false;
    const calls: string[] = [];
    const { pool, handoff, task, revision } = await fixture(sub, async (request, init) => {
      const path = new URL(String(request)).pathname;
      calls.push(`${init?.method} ${path}`);
      if (init?.method === 'GET') {
        assert.equal(path, originalPath);
        if (loseConfirmation) {
          loseConfirmation = false;
          throw new Error('Fixture lost the confirmation read');
        }
        return ok(current);
      }
      assert.equal(path, mutationPath);
      assert.equal(init?.method, action === 'cancel' ? 'DELETE' : 'POST');
      if (action === 'revoke') assert.deepEqual(JSON.parse(String(init?.body)), { user_requested: true });
      current = unconfirmed;
      loseConfirmation = action === 'cancel';
      return ok({ session_id: sessionId, control_state: 'agent' });
    });
    const input = { action, requestId: `fixture-confirm-${action}`, expectedRevision: revision,
      expectedStatus: action === 'cancel' ? 'waiting' as const : 'in_progress' as const, expectedExpiresAt: Date.parse(enterBefore),
      ...(action === 'revoke' ? { userRequested: true } : {}) };
    const result = await handoff.mutate(admin, task.id, input);
    const readCall = `GET ${originalPath}`;
    const mutationCall = `${action === 'cancel' ? 'DELETE' : 'POST'} ${mutationPath}`;
    assert.deepEqual(calls, [readCall, mutationCall, readCall]);
    assert.equal(result.operation.status, 'unknown');
    assert.equal(result.operation.resultStatus, undefined);
    assert.equal(result.url, undefined);
    const replay = await handoff.mutate(admin, task.id, input);
    assert.deepEqual(replay, { operation: result.operation, replayed: true });
    assert.deepEqual(calls, [readCall, mutationCall, readCall]);

    const before = await handoff.read(admin, task.id);
    assert.equal(before.handoff?.status, unconfirmed.human_action_status);
    assert.equal(before.operation?.status, 'unknown');
    assert.equal(before.operation?.resultStatus, undefined);
    current = terminal;
    const confirmed = await handoff.read(admin, task.id);
    assert.equal(confirmed.handoff?.status, terminal.human_action_status);
    assert.equal(confirmed.handoff?.controlState, 'agent');
    assert.equal(confirmed.operation?.requestId, input.requestId);
    assert.equal(confirmed.operation?.status, 'applied');
    assert.equal(confirmed.operation?.resultStatus, terminal.human_action_status);
    assert.deepEqual(await handoff.mutate(admin, task.id, input), { operation: confirmed.operation, replayed: true });
    assert.deepEqual(calls, [readCall, mutationCall, readCall, readCall, readCall]);
    const events = await pool.query<{ type: string }>(`SELECT type FROM cloud_task_events
      WHERE task_id=$1 AND data->>'action'=$2 ORDER BY id`, [task.id, action]);
    assert.deepEqual(events.rows.map(row => row.type), ['task.handoff.pending', 'task.handoff.unknown', 'task.handoff.applied']);
  });
});

test('queued close permits explicit cancel/revoke with an exact expiry while new issuance and running close remain fenced', { skip }, async t => {
  for (const action of ['cancel', 'revoke'] as const) await t.test(action, async sub => {
    const human = action === 'cancel' ? pending : inProgress;
    let current: unknown = human;
    const dispatches: string[] = [];
    const { pool, task, handoff, revision } = await fixture(sub, async (request, init) => {
      const path = new URL(String(request)).pathname;
      assert.ok(path.includes(sessionId));
      if (init?.method === 'GET') return ok(current);
      dispatches.push(`${init?.method} ${path.split('/').at(-1)}`);
      current = action === 'cancel' ? cancelled : revoked;
      return ok({ session_id: sessionId, control_state: 'agent' });
    });
    const closeId = randomUUID();
    await pool.query("INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload) VALUES($1,$2,'close','fixture-close','{}')", [closeId, task.id]);
    if (action === 'revoke') {
      await pool.query("UPDATE cloud_tasks SET worker_id='deferred-close-worker',lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1", [task.id]);
      await pool.query("UPDATE cloud_browser_runs SET status='release_pending' WHERE task_id=$1", [task.id]);
    }
    const view = await handoff.read(admin, task.id);
    assert.equal(view.closing, true);
    assert.equal(view.available, true);
    assert.equal(view.handoff?.status, human.human_action_status);
    const common = { expectedRevision: revision };
    const expiry = { expectedExpiresAt: Date.parse(enterBefore) };
    await assert.rejects(handoff.mutate(admin, task.id, { ...common, action: 'begin', expectedStatus: 'none', requestId: 'close-no-begin' }),
      { code: 'task_closing' });
    await assert.rejects(handoff.mutate(admin, task.id, { ...common, ...expiry, action: 'reissue', expectedStatus: 'waiting', requestId: 'close-no-reissue' }),
      { code: 'task_closing' });
    const recovery = { ...common, action, expectedStatus: action === 'cancel' ? 'waiting' as const : 'in_progress' as const,
      requestId: 'close-human-recovery', ...(action === 'revoke' ? { userRequested: true } : {}) };
    await assert.rejects(handoff.mutate(admin, task.id, recovery), { code: 'invalid_args' });
    await pool.query("UPDATE cloud_jobs SET status='running' WHERE id=$1", [closeId]);
    assert.equal((await handoff.read(admin, task.id)).available, false);
    await assert.rejects(handoff.mutate(admin, task.id, { ...recovery, ...expiry }), { code: 'task_handoff_unavailable' });
    await pool.query("UPDATE cloud_jobs SET status='queued' WHERE id=$1", [closeId]);
    assert.deepEqual(dispatches, []);
    const done = await handoff.mutate(admin, task.id, { ...recovery, ...expiry });
    assert.equal(done.operation.status, 'applied');
    assert.equal(done.operation.resultStatus, action === 'cancel' ? 'cancelled' : 'revoked');
    assert.equal(done.url, undefined);
    assert.deepEqual(dispatches, [action === 'cancel' ? 'DELETE handoff' : 'POST revoke']);
  });
});

test('ready publishing preparation projects pause and only enables the original browser handoff', { skip }, async t => {
  let reads = 0;
  const writes: string[] = [];
  let human: unknown = idle;
  const { pool, task, execution, handoff, revision } = await fixture(t, async (request, init) => {
    assert.ok(new URL(String(request)).pathname.includes(sessionId));
    if (init?.method === 'GET') { reads++; return ok(human); }
    if (init?.method === 'DELETE') {
      writes.push('cancel');
      human = cancelled;
      return ok({ session_id: sessionId, control_state: 'agent' });
    }
    assert.equal(init?.method, 'POST');
    writes.push('begin');
    human = pending;
    return ok(power);
  });
  const draftId = randomUUID(), accountId = randomUUID();
  await pool.query("UPDATE cloud_jobs SET status='done' WHERE task_id=$1 AND kind='agent'", [task.id]);
  await pool.query("UPDATE cloud_tasks SET mode='external',purpose='publication_prepare' WHERE id=$1", [task.id]);
  await pool.query(`INSERT INTO publishing_accounts(id,org_id,platform_id,platform_account_id,profile_id,display_name,identity_job_id,verified_at)
    SELECT $2,$3,'toutiao','fixture-author','fixture-profile','Fixture account',id,clock_timestamp() FROM cloud_jobs WHERE task_id=$1`,
  [task.id, accountId, admin.orgId]);
  await pool.query(`INSERT INTO publishing_drafts(id,org_id,account_id,created_by,create_key,create_hash,content)
    VALUES($1,$2,$3,$4,'fixture-draft','fixture-hash','{"title":"Fixture","body":"Original content","bodyFormat":"plain"}')`,
  [draftId, admin.orgId, accountId, admin.actorId]);

  const projection = await execution.get(admin, task.id);
  assert.equal(projection?.phase, 'paused');
  assert.equal(projection.revision, revision);
  assert.equal(await execution.get({ ...admin, orgId: 'foreign' }, task.id), null);
  const input = { action: 'begin' as const, expectedRevision: revision, expectedStatus: 'none' as const, requestId: 'fixture-managed-handoff' };
  const control = { expectedRevision: revision, requestId: 'fixture-managed-control' };
  await assert.rejects(execution.requestPause(admin, task.id, control), { code: 'task_control_unavailable' });
  await assert.rejects(execution.requestResume(admin, task.id, control), { code: 'task_control_unavailable' });
  assert.equal((await handoff.read(admin, task.id)).available, false);
  await assert.rejects(handoff.mutate(admin, task.id, input), { code: 'task_handoff_unavailable' });
  assert.equal(reads, 0);
  assert.deepEqual(writes, []);

  await pool.query(`INSERT INTO publishing_preparations(task_id,draft_id,org_id,content_revision)
    VALUES($1,$2,$3,1)`, [task.id, draftId, admin.orgId]);
  assert.equal((await handoff.read(admin, task.id)).available, false);
  await pool.query("UPDATE publishing_preparations SET state='ready',editor_target_id='fixture-editor-target' WHERE task_id=$1", [task.id]);
  const otherActor = { ...admin, actorId: 'other-admin' };
  await assert.rejects(handoff.read(otherActor, task.id), { code: 'task_not_found' });
  await assert.rejects(handoff.mutate(otherActor, task.id, input), { code: 'task_not_found' });
  assert.equal(reads, 0);
  assert.deepEqual(writes, []);
  assert.equal((await handoff.read(admin, task.id)).available, true);
  assert.equal((await handoff.mutate(admin, task.id, input)).operation.status, 'applied');
  const waiting = { ...input, expectedStatus: 'waiting' as const, expectedExpiresAt: Date.parse(enterBefore) };
  await pool.query("UPDATE publishing_drafts SET revision=2 WHERE id=$1", [draftId]);
  await assert.rejects(handoff.mutate(admin, task.id, { ...waiting, action: 'reissue', requestId: 'fixture-edited-draft' }),
    { code: 'publishing_preparation_unavailable' });
  await pool.query("UPDATE publishing_drafts SET revision=1 WHERE id=$1", [draftId]);
  await pool.query("UPDATE publishing_accounts SET archived=true WHERE id=$1", [accountId]);
  await assert.rejects(handoff.mutate(admin, task.id, { ...waiting, action: 'reissue', requestId: 'fixture-archived-account' }),
    { code: 'publishing_preparation_unavailable' });
  const cancellation = await handoff.mutate(admin, task.id, { ...waiting, action: 'cancel', requestId: 'fixture-cancel-handoff' });
  assert.equal(cancellation.operation.resultStatus, 'cancelled');
  assert.deepEqual(writes, ['begin','cancel']);
  assert.equal((await execution.get(admin, task.id))?.phase, 'paused');
});

test('a timed-out handoff reservation allows explicit close without exposing the late grant', { skip }, async t => {
  const entered = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
  let mutations = 0;
  const { repo, pool, task, handoff, revision } = await fixture(t, async (_request, init) => {
    if (init?.method === 'GET') return ok(idle);
    mutations++;
    entered.resolve();
    await reply.promise;
    return ok(power);
  });
  const input = { action: 'begin' as const, expectedStatus: 'none' as const,
    requestId: 'finish-after-timeout', expectedRevision: revision };
  const sending = handoff.mutate(admin, task.id, input);
  try {
    await Promise.race([entered.promise, sending]);
    const close = { kind: 'close' as const, requestId: 'finish-original', payload: { status: 'cancelled' } };
    await assert.rejects(repo.enqueue(admin, task.id, close), { code: 'task_handoff_pending' });
    await pool.query(`UPDATE cloud_task_handoff_requests SET deadline_at=clock_timestamp()-interval '1 second'
      WHERE task_id=$1 AND request_id=$2`, [task.id, input.requestId]);
    const queued = await repo.enqueue(admin, task.id, close);
    assert.equal(queued.status, 'queued');
    const ownedClose = await repo.claimJob('fixture-closing-worker', 30, 2);
    assert.equal(ownedClose?.id, queued.id);
    assert.equal((await repo.getBrowser(task.id))?.sessionId, sessionId);
  } finally { reply.resolve(); }
  const result = await sending;
  assert.equal(result.operation.status, 'unknown');
  assert.equal(result.operation.failureCode, 'task_handoff_unconfirmed');
  assert.equal(result.url, undefined);
  const replay = await handoff.mutate(admin, task.id, input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.operation.status, 'unknown');
  assert.equal(mutations, 1);
  const events = await pool.query("SELECT type FROM cloud_task_events WHERE task_id=$1 AND type LIKE 'task.handoff.%' ORDER BY id", [task.id]);
  assert.deepEqual(events.rows.map(row => row.type), ['task.handoff.pending', 'task.handoff.unknown']);
});
