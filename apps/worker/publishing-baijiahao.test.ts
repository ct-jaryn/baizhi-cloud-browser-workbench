import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { Pool } from 'pg';
import { chromium } from 'playwright-core';
import type { BrowserContext } from 'playwright-core';
import { BAIJIAHAO_EDITOR_URL, BAIJIAHAO_LIST_URL, CapyBrowser, baijiahaoPublishingPort } from '../../packages/browser/index.ts';
import { BAIJIAHAO_PUBLISHING_PROBE } from '../../packages/browser/baijiahao-publishing-probe.ts';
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
const operator: Principal = { orgId: 'fixture-baijiahao-org', actorId: 'fixture-admin', role: 'admin' };
const authorId = '890123456789012', postId = '12345678901234567', oldId = '12345678901234568';
const origin = 'https://baijiahao.baidu.com';
const frameUrl = `${origin}/ueditor-fixture`;
const clueUrl = `${origin}/builder/rc/clue?from=news&article_id=${postId}`;
const title = '百家号原始测试稿件';
const body = '保留原稿的第一段。\n\n保留原稿的第二段。';

function fixturePng(width = 640, height = 480, tint = 0) {
  const pixels = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = (width * 3 + 1) * y + 1 + x * 3;
    pixels[offset] = ((x < width / 3 ? 185 : 20) + tint) % 256;
    pixels[offset + 1] = y < height / 3 ? 110 : 205;
    pixels[offset + 2] = x / 2 < y ? 170 : 60;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const chunk = (type: string, data: Buffer) => {
    const payload = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const prefix = Buffer.alloc(4), checksum = Buffer.alloc(4);
    prefix.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(payload));
    return Buffer.concat([prefix, payload, checksum]);
  };
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

const testOptions = { skip: (!executablePath || !connectionString) && '需要隔离 PostgreSQL 和本机 Chromium 夹具', timeout: 40_000 } as const;
async function exerciseBaijiahaoWorker(t: TestContext, extended = false) {
  const control = new Pool({ connectionString });
  const schema = `baijiahao_worker_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 1 });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const volume = await mkdtemp(join(tmpdir(), 'jaryn-baijiahao-worker-'));
  t.after(() => rm(volume, { recursive: true, force: true }));
  const assets = new AssetRepository(pool, new DiskAssetObjects(join(volume, 'objects')));
  const library = await assets.createLibrary(operator, { name: '原封面夹具' });
  async function addImage(index: number, width = 640, height = 480) {
    const bytes = fixturePng(width, height, index * 40);
    const asset = await assets.addItem(operator, library.id, { filename: `approved-${index}.png`, mime: 'image/png', bytes });
    return { id: asset.id, bytes, url: `https://pic.rmb.bdstatic.com/fixture-approved-${index}.png`, width: width / 4, height: height / 4 };
  }
  const cover = await addImage(0);
  const rest = extended ? await Promise.all([addImage(1), addImage(2), addImage(3, 480, 360), addImage(4, 360, 480)]) : [];
  const baijiahaoAdditionalCoverRefs = extended ? [rest[0].id, rest[1].id] as const : undefined;
  const imageRefs = extended ? rest.slice(2).map(item => item.id) : [];
  const media = { coverRef: cover.id, ...(baijiahaoAdditionalCoverRefs ? { baijiahaoAdditionalCoverRefs, imageRefs } : {}) };
  const content = { title, body, bodyFormat: 'plain' as const, ...media, imageRequirement: 'required' as const };
  const store = new PublishingStore(pool, assets), repo = new Repository(pool);
  const claim = async (kind: ClaimedJob['kind'], taskId?: string) => {
    const job = await repo.claimJob('fixture-baijiahao-worker', 30, 2);
    assert.ok(job);
    assert.equal(job.kind, kind);
    if (taskId) assert.equal(job.taskId, taskId);
    return job;
  };
  const { task } = await repo.createTask(operator, { title: '确认账号', goal: '读取账号身份', mode: 'external',
    idempotencyKey: 'fixture-baijiahao-identity', profileId: 'fixture-baijiahao-profile' });
  await repo.enqueue(operator, task.id, { kind: 'tool', requestId: 'fixture-baijiahao-account',
    payload: { name: 'account_identity', args: { platformId: 'baijiahao' } } });
  const identity = await claim('tool', task.id);
  await repo.completeJob(identity, { ok: true, data: { platformId: 'baijiahao', name: '夹具作者', userId: authorId,
    url: BAIJIAHAO_EDITOR_URL, tabId: 1, source: 'browser_tool', observedAt: Date.now(), stable: true, identityGrade: 'stable_id' } }, { taskStatus: 'done' });
  const account = await store.bindAccount(operator, { identityJobId: identity.id });
  const draft = await store.createDraft(operator, { accountId: account.id, idempotencyKey: 'fixture-baijiahao-draft', content });
  const { preparation } = await store.startPreparation(operator, draft.id, { idempotencyKey: 'fixture-baijiahao-prepare', expectedRevision: draft.revision });

  const chrome = await chromium.launch({ executablePath, headless: true,
    args: ['--use-mock-keychain', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => chrome.close());
  const connections = new Map<string, { connection: PageTools; context: BrowserContext }>();
  const sessionId = 'sess_fixture_baijiahao';
  const expiresAt = new Date(Date.now() + 8 * 60_000).toISOString();
  const entryExpiry = new Date(Date.now() + 4 * 60_000).toISOString();
  const signal = new AbortController().signal;
  let human: 'none' | 'waiting' | 'completed' = 'none';
  const handoff = new TaskHandoffStore(pool, createHumanControl(new CapyBrowser({ apiKey: 'fixture-only', fetchImpl: async (request, init) => {
    const path = new URL(String(request)).pathname;
    if (init?.method === 'GET') {
      assert.ok(path.endsWith('/' + sessionId));
      return Response.json({ code: 'ok', data: { session_id: sessionId, status: 'ready', expires_at: expiresAt,
        human_action_status: human, control_state: human === 'waiting' ? 'human_action_pending' : 'agent',
        human_action: human === 'waiting' ? { expires_at: entryExpiry, url: null } : null } });
    }
    assert.ok(path.endsWith('/' + sessionId + '/handoff'));
    human = 'waiting';
    return Response.json({ code: 'ok', data: { session_id: sessionId, control_state: 'human_action_pending',
      human_action: { url: 'https://capybrowser.app.baizhi.cloud/human#fixture-baijiahao', expires_at: entryExpiry } } });
  } })));
  let clickedAt: string | undefined, published = false;
  const visits: string[] = [], trustedClicks: string[] = [], assetLoads: string[] = [], guards: string[] = [];
  const author = `<header><a href="https://author.baidu.com/home?app_id=${authorId}">实名账号</a></header>`;
  const browsers: Parameters<typeof runPublishingJob>[1] = {
    async publicationConnection(job, _signal, hosts, opts) {
      assert.deepEqual(hosts, ['baijiahao.baidu.com']);
      const original = connections.get(job.taskId);
      if (opts?.requireExisting) { assert.ok(original); return original.connection; }
      assert.equal(original, undefined);
      assert.ok(await repo.reserveBrowser(job, 2, 120));
      await repo.updateBrowser(job, { createDispatched: true });
      await repo.updateBrowser(job, { status: 'ready', sessionId: job.taskId === preparation.taskId ? sessionId : `fixture-${job.taskId}`, expiresAt });
      const context = await chrome.newContext({ serviceWorkers: 'block' });
      await context.exposeBinding('fixtureBaijiahaoClick', (_source, label: string) => {
        trustedClicks.push(label);
        if (label === '发布') clickedAt = new Date().toISOString();
      });
      await context.route('**/*', route => {
        const url = route.request().url();
        visits.push(url);
        const fixture = [cover, ...rest].find(asset => asset.url === url);
        if (fixture) return route.fulfill({ contentType: 'image/png', body: fixture.bytes });
        let html;
        if (url === BAIJIAHAO_EDITOR_URL) html = author + `<main><div class="FeEditorApp" contenteditable="true" data-placeholder="标题" style="min-height:24px"></div>
          <iframe id="ueditor_fixture" src="${frameUrl}"></iframe><p id="saved" role="status">字数 0 草稿恢复完成</p>
          <section class="cover"><label><input type="radio" name="cover" checked>单图</label>
          <label><input type="radio" name="cover">三图</label><button type="button" id="choose">选择封面</button>
          ${extended ? Array.from({ length: 3 }, (_, index) => `<div class="bai-cover-item" data-slot="${index}">封面 ${index + 1}</div>`).join('') : ''}</section>
          <button type="button" id="publish">发布</button><div role="status" id="toast" hidden>发布成功</div>
          <div role="dialog" id="cover-dialog" hidden><label>本地上传<input type="file" accept="image/png"></label>
          <p>封面预览(4:3)</p><button type="button">取消</button><button type="button" id="confirm-cover">确定 (1)</button></div></main>
          <script>
          addEventListener('message',event=>{
            if(event.origin===location.origin && event.data?.kind==='fixture-text')document.querySelector('#saved').textContent='字数 '+event.data.count+' 已保存';
          });
          document.querySelector('#choose').addEventListener('click',event=>{
            if(!event.isTrusted)return; window.fixtureBaijiahaoClick('选择封面'); document.querySelector('#cover-dialog').hidden=false;
          });
          document.querySelector('#confirm-cover').addEventListener('click',event=>{
            if(!event.isTrusted)return;
            const dialog=document.querySelector('#cover-dialog'), file=dialog.querySelector('input').files[0];
            if(!file)return; window.fixtureBaijiahaoClick('确定 (1)');
            const image=new Image(); image.width=320;image.height=240;image.src=URL.createObjectURL(file);
            document.querySelector('section.cover').append(image); dialog.hidden=true;
          });
          document.querySelector('#publish').addEventListener('click',event=>{
            if(event.isTrusted){document.querySelector('#toast').hidden=false;
              window.fixtureBaijiahaoClick('发布').then(()=>window.location.href='${clueUrl}');}
          });</script>`;
        else if (url === frameUrl) html = `<!doctype html><html><head><script>
          addEventListener('DOMContentLoaded',()=>document.body.addEventListener('input',()=>parent.postMessage({kind:'fixture-text',
            count:Array.from(document.body.innerText.replace(/\\s/g,'')).length},location.origin)));
          </script></head><body contenteditable="true" style="min-height:100px;white-space:pre-wrap"></body></html>`;
        else if (url === clueUrl) html = author + '<main><p role="status">文章发布成功</p></main>';
        else if (url === BAIJIAHAO_LIST_URL) {
          const row = (id: string, status: string, when?: string) => `<article data-article-id="${id}"><h2>${title}</h2><span class="status">${status}</span>
            ${when ? `<time datetime="${when}">刚刚</time>` : ''}</article>`;
          html = author + '<main><h1>内容管理</h1>' + row(oldId, '已发布', new Date(Date.now() - 86_400_000).toISOString()) +
            (clickedAt ? row(postId, published ? '已发布' : '审核中', published ? undefined : clickedAt) : '') + '</main>';
        } else return route.abort();
        return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'cache-control': 'no-store' }, body: html });
      });
      const connection = new PageTools(chrome, context, () => {}, 2300, async ref => {
        assert.ok([cover, ...rest].some(item => item.id === ref));
        assetLoads.push(ref);
        return (await assets.loadForBrowser(operator, [ref]))[0];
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
  await runPublishingPreparation(store, browsers, prepare, signal).catch(async error => {
    const current = connections.get(prepare.taskId)?.context.pages().find(page => page.url() === BAIJIAHAO_EDITOR_URL);
    const proof = await current?.evaluate(`(${BAIJIAHAO_PUBLISHING_PROBE}).data`).catch(() => null);
    const frameMarkup = await current?.frames().find(frame => frame.url() === frameUrl)?.locator('body').innerHTML().catch(() => null);
    t.diagnostic(JSON.stringify({ visits, guards, trustedClicks, proof, frameMarkup }));
    throw error;
  });
  const original = connections.get(prepare.taskId)!;
  const editor = original.context.pages().find(page => page.url() === BAIJIAHAO_EDITOR_URL);
  assert.ok(editor);
  assert.equal(await editor.locator('.FeEditorApp').innerText(), title);
  const tabs = await original.connection.execute('tabs_list', {}, signal);
  const editorTab = (tabs.data as { url: string; tabId: number }[]).find(tab => tab.url === BAIJIAHAO_EDITOR_URL);
  assert.ok(tabs.ok && editorTab);
  const { probe } = await baijiahaoPublishingPort(original.connection).inspect(editorTab.tabId, signal);
  assert.equal(probe.kind, 'editor');
  assert.equal(probe.body, body);
  const preparatoryClicks = extended ? [] : ['选择封面', '确定 (1)'];
  assert.deepEqual(trustedClicks, preparatoryClicks);
  assert.equal(await editor.locator('section.cover img').count(), extended ? 0 : 1);
  const parked = await handoff.read(operator, prepare.taskId);
  assert.ok(parked.available);
  await handoff.mutate(operator, prepare.taskId, { action: 'begin', requestId: 'fixture-baijiahao-human',
    expectedRevision: parked.revision!, expectedStatus: 'none' });
  if (extended) {
    await editor.getByLabel('三图').check();
    await editor.locator('.bai-cover-item').evaluateAll(async (slots, pictures) => {
      const images = slots.map((slot, index) => {
        const { width, height, url } = pictures[index];
        const image = new Image(width, height);
        image.src = url;
        slot.replaceChildren(image);
        return image;
      });
      await Promise.all(images.map(image => image.decode()));
    }, [cover, ...rest.slice(0, 2)].map(({ url, width, height }) => ({ url, width, height })));
    await editor.frameLocator('iframe').locator('body').evaluate(async (root, pictures) => {
      const images = pictures.map(({ url, width, height }) => {
        const image = new Image(width, height);
        image.src = url;
        const paragraph = document.createElement('p');
        paragraph.append(image);
        return { image, paragraph };
      });
      root.insertBefore(images[0].paragraph, root.firstChild?.nextSibling ?? null);
      root.append(images[1].paragraph);
      await Promise.all(images.map(({ image }) => image.decode()));
    }, rest.slice(2).map(({ url, width, height }) => ({ url, width, height })));
    const approved = await baijiahaoPublishingPort(original.connection).inspect(editorTab.tabId, signal, media);
    assert.ok(approved.finalRef, JSON.stringify(approved.probe));
  }
  human = 'completed';
  const proof = await store.preparationControl(operator, prepare.taskId);
  assert.ok(proof?.handoffSeq);
  const { submission } = await store.startManagedSubmission(operator, draft.id, { expectedRevision: draft.revision,
    idempotencyKey: 'fixture-baijiahao-submit', publishAuthorized: true, preparationTaskId: prepare.taskId }, proof);
  assert.equal(submission.taskId, prepare.taskId);
  const submit = await claim('publication', prepare.taskId);
  assert.deepEqual(submit.payload, { submissionId: submission.id });
  const accepted = await runPublishingJob(store, browsers, submit, signal);
  if (accepted.result.state !== 'submitted') t.diagnostic(JSON.stringify({ result: accepted.result, guards, trustedClicks, visits }));
  assert.equal(accepted.result.state, 'submitted');
  assert.equal(accepted.result.receipt?.platformArticleId, postId);
  assert.equal(accepted.result.receipt?.url, BAIJIAHAO_LIST_URL);
  assert.deepEqual(trustedClicks, [...preparatoryClicks, '发布']);
  assert.ok(assetLoads.length >= 2);
  assert.deepEqual(new Set(assetLoads), new Set([cover, ...rest].map(asset => asset.id)));
  assert.equal(guards.filter(stage => stage === 'returned').length, 2);
  assert.ok(visits.includes(clueUrl));
  if (extended) for (const asset of [cover, ...rest]) {
    assert.equal(visits.filter(url => url === asset.url).length, 1, 'only the original mounted CDN response is used');
  }

  const settle = async (job: ClaimedJob, result: Awaited<ReturnType<typeof runPublishingJob>>) => {
    await repo.completeJob(job, result.result, { taskStatus: result.status, failed: result.status !== 'done', summary: result.summary });
    const closing = await claim('close', job.taskId);
    assert.equal((await repo.capacity()).used, 1);
    await repo.updateBrowser(closing, { status: 'released' });
    await repo.completeJob(closing, { ok: true });
    assert.equal((await repo.capacity()).used, 0);
  };
  await settle(submit, accepted);
  visits.length = 0;
  published = true;
  await store.startManagedVerification(operator, submission.id, 'fixture-baijiahao-verify');
  const verify = await claim('publication_verify');
  const confirmed = await runPublishingJob(store, browsers, verify, signal);
  assert.equal(confirmed.result.state, 'published');
  assert.equal(confirmed.result.dispatch, 'read_only');
  assert.equal(confirmed.result.receipt?.platformArticleId, postId);
  assert.equal(confirmed.result.receipt?.url, BAIJIAHAO_LIST_URL);
  assert.ok(visits.length > 0 && visits.every(url => url === BAIJIAHAO_LIST_URL));
  assert.deepEqual(trustedClicks, [...preparatoryClicks, '发布']);
  await settle(verify, confirmed);
  assert.equal((await store.getSubmission(operator, submission.id)).state, 'published');
}

test('Baijiahao Worker registers the original iframe, verifies a real private cover after handback, and publishes once', testOptions,
  t => exerciseBaijiahaoWorker(t));
test('Baijiahao Worker verifies three cover slots and in-order CDN images in the returned original iframe', testOptions,
  t => exerciseBaijiahaoWorker(t, true));
