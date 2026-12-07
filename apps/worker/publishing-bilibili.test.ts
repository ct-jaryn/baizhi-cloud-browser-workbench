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
import type { BrowserContext, Request } from 'playwright-core';
import { CapyBrowser, bilibiliPublishingPort } from '../../packages/browser/index.ts';
import { PageTools } from '../../packages/browser/connection.ts';
import { createHumanControl } from '../../packages/browser/human-control.ts';
import type { ClaimedJob, Principal } from '../../packages/contracts/index.ts';
import { BILIBILI_EDITOR_FRAME_URL, BILIBILI_EDITOR_URL, BILIBILI_LIST_FRAME_URL, BILIBILI_LIST_URL } from '../../packages/contracts/publishing-settings.ts';
import { AssetRepository, DiskAssetObjects } from '../../packages/domain/assets/index.ts';
import { PublishingStore } from '../../packages/domain/publishing/store/store.ts';
import { TaskHandoffStore } from '../../packages/domain/task-execution/handoff.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { runPublishingJob, runPublishingPreparation } from './publishing.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const operator: Principal = { orgId: 'fixture-bilibili-org', actorId: 'fixture-admin', role: 'admin' };
const uid = '123456789', opusId = '1135792468113579246', otherId = '1135792468113579250';
const opusUrl = `https://www.bilibili.com/opus/${opusId}`;
const createUrl = 'https://api.bilibili.com/x/dynamic/feed/create/opus?csrf=fixture&gaia_source=main_web';
const taintedCoverUrl = 'https://i0.hdslb.com/bfs/new_dyn/dad0dad0dad0dad0dad0dad0dad0dad0.png';
const title = 'B 站专栏冻结标题';
const body = '这是原文第一段。\n\n这是含 #原始标签# 的第二段。';

function fixtureCover(tint = 0) {
  const width = 640, height = 360;
  const pixels = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = (width * 3 + 1) * y + 1 + x * 3;
    pixels[offset] = x < 220 ? 190 - tint : 35 + tint;
    pixels[offset + 1] = y < 170 ? 120 + tint : 205 - tint;
    pixels[offset + 2] = x / 2 < y ? 175 : 70;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const chunk = (name: string, bytes: Buffer) => {
    const payload = Buffer.concat([Buffer.from(name, 'ascii'), bytes]);
    const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    checksum.writeUInt32BE(crc32(payload));
    return Buffer.concat([size, payload, checksum]);
  };
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

const testOptions = { skip: (!executablePath || !connectionString) && '需要隔离 PostgreSQL 和本机 Chromium 夹具', timeout: 40_000 } as const;

async function exerciseWorker(t: TestContext, modern: boolean, withBodyImages = false) {
  const coverUrl = withBodyImages ? taintedCoverUrl : 'https://member.bilibili.com/fixture-cover.png';
  let coverRequests = 0;
  const control = new Pool({ connectionString });
  const schema = `bilibili_worker_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 1 });
  t.after(async () => { await pool.end(); try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); } });
  await migrate(pool);
  const volume = await mkdtemp(join(tmpdir(), 'jaryn-bilibili-worker-'));
  t.after(() => rm(volume, { recursive: true, force: true }));
  const assets = new AssetRepository(pool, new DiskAssetObjects(join(volume, 'objects')));
  const library = await assets.createLibrary(operator, { name: 'B 站封面夹具' });
  const coverBytes = fixtureCover();
  const cover = await assets.addItem(operator, library.id, { filename: 'original-cover.png', mime: 'image/png', bytes: coverBytes });
  const bodyMedia = withBodyImages ? await Promise.all([1, 2].map(async index => {
    const bytes = fixtureCover(index * 30);
    const asset = await assets.addItem(operator, library.id, { filename: `body-${index}.png`, mime: 'image/png', bytes });
    const url = `https://i0.hdslb.com/bfs/new_dyn/${String(index).repeat(32)}.png`;
    return { asset, bytes, url };
  })) : [];
  const imageRefs = bodyMedia.map(({ asset }) => asset.id);
  const content = { title, body, coverRef: cover.id, ...(withBodyImages ? { imageRefs } : {}),
    bodyFormat: 'plain' as const, imageRequirement: 'required' as const };
  const paragraphs: Record<string, unknown>[] = body.split('\n').map(line => ({ para_type: 1, format: {},
    text: { nodes: line ? [{ node_type: 1, word: { words: line } }] : [] } }));
  if (withBodyImages) {
    const picture = ({ url }: { url: string }) => ({ para_type: 2, pic: { style: 0, pics: [{ url, width: 640, height: 360, size: 12.34 }] } });
    paragraphs.splice(1, 0, picture(bodyMedia[0]));
    paragraphs.push(picture(bodyMedia[1]), { para_type: 1, format: {}, text: { nodes: [] } });
  }
  const store = new PublishingStore(pool, assets), repo = new Repository(pool);
  const claim = async (kind: ClaimedJob['kind'], taskId?: string) => {
    const job = await repo.claimJob('fixture-bilibili-worker', 30, 2);
    assert.ok(job);
    assert.equal(job.kind, kind);
    if (taskId) assert.equal(job.taskId, taskId);
    return job;
  };
  const { task } = await repo.createTask(operator, { title: '确认账号', goal: '读取账号身份', mode: 'external',
    idempotencyKey: 'fixture-bilibili-identity', profileId: 'fixture-bilibili-profile' });
  await repo.enqueue(operator, task.id, { kind: 'tool', requestId: 'fixture-bilibili-account', payload: { name: 'account_identity', args: { platformId: 'bilibili' } } });
  const identity = await claim('tool', task.id);
  await repo.completeJob(identity, { ok: true, data: { platformId: 'bilibili', name: '夹具创作者', userId: uid, url: BILIBILI_EDITOR_URL,
    tabId: 1, source: 'browser_tool', observedAt: Date.now(), stable: true, identityGrade: 'stable_id' } }, { taskStatus: 'done' });
  const account = await store.bindAccount(operator, { identityJobId: identity.id });
  const draft = await store.createDraft(operator, { accountId: account.id, idempotencyKey: 'fixture-bilibili-draft', content });
  const { preparation } = await store.startPreparation(operator, draft.id, { idempotencyKey: 'fixture-bilibili-prepare', expectedRevision: draft.revision });

  const chrome = await chromium.launch({ executablePath, headless: true,
    args: ['--use-mock-keychain', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => chrome.close());
  const connections = new Map<string, { connection: PageTools; context: BrowserContext }>();
  const sessionId = 'sess_fixture_bilibili';
  const expiresAt = new Date(Date.now() + 8 * 60_000).toISOString(), entryExpiry = new Date(Date.now() + 4 * 60_000).toISOString();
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
      human_action: { url: 'https://capybrowser.app.baizhi.cloud/human#fixture-bilibili', expires_at: entryExpiry } } });
  } })));

  const clicks: string[] = [], visits: string[] = [], assetLoads: string[] = [], guards: string[] = [];
  let listed = false, interceptedCreates = 0, createFinished = false, clickTime = 0;
  let createRequest: Request | undefined;
  const owner = `<header><a href="https://space.bilibili.com/${uid}">夹具创作者</a></header>`;
  const postRow = (id: string) => `<article data-article-id="${id}"><h2><a href="https://www.bilibili.com/opus/${id}">${title}</a></h2><span class="status">已发布</span></article>`;
  const browsers: Parameters<typeof runPublishingJob>[1] = {
    async publicationConnection(job, _signal, hosts, opts) {
      assert.deepEqual(hosts, job.kind === 'publication_verify' ? ['member.bilibili.com', 'www.bilibili.com'] : ['member.bilibili.com']);
      const previous = connections.get(job.taskId);
      if (opts?.requireExisting) { assert.ok(previous); return previous.connection; }
      assert.equal(previous, undefined);
      assert.ok(await repo.reserveBrowser(job, 2, 120));
      await repo.updateBrowser(job, { createDispatched: true });
      await repo.updateBrowser(job, { status: 'ready', expiresAt, sessionId: job.taskId === preparation.taskId ? sessionId : `fixture-${job.taskId}` });
      const context = await chrome.newContext({ serviceWorkers: 'block' });
      await context.exposeBinding('fixtureBiliClick', (_source, name: string, observedAt?: number) => {
        clicks.push(name);
        if (name === 'publish') clickTime = observedAt ?? 0;
        return name === 'publish' ? opusUrl : undefined;
      });
      context.on('request', request => {
        if (request.url() === createUrl && request.method() === 'POST') createRequest = request;
      });
      context.on('requestfinished', request => { if (request === createRequest) createFinished = true; });
      await context.route('**/*', route => {
        const url = route.request().url();
        visits.push(url);
        if (url === createUrl) {
          const cors = { 'access-control-allow-origin': 'https://member.bilibili.com',
            'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
          if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
          assert.equal(route.request().method(), 'POST');
          assert.deepEqual(route.request().postDataJSON(), { raw_content: '', opus_req: { scene: 12,
            meta: { app_meta: { from: 'create.creative.h5', mobi_app: 'web' } }, option: { private_pub: 2 },
            opus: { opus_source: 2, title, content: { paragraphs }, pub_info: {},
            article: { category_id: 15, list_id: 0, cover: [{ url: coverUrl, width: 640, height: 360, size: coverBytes.length }] } } } });
          interceptedCreates++;
          return route.fulfill({ status: 200, headers: cors, json: { code: 0, data: { dyn_id_str: opusId } } });
        }
        if (url === coverUrl) {
          coverRequests++;
          return route.fulfill({ contentType: 'image/png', body: coverBytes });
        }
        const media = bodyMedia.find(item => item.url === url);
        if (media) return route.fulfill({ contentType: 'image/png', body: media.bytes });
        let html;
        const frame = (src: string) => owner + `<main><iframe src="${src}" style="width:900px;height:660px"></iframe></main>`;
        if (url === BILIBILI_EDITOR_URL) html = frame(BILIBILI_EDITOR_FRAME_URL);
        else if (url === BILIBILI_LIST_URL) html = frame(BILIBILI_LIST_FRAME_URL);
        else if (url === BILIBILI_LIST_FRAME_URL) html = `<main><h1>图文管理</h1>${postRow(otherId)}${listed ? postRow(opusId) : ''}</main>`;
        else if (url === BILIBILI_EDITOR_FRAME_URL) html = `<main><textarea class="title-input__inner" placeholder="请输入标题（建议30字以内）"></textarea>
          <div class="tiptap ProseMirror" contenteditable="true" style="white-space:pre-wrap;min-height:100px"></div><span class="word-count">0/100000</span>
          <div><button id="settings" type="button">发布设置</button><button class="vui_button--blue" id="publish" type="button">发布</button>
          <button id="save" type="button">保存为草稿</button></div>
          <section class="publish-settings" aria-label="发布设置" hidden>
          <div class="form-item"><span class="form-item-label">可见范围</span><label><input type="radio" name="visibility" value="2" checked>所有人可见</label>
          <label><input type="radio" name="visibility" value="1">仅自己可见</label></div>
          <div class="form-item"><span class="form-item-label">定时发布</span><button type="button" role="switch" class="vui_switch--switch" aria-checked="false"></button></div>
          <div class="form-item"><span class="form-item-label">自定义封面</span><button id="switch" type="button" role="switch" class="vui_switch--switch" aria-checked="false"></button>
          <div class="selected-cover"></div></div></section>
          ${modern ? '<div role="dialog" class="publish-success-dialog" hidden><h2 class="success-text">你的专栏已提交成功</h2><button class="success-check" type="button">点击查看</button></div>'
            : '<div role="dialog" hidden><h2>你的专栏已提交成功</h2><a>点击查看</a></div>'}</main>
          <script>const editor=document.querySelector('.ProseMirror');
          editor.addEventListener('input',()=>document.querySelector('.word-count').textContent=Array.from(editor.innerText.replace(/\\s/g,'')).length+'/100000');
          document.querySelector('#settings').addEventListener('click',event=>{if(event.isTrusted)document.querySelector('section').hidden=false;});
          document.querySelector('#switch').addEventListener('click',event=>{if(event.isTrusted){event.currentTarget.setAttribute('aria-checked','true');
            const img=new Image();img.width=320;img.height=180;img.src='${coverUrl}';document.querySelector('.selected-cover').append(img);}});
          document.querySelector('#save').addEventListener('click',event=>{if(event.isTrusted)window.fixtureBiliClick('draft');});
          document.querySelector('#publish').addEventListener('click',async event=>{
            if(!event.isTrusted)return;
            const anchor=await window.fixtureBiliClick('publish',Date.now());
            const dialog=document.querySelector('[role=dialog]');
            const paragraphs=Array.from(editor.childNodes,node=>{
              const image=node.querySelector?.('img');
              return image ? {para_type:2,pic:{style:0,pics:[{url:image.currentSrc,width:image.naturalWidth,height:image.naturalHeight,size:12.34}]}} :
                {para_type:1,format:{},text:{nodes:node.textContent?[{node_type:1,word:{words:node.textContent}}]:[]}};
            });
            const cover=document.querySelector('.selected-cover img');
            const payload={raw_content:'',opus_req:{scene:12,meta:{app_meta:{from:'create.creative.h5',mobi_app:'web'}},option:{private_pub:2},
              opus:{opus_source:2,title:document.querySelector('textarea').value,content:{paragraphs},pub_info:{},
                article:{category_id:15,list_id:0,cover:[{url:cover.currentSrc,width:cover.naturalWidth,height:cover.naturalHeight,size:${coverBytes.length}}]}}}};
            const response=await fetch('${createUrl}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
            if((await response.json()).code!==0)return;
            if(!${modern})dialog.querySelector('a').href=anchor;
            dialog.hidden=false;
          });</script>`;
        else return route.abort();
        return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'cache-control': 'no-store' }, body: html });
      });
      const connection = new PageTools(chrome, context, () => {}, 2500, async ref => {
        assert.ok(ref === cover.id || imageRefs.includes(ref));
        assetLoads.push(ref);
        return (await assets.loadForBrowser(operator, [ref]))[0];
      });
      connections.set(job.taskId, { connection, context });
      return connection;
    },
    async beforePublicationWrite(job, _signal, opts) {
      if (job.kind === 'publication_prepare') { assert.equal(Boolean(opts?.requireReturnedControl), false); guards.push('prepare'); }
      else { assert.equal(job.kind, 'publication'); assert.equal(opts?.requireReturnedControl, true); assert.equal(human, 'completed'); guards.push('returned'); }
    },
    async execute(job, name, args, activeSignal, _hosts, _delivery, connection) {
      assert.equal(connection, connections.get(job.taskId)?.connection);
      assert.ok(connection);
      return connection.execute(name, args, activeSignal);
    },
    async disconnect(id) { assert.equal(id, preparation.taskId); },
  };

  const prepare = await claim('publication_prepare', preparation.taskId);
  await runPublishingPreparation(store, browsers, prepare, signal);
  const original = connections.get(prepare.taskId)!;
  const editor = original.context.pages().find(page => page.url() === BILIBILI_EDITOR_URL);
  assert.ok(editor);
  const frame = editor.frameLocator('iframe');
  assert.equal(await frame.locator('textarea').inputValue(), '');
  assert.equal(await frame.locator('.ProseMirror').innerText(), '');
  const parked = await handoff.read(operator, prepare.taskId);
  assert.ok(parked.available);
  await handoff.mutate(operator, prepare.taskId, { action: 'begin', requestId: 'fixture-bilibili-human', expectedRevision: parked.revision!, expectedStatus: 'none' });
  await frame.locator('textarea').fill(title);
  await frame.locator('.ProseMirror').fill(body);
  if (withBodyImages) {
    await frame.locator('.ProseMirror').evaluate(async (editor, sources) => {
      const nativeImage = (url: string) => {
        const wrapper = document.createElement('div');
        wrapper.className = 'eva3-enhanced-image-wrapper';
        wrapper.innerHTML = '<figure class="eva3-image-element" contenteditable="false"><div class="eva3-image-box"><img class="eva3-image-content" width="160" height="90"></div></figure>';
        wrapper.querySelector('img')!.src = url;
        return wrapper;
      };
      editor.insertBefore(nativeImage(sources[0]), editor.firstChild?.nextSibling ?? null);
      const cursor = document.createElement('p');
      cursor.innerHTML = '<br class="ProseMirror-trailingBreak">';
      editor.append(nativeImage(sources[1]), cursor);
      await Promise.all(Array.from(editor.querySelectorAll('img'), image => image.decode()));
    }, bodyMedia.map(item => item.url));
  }
  await frame.locator('#settings').click();
  await frame.locator('#switch').click();
  await frame.locator('.selected-cover img').evaluate((image: HTMLImageElement) => image.decode());
  if (modern) assert.equal(await frame.locator('[role=dialog] a').count(), 0);
  else assert.equal(await frame.locator('[role=dialog] a').getAttribute('href'), null);
  human = 'completed';
  const proof = await store.preparationControl(operator, prepare.taskId);
  assert.ok(proof?.handoffSeq);
  const { submission } = await store.startManagedSubmission(operator, draft.id, { expectedRevision: draft.revision,
    idempotencyKey: 'fixture-bilibili-submit', publishAuthorized: true, preparationTaskId: prepare.taskId }, proof);
  const submit = await claim('publication', prepare.taskId);
  assert.deepEqual(submit.payload, { submissionId: submission.id });
  const diagnoseAcceptance = async (dispatch?: string) => {
    const tabs = await original.connection.execute('tabs_list', {}, signal);
    const tab = (tabs.data as { url: string; tabId: number }[] | undefined)?.find(candidate => candidate.url === BILIBILI_EDITOR_URL);
    const read = tab && await bilibiliPublishingPort(original.connection).inspect(tab.tabId, signal, { coverRef: cover.id, imageRefs })
      .then(value => ({ kind: value.probe.kind }), error => ({ code: error?.code }));
    const request = createRequest;
    const response = createFinished && request ? await request.response().catch(() => null) : null;
    const sizes = createFinished && request ? await request.sizes().catch(() => null) : null;
    t.diagnostic(JSON.stringify({ visits, guards, clicks, assetLoads: assetLoads.length, dispatch, probe: read,
      modalVisible: await frame.locator('[role=dialog]').isVisible().catch(() => null),
      create: { interceptedCreates, finished: createFinished, afterClickMs: request && request.timing().startTime - clickTime,
        status: response?.status(), contentType: response?.headers()['content-type'], responseBodySize: sizes?.responseBodySize } }));
  };
  const accepted = await runPublishingJob(store, browsers, submit, signal).catch(async error => {
    await diagnoseAcceptance();
    throw error;
  });
  if (accepted.result.state !== 'submitted') await diagnoseAcceptance(accepted.result.dispatch);
  assert.equal(accepted.result.state, 'submitted');
  assert.equal(accepted.result.receipt?.platformArticleId, opusId);
  if (modern) assert.notEqual(accepted.result.receipt?.url, opusUrl);
  else assert.equal(accepted.result.receipt?.url, opusUrl);
  assert.equal(interceptedCreates, 1);
  assert.equal(coverRequests, 1, 'the Worker verifies the selected cover without refetching it');
  assert.deepEqual(clicks, ['publish']);
  assert.equal(guards.filter(stage => stage === 'returned').length, 2);
  assert.ok(assetLoads.length >= 2);
  assert.deepEqual(new Set(assetLoads), new Set([cover.id, ...imageRefs]));
  assert.ok(!visits.includes(BILIBILI_LIST_URL));

  const settle = async (job: ClaimedJob, outcome: Awaited<ReturnType<typeof runPublishingJob>>) => {
    await repo.completeJob(job, outcome.result, { taskStatus: outcome.status, failed: outcome.status !== 'done', summary: outcome.summary });
    const close = await claim('close', job.taskId);
    assert.equal((await repo.capacity()).used, 1);
    await repo.updateBrowser(close, { status: 'released' });
    await repo.completeJob(close, { ok: true });
    assert.equal((await repo.capacity()).used, 0);
  };
  await settle(submit, accepted);
  visits.length = 0;
  listed = true;
  await store.startManagedVerification(operator, submission.id, 'fixture-bilibili-verify');
  const verify = await claim('publication_verify');
  const confirmed = await runPublishingJob(store, browsers, verify, signal);
  assert.equal(confirmed.result.state, 'published');
  assert.equal(confirmed.result.dispatch, 'read_only');
  assert.equal(confirmed.result.receipt?.platformArticleId, opusId);
  assert.ok(visits.includes(BILIBILI_LIST_URL) && visits.includes(BILIBILI_LIST_FRAME_URL));
  assert.ok(visits.every(url => url === BILIBILI_LIST_URL || url === BILIBILI_LIST_FRAME_URL));
  assert.deepEqual(clicks, ['publish']);
  await settle(verify, confirmed);
}

test('Bilibili Worker binds a matching modal anchor to the native-create ID before read-only management', testOptions, t => exerciseWorker(t, false));
test('Bilibili Worker binds the official native-create response and button-only modal before read-only management', testOptions, t => exerciseWorker(t, true));

test('Bilibili Worker verifies ordered CDN body images and a no-CORS CDN cover after handoff', testOptions, t => exerciseWorker(t, true, true));
