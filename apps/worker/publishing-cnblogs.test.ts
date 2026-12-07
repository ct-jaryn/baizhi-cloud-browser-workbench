import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { chromium } from 'playwright-core';
import { CNBLOGS_EDITOR_URL, CNBLOGS_LIST_URL } from '../../packages/browser/index.ts';
import { PageTools } from '../../packages/browser/connection.ts';
import type { ClaimedJob, Principal } from '../../packages/contracts/index.ts';
import { cnblogsPublicPostUrl } from '../../packages/contracts/publishing-settings.ts';
import { AssetRepository, DiskAssetObjects } from '../../packages/domain/assets/index.ts';
import { PublishingStore } from '../../packages/domain/publishing/store/store.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { runPublishingJob } from './publishing.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const fixtureAdmin: Principal = { orgId: 'fixture-cnblogs-org', actorId: 'fixture-admin', role: 'admin' };
const authorId = 'fixtureoperator', postId = '19240968', olderId = '19240967';
const postUrl = cnblogsPublicPostUrl(authorId, postId)!;
const oldUrl = cnblogsPublicPostUrl(authorId, olderId)!;
const title = '保存完整 Markdown 的夹具文章';
const body = '## 开头\n\n![示例](https://example.test/image.png)\n\n    缩进内容';
const options = { skip: (!executablePath || !connectionString) && '需要隔离 PostgreSQL 和本机 Chromium 夹具', timeout: 20_000 } as const;

async function exerciseWorker(t: TestContext, autosave: boolean, withImage = false) {
  const control = new Pool({ connectionString });
  const schema = `cnblogs_worker_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 1 });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const { orgId, actorId } = fixtureAdmin, identityTaskId = randomUUID(), identityJobId = randomUUID();
  await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status,profile_id)
    VALUES ($1,$2,$3,$1::uuid::text,'identity','identity','external','done','cnblogs-fixture-profile')`, [identityTaskId, orgId, actorId]);
  await pool.query(`INSERT INTO cloud_jobs (id,task_id,kind,request_id,payload,result,status)
    VALUES ($1,$2,'tool',$1::uuid::text,$3,$4,'done')`, [identityJobId, identityTaskId,
    JSON.stringify({ name: 'account_identity', args: { platformId: 'cnblogs' } }),
    JSON.stringify({ ok: true, data: { platformId: 'cnblogs', name: '夹具博客园账号', userId: authorId, url: CNBLOGS_EDITOR_URL,
      tabId: 1, source: 'browser_tool', observedAt: Date.now(), stable: true, identityGrade: 'stable_id' } })]);
  const directory = await mkdtemp(join(tmpdir(), 'cnblogs-fixture-objects-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const assets = new AssetRepository(pool, new DiskAssetObjects(directory));
  const store = new PublishingStore(pool, assets), repo = new Repository(pool);
  const account = await store.bindAccount(fixtureAdmin, { identityJobId });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zg1sAAAAASUVORK5CYII=', 'base64');
  const library = withImage ? await assets.createLibrary(fixtureAdmin, { name: '博客园图片' }) : undefined;
  const asset = library ? await assets.addItem(fixtureAdmin, library.id, { filename: 'fixture.png', bytes: png }) : undefined;
  const markdown = '![图](https://img2024.cnblogs.com/blog/123/202611/fixture.png)';
  const expectedBody = asset ? body + '\n\n' + markdown : body;
  const uploads: string[] = [];
  const draft = await store.createDraft(fixtureAdmin, { accountId: account.id, idempotencyKey: 'fixture-cnblogs-draft',
    content: { title, body, bodyFormat: 'markdown', ...(asset ? { imageRefs: [asset.id], imageRequirement: 'required' } : {}) } });
  const { submission } = await store.startManagedSubmission(fixtureAdmin, draft.id, {
    expectedRevision: draft.revision, idempotencyKey: 'fixture-cnblogs-submission', publishAuthorized: true,
  });

  const chrome = await chromium.launch({ executablePath, headless: true, args: ['--use-mock-keychain'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => chrome.close());
  const connections = new Map<string, PageTools>();
  const visited: string[] = [];
  const controls: string[] = [];
  let showReceipt = false, savedHere = false, publishedAt: string | undefined;
  const mintUrl = 'https://i.cnblogs.com/fixture-autosave';
  const finalLabel = autosave ? '发布草稿' : '发布';
  const signal = new AbortController().signal;
  const claim = async (kind: ClaimedJob['kind']) => {
    const job = await repo.claimJob('cnblogs-fixture-worker', 12, 2);
    assert.ok(job);
    assert.equal(job.kind, kind);
    return job;
  };
  const browsers: Parameters<typeof runPublishingJob>[1] = {
    async publicationConnection(job, _signal, hosts, opts) {
      assert.deepEqual(hosts, ['i.cnblogs.com']);
      assert.equal(Boolean(opts?.requireExisting), false);
      assert.ok(await repo.reserveBrowser(job, 2, 120));
      await repo.updateBrowser(job, { createDispatched: true });
      await repo.updateBrowser(job, { status: 'ready', sessionId: `local-${job.taskId}` });
      const context = await chrome.newContext();
      const author = `<header><a href="https://www.cnblogs.com/${authorId}/">原账号</a></header>`;
      const oldPublishedAt = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
      await context.exposeBinding('fixtureCnblogsAutosaved', () => { savedHere = true; });
      await context.exposeBinding('fixtureCnblogsClick', (_source, control: string, observedTitle: unknown, observedBody: unknown) => {
        controls.push(control);
        assert.equal(observedTitle, title);
        assert.equal(observedBody, expectedBody);
        publishedAt = new Date().toISOString();
      });
      await context.exposeBinding('fixtureCnblogsImage', (_source, file: { name: string; mime: string; bytes: number[] }) => {
        assert.ok(asset);
        assert.deepEqual(file, { name: 'jaryn-image-1.png', mime: 'image/png', bytes: [...png] });
        uploads.push(asset.id);
      });
      await context.route('**/*', route => {
        const url = route.request().url();
        visited.push(url);
        if (url === mintUrl && route.request().method() === 'POST' && autosave) {
          assert.deepEqual(route.request().postDataJSON(), { title, body });
          return route.fulfill({ status: 201, headers: { location: `/posts/edit/${postId}` }, body: '' });
        }
        let html;
        if (url === CNBLOGS_EDITOR_URL) html = author + `<main><input id="title" placeholder="输入标题">
          <textarea id="body" placeholder="输入正文" ${autosave ? 'oninput="saveOnInput(this)"' : ''}></textarea>
          <button id="publish" onclick="clickControl(event, this)">发布</button>
          <button onclick="clickControl(event, this)">保存为草稿</button><p id="toast" role="status" hidden>发布成功</p></main>
          <script>let saving = false;
          if (${withImage}) document.getElementById('body').addEventListener('paste', async event => {
            event.preventDefault();
            const file = event.clipboardData.files[0];
            await window.fixtureCnblogsImage({name:file.name,mime:file.type,bytes:Array.from(new Uint8Array(await file.arrayBuffer()))});
            document.getElementById('body').value = ${JSON.stringify(markdown)};
          });
          async function saveOnInput(textarea) {
            if (!saving && textarea.value === ${JSON.stringify(body)} && location.pathname==='/posts/edit') {
              saving = true;
              const response = await fetch('/fixture-autosave',{method:'POST',headers:{'content-type':'application/json'},
                body:JSON.stringify({title:document.getElementById('title').value,body:textarea.value})});
              if (response.status!==201) return;
              history.replaceState(null,'',response.headers.get('location')); document.querySelector('#publish').textContent='发布草稿';
              window.fixtureCnblogsAutosaved();
            }
          }
          function clickControl(event, button) {
            if (event.isTrusted) { window.fixtureCnblogsClick(button.innerText, document.querySelector('#title').value,
              document.querySelector('#body').value); document.querySelector('#toast').hidden = false; }
          }</script>`;
        else if (url === CNBLOGS_LIST_URL) {
          const time = autosave ? '11:35' : `<time datetime="${publishedAt}">刚刚</time>`;
          const final = showReceipt ? `<tr><td><a href="${postUrl}">${title}</a></td><td>${time}</td><td>已发布</td></tr>` : '';
          const saved = savedHere && !showReceipt ? `<tr><td><a href="${CNBLOGS_EDITOR_URL}/${postId}">${title}</a></td><td>—</td><td>草稿</td></tr>` : '';
          html = author + `<main><table><thead><tr><th>标题</th><th>发布时间</th><th>发布状态</th></tr></thead><tbody>
            <tr><td><a href="${oldUrl}">${title}</a></td><td><time datetime="${oldPublishedAt}">旧文章</time></td><td>已发布</td></tr>
            ${final}${saved}</tbody></table></main>`;
        }
        else return route.abort();
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
      });
      const connection = new PageTools(chrome, context, () => {}, 1800,
        async ref => (await assets.loadForBrowser({ orgId: job.orgId, actorId: job.actorId, role: 'admin' }, [ref]))[0]);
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
  };

  const submit = await claim('publication');
  assert.equal(submit.taskId, submission.taskId);
  const sent = await runPublishingJob(store, browsers, submit, signal);
  assert.equal(sent.status, 'unknown');
  assert.equal(sent.result.dispatch, 'verified_dispatch');
  assert.equal(sent.result.receipt, null);
  assert.deepEqual(controls, [finalLabel]);
  assert.equal(savedHere, autosave);
  assert.equal(visited.filter(url => url === mintUrl).length, autosave ? 1 : 0);
  const ledger = (await pool.query<{ expected_platform_article_id: string | null; baseline: { articleIds: string[] } }>(
    'SELECT expected_platform_article_id,baseline FROM publishing_submissions WHERE id=$1', [submission.id])).rows[0];
  assert.equal(ledger.expected_platform_article_id, autosave ? postId : null);
  assert.deepEqual(ledger.baseline.articleIds, [olderId]);
  await settle(submit, sent);
  assert.equal((await store.getSubmission(fixtureAdmin, submission.id)).recovery?.hasOriginalBaseline, true);

  showReceipt = true;
  visited.length = 0;
  await store.startManagedVerification(fixtureAdmin, submission.id, 'fixture-cnblogs-verification');
  const verify = await claim('publication_verify');
  const confirmed = await runPublishingJob(store, browsers, verify, signal);
  assert.equal(confirmed.status, 'done');
  assert.equal(confirmed.result.dispatch, 'read_only');
  assert.equal(confirmed.result.receipt?.url, postUrl);
  assert.ok(visited.length > 0);
  assert.ok(visited.every(url => url === CNBLOGS_LIST_URL));
  assert.deepEqual(controls, [finalLabel]);
  await settle(verify, confirmed);
  assert.equal((await store.getSubmission(fixtureAdmin, submission.id)).state, 'published');
  assert.deepEqual(uploads, asset ? [asset.id] : []);
}

test('Cnblogs Worker uses the exact original Markdown and closes unknown and confirmed tasks', options, t => exerciseWorker(t, false));
test('Cnblogs Worker binds a same-document autosave ID before one native click and verifies it without seconds', options, t => exerciseWorker(t, true));
test('Cnblogs Worker binds a real workspace image to one final click and reconciles the original receipt', options, t => exerciseWorker(t, false, true));
