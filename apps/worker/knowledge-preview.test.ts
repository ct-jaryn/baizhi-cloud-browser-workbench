import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser, CapyBrowserError } from '../../packages/browser/index.ts';
import type { BrowserConnection } from '../../packages/browser/index.ts';
import type { BrowserRecord, ClaimedJob, Principal } from '../../packages/contracts/index.ts';
import { KnowledgeRepository } from '../../packages/domain/knowledge/index.ts';
import { KnowledgePreviewStore } from '../../packages/domain/knowledge/web-preview.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { createBrowsers, RetryJob } from './browser.ts';
import { runKnowledgePreviewJob } from './knowledge-preview.ts';

const proxyId = 'prx_preview_fixture';
const sessionId = 'knowledge-preview-fixture';
const proxyPath = '/openapi/v1/browser/proxies/' + proxyId;
const sessionsPath = '/openapi/v1/browser/sessions';
const sessionPath = sessionsPath + '/' + sessionId;
const url = 'https://docs.example.test/preview';
const signal = new AbortController().signal;

function previewJob(): ClaimedJob {
  const taskId = randomUUID();
  const now = new Date().toISOString();
  return { id: randomUUID(), requestId: 'preview-fixture', taskId, orgId: 'fixture', actorId: 'admin', workerId: 'worker',
    fence: 1, recovered: false, status: 'running', kind: 'knowledge_preview', payload: { previewId: randomUUID() },
    task: { id: taskId, title: '网页预览', goal: '测试预览', mode: 'external', purpose: 'knowledge_preview', status: 'running',
      createdAt: now, updatedAt: now } };
}

function workerFixture(originalSessionId = sessionId) {
  const originalSessionPath = sessionsPath + '/' + originalSessionId;
  const job = previewJob();
  const trace: string[] = [];
  const keys: string[] = [];
  const state = { url, egressLineId: proxyId, started: false, captured: false };
  const outcome = { title: '页面标题', text: '网页内容', sourceUrl: url, truncated: false };
  let record: BrowserRecord | null = null;
  let closed = false;
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const proxy = { id: proxyId, protocol: 'https', updated_at: '2026-01-01T00:00:00.000Z' };
  const selection = { line_id: proxyId, version: 1, config_version: 'v-fixture' };
  const parameters = {
    egress: { session_id: originalSessionId, session_status: 'ready', status: 'confirmed',
      creation: selection, last_confirmed: selection, operation: undefined as unknown },
    proxy,
    changedProxy: false,
    loseCreateReceipt: false,
    profileId: undefined as string | undefined,
    reservedEgress: proxyId,
    loseCapture: false,
    deniedCapture: false,
    loseCaptureCommitResponse: false,
  };
  const connection: BrowserConnection = {
    get closed() { return closed; },
    async close() { trace.push('disconnect'); closed = true; },
    async execute() { assert.fail('knowledge preview must not run a generic browser command'); },
  };
  const final: Array<{ status: string | undefined; result: unknown }> = [];
  const repo = {
    async getBrowser() { return record; },
    async cancellationRequested() { return false; },
    async reserveBrowser(owner, _limit, seconds) {
      trace.push('reserve');
      assert.equal(seconds, 120);
      record = { taskId: owner.taskId, status: 'starting', maxSeconds: seconds, createdAt: new Date().toISOString(),
        profileId: parameters.profileId, egressLineId: parameters.reservedEgress, createKey: randomUUID() };
      return record;
    },
    async updateBrowser(_owner, patch) { assert.ok(record); record = { ...record, ...patch }; },
    async appendEvent() {},
    async completeJob(_owner, result, options) {
      trace.push('terminal');
      final.push({ status: options?.taskStatus, result });
    },
    async deferJob() { assert.fail('unexpected deferral'); },
    markExternalPageOpenDispatched: async () => assert.fail('unexpected external page open'),
    pendingBrowserSearch: async () => assert.fail('unexpected search recovery'),
    miaoxiangBatchTab: async () => assert.fail('unexpected Miaoxiang batch binding'),
    beginBrowserSearch: async () => assert.fail('unexpected search admission'),
    finishBrowserSearch: async () => assert.fail('unexpected search completion'),
    rememberBrowserCreateReceipt: async () => assert.fail('Unexpected late browser creation receipt'),
    controlGrantStore: () => assert.fail('unexpected control grant'),
  } satisfies Parameters<typeof createBrowsers>[0];
  const provider = new CapyBrowser({ apiKey: 'isolated-fixture-only', fetchImpl: async (input, options) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    const action = options?.method + ' ' + path;
    trace.push(action);
    const reply = (data: unknown) => Response.json({ code: 'ok', data });
    if (action === 'GET ' + proxyPath) {
      return reply(parameters.changedProxy && trace.includes('GET ' + originalSessionPath + '/egress')
        ? { ...parameters.proxy, updated_at: '2026-01-01T00:01:00.000Z' } : parameters.proxy);
    }
    if (action === 'GET ' + originalSessionPath + '/egress') return reply(parameters.egress);
    if (action === 'POST ' + originalSessionPath + '/control') return reply({ cdp_url: 'wss://fixture.baizhi.cloud/cdp', expires_at: expiresAt });
    if (action === 'POST ' + sessionsPath) {
      keys.push(new Headers(options?.headers).get('Idempotency-Key') ?? '');
      assert.deepEqual(JSON.parse(String(options?.body)), { max_seconds: 120, egress_line_id: proxyId });
      if (parameters.loseCreateReceipt && keys.length === 1) throw new Error('fixture lost response');
    } else assert.ok(action === 'GET ' + originalSessionPath || action === 'DELETE ' + originalSessionPath);
    const released = action.startsWith('DELETE ');
    return reply({ session_id: originalSessionId, status: released ? 'released' : 'ready', expires_at: expiresAt,
      billing: { status: released ? 'settled' : 'reserved' } });
  } });
  const connect = async () => { trace.push('connect'); return connection; };
  const browsers = createBrowsers(repo, provider, {
    providerLimit: 1, maxSeconds: 900, activeActor: async () => true,
    connect,
  });
  const store = {
    async readForWorker() { return { ...state }; },
    async beginCapture() { trace.push('begin'); state.started = true; },
    async recordCapture(_owner, _previewId, capture) {
      trace.push('record');
      assert.deepEqual(capture, outcome);
      state.captured = true;
      if (parameters.loseCaptureCommitResponse) throw new Error('fixture lost commit acknowledgement');
    },
  } satisfies Parameters<typeof runKnowledgePreviewJob>[0];
  const capture: NonNullable<Parameters<typeof runKnowledgePreviewJob>[6]> = async (attached, input) => {
    assert.equal(attached, connection);
    assert.deepEqual(input, { url });
    assert.equal(state.started, true);
    trace.push('capture');
    if (parameters.deniedCapture) throw new CapyBrowserError('knowledge_preview_navigation_denied', 'Unsafe navigation rejected.');
    if (parameters.loseCapture) throw new Error('fixture lost capture');
    return outcome;
  };
  const run = (configuredProxyId: unknown = proxyId, owner = job) =>
    runKnowledgePreviewJob(store, browsers, repo, owner, configuredProxyId, signal, capture);
  return { job, trace, keys, state, parameters, final, run, browsers, provider, connect, originalSessionPath };
}

test('preview requires the bound owner HTTPS proxy before reserving and rejects a local profile or alternate line', async () => {
  const configured = workerFixture();
  for (const bad of ['', 'default', 'prx_someone_else', '../prx_preview_fixture']) {
    await assert.rejects(configured.run(bad), { code: 'knowledge_preview_proxy_unavailable' });
  }
  assert.deepEqual(configured.trace, []);

  const authority = workerFixture();
  authority.parameters.proxy.protocol = 'socks5';
  await assert.rejects(authority.run(), { code: 'knowledge_preview_proxy_unavailable' });
  assert.deepEqual(authority.trace, ['GET ' + proxyPath]);

  const profile = workerFixture();
  profile.parameters.profileId = 'saved-profile';
  await assert.rejects(profile.run(), { code: 'knowledge_preview_egress_unconfirmed' });
  assert.deepEqual(profile.trace, ['GET ' + proxyPath, 'reserve']);

  const wrongLine = workerFixture();
  wrongLine.parameters.reservedEgress = 'default';
  await assert.rejects(wrongLine.run(), { code: 'knowledge_preview_egress_unconfirmed' });
  assert.deepEqual(wrongLine.trace, ['GET ' + proxyPath, 'reserve']);
});

test('preview does not visit the target on mismatched origin, default fallthrough, changed version or unknown switching', async () => {
  for (const patch of [
    { session_id: 'wrong-session' }, { status: 'unknown' }, { session_status: 'stopping' },
    { last_confirmed: { line_id: 'default', version: 1, config_version: 'v-fixture' } },
    { last_confirmed: { line_id: proxyId, version: 2, config_version: 'v-fixture' } },
    { operation: { id: 'changed', status: 'switching' } },
  ]) {
    const fixture = workerFixture();
    Object.assign(fixture.parameters.egress, patch);
    await assert.rejects(fixture.run(), { code: 'knowledge_preview_egress_unconfirmed' });
    assert.equal(fixture.state.started, false);
    assert.ok(!fixture.trace.includes('capture'));
    assert.equal(await fixture.browsers.release({ ...fixture.job, kind: 'close' }, signal), 'released');
    assert.ok(fixture.trace.includes('DELETE ' + sessionPath));
  }

  const edited = workerFixture();
  edited.parameters.changedProxy = true;
  await assert.rejects(edited.run(), { code: 'knowledge_preview_proxy_unavailable' });
  assert.equal(edited.state.started, false);
});

test('creation recovery keeps one pinned key and capture keeps a received text result after commit acknowledgement loss', async () => {
  const fixture = workerFixture();
  fixture.parameters.loseCreateReceipt = true;
  fixture.parameters.loseCaptureCommitResponse = true;
  await assert.rejects(fixture.run(), RetryJob);
  assert.equal(fixture.state.started, false);
  const recovered = { ...fixture.job, recovered: true, fence: 2 };
  await fixture.run(proxyId, recovered);
  assert.equal(fixture.keys.length, 2);
  assert.ok(fixture.keys[0]);
  assert.equal(fixture.keys[0], fixture.keys[1]);
  assert.equal(fixture.trace.filter(call => call === 'reserve').length, 1);
  assert.deepEqual(fixture.trace.slice(-6), ['GET ' + sessionPath + '/egress', 'GET ' + proxyPath,
    'begin', 'capture', 'record', 'terminal']);
  assert.equal(fixture.final[0].status, 'done');
  assert.doesNotMatch(JSON.stringify(fixture.final), /网页内容|example\.test|prx_preview_fixture/);
  assert.equal(await fixture.browsers.release({ ...fixture.job, kind: 'close' }, signal), 'released');
  assert.deepEqual(fixture.trace.slice(-3), ['disconnect', 'GET ' + sessionPath, 'DELETE ' + sessionPath]);
});

test('captured and unacknowledged recovered jobs terminalize without reconnecting or repeating capture', async () => {
  for (const captured of [true, false]) {
    const fixture = workerFixture();
    fixture.state.started = true;
    fixture.state.captured = captured;
    await fixture.run('', { ...fixture.job, recovered: true });
    assert.deepEqual(fixture.trace, ['terminal']);
    assert.equal(fixture.final[0].status, captured ? 'done' : 'unknown');
  }

  const lost = workerFixture();
  lost.parameters.loseCapture = true;
  await lost.run();
  await lost.run('', { ...lost.job, recovered: true });
  assert.equal(lost.trace.filter(event => event === 'capture').length, 1);
  assert.deepEqual(lost.final.map(record => record.status), ['unknown', 'unknown']);
});

test('a definitive capture-policy failure preserves its safe reason for the workbench', async () => {
  const fixture = workerFixture();
  fixture.parameters.deniedCapture = true;
  await assert.rejects(fixture.run(), { code: 'knowledge_preview_navigation_denied' });
  assert.equal(fixture.state.started, true);
  assert.equal(fixture.state.captured, false);
  assert.ok(!fixture.trace.includes('record'));
  assert.equal(await fixture.browsers.release({ ...fixture.job, kind: 'close' }, signal), 'released');
});

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
test('recovered preview settles the durable receipt or uncertainty and schedules original session release', {
  skip: !connectionString && 'JARYN_TEST_DATABASE_URL 未配置', timeout: 10_000,
}, async t => {
  const schema = 'worker_kb_preview_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, connectionTimeoutMillis: 3500 });
  t.after(async () => {
    try { await pool.end(); await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const principal: Principal = { orgId: 'worker-knowledge-preview', actorId: 'admin', role: 'admin' };
  const repo = new Repository(pool);
  const store = new KnowledgePreviewStore(pool);
  const project = await new KnowledgeRepository(pool).createProject(principal, { name: '网页预览测试项目' });
  for (const captured of [true, false]) {
    const mock = workerFixture(sessionId + '-' + captured);
    const browsers = createBrowsers(repo, mock.provider, {
      providerLimit: 1, maxSeconds: 900, activeActor: async () => true, connect: mock.connect,
    });
    const { preview } = await store.create(principal, project.id, { url, requestId: `preview-fixture-${captured}` }, proxyId);
    const first = await repo.claimJob('first-worker', 30, 1);
    assert.ok(first);
    assert.equal(first.taskId, preview.taskId);
    assert.equal(first.kind, 'knowledge_preview');
    await browsers.knowledgePreviewConnection(first, proxyId, proxyId, signal);
    await store.beginCapture(first, preview.id);
    if (captured) await store.recordCapture(first, preview.id, { title: '夹具', text: '测试内容', sourceUrl: url, truncated: false });
    await browsers.disconnect(first.taskId);
    await pool.query(`UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, [first.taskId]);
    const recovered = await repo.claimJob('recovery-worker', 30, 1);
    assert.ok(recovered?.recovered);
    assert.equal(recovered.id, first.id);

    const traceBeforeRecovery = mock.trace.slice();
    await runKnowledgePreviewJob(store, browsers, repo, recovered, undefined, signal, async () => assert.fail('repeated capture'));
    assert.deepEqual(mock.trace, traceBeforeRecovery);
    assert.equal((await repo.getTask(principal, first.taskId))?.status, captured ? 'done' : 'unknown');
    assert.equal(mock.keys.length, 1);

    const close = await repo.claimJob('recovery-worker', 30, 1);
    assert.ok(close);
    assert.equal(close.kind, 'close');
    assert.equal(close.taskId, first.taskId);
    await browsers.closeTask(close, signal);
    assert.deepEqual(mock.trace.slice(-2), ['GET ' + mock.originalSessionPath, 'DELETE ' + mock.originalSessionPath]);
    assert.equal((await repo.getBrowser(first.taskId))?.status, 'released');
    assert.equal((await repo.getBrowser(first.taskId))?.billingStatus, 'settled');
    assert.equal((await repo.capacity()).used, 0);
  }
});
