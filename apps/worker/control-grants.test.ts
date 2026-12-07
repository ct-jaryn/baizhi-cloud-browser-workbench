import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser } from '../../packages/browser/index.ts';
import type { BrowserConnection } from '../../packages/browser/index.ts';
import { controlCredentialBinding } from '../../packages/browser/control-grants.ts';
import type { ControlGrantReceipt } from '../../packages/browser/control-grants.ts';
import type { ClaimedJob, Principal } from '../../packages/contracts/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { createBrowsers, RetryJob } from './browser.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const actor: Principal = { role: 'external', orgId: 'grant-worker-fixture', actorId: 'fixture-external' };
const signal = new AbortController().signal;
const sessionId = 'fixture_control_session';
const sessions = '/openapi/v1/browser/sessions';
const session = sessions + '/' + sessionId;
const capyKey = 'isolated-control-grant-fixture-key';
const rotatedKey = 'rotated-control-grant-fixture-key';
const ticket = 'fixture-signed-control-capability';
const page = 'https://fixture.example/test';
const grantId = (number: number) => `cgr_${number.toString(16).padStart(32, '0')}`;

function upstream({ failFirstDial = false, loseIssueReceipt = false }: { failFirstDial?: boolean; loseIssueReceipt?: boolean }) {
  const time = Date.now();
  const expiresAt = new Date(time + 120_000).toISOString();
  const requests: Array<{ method: string; path: string; body?: unknown; key?: string }> = [];
  const dials: string[] = [], commands: string[] = [];
  let phase: 'ready' | 'released' = 'ready';
  let grant: { id: string; phase: 'awaiting_first_connection' | 'claimed'; connect_before: string } | undefined;
  let generation = 0, disconnects = 0;
  const run = () => Response.json({ code: 'ok', data: { session_id: sessionId, status: phase, expires_at: expiresAt,
    control_state: phase === 'ready' ? 'agent' : 'none', human_action_status: 'none',
    ...(grant && phase === 'ready' ? { control_grant: grant, runtime_connection: { state: 'connected' } } : {}),
    billing: phase === 'ready' ? { status: 'reserved' } : { status: 'settled', actual_charge_centipoints: 100 },
  } });
  const address = () => `wss://fixture.baizhi.cloud/cdp?ticket=${ticket}-${generation}`;
  const grantReply = (recover: boolean) => Response.json({ code: 'ok', data: {
    cdp_url: address(), expires_at: grant!.connect_before, ...(recover ? { grant_id: grant!.id } : {}),
  } });
  function issue() {
    generation++;
    grant = { id: grantId(generation), phase: 'awaiting_first_connection', connect_before: new Date(time + 60_000 + generation).toISOString() };
  }
  function provider(apiKey: string) {
    return new CapyBrowser({ apiKey, fetchImpl: async (value, init) => {
      const url = new URL(value instanceof Request ? value.url : value);
      assert.equal(url.origin, 'https://capybrowser.app.baizhi.cloud');
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('authorization'), 'Bearer ' + apiKey);
      const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
      requests.push({ method, path: url.pathname, body, key: headers.get('idempotency-key') ?? undefined });
      if (method === 'POST' && url.pathname === sessions) return run();
      if (method === 'GET' && url.pathname === session) return run();
      if (method === 'POST' && url.pathname === session + '/control') {
        assert.equal(grant, undefined);
        issue();
        if (loseIssueReceipt) throw new Error(address());
        return grantReply(false);
      }
      if (method === 'POST' && url.pathname === session + '/control/recover') {
        assert.equal(apiKey, capyKey);
        assert.equal(grant?.phase, 'awaiting_first_connection');
        assert.deepEqual(body, { expected_grant_id: grant?.id });
        issue();
        return grantReply(true);
      }
      if (method === 'DELETE' && url.pathname === session) {
        phase = 'released';
        return run();
      }
      assert.fail('Unexpected simulated CapyBrowser request ' + method + ' ' + url.pathname);
    } });
  }
  async function connect(url: string): Promise<BrowserConnection> {
    assert.equal(url, address());
    assert.equal(grant?.phase, 'awaiting_first_connection');
    dials.push(grant.id);
    if (failFirstDial && dials.length === 1) throw new Error(url);
    grant.phase = 'claimed';
    let closed = false;
    return {
      get closed() { return closed; },
      async close() { if (!closed) disconnects++; closed = true; },
      async execute(name, args) {
        assert.equal(closed, false);
        commands.push(name);
        if (name === 'tabs_list') return { ok: true, text: 'Fixture tab', data: [{ active: true, tabId: 9, url: page }] };
        assert.equal(name, 'click');
        assert.deepEqual(args, { tabId: 9, ref: 'safe-fixture-element' });
        return { ok: true, text: 'Fixture click confirmed', effect: { dispatched: true, verified: true } };
      },
    };
  }
  return { requests, dials, commands, connect, provider, disconnects: () => disconnects };
}

async function fixture(t: TestContext, options: Parameters<typeof upstream>[0]) {
  const schema = 'worker_control_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 3500, options: '-c search_path=' + schema });
  const repo = new Repository(pool);
  const source = upstream(options);
  const instances: ReturnType<typeof createBrowsers>[] = [];
  const engine = (apiKey = capyKey) => {
    const instance = createBrowsers(repo, source.provider(apiKey), { providerLimit: 4, maxSeconds: 120,
      activeActor: async job => job.actorId === actor.actorId, connect: source.connect, credentialBinding: controlCredentialBinding(apiKey) });
    instances.push(instance);
    return instance;
  };
  t.after(async () => {
    try {
      await Promise.all(instances.map(browsers => browsers.disconnectAll()));
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const { task } = await repo.createTask(actor, { idempotencyKey: 'fixture-create-task', title: 'Fixture control grant', goal: 'Use original browser',
    mode: 'external' });
  await repo.enqueue(actor, task.id, { kind: 'tool', requestId: 'fixture-list-tabs', payload: { name: 'tabs_list', args: {} } });
  async function claim(kind: ClaimedJob['kind'], worker = 'fixture-worker') {
    const job = await repo.claimJob(worker, 35, 2);
    assert.ok(job);
    assert.equal(job.taskId, task.id);
    assert.equal(job.kind, kind);
    return job;
  }
  const readReceipt = async () => (await pool.query<{ receipt: ControlGrantReceipt }>(
    'SELECT receipt FROM cloud_browser_control_grants WHERE task_id=$1', [task.id])).rows[0]?.receipt;
  async function finalize(browsers: ReturnType<typeof createBrowsers>, worker?: string) {
    await repo.enqueue(actor, task.id, { kind: 'close', requestId: 'fixture-end-task', payload: { status: 'done' } });
    await browsers.closeTask(await claim('close', worker), signal);
    assert.equal((await repo.getTask(actor, task.id))?.status, 'done');
    assert.equal((await repo.getBrowser(task.id))?.status, 'released');
    assert.equal((await repo.getBrowser(task.id))?.sessionId, sessionId);
    assert.equal((await repo.capacity()).used, 0);
  }
  return { pool, repo, task, source, engine, claim, readReceipt, finalize };
}

test('the worker recovers one unused Capy ticket and releases the original run through its normal queue', { skip }, async t => {
  const { pool, repo, task, source, engine, claim, readReceipt, finalize } = await fixture(t, { failFirstDial: true });
  const browsers = engine();
  const first = await claim('tool');
  const listed = await browsers.execute(first, 'tabs_list', {}, signal);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.data, [{ active: true, tabId: 9, url: page }]);
  await repo.completeJob(first, listed);
  assert.equal((await repo.getBrowser(task.id))?.sessionId, sessionId);
  assert.equal((await repo.capacity()).used, 1);
  assert.deepEqual(source.dials, [grantId(1), grantId(2)]);
  const receipt = await readReceipt();
  assert.ok(receipt);
  assert.equal(receipt.state, 'connected');
  assert.equal(receipt.grantId, grantId(2));
  assert.equal(receipt.priorGrantId, grantId(1));
  assert.equal(receipt.recoveries, 1);
  assert.equal(receipt.credentialBinding, controlCredentialBinding(capyKey));

  const args = { tabId: 9, ref: 'safe-fixture-element' };
  await repo.enqueue(actor, task.id, { kind: 'tool', requestId: 'fixture-click', payload: { name: 'click', args } });
  const next = await claim('tool');
  assert.ok(next.fence > first.fence);
  const stale = { taskId: task.id, sessionId, workerId: first.workerId, fence: first.fence };
  await assert.rejects(repo.controlGrantStore(first, sessionId).compareAndSet(stale, receipt.revision, { ...receipt, revision: receipt.revision + 1 }),
    { code: 'lease_lost' });
  const clicked = await browsers.execute(next, 'click', args, signal);
  assert.equal(clicked.effect?.verified, true);
  assert.deepEqual(source.commands, ['tabs_list','click']);
  await repo.completeJob(next, clicked);
  await finalize(browsers);
  const stored = await pool.query(`SELECT jsonb_build_object(
    'ticket',(SELECT receipt FROM cloud_browser_control_grants WHERE task_id=$1),
    'browser',(SELECT to_jsonb(b) FROM cloud_browser_runs b WHERE task_id=$1),
    'jobs',(SELECT jsonb_agg(to_jsonb(j)) FROM cloud_jobs j WHERE task_id=$1),
    'events',(SELECT jsonb_agg(data) FROM cloud_task_events WHERE task_id=$1)
  ) AS persisted`, [task.id]);
  assert.doesNotMatch(JSON.stringify(stored.rows[0].persisted), /wss:\/\/|fixture-signed-control-capability|isolated-control-grant-fixture-key/);
  assert.deepEqual(source.requests.filter(({ method }) => method !== 'GET').map(({ method, path }) => [method,path]),
    [['POST',sessions], ['POST',session + '/control'], ['POST',session + '/control/recover'], ['DELETE',session]]);
  assert.equal(source.requests.find(({ path }) => path === sessions)?.key, (await repo.getBrowser(task.id))?.createKey);
  assert.equal(source.disconnects(), 1);
});

test('a lost issue acknowledgement reaches guarded recovery through the original worker queue and credential', { skip }, async t => {
  const { pool, repo, task, source, engine, claim, readReceipt, finalize } = await fixture(t, { loseIssueReceipt: true });
  const original = engine();
  const first = await claim('tool');
  await assert.rejects(original.execute(first, 'tabs_list', {}, signal), error =>
    error instanceof RetryJob && error.seconds >= 1 && error.browserWaitReason === 'control_pending');
  assert.equal((await readReceipt())?.state, 'issuing');
  await repo.deferJob(first, 0, 'control_pending');
  assert.equal((await repo.getTask(actor, task.id))?.browserWait?.reason, 'control_pending');
  await pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [task.id]);
  const worker = 'replacement-worker';
  const second = await claim('tool', worker);
  assert.ok(second.fence > first.fence);
  assert.equal(second.id, first.id);
  assert.equal((await repo.getTask(actor, task.id))?.browserWait, undefined);
  await assert.rejects(engine(rotatedKey).execute(second, 'tabs_list', {}, signal), { code: 'control_recovery_forbidden' });
  assert.equal(source.requests.some(({ path }) => path === session + '/control/recover'), false);
  const listed = await original.execute(second, 'tabs_list', {}, signal);
  assert.equal(listed.ok, true);
  await repo.completeJob(second, listed);
  await finalize(original, worker);
  const issued = source.requests.filter(({ method }) => method === 'POST');
  assert.deepEqual(issued.map(({ path }) => path), [sessions, session + '/control', session + '/control/recover']);
  assert.deepEqual(issued[2].body, { expected_grant_id: grantId(1) });
  assert.equal((await readReceipt())?.credentialBinding, controlCredentialBinding(capyKey));
});
