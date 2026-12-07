import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { chromium } from 'playwright-core';
import { runAgent } from '../../packages/agent/index.ts';
import { ModelRateLimitError } from '../../packages/agent/model.ts';
import { PageTools } from '../../packages/browser/connection.ts';
import { controlCredentialBinding } from '../../packages/browser/control-grants.ts';
import { CapyBrowser } from '../../packages/browser/index.ts';
import type { BrowserConnection } from '../../packages/browser/index.ts';
import type { ClaimedJob, JsonObject, Principal } from '../../packages/contracts/index.ts';
import { ExternalModelSettingsStore } from '../../packages/domain/external-model/index.ts';
import { TaskExecutionStore } from '../../packages/domain/task-execution/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { createBrowsers, InterruptedDelivery, RetryJob } from './browser.ts';
import { createAgentExecution } from './task-execution.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const options = { timeout: 30_000, skip: !connectionString || !executablePath
  ? 'set JARYN_TEST_DATABASE_URL and JARYN_BROWSER_TEST_EXECUTABLE for the isolated fixtures' : false };
const admin: Principal = { role: 'admin', orgId: 'plan-worker-fixture', actorId: 'fixture-operator' };
const external: Principal = { ...admin, role: 'external', actorId: 'fixture-external-model' };
const signal = new AbortController().signal;
const pageOrigin = 'https://plan-fixture.test';
const text = 'Verified plan fixture text';
const expected = `Saved ${text} | trusted:true | count:1`;
const sessionId = 'fixture-plan-session';
const sessionsPath = '/openapi/v1/browser/sessions';
const browserPath = `${sessionsPath}/${sessionId}`;
const controlUrl = `wss://fixture.baizhi.cloud/control/${sessionId}`;
const action = (index: number) => `step/1/tool/0/action/${index}`;
const tool = (id: string, name: string, args: JsonObject) => ({
  id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) },
});
const names = ['tabs_create', 'navigate', 'query_elements', 'type_text', 'query_elements', 'click', 'query_elements'];

function planCall() {
  return tool('fixture-plan', 'run_plan', { steps: [
    { tool: 'tabs_create', args: { url: `${pageOrigin}/start` } },
    { tool: 'navigate', tabIdFrom: 1, args: { url: `${pageOrigin}/form` } },
    { tool: 'find', tabIdFrom: 2, args: { selector: '#note', visibleOnly: true } },
    { tool: 'fill_and_verify', tabIdFrom: 2, refFrom: 3, args: { text } },
    { tool: 'find', tabIdFrom: 2, args: { selector: '#apply', visibleOnly: true } },
    { tool: 'click_and_wait', tabIdFrom: 2, refFrom: 5, args: { until: '#receipt' } },
    { tool: 'query_elements', tabIdFrom: 2, args: { selector: '#receipt' } },
  ] });
}

async function fixture(t: TestContext, { loseClickReceipt = false, delegated = false, waitFor }: {
  loseClickReceipt?: boolean; delegated?: boolean; waitFor?: 'session_starting' | 'control_pending';
} = {}) {
  const schema = 'worker_plan_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 4_000 });
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, connectionTimeoutMillis: 4_000 });
  const repo = new Repository(pool);
  const store = new TaskExecutionStore(pool, { encryptionKey: 'isolated-plan-checkpoint-key-material' });
  let created = false;
  t.after(async () => {
    try {
      await pool.end();
      if (created) await control.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally {
      await control.end();
    }
  });
  await control.query('CREATE SCHEMA ' + schema);
  created = true;
  await migrate(pool);

  const chrome = await chromium.launch({ executablePath, headless: true,
    args: ['--use-mock-keychain', '--disable-background-networking', '--no-proxy-server'],
    env: { PATH: process.env.PATH ?? '' } });
  t.after(() => chrome.close());
  const context = await chrome.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== pageOrigin || !['/start', '/form'].includes(url.pathname)) { await route.abort(); return; }
    await route.fulfill({ contentType: 'text/html; charset=utf-8', body: url.pathname === '/start'
      ? '<!doctype html><title>Plan start page</title>'
      : `<!doctype html><title>Plan form page</title>
        <label>Note <input id="note"></label><button id="apply" type="button">Save fixture</button>
        <output hidden id="receipt"></output><script>
        const output = document.getElementById('receipt');
        let writes = 0;
        document.getElementById('apply').onclick = event => {
          output.hidden = false;
          output.textContent = 'Saved ' + document.getElementById('note').value + ' | trusted:' + event.isTrusted + ' | count:' + ++writes;
        };
        </script>` });
  });
  await context.newPage();

  const upstream: string[] = [];
  const commands: { name: string; args: JsonObject }[] = [];
  let providerStatus: 'starting' | 'ready' | 'released' = waitFor === 'session_starting' ? 'starting' : 'ready';
  let controlPending = waitFor === 'control_pending';
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const apiKey = 'isolated-plan-fixture';
  const provider = new CapyBrowser({ apiKey, fetchImpl: async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://capybrowser.app.baizhi.cloud');
    const request = `${init?.method} ${url.pathname}`;
    upstream.push(request);
    if (request === `POST ${browserPath}/control`) {
      assert.equal(providerStatus, 'ready');
      assert.equal(controlPending, false);
      return Response.json({ code: 'ok', data: { cdp_url: controlUrl, expires_at: expiresAt } });
    }
    if (request === `DELETE ${browserPath}`) providerStatus = 'released';
    else assert.ok([`POST ${sessionsPath}`, `GET ${browserPath}`].includes(request));
    return Response.json({ code: 'ok', data: {
      session_id: sessionId, status: providerStatus, expires_at: expiresAt, control_state: 'agent', human_action_status: 'none',
      billing: { status: providerStatus === 'released' ? 'settled' : 'reserved' },
      ...(controlPending ? { runtime_connection: { state: 'recovering', retry_after_seconds: 1 } } : {}),
    } });
  } });
  const browsers = createBrowsers(repo, provider, {
    providerLimit: 2, maxSeconds: 120, activeActor: async () => true,
    ...(waitFor === 'control_pending' ? { credentialBinding: controlCredentialBinding(apiKey) } : {}),
    connect: async url => {
      assert.equal(url, controlUrl);
      const pageTools = new PageTools(chrome, context, () => {}, 3_000);
      let closed = false;
      const connection: BrowserConnection = {
        get closed() { return closed || pageTools.closed; },
        // A detached CDP client's original provider page stays alive for verification.
        async close() { closed = true; },
        async execute(name, args, activeSignal) {
          assert.equal(closed, false);
          commands.push({ name, args });
          const result = await pageTools.execute(name, args, activeSignal);
          if (loseClickReceipt && name === 'click') {
            assert.equal(result.ok, true, result.text);
            throw new Error('Fixture transport lost the receipt after the trusted click');
          }
          return result;
        },
      };
      return connection;
    },
  });
  const input = { title: 'Browser plan fixture', goal: 'Fill the fixture form, save it and verify the saved text.', idempotencyKey: 'plan-fixture' };
  if (delegated) await new ExternalModelSettingsStore(pool).update(admin, { enabled: true, expectedRevision: 0 });
  const { task } = delegated ? await repo.createDelegatedModelTask(external, input, {
    defaultEnabled: false, modelConfigured: true, browserConfigured: true,
  }) : await repo.createTask(admin, { ...input, mode: 'agent' });
  async function claim(kind: ClaimedJob['kind'], workerId: string) {
    const job = await repo.claimJob(workerId, 35, 2);
    assert.equal(job?.kind, kind);
    assert.equal(job.taskId, task.id);
    return job;
  }
  function runtime(job: ClaimedJob) { return createAgentExecution(store, repo, browsers, job, signal); }
  async function run(job: ClaimedJob, model: Parameters<typeof runAgent>[0]['model'], verified = false) {
    const worker = runtime(job);
    const execution = await worker.prepare(await worker.load());
    assert.ok(execution);
    if (!verified) await browsers.reserve(job);
    return runAgent({ goal: task.goal, model, execution, signal, event: (type, data) => repo.appendEvent(job, type, data),
      execute(name, args, activeSignal, delivery) {
        const gate = delivery && worker.gate(name, delivery);
        return verified ? browsers.executeVerification(job, sessionId, name, args, activeSignal, gate)
          : browsers.execute(job, name, args, activeSignal, undefined, gate);
      },
    });
  }
  async function finish(job: ClaimedJob, outcome: Awaited<ReturnType<typeof runAgent>>) {
    await repo.completeJob(job, { ok: outcome.status === 'done', summary: outcome.summary },
      { failed: outcome.status !== 'done', taskStatus: outcome.status, summary: outcome.summary, requireActiveExecution: true });
    const close = await claim('close', job.workerId);
    assert.equal(close.requestId, 'internal:reconcile-close');
    await browsers.closeTask(close, signal);
    const original = await repo.getBrowser(task.id);
    assert.equal(original?.sessionId, sessionId);
    assert.equal(original.status, 'released');
    assert.equal((await repo.capacity()).used, 0);
    assert.equal(upstream.filter(value => value === `POST ${sessionsPath}`).length, 1);
    assert.equal(upstream.filter(value => value === `DELETE ${browserPath}`).length, 1);
  }
  async function deliveries() {
    return (await pool.query<{ call_id: string; tool: string; status: string }>(
      'SELECT call_id,tool,status FROM cloud_task_tool_deliveries WHERE task_id=$1 ORDER BY seq', [task.id],
    )).rows.map(row => [row.call_id, row.tool, row.status]);
  }
  const makeDue = (jobId: string) => pool.query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [jobId]);
  return { repo, store, task, context, upstream, commands, claim, runtime, run, finish, deliveries, makeDue,
    markReady() {
      assert.ok(providerStatus === 'starting' || controlPending);
      providerStatus = 'ready';
      controlPending = false;
    },
  };
}

test('local Chrome applies a bound agent plan with one fenced PostgreSQL delivery per primitive', options, async t => {
  const { context, commands, claim, run, finish, deliveries } = await fixture(t);
  const job = await claim('agent', 'plan-worker');
  let modelCalls = 0;
  const outcome = await run(job, { vision: false, step: async messages => {
    if (++modelCalls === 1) return { tools: [planCall()], content: '' };
    assert.equal(modelCalls, 2);
    const result = JSON.parse(String(messages.find(message => message.tool_call_id === 'fixture-plan')?.content));
    assert.equal(result.ok, true);
    assert.equal(result.plan.planned, 7);
    assert.equal(result.plan.skipped, 0);
    assert.deepEqual(result.plan.receipts.map((entry: { tool: string }) => entry.tool), names);
    assert.ok(result.plan.receipts[2].ref);
    assert.equal(commands[3].args.ref, result.plan.receipts[2].ref);
    assert.equal(commands[5].args.ref, result.plan.receipts[4].ref);
    assert.ok(commands.slice(1).every(command => command.args.tabId === result.plan.receipts[0].tabId));
    return { tools: [], content: 'Verified the saved fixture.' };
  } });
  assert.equal(outcome.status, 'done');
  assert.equal(await context.pages()[0].locator('#receipt').textContent(), expected);
  assert.deepEqual(await deliveries(), names.map((name, index) => [action(index + 1), name, 'recorded']));
  await finish(job, outcome);
});

test('a truncated delegated model turn preserves prior page receipts and releases the original session', options, async t => {
  const { repo, task, context, commands, claim, run, finish, deliveries } = await fixture(t, { delegated: true });
  const job = await claim('agent', 'truncated-plan-worker');
  let modelCalls = 0;
  const outcome = await run(job, { vision: false, step: async () => {
    if (++modelCalls === 1) return { tools: [planCall()], content: '' };
    assert.equal(modelCalls, 2);
    return { tools: [planCall()], content: 'Private partial model text', finishReason: 'length' };
  } });
  assert.equal(modelCalls, 2);
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.summary, /输出长度上限/);
  assert.doesNotMatch(outcome.summary, /Private partial model text/);
  assert.deepEqual(commands.map(command => command.name), names);
  assert.equal(await context.pages()[0].locator('#receipt').textContent(), expected);
  assert.deepEqual(await deliveries(), names.map((name, index) => [action(index + 1), name, 'recorded']));
  await finish(job, outcome);
  const result = await repo.getExternalTask(external, task.id);
  assert.ok(result);
  assert.equal(result.status, 'failed');
  assert.equal(result.browser?.status, 'released');
});

test('a delegated model retry resumes the original browser without replaying its confirmed plan', options, async t => {
  const { repo, task, context, commands, claim, run, finish, deliveries } = await fixture(t, { delegated: true });
  const original = await claim('agent', 'retry-plan-worker');
  const limited = new ModelRateLimitError(0);
  let modelCalls = 0;
  await assert.rejects(run(original, { vision: false, step: async () => {
    if (++modelCalls === 1) return { tools: [planCall()], content: '' };
    throw limited;
  } }), error => error === limited);
  assert.equal(modelCalls, 2);
  assert.equal(await context.pages()[0].locator('#receipt').textContent(), expected);
  assert.equal(await repo.deferModelJob(original, limited.retryAfterSeconds), true);
  assert.equal((await repo.getBrowser(task.id))?.sessionId, sessionId);
  assert.equal((await repo.capacity()).used, 1);

  const retryDeadline = performance.now() + 5000;
  let resumed: ClaimedJob | null = null;
  while (!resumed && performance.now() < retryDeadline) {
    resumed = await repo.claimJob(original.workerId, 35, 2);
    if (!resumed) await delay(50);
  }
  assert.ok(resumed);
  assert.equal(resumed.id, original.id);
  assert.ok(resumed.fence > original.fence);
  const done = await run(resumed, { vision: false, step: async messages => {
    assert.equal(++modelCalls, 3);
    assert.ok(messages.some(message => message.tool_call_id === 'fixture-plan' && String(message.content).includes(expected)));
    return { tools: [], content: 'Verified original page action.' };
  } });
  assert.equal(done.status, 'done');
  assert.deepEqual(commands.map(command => command.name), names);
  assert.equal(await context.pages()[0].locator('#receipt').textContent(), expected);
  assert.deepEqual(await deliveries(), names.map((name, index) => [action(index + 1), name, 'recorded']));
  await finish(resumed, done);
});

test('a lost plan click receipt parks recovery and exposes only its confirmed prefix', options, async t => {
  const { store, task, context, commands, claim, runtime, run, finish, deliveries } = await fixture(t, { loseClickReceipt: true });
  const original = await claim('agent', 'original-plan-worker');
  let firstCalls = 0;
  let failure: unknown;
  await assert.rejects(run(original, { vision: false, step: async () => {
    assert.equal(++firstCalls, 1);
    return { tools: [planCall(), tool('untouched-model-tail', 'tabs_close', { tabId: 8 })], content: '' };
  } }).catch(error => { failure = error; throw error; }), InterruptedDelivery);
  assert.equal(await runtime(original).settle(failure), true);
  assert.equal(await context.pages()[0].locator('#receipt').textContent(), expected);
  assert.deepEqual(commands.map(command => command.name), names.slice(0, 6));
  const beforeReview = names.slice(0, 6).map((name, index) => [action(index + 1), name, index === 5 ? 'uncertain' : 'recorded']);
  assert.deepEqual(await deliveries(), beforeReview);
  const pending = await store.getVerification(admin, task.id);
  assert.ok(pending);
  assert.equal(pending.callId, action(6));
  assert.equal((await store.get(admin, task.id))?.phase, 'verification_required');
  await store.resolveVerification(admin, task.id, { expectedCallId: pending.callId, expectedRevision: pending.revision,
    requestId: 'fixture-plan-human-review', action: 'continue_read_only', outcome: 'applied', note: 'Fixture browser shows the trusted write.' });
  const resumed = await claim('agent', 'review-plan-worker');
  assert.equal(resumed.id, original.id);
  let reviewCalls = 0;
  const outcome = await run(resumed, { vision: false, step: async (messages, _budget, _signal, mode) => {
    assert.equal(mode, 'observational');
    assert.equal(++reviewCalls, 1);
    const result = JSON.parse(String(messages.find(message => message.tool_call_id === 'fixture-plan')?.content));
    assert.equal(result.code, 'tool_not_replayed');
    assert.deepEqual(result.plan.receipts.map((entry: { tool: string }) => entry.tool), names.slice(0, 5));
    assert.match(result.plan.receipts[3].preview, /文本已读回核验/);
    const skipped = JSON.parse(String(messages.find(message => message.tool_call_id === 'untouched-model-tail')?.content));
    assert.equal(skipped.code, 'tool_not_replayed');
    assert.ok(messages.some(message => typeof message.content === 'string' && message.content.includes(expected)));
    return { tools: [], content: 'Observed the fixture receipt after review.' };
  } }, true);
  assert.equal(outcome.status, 'unknown');
  assert.deepEqual(await deliveries(), beforeReview);
  assert.deepEqual(commands.map(command => command.name), [...names.slice(0, 6), 'tabs_list', 'read_page']);
  assert.equal(await context.pages()[0].locator('#receipt').textContent(), expected);
  await finish(resumed, outcome);
});

for (const waitFor of ['session_starting', 'control_pending'] as const) {
  test(`an external delegated plan resumes its pending batch after ${waitFor}`, options, async t => {
    const { repo, task, context, upstream, commands, claim, runtime, run, finish, deliveries, makeDue, markReady } =
      await fixture(t, { delegated: true, waitFor });
    const original = await claim('agent', 'delegate-worker');
    assert.equal(original.actorId, external.actorId);
    assert.equal(original.task.mode, 'agent');
    let modelCalls = 0;
    const model: Parameters<typeof runAgent>[0]['model'] = {
      vision: false,
      async step(messages) {
        if (++modelCalls === 1) return { tools: [planCall()], content: '' };
        assert.equal(modelCalls, 2);
        const receipt = JSON.parse(String(messages.find(message => message.tool_call_id === 'fixture-plan')?.content));
        assert.equal(receipt.ok, true);
        assert.deepEqual(receipt.plan.receipts.map((entry: { tool: string }) => entry.tool), names);
        assert.equal(receipt.plan.skipped, 0);
        return { tools: [], content: 'Verified the start, input, click and receipt in the original browser.' };
      },
    };
    const waiting = await run(original, model).then(
      () => assert.fail('The browser must wait before executing its first page operation.'),
      (error: unknown) => error,
    );
    assert.ok(waiting instanceof RetryJob);
    assert.equal(waiting.browserWaitReason, waitFor);
    assert.equal(await runtime(original).settle(waiting), false);
    await repo.deferJob(original, waiting.seconds, waiting.browserWaitReason);
    assert.equal(modelCalls, 1);
    assert.deepEqual(upstream, waitFor === 'session_starting' ? [`POST ${sessionsPath}`] : [`POST ${sessionsPath}`, `GET ${browserPath}`]);
    assert.equal(commands.length, 0);
    assert.deepEqual(await deliveries(), []);
    assert.equal((await repo.getBrowser(task.id))?.sessionId, sessionId);
    assert.equal((await repo.getTask(external, task.id))?.browserWait?.reason, waitFor);

    const retryAt = upstream.length;
    markReady();
    await makeDue(original.id);
    const resumed = await claim('agent', original.workerId);
    assert.equal(resumed.id, original.id);
    assert.equal(resumed.recovered, false);
    assert.ok(resumed.fence > original.fence);
    const checkpoint = await runtime(resumed).load();
    assert.deepEqual(checkpoint.checkpoint?.batch, { assistant: 2, nextTool: 0 });
    const outcome = await run(resumed, model);
    assert.equal(outcome.status, 'done');
    assert.equal(modelCalls, 2);
    assert.equal(upstream[retryAt], `GET ${browserPath}`);
    assert.equal(upstream.filter(value => value === `POST ${browserPath}/control`).length, 1);
    assert.deepEqual(commands.map(command => command.name), names);
    assert.equal(await context.pages()[0].locator('#receipt').textContent(), expected);
    assert.deepEqual(await deliveries(), names.map((name, index) => [action(index + 1), name, 'recorded']));
    await finish(resumed, outcome);
    assert.equal((await repo.getTask(external, task.id))?.browser?.status, 'released');
  });
}
