import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { chromium } from 'playwright-core';
import { WEIBO_EDITOR_URL, weiboAuthorPostsUrl } from '../../packages/browser/index.ts';
import { PageTools } from '../../packages/browser/connection.ts';
import type { ClaimedJob, Principal } from '../../packages/contracts/index.ts';
import { PublishingStore } from '../../packages/domain/publishing/store/store.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { runPublishingJob } from './publishing.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const fixtureAdmin: Principal = { orgId: 'fixture-weibo-org', actorId: 'fixture-admin', role: 'admin' };
const authorId = '123456', postId = 'Post1234';
const listUrl = weiboAuthorPostsUrl(authorId);
const postUrl = `https://weibo.com/${authorId}/${postId}`;
const body = '经确认的原短帖第一行\n第二行 #测试#';

test('Weibo Worker settles unknown and confirmed tasks, closes both slots, and only clicks once', {
  skip: (!executablePath || !connectionString) && '需要隔离 PostgreSQL 和本机 Chromium 夹具', timeout: 20_000,
}, async t => {
  const control = new Pool({ connectionString });
  const schema = `weibo_worker_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 1 });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const { orgId, actorId } = fixtureAdmin, identityTaskId = randomUUID(), identityJobId = randomUUID();
  await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status,profile_id)
    VALUES ($1,$2,$3,$1::uuid::text,'identity','identity','external','done','weibo-fixture-profile')`, [identityTaskId, orgId, actorId]);
  await pool.query(`INSERT INTO cloud_jobs (id,task_id,kind,request_id,payload,result,status)
    VALUES ($1,$2,'tool',$1::uuid::text,$3,$4,'done')`, [identityJobId, identityTaskId,
    JSON.stringify({ name: 'account_identity', args: { platformId: 'weibo' } }),
    JSON.stringify({ ok: true, data: { platformId: 'weibo', name: '夹具微博账号', userId: authorId, url: WEIBO_EDITOR_URL,
      tabId: 1, source: 'browser_tool', observedAt: Date.now(), stable: true, identityGrade: 'stable_id' } })]);
  const store = new PublishingStore(pool), repo = new Repository(pool);
  const account = await store.bindAccount(fixtureAdmin, { identityJobId });
  const draft = await store.createDraft(fixtureAdmin, { accountId: account.id, idempotencyKey: 'fixture-weibo-draft',
    content: { title: '', body, bodyFormat: 'plain' } });
  const { submission } = await store.startManagedSubmission(fixtureAdmin, draft.id, {
    expectedRevision: draft.revision, idempotencyKey: 'fixture-weibo-submission', publishAuthorized: true,
  });

  const chrome = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => chrome.close());
  const connections = new Map<string, PageTools>();
  const visited: string[] = [];
  let finalClicks = 0, showReceipt = false, publishedAt: string | undefined;
  const signal = new AbortController().signal;
  const claim = async (kind: ClaimedJob['kind']) => {
    const job = await repo.claimJob('weibo-fixture-worker', 12, 2);
    assert.ok(job);
    assert.equal(job.kind, kind);
    return job;
  };
  const browsers: Parameters<typeof runPublishingJob>[1] = {
    async publicationConnection(job, _signal, hosts, opts) {
      assert.deepEqual(hosts, ['weibo.com', 'www.weibo.com']);
      assert.equal(Boolean(opts?.requireExisting), false);
      assert.ok(await repo.reserveBrowser(job, 2, 120));
      await repo.updateBrowser(job, { createDispatched: true });
      await repo.updateBrowser(job, { status: 'ready', sessionId: `local-${job.taskId}` });
      const context = await chrome.newContext();
      const author = `<header><a href="${listUrl}">原账号</a></header>`;
      await context.exposeBinding('fixtureWeiboSubmit', (_source, observed: unknown) => {
        assert.equal(observed, body);
        finalClicks++;
        publishedAt = new Date().toISOString();
      });
      await context.route('**/*', route => {
        const url = route.request().url();
        visited.push(url);
        let html;
        if (url === WEIBO_EDITOR_URL) html = author + `<div node-type="feed_list_publish"><textarea></textarea>
          <button onclick="if(event.isTrusted){window.fixtureWeiboSubmit(this.previousElementSibling.value); document.querySelector('#toast').hidden=false}">发送</button></div>
          <p id="toast" role="status" hidden>发送成功</p>`;
        else if (url === listUrl) html = author + (showReceipt ? `<article><header><a href="${listUrl}">作者</a>
          <a href="${postUrl}"><time datetime="${publishedAt}">刚刚</time></a></header>
          <div node-type="feed_list_content" style="white-space:pre-wrap">${body}</div></article>` : '<p role="status">暂无微博</p>');
        else return route.abort();
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
      });
      const connection = new PageTools(chrome, context, () => {}, 1600);
      connections.set(job.taskId, connection);
      return connection;
    },
    async beforePublicationWrite(job) { assert.equal(job.kind, 'publication'); },
    async execute(job, name, args, activeSignal, _hosts, _delivery, connection) {
      assert.equal(connection, connections.get(job.taskId));
      assert.ok(connection);
      return connection.execute(name, args, activeSignal);
    },
    async disconnect() {},
  };
  const settle = async (job: ClaimedJob, outcome: Awaited<ReturnType<typeof runPublishingJob>>) => {
    await repo.completeJob(job, outcome.result, { taskStatus: outcome.status, failed: outcome.status !== 'done', summary: outcome.summary });
    const close = await claim('close');
    assert.equal(close.taskId, job.taskId);
    assert.equal(close.payload.status, outcome.status);
    assert.equal((await repo.capacity()).used, 1);
    await repo.updateBrowser(close, { status: 'released' });
    await repo.completeJob(close, { ok: true });
    assert.equal((await repo.capacity()).used, 0);
    assert.equal((await repo.getTask(fixtureAdmin, job.taskId))?.status, outcome.status);
  };

  const submit = await claim('publication');
  assert.equal(submit.taskId, submission.taskId);
  const sent = await runPublishingJob(store, browsers, submit, signal);
  assert.equal(sent.status, 'unknown');
  assert.equal(sent.result.dispatch, 'verified_dispatch');
  assert.equal(sent.result.receipt, null);
  assert.equal(finalClicks, 1);
  await settle(submit, sent);
  assert.equal((await store.getSubmission(fixtureAdmin, submission.id)).recovery?.hasOriginalBaseline, true);

  showReceipt = true;
  visited.length = 0;
  await store.startManagedVerification(fixtureAdmin, submission.id, 'fixture-weibo-verification');
  const verify = await claim('publication_verify');
  const confirmed = await runPublishingJob(store, browsers, verify, signal);
  assert.equal(confirmed.status, 'done');
  assert.equal(confirmed.result.dispatch, 'read_only');
  assert.equal(confirmed.result.receipt?.url, postUrl);
  assert.ok(visited.length > 0);
  assert.ok(visited.every(url => url === listUrl));
  assert.equal(finalClicks, 1);
  await settle(verify, confirmed);
  assert.equal((await store.getSubmission(fixtureAdmin, submission.id)).state, 'published');
});
