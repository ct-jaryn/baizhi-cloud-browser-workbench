import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser } from '../../packages/browser/index.ts';
import { quoteBrowserRun } from '../../packages/browser/budget-quote.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { BrowserBudgetStore } from '../../packages/domain/browser-budget/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { createBrowsers } from './browser.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = !connectionString && 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'fixture-workspace', actorId: 'fixture-external', role: 'external' };
const admin: Principal = { ...owner, actorId: 'fixture-admin', role: 'admin' };

test('the browser creates an external session only after a persisted quote and holds the amount through release until billing', { skip }, async t => {
  const control = new Pool({ connectionString });
  const schema = 'browser_budget_worker_' + randomUUID().replaceAll('-', '');
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema });
  const repo = new Repository(pool);
  const budget = new BrowserBudgetStore(pool);
  const signal = new AbortController().signal;
  const session = 'browser-budget-session';
  const createKeys: string[] = [];
  let stopCalls = 0, released = false, suppliedAmount: number | undefined;
  const provider = new CapyBrowser({ apiKey: 'fixture-only-key', fetchImpl: async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = url.pathname.replace('/openapi/v1', '');
    const run = () => ({ session_id: session, status: released ? 'released' : 'ready', control_state: 'agent',
      billing: { status: released ? 'settled' : 'reserved', actual_charge_centipoints: suppliedAmount } });
    const reply = (data: object) => Response.json({ code: 'ok', data });
    assert.equal(url.origin, 'https://capybrowser.app.baizhi.cloud');
    if (path === '/pricing') return reply({
      pricing_version: 'runtime-v1', unit: 'point', centipoints_per_point: 100, start_fee: { centipoints: 100 },
      runtime_rate: { centipoints_per_minute: 100 }, egress: { pricing_version: 'route-v1', specified_line_additional_fee_centipoints: 0 },
      metering: {
        charge_starts_when: 'session_ready', charge_stops_when: 'first_accepted_stop_or_session_deadline',
        waits_and_handoffs_billed: true, post_stop_cleanup_billed: false, expiry_stops_at_deadline: true,
        duration_resolution: 'millisecond', rounding: 'nearest_centipoint',
      },
    });
    if (path === '/browser/egress-lines') return reply({ items: ['default', 'pinned-line'].map(id => ({
      id, enabled: true, pricing_version: 'route-v1', additional_fee_centipoints: 0,
    })) });
    if (path === '/browser/profiles/workspace-profile') return reply({ id: 'workspace-profile', egress_line_id: 'pinned-line' });
    if (path === '/browser/sessions' && init?.method === 'POST') {
      const key = new Headers(init.headers).get('idempotency-key');
      assert.ok(key);
      createKeys.push(key);
      assert.deepEqual(JSON.parse(String(init.body)), { max_seconds: 61, profile_id: 'workspace-profile', egress_line_id: 'pinned-line' });
      assert.equal((await budget.get(owner.orgId)).reservedCentipoints, 202);
      return reply(run());
    }
    if (path === '/browser/sessions/' + session + '/control') return reply({ cdp_url: 'wss://fixture.baizhi.cloud/session' });
    if (path === '/browser/sessions/' + session) {
      if (init?.method === 'DELETE') { stopCalls++; released = true; }
      return reply(run());
    }
    return assert.fail('unexpected offline provider request');
  } });
  const browser = createBrowsers(repo, provider, {
    providerLimit: 5, maxSeconds: 61, activeActor: async () => true, quoteRun: quoteBrowserRun,
    async connect() { return {
      closed: false, async close() {}, async execute() { return { ok: true, text: 'fixture tab' }; },
    }; },
  });
  t.after(async () => {
    try {
      await browser.disconnectAll();
      await pool.end();
      await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await control.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  await budget.set(admin, 0, 220);

  async function enqueue(label: string, profileId?: string) {
    const { task } = await repo.createTask(admin, { title: label, goal: 'fixture', mode: 'external', idempotencyKey: label, profileId });
    await repo.enqueue(admin, task.id, { kind: 'tool', requestId: label, payload: { name: 'tabs_list', args: {} } });
    const job = await repo.claimJob('fixture-worker', 30, 10);
    assert.equal(job?.taskId, task.id);
    assert.ok(job);
    return job;
  }
  const funded = await enqueue('first-budget-run', 'workspace-profile');
  await repo.completeJob(funded, await browser.execute(funded, 'tabs_list', {}, signal));
  const original = await repo.getBrowser(funded.taskId);
  assert.equal(original?.egressLineId, 'pinned-line');
  assert.equal(original?.createKey, createKeys[0]);
  assert.equal(original?.sessionId, session);

  const blocked = await enqueue('second-budget-run');
  await assert.rejects(browser.execute(blocked, 'tabs_list', {}, signal), { code: 'workspace_browser_budget_exhausted' });
  assert.equal(Boolean((await repo.getBrowser(blocked.taskId))?.createDispatched), false);
  assert.equal(createKeys.length, 1);
  await repo.completeJob(blocked, { ok: false }, { failed: true, taskStatus: 'failed' });
  await repo.enqueue(admin, funded.taskId, { kind: 'close', requestId: 'budget-finish', payload: { status: 'done' } });
  for (const taskId of [blocked.taskId, funded.taskId]) {
    const close = await repo.claimJob('fixture-worker', 30, 10);
    assert.equal(close?.taskId, taskId);
    assert.ok(close && close.kind === 'close');
    await browser.closeTask(close, signal);
  }
  assert.equal(stopCalls, 1);
  assert.equal((await repo.getBrowser(funded.taskId))?.status, 'released');
  assert.equal((await repo.capacity()).used, 0);
  assert.equal((await budget.get(owner.orgId)).reservedCentipoints, 202);
  assert.equal((await budget.get(owner.orgId)).settledCentipoints, 0);

  await pool.query('UPDATE cloud_browser_runs SET next_billing_check_at=clock_timestamp() WHERE task_id=$1', [funded.taskId]);
  assert.deepEqual(await repo.claimBillingChecks(), [{ taskId: funded.taskId, sessionId: session }]);
  suppliedAmount = 65;
  await repo.updateBilling(funded.taskId, session, await provider.getRun(session, signal));
  const final = await budget.get(owner.orgId);
  assert.equal(final.reservedCentipoints, 0);
  assert.equal(final.settledCentipoints, 65);
  assert.equal((await repo.getBrowser(funded.taskId))?.actualChargeCentipoints, 65);
});
