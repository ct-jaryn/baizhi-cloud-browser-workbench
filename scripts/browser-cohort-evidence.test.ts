import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { CapyBrowser, BrowserRun } from '../packages/browser/index.ts';
import type { Principal } from '../packages/contracts/index.ts';
import { Repository, migrate } from '../packages/storage/index.ts';
import { createBrowserCohortObserver } from './browser-cohort-evidence.ts';
import type { BrowserCohortExpected } from './browser-cohort-evidence.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: randomUUID(), actorId: 'external-cohort-fixture', role: 'external' };
const providerMarker = 'private-fixture-session';
const controlSecret = 'private-fixture-credential';
const makeGrant = (id: string) => 'cgr_' + createHash('sha256').update(id).digest('hex').slice(0, 32);

type Fixture = {
  pool: Pool;
  repo: Repository;
  createTask: (principal: Principal, runId: string, options?: { purpose?: string; delegated?: boolean }) => Promise<string>;
  addRun: (taskId: string, sessionId: string | null, status: string, slot: number | null, expired?: boolean) => Promise<void>;
  setGrant: (taskId: string, sessionId: string, options?: { grantId?: string; revision?: number; state?: string }) => Promise<void>;
  addEvent: (taskId: string, status: string, type?: string) => Promise<void>;
};

async function fixture(t: TestContext): Promise<Fixture> {
  const schema = 'browser_cohort_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, max: 1 });
  await control.query('CREATE SCHEMA ' + schema);
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, max: 4 });
  await migrate(pool);
  const repo = new Repository(pool);
  t.after(async () => {
    await pool.end();
    await control.query('DROP SCHEMA ' + schema + ' CASCADE');
    await control.end();
  });

  async function createTask(principal: Principal, runId: string, options: { purpose?: string; delegated?: boolean } = {}) {
    const idempotencyKey = `browser-smoke:${runId}`;
    const { task } = await repo.createTask(principal, { title: 'Cohort fixture', goal: 'Read-only browser cohort test',
      mode: 'external', idempotencyKey });
    await pool.query(`UPDATE cloud_tasks SET status='running',worker_id='cohort-worker-one',
      lease_until=clock_timestamp()+interval '30 minutes' WHERE id=$1`, [task.id]);
    if (options.purpose) await pool.query('UPDATE cloud_tasks SET purpose=$2 WHERE id=$1', [task.id, options.purpose]);
    if (options.delegated) await pool.query('UPDATE cloud_tasks SET external_model_delegated=true WHERE id=$1', [task.id]);
    return task.id;
  }

  async function addRun(taskId: string, sessionId: string | null, status: string, slot: number | null, expired = false) {
    await pool.query(`INSERT INTO cloud_browser_runs(task_id,slot,status,create_key,max_seconds,session_id,expires_at,create_dispatched)
      VALUES($1,$2,$3,$4,900,$5,CASE WHEN $6 THEN clock_timestamp()-interval '1 second'
        ELSE clock_timestamp()+interval '30 minutes' END,true)`, [taskId, slot, status, randomUUID(), sessionId, expired]);
    if (sessionId && status === 'ready') await setGrant(taskId, sessionId);
  }

  async function setGrant(taskId: string, sessionId: string, { grantId = makeGrant(sessionId), revision = 4, state = 'connected' } = {}) {
    const receipt = { revision, sessionId, state, grantId, credentialBinding: controlSecret };
    await pool.query(`INSERT INTO cloud_browser_control_grants(task_id,session_id,revision,receipt)
      VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(task_id) DO UPDATE
      SET session_id=EXCLUDED.session_id,revision=EXCLUDED.revision,receipt=EXCLUDED.receipt`,
    [taskId, sessionId, revision, JSON.stringify(receipt)]);
  }

  async function addEvent(taskId: string, status: string, type = 'browser.updated') {
    await pool.query('INSERT INTO cloud_task_events(task_id,type,data) VALUES($1,$2,$3::jsonb)',
      [taskId, type, JSON.stringify({ status })]);
  }

  return { pool, repo, createTask, addRun, setGrant, addEvent };
}

function fakeProvider(states: Map<string, BrowserRun['status']>, { failures = new Set<string>(), wait = 0,
  expired = new Set<string>(), human = new Set<string>(), grants = new Map<string, string>(),
  runtime = new Map<string, string>(), grantPhases = new Map<string, string>(), onRead = async (_id: string) => {} } = {}) {
  const calls: string[] = [];
  let active = 0;
  let peak = 0;
  const provider: Pick<CapyBrowser, 'getRunDetails'> = {
    async getRunDetails(id, signal) {
      calls.push(id);
      active++;
      peak = Math.max(peak, active);
      try {
        if (wait) await delay(wait, undefined, { signal });
        if (failures.has(id)) throw new Error('fixture secret: ' + id + ' ' + providerMarker);
        const status = states.get(id);
        if (!status) throw new Error('unknown fixture session');
        const result = { session_id: id, status,
          ...(status === 'ready' ? {
            expires_at: new Date(Date.now() + (expired.has(id) ? -1 : 600_000)).toISOString(),
            control_state: human.has(id) ? 'human' : 'agent',
            human_action_status: human.has(id) ? 'in_progress' : 'none',
            control_grant: { id: grants.get(id) ?? makeGrant(id), phase: grantPhases.get(id) ?? 'claimed' },
          } : {}),
          ...(runtime.has(id) ? { runtime_connection: { state: runtime.get(id) } } : {}),
          cdp_url: 'wss://fixture.invalid/private-control-address',
        };
        await onRead(id);
        return result;
      } finally { active--; }
    },
  };
  return { provider, calls, peak: () => peak };
}

test('binds first-round original sessions, verifies provider state, and detects local non-ready transitions', { skip, timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const batchId = randomUUID();
  const readyRunId = randomUUID(), releasedRunId = randomUUID(), mismatchRunId = randomUUID();
  const readyTaskId = await f.createTask(owner, readyRunId);
  const releasedTaskId = await f.createTask(owner, releasedRunId);
  const mismatchTaskId = await f.createTask(owner, mismatchRunId);
  const purposeRunId = randomUUID(), purposeTaskId = await f.createTask(owner, purposeRunId, { purpose: 'knowledge_preview' });
  const delegatedRunId = randomUUID(), delegatedTaskId = await f.createTask(owner, delegatedRunId, { delegated: true });
  const readySession = `${providerMarker}-ready`;
  const releasedSession = `${providerMarker}-released`;
  const mismatchSession = `${providerMarker}-mismatch`;
  await f.addRun(readyTaskId, readySession, 'ready', 1);
  await f.addRun(releasedTaskId, releasedSession, 'released', null);
  await f.addRun(mismatchTaskId, mismatchSession, 'ready', 2);
  await f.addRun(purposeTaskId, `${providerMarker}-purpose`, 'ready', 3);
  await f.addRun(delegatedTaskId, `${providerMarker}-delegated`, 'ready', 4);
  await f.addEvent(readyTaskId, 'starting');
  await f.addEvent(readyTaskId, 'ready');

  const before = await f.pool.query(`SELECT (SELECT count(*) FROM cloud_tasks) AS tasks,
    (SELECT count(*) FROM cloud_browser_runs) AS runs,(SELECT count(*) FROM cloud_task_events) AS events`);
  const states = new Map<string, BrowserRun['status']>([
    [readySession, 'ready'], [releasedSession, 'released'], [mismatchSession, 'starting'],
  ]);
  const source = fakeProvider(states);
  const observe = createBrowserCohortObserver(f.pool, source.provider, batchId);
  const expected = [
    { taskId: readyTaskId, runId: readyRunId }, { taskId: releasedTaskId, runId: releasedRunId },
    { taskId: mismatchTaskId, runId: mismatchRunId }, { taskId: purposeTaskId, runId: purposeRunId },
    { taskId: delegatedTaskId, runId: delegatedRunId },
  ];
  const first = await observe(expected);
  assert.deepEqual(first.sessions.map(item => item.state), ['ready', 'released', 'other', 'other', 'other']);
  assert.deepEqual(source.calls, [readySession, releasedSession, mismatchSession]);
  assert.ok(first.sessions.every(item => !item.fingerprint?.includes(providerMarker)));
  assert.ok(first.sessions[0]?.fingerprint && /^[0-9a-f]{64}$/.test(first.sessions[0].continuity ?? ''));
  assert.equal(first.sessions[3]?.fingerprint, undefined);
  assert.equal(first.sessions[4]?.continuity, undefined);
  assert.ok(!JSON.stringify(first).includes(readySession));
  assert.ok(!JSON.stringify(first).includes(releasedSession));
  assert.ok(!JSON.stringify(first).includes(mismatchSession));

  const again = await observe(expected);
  assert.equal(again.sessions[0]?.fingerprint, first.sessions[0]?.fingerprint);
  assert.equal(again.sessions[0]?.continuity, first.sessions[0]?.continuity);
  const afterReadOnlyObservations = await f.pool.query(`SELECT (SELECT count(*) FROM cloud_tasks) AS tasks,
    (SELECT count(*) FROM cloud_browser_runs) AS runs,(SELECT count(*) FROM cloud_task_events) AS events`);
  assert.deepEqual(afterReadOnlyObservations.rows, before.rows);
  await f.pool.query("UPDATE cloud_tasks SET worker_id='cohort-worker-two' WHERE id=$1", [readyTaskId]);
  const afterWorkerChange = await observe(expected);
  assert.equal(afterWorkerChange.sessions[0]?.state, 'ready');
  assert.equal(afterWorkerChange.sessions[0]?.fingerprint, first.sessions[0]?.fingerprint);
  assert.notEqual(afterWorkerChange.sessions[0]?.continuity, first.sessions[0]?.continuity);
  await f.addEvent(readyTaskId, 'starting');
  await f.addEvent(readyTaskId, 'ready');
  const afterTransition = await observe(expected);
  assert.equal(afterTransition.sessions[0]?.state, 'ready');
  assert.equal(afterTransition.sessions[0]?.fingerprint, first.sessions[0]?.fingerprint);
  assert.notEqual(afterTransition.sessions[0]?.continuity, afterWorkerChange.sessions[0]?.continuity);
});

test('a new claimed control grant changes continuity on the same session and worker', { skip, timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const runId = randomUUID(), taskId = await f.createTask(owner, runId);
  const sessionId = `${providerMarker}-same-worker`;
  const expected = [{ taskId, runId }];
  await f.addRun(taskId, sessionId, 'ready', 1);
  const grants = new Map<string, string>();
  const runtime = new Map([[sessionId, 'connected']]);
  const phases = new Map<string, string>();
  const source = fakeProvider(new Map([[sessionId, 'ready']]), { grants, runtime, grantPhases: phases });
  const observe = createBrowserCohortObserver(f.pool, source.provider, randomUUID());
  const first = await observe(expected);
  assert.equal(first.sessions[0]?.state, 'ready');
  assert.deepEqual((await observe(expected)).sessions, first.sessions);

  const replacement = makeGrant('replacement-' + sessionId);
  grants.set(sessionId, replacement);
  assert.equal((await observe(expected)).sessions[0]?.state, 'other', 'provider grant and local connection must agree');
  await f.setGrant(taskId, sessionId, { grantId: replacement, revision: 8 });
  const reconnected = await observe(expected);
  assert.equal(reconnected.sessions[0]?.state, 'ready');
  assert.equal(reconnected.sessions[0]?.fingerprint, first.sessions[0]?.fingerprint);
  assert.notEqual(reconnected.sessions[0]?.continuity, first.sessions[0]?.continuity);
  runtime.set(sessionId, 'recovering');
  assert.equal((await observe(expected)).sessions[0]?.state, 'other');
  runtime.set(sessionId, 'connected');
  phases.set(sessionId, 'awaiting_first_connection');
  assert.equal((await observe(expected)).sessions[0]?.state, 'other');
  const serialized = JSON.stringify(reconnected);
  for (const privateValue of [replacement, sessionId, controlSecret, 'private-control-address']) {
    assert.ok(!serialized.includes(privateValue));
  }
});

test('does not count a connection that is replaced during a provider observation', { skip, timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const runId = randomUUID(), taskId = await f.createTask(owner, runId);
  const sessionId = `${providerMarker}-racing`;
  await f.addRun(taskId, sessionId, 'ready', 1);
  const replacement = makeGrant('mid-observation-' + sessionId);
  const source = fakeProvider(new Map([[sessionId, 'ready']]), { async onRead() {
    // The provider result was assembled from the original claimed grant before reissuing.
    await f.setGrant(taskId, sessionId, { grantId: replacement, revision: 8 });
  } });
  const result = await createBrowserCohortObserver(f.pool, source.provider, randomUUID())([{ taskId, runId }]);
  assert.equal(result.sessions[0]?.state, 'other');
  assert.deepEqual(source.calls, [sessionId]);
});

test('refuses legacy, unconnected and inconsistent control evidence without consulting the provider', { skip, timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const expected: BrowserCohortExpected[] = [];
  const statuses = new Map<string, BrowserRun['status']>();
  for (const [index, setup] of [
    (taskId: string) => f.pool.query('DELETE FROM cloud_browser_control_grants WHERE task_id=$1', [taskId]),
    (taskId: string) => f.pool.query("UPDATE cloud_browser_control_grants SET receipt=receipt-'grantId' WHERE task_id=$1", [taskId]),
    (taskId: string, sessionId: string) => f.setGrant(taskId, sessionId, { state: 'connecting' }),
    (taskId: string) => f.pool.query('UPDATE cloud_browser_control_grants SET revision=revision+1 WHERE task_id=$1', [taskId]),
    (taskId: string) => f.pool.query("UPDATE cloud_browser_control_grants SET session_id='unrelated' WHERE task_id=$1", [taskId]),
  ].entries()) {
    const runId = randomUUID(), taskId = await f.createTask(owner, runId);
    const sessionId = `${providerMarker}-incomplete-${index}`;
    await f.addRun(taskId, sessionId, 'ready', index + 1);
    await setup(taskId, sessionId);
    expected.push({ taskId, runId });
    statuses.set(sessionId, 'ready');
  }
  const source = fakeProvider(statuses);
  const observe = createBrowserCohortObserver(f.pool, source.provider, randomUUID());
  const observation = await observe(expected);
  assert.ok(observation.sessions.every(item => item.state === 'other'));
  assert.deepEqual(source.calls, []);
  await f.pool.query('ALTER TABLE cloud_browser_control_grants RENAME TO no_grants');
  await assert.rejects(observe(expected), { message: '浏览器并发核验暂不可用。' });
  assert.deepEqual(source.calls, []);
});

test('keeps a failed provider observation local to one row and rejects cross-identity cohorts without provider reads',
  { skip, timeout: 60_000 }, async t => {
    const f = await fixture(t);
    const batchId = randomUUID();
    const runA = randomUUID(), runB = randomUUID();
    const taskA = await f.createTask(owner, runA), taskB = await f.createTask(owner, runB);
    const sessionA = `${providerMarker}-partial-a`, sessionB = `${providerMarker}-partial-b`;
    await f.addRun(taskA, sessionA, 'ready', 1);
    await f.addRun(taskB, sessionB, 'ready', 2);
    const failed = fakeProvider(new Map([[sessionA, 'ready'], [sessionB, 'ready']]), { failures: new Set([sessionB]) });
    const observe = createBrowserCohortObserver(f.pool, failed.provider, batchId);
    const expected = [{ taskId: taskA, runId: runA }, { taskId: taskB, runId: runB }];
    const result = await observe(expected);
    assert.deepEqual(result.sessions.map(item => item.state), ['ready', 'other']);
    assert.equal(failed.calls.length, 2);
    assert.ok(!JSON.stringify(result).includes(sessionA));
    assert.ok(!JSON.stringify(result).includes(sessionB));

    const foreignPrincipal: Principal = { orgId: randomUUID(), actorId: owner.actorId, role: 'external' };
    const foreignRun = randomUUID(), foreignTask = await f.createTask(foreignPrincipal, foreignRun);
    const foreignSession = `${providerMarker}-foreign`;
    await f.addRun(foreignTask, foreignSession, 'ready', 3);
    const mixed = fakeProvider(new Map([[sessionA, 'ready'], [foreignSession, 'ready']]));
    const mixedResult = await createBrowserCohortObserver(f.pool, mixed.provider, randomUUID())([
      { taskId: taskA, runId: runA }, { taskId: foreignTask, runId: foreignRun },
    ]);
    assert.deepEqual(mixedResult.sessions.map(item => item.state), ['other', 'other']);
    assert.ok(mixedResult.sessions.every(item => item.fingerprint === undefined && item.continuity === undefined));
    assert.deepEqual(mixed.calls, []);
  });

test('marks expired, unassociated, mismatched, and already-resumed original rows as other', { skip, timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const batchId = randomUUID();
  const rows: BrowserCohortExpected[] = [];
  const statuses = new Map<string, BrowserRun['status']>();
  const sessions: string[] = [];
  const add = async (status: string, slot: number | null, providerStatus: BrowserRun['status'], expired = false, withSession = true) => {
    const runId = randomUUID(), taskId = await f.createTask(owner, runId);
    const sessionId = withSession ? `${providerMarker}-${rows.length}` : null;
    if (sessionId) { sessions.push(sessionId); statuses.set(sessionId, providerStatus); }
    await f.addRun(taskId, sessionId, status, slot, expired);
    rows.push({ taskId, runId });
    return { taskId, runId, sessionId };
  };
  const expired = await add('ready', 1, 'ready', true);
  const pending = await add('release_pending', 2, 'ready');
  const noSession = await add('starting', 3, 'ready', false, false);
  const wrongStatus = await add('ready', 4, 'released');
  const expiredLease = await add('ready', 6, 'ready');
  await f.pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [expiredLease.taskId]);
  const resumedRunId = randomUUID();
  const resumedTaskId = await f.createTask(owner, resumedRunId);
  const resumedSession = `${providerMarker}-resumed`;
  sessions.push(resumedSession);
  statuses.set(resumedSession, 'ready');
  await f.addRun(resumedTaskId, resumedSession, 'ready', 5);
  rows.push({ taskId: resumedTaskId, runId: resumedRunId });
  const childRunId = randomUUID(), childTaskId = await f.createTask(owner, childRunId);
  await f.pool.query(`INSERT INTO cloud_external_task_attempts(root_task_id,task_id,attempt,request_id,reviewed_previous_outcome)
    VALUES($1,$2,2,'resume-fixture',true)`, [resumedTaskId, childTaskId]);

  const humanRunId = randomUUID(), humanTaskId = await f.createTask(owner, humanRunId);
  const humanSession = `${providerMarker}-human`;
  statuses.set(humanSession, 'ready');
  sessions.push(humanSession);
  await f.addRun(humanTaskId, humanSession, 'ready', 7);
  rows.push({ taskId: humanTaskId, runId: humanRunId });

  const source = fakeProvider(statuses, { expired: new Set([wrongStatus.sessionId!]), human: new Set([humanSession]) });
  const result = await createBrowserCohortObserver(f.pool, source.provider, batchId)(rows);
  assert.deepEqual(result.sessions.map(item => item.state), ['other', 'other', 'other', 'other', 'other', 'other', 'other']);
  assert.deepEqual(source.calls, [wrongStatus.sessionId, humanSession]);
  assert.ok(!source.calls.includes(pending.sessionId!));
  assert.ok(!source.calls.includes(noSession.sessionId!));
  assert.ok(!source.calls.includes(expiredLease.sessionId!));
  assert.ok(!source.calls.includes(resumedSession));
  assert.equal(result.sessions[2]?.fingerprint, undefined);
  assert.equal(result.sessions[4]?.fingerprint !== undefined, true);
  assert.equal(result.sessions[5]?.fingerprint, undefined);
  assert.equal(result.sessions[6]?.state, 'other');
});

test('limits supplier reads to eight, produces stable cohort-scoped fingerprints, and validates IDs before querying',
  { skip, timeout: 60_000 }, async t => {
    const f = await fixture(t);
    const batchId = randomUUID();
    const entries: BrowserCohortExpected[] = [];
    const states = new Map<string, BrowserRun['status']>();
    for (let index = 1; index <= 17; index++) {
      const runId = randomUUID(), taskId = await f.createTask(owner, runId);
      const sessionId = `${providerMarker}-limited-${index}`;
      states.set(sessionId, 'ready');
      await f.addRun(taskId, sessionId, 'ready', index);
      entries.push({ taskId, runId });
    }
    const source = fakeProvider(states, { wait: 2 });
    const result = await createBrowserCohortObserver(f.pool, source.provider, batchId)(entries);
    assert.equal(result.sessions.length, entries.length);
    assert.ok(result.sessions.every(item => item.state === 'ready'));
    assert.ok(source.peak() <= 8);
    assert.ok(source.peak() > 1);
    assert.equal(new Set(result.sessions.map(item => item.fingerprint)).size, entries.length);
    const otherBatch = await createBrowserCohortObserver(f.pool, source.provider, randomUUID())(entries);
    assert.ok(result.sessions.every((item, index) => item.fingerprint !== otherBatch.sessions[index]?.fingerprint));
    const callsBeforeInvalid = source.calls.length;
    await assert.rejects(createBrowserCohortObserver(f.pool, source.provider, batchId)([{ taskId: 'not-a-uuid', runId: randomUUID() }]),
      /清单无效/);
    assert.equal(source.calls.length, callsBeforeInvalid);
  });
