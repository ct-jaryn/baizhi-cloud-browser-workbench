import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { PageTools } from '../../packages/browser/connection.ts';
import { CapyBrowser } from '../../packages/browser/index.ts';
import type { BrowserConnection } from '../../packages/browser/index.ts';
import type { BrowserRecord, ClaimedJob } from '../../packages/contracts/index.ts';
import { classifyPublicationReceipt, publicationBodyFingerprint } from '../../packages/domain/publishing/index.ts';
import type { PublicationDraft } from '../../packages/domain/publishing/index.ts';
import { planWriteWindowError } from '../../packages/domain/publishing/store/schedule-window.ts';
import { TOUTIAO_MANAGEMENT_LIST, TOUTIAO_PUBLISH_EDITOR } from '../../packages/domain/publishing/drivers/toutiao-probe.ts';
import { createBrowsers } from './browser.ts';
import { runPublishingJob, runPublishingPreparation } from './publishing.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const accountId = '9999999999';
const workId = '7688637939592610342';
const articleUrl = 'https://www.toutiao.com/article/' + workId + '/';
const content: PublicationDraft = { title: '头条原稿夹具', body: '第一段原稿\n第二段原稿', bodyFormat: 'plain' };

test('native page identity survives a Chromium control reconnect and changes on same-address replacement', {
  skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 30_000,
}, async () => {
  const profile = await mkdtemp(join(tmpdir(), 'jaryn-prepared-target-'));
  try {
    const owner = await chromium.launchPersistentContext(profile, {
      executablePath, headless: true, args: ['--use-mock-keychain', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'],
      env: { PATH: process.env.PATH ?? '' },
    });
    try {
      const original = owner.pages()[0] ?? await owner.newPage();
      const address = 'data:text/html,prepared-target-fixture';
      await original.goto(address);
      const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
      assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65535);
      async function connect() {
        const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 5000, noDefaults: true });
        return new PageTools(browser, browser.contexts()[0], () => {}, 1500);
      }
      async function readTarget(connection: PageTools) {
        const listed = await connection.execute('tabs_list', {});
        const tabs = (listed.data as { tabId: number; url: string }[]).filter(tab => tab.url === address);
        assert.equal(tabs.length, 1);
        const identity = await connection.nativeTargetId(tabs[0].tabId);
        assert.doesNotMatch(JSON.stringify(listed), new RegExp(identity));
        assert.equal((await connection.execute('nativeTargetId', { tabId: tabs[0].tabId })).code, 'tool_not_allowed');
        return identity;
      }
      const first = await connect();
      let identity: string;
      try { identity = await readTarget(first); }
      finally { await first.close(); }
      assert.equal(original.isClosed(), false);
      const second = await connect();
      try {
        assert.equal(await readTarget(second), identity);
        const replacement = await owner.newPage();
        await replacement.goto(address);
        await original.close();
      } finally { await second.close(); }
      const third = await connect();
      try { assert.notEqual(await readTarget(third), identity); }
      finally { await third.close(); }
    } finally { await owner.close(); }
  } finally { await rm(profile, { recursive: true, force: true }); }
});

test('assisted submission never reserves or replaces a missing, expired or changed original session', async () => {
  const taskId = randomUUID();
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 90_000).toISOString();
  const sessionId = 'original-cloud-session';
  const job: ClaimedJob = { id: randomUUID(), requestId: 'fixture-same-session', taskId, orgId: 'fixture', actorId: 'admin',
    workerId: 'worker', fence: 2, recovered: false, status: 'running', kind: 'publication', payload: {},
    task: { id: taskId, title: '原稿', goal: '提交通知', mode: 'external', status: 'running',
      purpose: 'publication', createdAt: now, updatedAt: now } };
  const ready: BrowserRecord = { taskId, sessionId, status: 'ready', expiresAt, createKey: randomUUID(), maxSeconds: 120, createdAt: now };
  let record: BrowserRecord | null = null;
  let pageActions = 0;
  const providerCalls: string[] = [];
  let rawControl: Record<string, string> = {};
  const unexpectedRepoWrite = async () => { assert.fail('unexpected repository write'); };
  const repository = {
    async getBrowser() { return record; },
    async cancellationRequested() { return false; },
    async reserveBrowser() { assert.fail('missing original session must not reserve'); },
    async updateBrowser(_job, patch) { if (record) record = { ...record, ...patch }; },
    appendEvent: unexpectedRepoWrite, completeJob: unexpectedRepoWrite, deferJob: unexpectedRepoWrite,
    markExternalPageOpenDispatched: unexpectedRepoWrite,
    pendingBrowserSearch: async () => assert.fail('unexpected search recovery'),
    miaoxiangBatchTab: async () => assert.fail('unexpected Miaoxiang batch binding'),
    beginBrowserSearch: async () => assert.fail('unexpected search admission'),
    finishBrowserSearch: async () => assert.fail('unexpected search completion'),
    rememberBrowserCreateReceipt: async () => assert.fail('Unexpected late browser creation receipt'),
    controlGrantStore: () => assert.fail('unexpected control grant reconciliation'),
  } satisfies Parameters<typeof createBrowsers>[0];
  const provider = new CapyBrowser({ apiKey: 'local-test-key', fetchImpl: async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const route = options?.method + ' ' + url.pathname;
    providerCalls.push(route);
    const endpoint = '/openapi/v1/browser/sessions/' + sessionId;
    if (route === 'POST ' + endpoint + '/control') return Response.json({ code: 'ok', data: { cdp_url: 'wss://test.baizhi.cloud/fixture' } });
    assert.equal(route, 'GET ' + endpoint);
    return Response.json({ code: 'ok', data: { session_id: sessionId, status: 'ready', expires_at: expiresAt, ...rawControl } });
  } });
  const native: BrowserConnection = {
    closed: false, close: async () => {},
    execute: async () => { pageActions++; return { ok: true, text: 'fixture' }; },
  };
  const browsers = createBrowsers(repository, provider, {
    providerLimit: 1, maxSeconds: 120, activeActor: async () => true, connect: async () => native,
  });
  const hosts = ['mp.toutiao.com', 'www.toutiao.com'];
  const signal = new AbortController().signal;
  const attach = () => browsers.publicationConnection(job, signal, hosts, { requireExisting: true });
  await assert.rejects(attach(), { code: 'cloud_browser_not_ready' });
  record = { ...ready, sessionId: undefined, createDispatched: true };
  await assert.rejects(attach(), { code: 'cloud_browser_not_ready' });
  record = { ...ready, expiresAt: new Date(Date.now() - 1000).toISOString() };
  await assert.rejects(attach(), { code: 'cloud_browser_not_ready' });
  assert.deepEqual(providerCalls, []);
  record = ready;
  assert.equal(await attach(), native);
  assert.equal(providerCalls.length, 3);
  const open = () => browsers.execute(job, 'tabs_create', { url: TOUTIAO_MANAGEMENT_LIST }, signal, hosts, undefined, native);
  record = null;
  await assert.rejects(open(), { code: 'cloud_browser_not_ready' });
  record = { ...ready, sessionId: 'unexpected-other-session' };
  await assert.rejects(open(), { code: 'cloud_browser_not_ready' });
  assert.equal(providerCalls.length, 3);
  assert.equal(pageActions, 0);
  record = ready;
  const requireReturned = () => browsers.beforePublicationWrite(job, signal, { requireReturnedControl: true });
  await assert.rejects(requireReturned(), { code: 'cloud_browser_handoff' });
  rawControl = { human_action_status: 'completed', control_state: 'human' };
  await assert.rejects(requireReturned(), { code: 'cloud_browser_handoff' });
  rawControl = { human_action_status: 'completed', control_state: 'agent' };
  await requireReturned();
  rawControl = { ...rawControl, expires_at: new Date(Date.now() - 1).toISOString() };
  await assert.rejects(requireReturned(), { code: 'cloud_browser_handoff' });
});

test('an appointment expiring during reservation never reaches the provider create API', async () => {
  const taskId = randomUUID(), now = new Date().toISOString();
  const job: ClaimedJob = { id: randomUUID(), requestId: 'fixture-window', taskId, orgId: 'fixture', actorId: 'admin',
    workerId: 'worker', fence: 2, recovered: false, status: 'running', kind: 'publication', payload: {},
    task: { id: taskId, title: '预约原稿', goal: '发布', mode: 'external', status: 'running',
      purpose: 'publication', createdAt: now, updatedAt: now } };
  let record: BrowserRecord | null = null;
  let windowClosed = false;
  const stages: (boolean | undefined)[] = [];
  const unexpected = async () => { assert.fail('unexpected worker operation'); };
  const repository = {
    async getBrowser() { return record; },
    async reserveBrowser() {
      return record = { taskId, status: 'starting', createKey: randomUUID(), maxSeconds: 120, createdAt: now, createDispatched: false };
    },
    async updateBrowser(_job, patch) {
      if (patch.createDispatched !== undefined) stages.push(patch.createDispatched);
      if (patch.createDispatched) windowClosed = true;
      if (record) record = { ...record, ...patch };
    },
    cancellationRequested: async () => false, appendEvent: unexpected, completeJob: unexpected, deferJob: unexpected,
    markExternalPageOpenDispatched: unexpected,
    pendingBrowserSearch: async () => assert.fail('unexpected search recovery'),
    miaoxiangBatchTab: async () => assert.fail('unexpected Miaoxiang batch binding'),
    beginBrowserSearch: async () => assert.fail('unexpected search admission'),
    finishBrowserSearch: async () => assert.fail('unexpected search completion'),
    rememberBrowserCreateReceipt: async () => assert.fail('Unexpected late browser creation receipt'),
    controlGrantStore: () => assert.fail('unexpected control grant'),
  } satisfies Parameters<typeof createBrowsers>[0];
  const provider = new CapyBrowser({ apiKey: 'local-test-key', fetchImpl: async () => assert.fail('provider create must not be called') });
  const browsers = createBrowsers(repository, provider, { providerLimit: 1, maxSeconds: 120, activeActor: async () => true });
  await assert.rejects(browsers.publicationConnection(job, new AbortController().signal, ['editor.csdn.net'], {
    assertWriteWindow: () => { if (windowClosed) throw planWriteWindowError(); },
  }), { code: 'publishing_plan_schedule_expired' });
  assert.deepEqual(stages, [true, false]);
  assert.equal((await repository.getBrowser())?.createDispatched, false);
});

test('Toutiao Worker prepares and parks, then settles exactly one click in the original editor tab', {
  skip: !executablePath && 'JARYN_BROWSER_TEST_EXECUTABLE 未配置', timeout: 30_000,
}, async t => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const author = `<header><a href="https://www.toutiao.com/c/user/${accountId}/">原账号</a></header>`;
  const paragraphs = content.body.split('\n').map(line => '<p>' + line + '</p>').join('');
  let submitted = false, finalClicks = 0;
  await context.exposeBinding('fixtureSubmission', () => { submitted = true; finalClicks++; });
  await context.route('**/*', route => {
    const url = route.request().url();
    let body;
    if (url === TOUTIAO_PUBLISH_EDITOR) body = `
      ${author}<textarea placeholder="请输入文章标题"></textarea>
      <div class="ProseMirror" contenteditable="true"><p><br></p></div>
      <label><input type="radio" checked>无封面</label><label><input type="checkbox">同时发微头条</label>
      <button onclick="window.fixturePreview++">预览并发布</button>
      <div role="dialog" hidden><button onclick="if(event.isTrusted) window.fixtureSubmission()">确认发布</button></div>
      <script>window.fixturePreview=0;</script>`;
    else if (url === TOUTIAO_MANAGEMENT_LIST) body = author + '<button role="tab" aria-selected="true">全部</button>' + (submitted ?
      `<div class="article-item"><a class="article-title" href="${articleUrl}">${content.title}</a><span class="status">审核中</span></div>
        <div class="pagination">共 1 条作品</div>` : '<p role="status">暂无作品</p>');
    else if (url === articleUrl) body = `<article>${author}<h1>${content.title}</h1><div class="article-content">${paragraphs}</div></article>`;
    else return route.abort();
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  const connection = new PageTools(browser, context, () => {}, 1500);
  const taskId = randomUUID(), draftId = randomUUID(), submissionId = randomUUID();
  const timestamp = new Date().toISOString();
  const task = { id: taskId, title: content.title, goal: '准备固定头条原稿', mode: 'external', status: 'running', createdAt: timestamp, updatedAt: timestamp } as const;
  const job = { id: randomUUID(), requestId: 'fixture-preparation', taskId, orgId: 'fixture', actorId: 'admin', workerId: 'fixture-worker',
    fence: 1, recovered: false, status: 'running' } as const;
  const preparation: ClaimedJob = { ...job, kind: 'publication_prepare', task: { ...task, purpose: 'publication_prepare' }, payload: { draftId } };
  const submission: ClaimedJob = { ...job, id: randomUUID(), fence: 2, kind: 'publication', task: { ...task, purpose: 'publication' },
    payload: { submissionId } };
  const signal = new AbortController().signal;
  const trace: string[] = [];
  let preparationTargetId: string | null = null;
  const browsers: Parameters<typeof runPublishingJob>[1] = {
    publicationConnection: async (_job, _signal, allowed, options) => {
      assert.deepEqual(allowed, ['mp.toutiao.com', 'www.toutiao.com']);
      trace.push(options?.requireExisting ? 'reattach' : 'connect');
      return connection;
    },
    beforePublicationWrite: async () => { trace.push('guard'); },
    disconnect: async id => { assert.equal(id, taskId); trace.push('disconnect'); },
    execute: async (_job, name, args, activeSignal, _hosts, _delivery, expectedConnection) => {
      assert.equal(expectedConnection, connection);
      if (name === 'tabs_create') trace.push('open ' + args.url);
      return connection.execute(name, args, activeSignal);
    },
  };
  const preparer: Parameters<typeof runPublishingPreparation>[0] = {
    observeMediumRateLimit: async () => assert.fail('unexpected Medium account limit'),
    readPreparationForWorker: async () => ({ draftId, contentRevision: 3, authorId: accountId, content, accountArchived: false, platformId: 'toutiao' }),
    parkPreparation: async (_job, id, targetId) => {
      assert.equal(id, draftId);
      assert.equal(trace.at(-1), 'disconnect');
      assert.match(targetId, /^[A-Za-z0-9_-]{1,160}$/);
      preparationTargetId = targetId;
      trace.push('park');
    },
  };
  await runPublishingPreparation(preparer, browsers, preparation, signal);
  assert.deepEqual(trace, ['connect', 'open ' + TOUTIAO_PUBLISH_EDITOR, 'guard', 'guard', 'guard', 'disconnect', 'park']);
  const [editor] = context.pages();
  assert.equal(await editor.locator('textarea').inputValue(), content.title);
  assert.equal((await editor.locator('.ProseMirror p').allTextContents()).join('\n'), content.body);
  assert.equal(await editor.evaluate('window.fixturePreview'), 0);
  assert.equal(finalClicks, 0);

  const top = new Date(Date.now() + 60_000).toISOString();
  type Entry = Awaited<ReturnType<Parameters<typeof runPublishingJob>[0]['readForWorker']>>;
  let entry: Entry = { id: submissionId, draftId, accountId: randomUUID(), taskId, contentRevision: 3, state: 'authorized',
    authorizedAt: timestamp, expiresAt: top, dispatchedAt: null, receipt: null, verificationTaskId: null, recovery: null, manualReview: null,
    content, platformId: 'toutiao', authorId: accountId, accountHandle: null, accountArchived: false, baseline: null, expectedPlatformArticleId: null,
    preparationTargetId: null, platformDraftId: null };
  let claims = 0;
  const ledger: Parameters<typeof runPublishingJob>[0] = {
    observeMediumRateLimit: async () => assert.fail('unexpected Medium account limit'),
    readForWorker: async () => entry,
    claimSubmission: async (_job, id, observation, options) => {
      assert.equal(id, submissionId);
      assert.equal(finalClicks, 0);
      claims++;
      entry = { ...entry, state: 'dispatching', dispatchedAt: new Date().toISOString(), baseline: options.baseline };
      return { ...entry, tabId: observation.tabId, ref: observation.finalControl!.ref! };
    },
    markUnknown: async () => { entry = { ...entry, state: 'unknown' }; return entry; },
    recordObservation: async (_job, id, observation) => {
      assert.equal(id, submissionId);
      const receipt = classifyPublicationReceipt({ articleId: draftId, attemptId: submissionId, contentVersion: 3,
        platformId: 'toutiao', authorId: accountId, title: content.title, dispatchedAt: Date.parse(entry.dispatchedAt!),
        bodyHash: publicationBodyFingerprint(content.body), baseline: entry.baseline ?? undefined }, observation);
      assert.equal(receipt.status, 'submitted');
      entry = { ...entry, state: 'submitted', receipt };
      return entry;
    },
  };
  trace.length = 0;
  await assert.rejects(runPublishingJob(ledger, browsers, submission, signal), { code: 'publishing_preparation_unavailable' });
  assert.equal(trace.length, 0);
  assert.ok(preparationTargetId);
  entry = { ...entry, preparationTargetId };
  const duplicate = await context.newPage();
  await duplicate.goto(TOUTIAO_PUBLISH_EDITOR);
  trace.length = 0;
  await assert.rejects(runPublishingJob(ledger, browsers, submission, signal), { code: 'publishing_preparation_unavailable' });
  assert.deepEqual(trace, ['reattach']);
  assert.equal(claims, 0);
  await duplicate.close();
  await editor.locator('[role="dialog"]').evaluate(element => element.removeAttribute('hidden'));
  trace.length = 0;
  const result = await runPublishingJob(ledger, browsers, submission, signal);
  assert.equal(result.result.state, 'submitted');
  assert.equal(result.result.receipt?.platformArticleId, workId);
  assert.equal(result.result.dispatch, 'verified_dispatch');
  assert.equal(result.status, 'done');
  assert.equal(claims, 1);
  assert.equal(finalClicks, 1);
  assert.equal(await editor.evaluate('window.fixturePreview'), 0);
  assert.deepEqual(trace.filter(item => item === 'reattach' || item.startsWith('open ')),
    ['reattach', 'open ' + TOUTIAO_MANAGEMENT_LIST, 'open ' + articleUrl]);

  const replacement = await context.newPage();
  await replacement.goto(TOUTIAO_PUBLISH_EDITOR);
  await replacement.locator('textarea').fill(content.title);
  await replacement.locator('.ProseMirror').fill(content.body);
  await replacement.locator('[role="dialog"]').evaluate(element => element.removeAttribute('hidden'));
  await editor.close();
  entry = { ...entry, state: 'authorized', dispatchedAt: null, baseline: null, receipt: null };
  trace.length = 0;
  await assert.rejects(runPublishingJob(ledger, browsers, submission, signal), { code: 'publishing_preparation_unavailable' });
  assert.deepEqual(trace, ['reattach']);
  assert.equal(claims, 1);
  assert.equal(finalClicks, 1);

  entry = { ...entry, platformId: 'csdn', preparationTargetId: null };
  trace.length = 0;
  await assert.rejects(runPublishingJob(ledger, browsers, submission, signal), { code: 'publishing_tags_invalid' });
  assert.deepEqual(trace, []);
});
