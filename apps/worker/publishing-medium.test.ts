import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { chromium } from 'playwright-core';
import type { BrowserContext } from 'playwright-core';
import { CapyBrowser, MEDIUM_EDITOR_URL, MEDIUM_LIST_URL, mediumPublishingPort } from '../../packages/browser/index.ts';
import { PageTools } from '../../packages/browser/connection.ts';
import { createHumanControl } from '../../packages/browser/human-control.ts';
import type { ClaimedJob, Principal } from '../../packages/contracts/index.ts';
import { AssetRepository, DiskAssetObjects } from '../../packages/domain/assets/index.ts';
import { PublishingStore } from '../../packages/domain/publishing/store/store.ts';
import { TaskHandoffStore } from '../../packages/domain/task-execution/handoff.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { runPublishingJob, runPublishingPreparation } from './publishing.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const operator: Principal = { orgId: 'fixture-medium-org', actorId: 'admin', role: 'admin' };
const authorId = 'fixture_writer', storyId = 'a012345678bc', earlierId = 'b012345678bc';
const editorUrl = `https://medium.com/p/${storyId}/edit`;
const draftsUrl = 'https://medium.com/me/stories/drafts';
const acceptanceUrl = `https://medium.com/p/${storyId}/submission`;
const publicUrl = `https://medium.com/@${authorId}/original-story-${storyId}`;
const earlierUrl = `https://medium.com/@${authorId}/earlier-story-${earlierId}`;
const content = { title: 'Medium original story', body: 'The first paragraph.\n\nThe original second paragraph.', bodyFormat: 'plain' as const };
const topics = ['Engineering', 'Open Source'];

const cdn = 'https://miro.medium.com';
const pngs = [
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAMElEQVR4nGO4qBRJU8QwasGoBaMWjFowasGQsODtajOaolELRi0YtWDUglELhoQFAJBFNFtn6xWdAAAAAElFTkSuQmCC',
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAMElEQVR4nGMQTV1HU8QwasGoBaMWjFowasGQsCD40kqaolELRi0YtWDUglELhoQFAG2o7EzjcD9CAAAAAElFTkSuQmCC',
].map(encoded => Buffer.from(encoded, 'base64'));

const workerOptions = { skip: (!executablePath || !connectionString) && '需要隔离 PostgreSQL 和本机 Chromium 夹具', timeout: 35_000 };

async function exerciseMediumWorker(t: TestContext, showLimit = false, showPreparationLimit = false) {
  const control = new Pool({ connectionString });
  const schema = `medium_worker_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 1 });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const fixturePath = await mkdtemp(join(tmpdir(), 'jaryn-medium-tls-'));
  t.after(() => rm(fixturePath, { recursive: true, force: true }));
  const assets = new AssetRepository(pool, new DiskAssetObjects(join(fixturePath, 'objects')));
  const uploader: Principal = { ...operator, actorId: 'fixture-asset-owner' };
  const library = await assets.createLibrary(uploader, { name: 'Medium images' });
  const imageRefs: string[] = [];
  for (const [index, bytes] of pngs.entries()) {
    imageRefs.push((await assets.addItem(uploader, library.id, { filename: `image-${index}.png`, bytes })).id);
  }
  const store = new PublishingStore(pool, assets), repo = new Repository(pool);
  const claim = async (kind: ClaimedJob['kind'], taskId?: string) => {
    const job = await repo.claimJob('medium-fixture-worker', 25, 2);
    assert.ok(job);
    assert.equal(job.kind, kind);
    if (taskId) assert.equal(job.taskId, taskId);
    return job;
  };
  const { task } = await repo.createTask(operator, { title: '确认账号', goal: '读取账号身份', mode: 'external',
    idempotencyKey: 'fixture-medium-identity', profileId: 'fixture-medium-profile' });
  await repo.enqueue(operator, task.id, { kind: 'tool', requestId: 'fixture-medium-account', payload: { name: 'account_identity', args: { platformId: 'medium' } } });
  const identity = await claim('tool', task.id);
  await repo.completeJob(identity, { ok: true, data: { platformId: 'medium', name: 'Fixture author', userId: authorId, url: MEDIUM_EDITOR_URL,
    tabId: 1, source: 'browser_tool', observedAt: Date.now(), stable: true, identityGrade: 'stable_id' } }, { taskStatus: 'done' });
  const account = await store.bindAccount(operator, { identityJobId: identity.id });
  const { task: otherIdentityTask } = await repo.createTask(operator, { title: '确认另一个账号', goal: '读取另一个账号身份', mode: 'external',
    idempotencyKey: 'fixture-medium-identity-other', profileId: 'fixture-medium-profile-other' });
  await repo.enqueue(operator, otherIdentityTask.id, { kind: 'tool', requestId: 'fixture-medium-account-other',
    payload: { name: 'account_identity', args: { platformId: 'medium' } } });
  const otherIdentity = await claim('tool', otherIdentityTask.id);
  await repo.completeJob(otherIdentity, { ok: true, data: { platformId: 'medium', name: 'Other fixture author', userId: 'fixture_writer_other',
    url: MEDIUM_EDITOR_URL, tabId: 1, source: 'browser_tool', observedAt: Date.now(), stable: true, identityGrade: 'stable_id' } }, { taskStatus: 'done' });
  const otherAccount = await store.bindAccount(operator, { identityJobId: otherIdentity.id });
  const readCooldown = async (accountId: string) => {
    const { rows: [row] } = await pool.query<{ medium_cooldown_until: Date | null; revision: number; now: Date }>(
      `SELECT medium_cooldown_until,revision,clock_timestamp() AS now FROM publishing_accounts WHERE org_id=$1 AND id=$2`,
      [operator.orgId, accountId]);
    assert.ok(row);
    return row;
  };
  const draft = await store.createDraft(operator, { accountId: account.id, idempotencyKey: 'fixture-medium-original', content: { ...content, imageRefs, imageRequirement: 'required' } });
  const { preparation } = await store.startPreparation(operator, draft.id, { idempotencyKey: 'fixture-medium-prepare', expectedRevision: draft.revision });

  let saved = { title: '', paragraphs: [] as string[] };
  let finalClicks = 0, publishedListed = false;
  const visits: string[] = [];
  const guards: string[] = [];
  const authorHeader = `<header><a rel="author" href="https://medium.com/@${authorId}">Fixture author</a></header>`;
    const afterClick = showLimit
    ? "document.querySelector('#publish-limit').hidden=false"
    : `window.location.href='${acceptanceUrl}'`;
  const preparationIssueVisibility = showPreparationLimit ? '' : 'hidden';
  const key = join(fixturePath, 'key.pem'), cert = join(fixturePath, 'cert.pem');
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=medium.com', '-keyout', key, '-out', cert]);
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => {
    if (request.headers.host === 'miro.medium.com' && request.method === 'GET') {
      const index = /^\/v2\/resize:fit:32\/image-([01])\.png$/.exec(request.url ?? '')?.[1];
      if (index !== undefined) return response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=300' }).end(pngs[Number(index)]);
    }
    if (request.headers.host !== 'medium.com' || request.method !== 'GET') { response.writeHead(403).end(); return; }
    const url = `https://medium.com${request.url}`;
    if (request.url === '/favicon.ico') { response.writeHead(404).end(); return; }
    visits.push(url);
    if (url === MEDIUM_EDITOR_URL) { response.writeHead(302, { location: editorUrl }).end(); return; }
    let html;
    if (url === editorUrl) {
      const paragraphs = saved.paragraphs.length ? saved.paragraphs : ['Tell your story…'];
      html = authorHeader + `<main><div class="postArticle-content"><div class="section-inner" contenteditable="true">
        <h3 class="graf graf--title">${saved.title || 'Title'}</h3>${paragraphs.map(value => `<p class="graf graf--p">${value}</p>`).join('')}
        </div></div><div id="panel" role="dialog" hidden><h2>Story preview</h2><p>Publishing to: @${authorId}</p>
        ${topics.map(topic => `<span data-topic="${topic}">${topic}</span>`).join('')}
        <button type="button" onclick="if(event.isTrusted){window.fixturePublishMedium().then(()=>{${afterClick}})}">Publish now</button></div>
        <div id="publish-limit" role="alert" ${preparationIssueVisibility}>The author of this story has published or scheduled the maximum of two stories in the past 24 hours.</div>
        </main><script>const editable=document.querySelector('.section-inner');
        editable.addEventListener('input',()=>{const title=editable.querySelector('h3').innerText.trim();
          const paragraphs=Array.from(editable.querySelectorAll('p'),part=>part.innerText.trim());
          window.fixtureSaveMedium({title:title==='Title'?'':title,paragraphs});});</script>`;
    } else if (url === draftsUrl || url === 'https://medium.com/me/stories') {
      html = authorHeader + `<main><h1>Stories</h1><a aria-current="page" href="${request.url}">Drafts</a><p>No drafts.</p></main>`;
    } else if (url === acceptanceUrl) html = authorHeader + '<main><h1>Your story has been published and sent!</h1></main>';
    else if (url === MEDIUM_LIST_URL) html = authorHeader + `<main><h1>Stories</h1><a aria-current="page" href="${request.url}">Published</a>
      <article><h2><a href="${earlierUrl}">${content.title}</a></h2></article>
      ${publishedListed ? `<article><h2><a href="${publicUrl}">${content.title}</a></h2></article>` : ''}</main>`;
    else { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const chrome = await chromium.launch({ executablePath, headless: true,
    args: ['--use-mock-keychain', '--no-proxy-server', `--host-resolver-rules=MAP medium.com 127.0.0.1:${address.port}, MAP miro.medium.com 127.0.0.1:${address.port}, MAP * ~NOTFOUND`],
    env: { PATH: process.env.PATH ?? '' } });
  t.after(() => chrome.close());
  const connections = new Map<string, { connection: PageTools; context: BrowserContext }>();
  const signal = new AbortController().signal;
  const sessionId = 'sess_fixture_medium_original';
  const expiresAt = new Date(Date.now() + 8 * 60_000).toISOString();
  const entryExpiry = new Date(Date.now() + 4 * 60_000).toISOString();
  let human: 'none' | 'waiting' | 'completed' = 'none';
  const handoff = new TaskHandoffStore(pool, createHumanControl(new CapyBrowser({ apiKey: 'fixture-only', fetchImpl: async (request, init) => {
    const path = new URL(String(request)).pathname;
    if (init?.method === 'GET') {
      assert.ok(path.endsWith('/' + sessionId));
      return Response.json({ code: 'ok', data: { session_id: sessionId, status: 'ready', expires_at: expiresAt,
        human_action_status: human, control_state: human === 'waiting' ? 'human_action_pending' : 'agent',
        human_action: human === 'waiting' ? { url: null, expires_at: entryExpiry } : null } });
    }
    assert.ok(path.endsWith('/' + sessionId + '/handoff'));
    human = 'waiting';
    return Response.json({ code: 'ok', data: { session_id: sessionId, control_state: 'human_action_pending',
      human_action: { url: 'https://capybrowser.app.baizhi.cloud/human#fixture-only', expires_at: entryExpiry } } });
  } })));
  const browsers: Parameters<typeof runPublishingJob>[1] = {
    async publicationConnection(job, _signal, hosts, opts) {
      assert.deepEqual(hosts, ['medium.com']);
      const prior = connections.get(job.taskId);
      if (opts?.requireExisting) { assert.ok(prior); return prior.connection; }
      assert.equal(prior, undefined);
      assert.ok(await repo.reserveBrowser(job, 2, 120));
      await repo.updateBrowser(job, { createDispatched: true });
      await repo.updateBrowser(job, { status: 'ready', sessionId: job.taskId === preparation.taskId ? sessionId : `fixture-${job.taskId}`, expiresAt });
      const context = await chrome.newContext({ ignoreHTTPSErrors: true });
      await context.exposeBinding('fixtureSaveMedium', (_source, value: typeof saved) => { saved = value; });
      await context.exposeBinding('fixturePublishMedium', () => { finalClicks++; });
      const connection = new PageTools(chrome, context, () => {}, 5000,
        async ref => {
          assert.ok(imageRefs.includes(ref));
          return (await assets.loadForBrowser({
            orgId: job.orgId, actorId: job.actorId, role: job.actorId === 'admin' ? 'admin' : 'external',
          }, [ref]))[0];
        });
      connections.set(job.taskId, { connection, context });
      return connection;
    },
    async beforePublicationWrite(job, _signal, opts) {
      if (job.kind === 'publication_prepare') { assert.equal(Boolean(opts?.requireReturnedControl), false); guards.push('prepare'); }
      else {
        assert.equal(job.kind, 'publication');
        assert.equal(opts?.requireReturnedControl, true);
        assert.equal(human, 'completed');
        guards.push('returned');
      }
    },
    async execute(job, name, args, activeSignal, _hosts, _delivery, connection) {
      assert.equal(connection, connections.get(job.taskId)?.connection);
      assert.ok(connection);
      return connection.execute(name, args, activeSignal);
    },
    async disconnect(id) { assert.equal(id, preparation.taskId); },
  };

  const prepare = await claim('publication_prepare', preparation.taskId);
  if (showPreparationLimit) {
    await assert.rejects(runPublishingPreparation(store, browsers, prepare, signal), { code: 'medium_rate_limited' });
    assert.equal(finalClicks, 0);
    const job = await pool.query<{ status: string }>('SELECT status FROM cloud_jobs WHERE id=$1', [prepare.id]);
    assert.equal(job.rows[0]?.status, 'running');
    const first = await readCooldown(account.id);
    assert.ok(first.medium_cooldown_until);
    assert.ok(first.medium_cooldown_until.getTime() - first.now.getTime() > 86_300_000);
    assert.ok(first.medium_cooldown_until.getTime() - first.now.getTime() <= 86_400_000);
    assert.equal(first.revision, account.revision);
    assert.equal((await readCooldown(otherAccount.id)).medium_cooldown_until, null);

    await store.observeMediumRateLimit(prepare);
    const repeated = await readCooldown(account.id);
    assert.deepEqual(repeated.medium_cooldown_until, first.medium_cooldown_until, 'the same job must not extend its cooldown');
    assert.equal(repeated.revision, account.revision);
    const audit = await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM publishing_audit
      WHERE org_id=$1 AND action='account.medium_rate_limit' AND detail->>'jobId'=$2`, [operator.orgId, prepare.id]);
    assert.equal(audit.rows[0]?.count, '1');
    await assert.rejects(store.startPreparation(operator, draft.id, { idempotencyKey: 'fixture-medium-prepare-after-limit', expectedRevision: draft.revision }),
      { code: 'publishing_medium_cooldown' });
    await repo.completeJob(prepare, { ok: false, code: 'medium_rate_limited' }, { taskStatus: 'failed', failed: true });
    const close = await claim('close', prepare.taskId);
    await repo.updateBrowser(close, { status: 'released', sessionId });
    await repo.completeJob(close, { ok: true });
    assert.equal((await repo.capacity()).used, 0);
    assert.equal((await repo.getTask(operator, prepare.taskId))?.browser?.status, 'released');
    return;
  }
  await runPublishingPreparation(store, browsers, prepare, signal).catch(error => {
    t.diagnostic(JSON.stringify({ visits, saved, guards }));
    throw error;
  });
  const { context, connection } = connections.get(prepare.taskId)!;
  const editor = context.pages().find(page => page.url() === editorUrl);
  assert.ok(editor);
  assert.deepEqual(saved, { title: content.title, paragraphs: content.body.split('\n\n') });
  assert.equal(finalClicks, 0);
  const parked = await handoff.read(operator, prepare.taskId);
  assert.ok(parked.available);
  assert.equal(parked.handoff?.status, 'none');
  await handoff.mutate(operator, prepare.taskId, { action: 'begin', requestId: 'fixture-medium-human', expectedRevision: parked.revision!, expectedStatus: 'none' });
  assert.equal(await editor.locator('figure').count(), 0);
  assert.deepEqual((await store.publicationPreparationAssets(operator, prepare.taskId))?.imageRefs, imageRefs);
  await editor.locator('.section-inner').evaluate(async (editable, origin) => {
    for (const index of [1, 0]) {
      const figure = document.createElement('figure');
      figure.className = 'graf graf--figure';
      const image = new Image();
      figure.append(image);
      editable.append(figure);
      image.srcset = `${origin}/v2/resize:fit:32/image-${index}.png 2x`;
      await image.decode();
    }
  }, cdn);
  assert.equal(await editor.locator('figure img').first().evaluate((image: HTMLImageElement) => image.naturalWidth), 16);
  await editor.locator('#panel').evaluate(element => element.removeAttribute('hidden'));
  human = 'completed';
  const proof = await store.preparationControl(operator, prepare.taskId);
  assert.ok(proof?.handoffSeq);
  const tabs = await connection.execute('tabs_list', {});
  const editorTab = (tabs.data as { tabId: number; url: string }[]).find(tab => tab.url === editorUrl)!;
  const medium = mediumPublishingPort(connection);
  assert.equal((await medium.inspect(editorTab.tabId, signal, imageRefs)).finalRef, undefined);
  await editor.locator('.section-inner').evaluate(editable => editable.append(editable.querySelector('figure')!));
  const inspected = await medium.inspect(editorTab.tabId, signal, imageRefs);
  assert.ok(inspected.finalRef);
  assert.deepEqual(inspected.observedImageRefs, imageRefs);

  // An image changed while the Worker checks the final fence must not reach the native click.
  const reconnected = new PageTools(chrome, context, () => {}, 5000, async ref => (await assets.loadForBrowser(operator, [ref]))[0]);
  const freshTabs = await reconnected.execute('tabs_list', {});
  const original = (freshTabs.data as { tabId: number; url: string }[]).find(tab => tab.url === editorUrl)!;
  assert.equal(await reconnected.nativeTargetId(original.tabId), await connection.nativeTargetId(editorTab.tabId));
  const freshMedium = mediumPublishingPort(reconnected);
  const fresh = await freshMedium.inspect(original.tabId, signal, imageRefs);
  assert.ok(fresh.finalRef);
  const swap = () => editor.locator('.section-inner').evaluate(editable => editable.append(editable.querySelector('figure')!));
  let finalCheck = false;
  assert.equal(await freshMedium.dispatch(original.tabId, fresh.finalRef, () => true, signal, async () => {
    finalCheck = true;
    await swap();
  }), 'not_dispatched');
  assert.equal(finalCheck, true);
  assert.equal(finalClicks, 0);
  await swap();
  const { submission } = await store.startManagedSubmission(operator, draft.id, { expectedRevision: draft.revision, idempotencyKey: 'fixture-medium-submit',
    publishAuthorized: true, preparationTaskId: prepare.taskId, tags: topics }, proof);
  assert.equal(submission.taskId, prepare.taskId);
  const submit = await claim('publication', prepare.taskId);
  const accepted = await runPublishingJob(store, browsers, submit, signal);
  if (showLimit) {
    assert.equal(accepted.status, 'unknown');
    assert.equal(accepted.result.state, 'unknown');
    assert.ok('code' in accepted.result);
    assert.equal(accepted.result.code, 'medium_rate_limited');
    assert.equal(accepted.result.receipt, null);
    assert.match(accepted.summary, /达到发布频率上限.*原提交结果待核对/);
  } else {
    assert.equal(accepted.result.state, 'submitted');
    assert.equal(accepted.result.receipt?.platformArticleId, storyId);
  }
  // Navigation can remove the click listener before CDP acknowledges the action.
  assert.ok(['verified_dispatch', 'unknown'].includes(accepted.result.dispatch));
  assert.equal(finalClicks, 1);
  assert.equal(guards.filter(stage => stage === 'returned').length, 2);
  assert.ok(guards.includes('prepare'));

  const settle = async (job: ClaimedJob, outcome: Awaited<ReturnType<typeof runPublishingJob>>) => {
    await repo.completeJob(job, outcome.result, { taskStatus: outcome.status, failed: outcome.status !== 'done', summary: outcome.summary });
    const close = await claim('close', job.taskId);
    assert.equal((await repo.capacity()).used, 1);
    await repo.updateBrowser(close, { status: 'released' });
    await repo.completeJob(close, { ok: true });
    assert.equal((await repo.capacity()).used, 0);
  };
  await settle(submit, accepted);
  const afterSubmitCooldown = await readCooldown(account.id);
  assert.equal(afterSubmitCooldown.revision, account.revision, 'cooldown changes must not alter account configuration revision');
  if (showLimit) {
    assert.ok(afterSubmitCooldown.medium_cooldown_until);
    const remaining = afterSubmitCooldown.medium_cooldown_until.getTime() - afterSubmitCooldown.now.getTime();
    assert.ok(remaining > 86_300_000 && remaining <= 86_400_000, 'a native limit must set the original account cooldown for 24 hours');
    assert.equal((await readCooldown(otherAccount.id)).medium_cooldown_until, null, 'other Medium accounts must remain unlocked');
  } else {
    assert.equal(afterSubmitCooldown.medium_cooldown_until, null, 'a successful native publish must not set a cooldown');
  }
  if (showLimit) {
    const savedTask = await repo.getTask(operator, submit.taskId);
    assert.equal(savedTask?.status, 'unknown');
    assert.equal(savedTask?.summary, accepted.summary);
    assert.equal(savedTask?.browser?.status, 'released');
    assert.equal((await store.getSubmission(operator, submission.id)).state, 'unknown');
  }
  publishedListed = true;
  visits.length = 0;
  await store.startManagedVerification(operator, submission.id, 'fixture-medium-verify');
  const verify = await claim('publication_verify');
  const published = await runPublishingJob(store, browsers, verify, signal);
  assert.equal(published.result.state, 'published');
  assert.equal(published.result.dispatch, 'read_only');
  assert.equal(published.result.receipt?.url, publicUrl);
  assert.ok(visits.length > 0 && visits.every(url => url === MEDIUM_LIST_URL));
  assert.equal(finalClicks, 1);
  await settle(verify, published);
  assert.equal((await store.getSubmission(operator, submission.id)).state, 'published');
  const afterVerificationCooldown = await readCooldown(account.id);
  assert.deepEqual(afterVerificationCooldown.medium_cooldown_until, afterSubmitCooldown.medium_cooldown_until,
    'read-only receipt verification must preserve the original account cooldown');
  assert.equal(afterVerificationCooldown.revision, account.revision);
}

test('Medium Worker verifies ordered original images, submits once and releases the original browser', workerOptions,
  t => exerciseMediumWorker(t));

test('Medium Worker preserves a post-click limit on the original attempt, releases it and only reads on verification', workerOptions,
  t => exerciseMediumWorker(t, true));

test('Medium Worker records a visible preparation limit once for the original account without publishing', workerOptions,
  t => exerciseMediumWorker(t, false, true));
