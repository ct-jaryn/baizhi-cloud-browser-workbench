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
import { CapyBrowser, DAYU_EDITOR_URL, DAYU_LIST_URL, dayuPublishingPort } from '../../packages/browser/index.ts';
import { PageTools } from '../../packages/browser/connection.ts';
import { DAYU_PUBLISHING_PROBE } from '../../packages/browser/dayu-publishing-probe.ts';
import { createHumanControl } from '../../packages/browser/human-control.ts';
import type { ClaimedJob, Principal } from '../../packages/contracts/index.ts';
import { AssetRepository, DiskAssetObjects } from '../../packages/domain/assets/index.ts';
import { PublishingStore } from '../../packages/domain/publishing/store/store.ts';
import { TaskHandoffStore } from '../../packages/domain/task-execution/handoff.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { runPublishingJob, runPublishingPreparation } from './publishing.ts';

const executablePath = process.env.JARYN_BROWSER_TEST_EXECUTABLE;
const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const operator: Principal = { orgId: 'fixture-dayu-org', actorId: 'fixture-admin', role: 'admin' };
const ownerId = '2376543210', articleId = '6543210987654321', oldId = '6543210987654320';
const origin = 'https://mp.dayu.com', frameUrl = `${origin}/ueditor-fixture`, coverUrl = `${origin}/fixture-approved-cover.png`;
const inlineImages = [
  { url: `${origin}/fixture-inline-portrait.png`, width: 180, height: 280 },
  { url: `${origin}/fixture-inline-landscape.png`, width: 280, height: 180 },
];
const title = '大鱼号原始受控文章';
const lines = ['第一段原始中文正文。', '第二段原始中文正文。'];
const body = lines.join('\n\n');
const informationSource = '个人观点';

function fixtureImage(width: number, height: number, colorShift = 0) {
  const pixels = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = (width * 3 + 1) * y + 1 + x * 3;
    pixels[offset] = ((x < width / 3 ? 180 : 40) + colorShift) % 256;
    pixels[offset + 1] = y < 170 ? 100 : 210;
    pixels[offset + 2] = x / 2 < y ? 175 : 60;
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
async function exerciseDayuWorker(t: TestContext, extended = false) {
  const control = new Pool({ connectionString });
  const schema = `dayu_worker_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 1 });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const volume = await mkdtemp(join(tmpdir(), 'jaryn-dayu-worker-'));
  t.after(() => rm(volume, { recursive: true, force: true }));
  const assets = new AssetRepository(pool, new DiskAssetObjects(join(volume, 'objects')));
  const library = await assets.createLibrary(operator, { name: '大鱼号原封面夹具' });
  const coverBytes = fixtureImage(640, 360);
  const cover = await assets.addItem(operator, library.id, { filename: 'original-cover.png', mime: 'image/png', bytes: coverBytes });
  const images = await Promise.all(inlineImages.map(async ({ width, height, url }, index) => {
    const bytes = fixtureImage(width, height, 60 * (index + 1));
    const image = await assets.addItem(operator, library.id, { filename: `inline-${index}.png`, mime: 'image/png', bytes });
    return { id: image.id, bytes, url, width, height };
  }));
  const imageRefs = images.map(image => image.id);
  const extraCoverSources = extended ? await Promise.all([1, 2, 3].map(async index => {
    const width = index === 3 ? 240 : 640, height = index === 3 ? 320 : 360;
    const bytes = fixtureImage(width, height, index * 43);
    const asset = await assets.addItem(operator, library.id, { filename: `cover-${index + 1}.png`, mime: 'image/png', bytes });
    return { id: asset.id, bytes, url: `${origin}/fixture-cover-${index + 1}.png`, width, height };
  })) : [];
  const dayuCover = extended ? { additionalHorizontalRefs: [extraCoverSources[0].id, extraCoverSources[1].id] as const,
    verticalRef: extraCoverSources[2].id } : undefined;
  const media = { coverRef: cover.id, ...(dayuCover ? { dayuCover } : {}), imageRefs };
  const content = { title, body, ...media, bodyFormat: 'plain' as const, imageRequirement: 'required' as const };
  const store = new PublishingStore(pool, assets), repo = new Repository(pool);
  const claim = async (kind: ClaimedJob['kind'], taskId?: string) => {
    const job = await repo.claimJob('fixture-dayu-worker', 30, 2);
    assert.ok(job);
    assert.equal(job.kind, kind);
    if (taskId) assert.equal(job.taskId, taskId);
    return job;
  };
  const { task } = await repo.createTask(operator, { title: '确认账号', goal: '读取账号身份', mode: 'external',
    idempotencyKey: 'fixture-dayu-identity', profileId: 'fixture-dayu-profile' });
  await repo.enqueue(operator, task.id, { kind: 'tool', requestId: 'fixture-dayu-account', payload: { name: 'account_identity', args: { platformId: 'dayu' } } });
  const identity = await claim('tool', task.id);
  await repo.completeJob(identity, { ok: true, data: { platformId: 'dayu', name: '原拟稿账号', userId: ownerId, url: DAYU_EDITOR_URL,
    tabId: 1, source: 'browser_tool', observedAt: Date.now(), stable: true, identityGrade: 'stable_id' } }, { taskStatus: 'done' });
  const account = await store.bindAccount(operator, { identityJobId: identity.id });
  const draft = await store.createDraft(operator, { accountId: account.id, idempotencyKey: 'fixture-dayu-draft', content });
  const { preparation } = await store.startPreparation(operator, draft.id, { idempotencyKey: 'fixture-dayu-prepare', expectedRevision: draft.revision });
  assert.deepEqual(await store.publicationPreparationAssets(operator, preparation.taskId), {
    platformId: 'dayu', contentRevision: draft.revision, ...media,
  });
  assert.equal(await store.publicationPreparationAssets({ ...operator, orgId: 'unrelated-workspace' }, preparation.taskId), undefined);

  const chrome = await chromium.launch({ executablePath, headless: true,
    args: ['--use-mock-keychain', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'], env: { PATH: process.env.PATH ?? '' } });
  t.after(() => chrome.close());
  const connections = new Map<string, { connection: PageTools; context: BrowserContext }>();
  const sessionId = 'sess_fixture_dayu';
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
      human_action: { url: 'https://capybrowser.app.baizhi.cloud/human#fixture-dayu', expires_at: entryExpiry } } });
  } })));

  let finalClicks = 0, listedPublished = false;
  const assetLoads: string[] = [], guards: string[] = [], visits: string[] = [];
  const author = `<header><span class="account-name">原拟稿账号</span><span>账号 ID：${ownerId}</span></header>`;
  const covers = [{ id: cover.id, bytes: coverBytes, url: coverUrl, width: 320, height: 180 }, ...extraCoverSources];
  const horizontalCovers = covers.slice(0, extended ? 3 : 1), verticalCover = extended ? covers[3] : undefined;
  const mark = (image: { url: string; width: number; height: number }, alt = '') =>
    `<img alt="${alt}" src="${image.url}" width="${image.width}" height="${image.height}">`;
  const listCovers = extended ? `<div aria-label="横版封面">${horizontalCovers.map(image => mark(image)).join('')}</div>
    <div aria-label="竖版封面">${mark(verticalCover!)}</div>` : mark(covers[0], '文章封面');
  const slot = (image: (typeof covers)[number], index: number) => `<div class="article-write-article-cover-cover-item">
    <button class="choose-cover" data-index="${index}" data-url="${image.url}" data-width="${image.width}" data-height="${image.height}" type="button">设置封面</button></div>`;
  const article = (id: string, name: string, status: string, stamp?: string, complete?: string) => `<article class="article-item" data-article-id="${id}">
    <h2 class="title">${name}</h2><span class="status">${status}</span>${stamp ? `<time data-published-at="${stamp}">刚刚</time>` : ''}
    ${complete ? `<section aria-label="文章全文">${complete}</section>${listCovers}` : ''}</article>`;
  const older = article(oldId, '与原稿不同的旧文章', '已发布', new Date(Date.now() - 86_400_000).toISOString());
  const inlineMarkup = images.map(({ url, width, height }) => `<img width="${width}" height="${height}" src="${url}">`).join('');
  const complete = `<div>${lines[0]}</div><div><br></div><div>${lines[1]}</div>${covers.map(image => mark(image)).join('')}${inlineMarkup}`;
  const list = (row: string) => `<h1>作品管理</h1>${row}${older}`;

  const browsers: Parameters<typeof runPublishingJob>[1] = {
    async publicationConnection(job, _signal, hosts, opts) {
      assert.deepEqual(hosts, ['mp.dayu.com']);
      const original = connections.get(job.taskId);
      if (opts?.requireExisting) { assert.ok(original); return original.connection; }
      assert.equal(original, undefined);
      assert.ok(await repo.reserveBrowser(job, 2, 120));
      await repo.updateBrowser(job, { createDispatched: true });
      await repo.updateBrowser(job, { status: 'ready', expiresAt, sessionId: job.taskId === preparation.taskId ? sessionId : `fixture-${job.taskId}` });
      const context = await chrome.newContext({ serviceWorkers: 'block' });
      await context.exposeBinding('fixtureDayuPublish', () => {
        finalClicks++;
        return list(article(articleId, title, '审核中', new Date().toISOString(), complete));
      });
      await context.route('**/*', route => {
        const url = route.request().url();
        visits.push(url);
        const coverSource = covers.find(image => image.url === url);
        if (coverSource) return route.fulfill({ contentType: 'image/png', body: coverSource.bytes });
        const inline = images.find(image => image.url === url);
        if (inline) return route.fulfill({ contentType: 'image/png', body: inline.bytes });
        let html;
        if (url === DAYU_EDITOR_URL) html = author + `<main><input id="title" type="text"><div id="ue_editor"><iframe id="ueditor_0" src="${frameUrl}"></iframe></div>
          <fieldset aria-label="信息来源"><legend>信息来源</legend><label><input type="radio" name="source" checked>无需标注</label>
          <label><input type="radio" name="source">个人观点</label></fieldset>
          <div class="article-write-article-cover_normal"><div class="article-write-article-cover_normal-option">
          <span class="w-radio w-radio_checked" style="display:inline-block;width:16px;height:16px"></span><span>${extended ? '三封面' : '单封面'}</span></div>
          ${horizontalCovers.map(slot).join('')}</div>
          ${verticalCover ? `<div class="article-write-article-cover_vertical">${slot(verticalCover, 3)}</div>` : ''}
          <button id="preview" type="button">发表</button><section class="widgets-pop" hidden><h2>文章预览</h2>
          ${extended ? listCovers : ''}<button id="publish" type="button">确认发表</button></section></main>
          <script>const iframe=document.querySelector('#ueditor_0');
          iframe.addEventListener('load',()=> {const editorBody=iframe.contentDocument.body;let registered=0;
            editorBody.addEventListener('input',()=> {registered=Array.from(editorBody.innerText.replace(/\\s/g,'')).length;});
            setTimeout(()=>{window.UE={instants:{ue_editor:{body:editorBody,isReady:true,getContentLength:()=>registered}}};},650);});
          document.querySelectorAll('.choose-cover').forEach(button=>button.addEventListener('click',event=>{
            if(!event.isTrusted)return;
            const {url,width,height}=button.dataset;
            const picture=new Image(Number(width),Number(height));picture.src=url;button.replaceWith(picture);
            const bodyImage=picture.cloneNode();iframe.contentDocument.body.append(bodyImage);
          }));
          document.querySelector('#preview').addEventListener('click',event=>{if(event.isTrusted)document.querySelector('.widgets-pop').hidden=false;});
          document.querySelector('#publish').addEventListener('click',event=>{if(event.isTrusted)window.fixtureDayuPublish().then(markup=>setTimeout(()=>{
            history.pushState({},'','/dashboard/contents');document.querySelector('main').innerHTML=markup;},160));});</script>`;
        else if (url === frameUrl) html = '<!doctype html><html><head></head><body contenteditable="true" style="min-height:80px;white-space:pre-wrap"></body></html>';
        else if (url === DAYU_LIST_URL) html = author + `<main>${list(listedPublished ? article(articleId, title, '已发布') : '')}</main>`;
        else return route.abort();
        return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'cache-control': 'no-store' }, body: html });
      });
      const connection = new PageTools(chrome, context, () => {}, 2400, async ref => {
        assert.ok(covers.some(image => image.id === ref) || imageRefs.includes(ref));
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
  await runPublishingPreparation(store, browsers, prepare, signal).catch(async error => {
    const editor = connections.get(prepare.taskId)?.context.pages().find(page => page.url() === DAYU_EDITOR_URL);
    const proof = await editor?.evaluate(`(${DAYU_PUBLISHING_PROBE}).data`).catch(() => null);
    t.diagnostic(JSON.stringify({ visits, guards, proof }));
    throw error;
  });
  const original = connections.get(prepare.taskId)!;
  const editor = original.context.pages().find(page => page.url() === DAYU_EDITOR_URL);
  assert.ok(editor);
  assert.equal(await editor.locator('#title').inputValue(), '');
  assert.equal(await editor.frameLocator('iframe').locator('body').innerText(), '');
  const parked = await handoff.read(operator, prepare.taskId);
  assert.ok(parked.available);
  await handoff.mutate(operator, prepare.taskId, { action: 'begin', requestId: 'fixture-dayu-human', expectedRevision: parked.revision!, expectedStatus: 'none' });
  await editor.locator('#title').fill(title);
  await editor.frameLocator('iframe').locator('body').fill(body);
  await editor.getByLabel('个人观点').check();
  for (const index of covers.keys()) await editor.locator(`button[data-index="${index}"]`).click();
  await editor.locator('.article-write-article-cover-cover-item img').evaluateAll(images =>
    Promise.all(images.map(image => (image as HTMLImageElement).decode())));
  await editor.frameLocator('iframe').locator('body').evaluate(async (element, markup) => {
    element.insertAdjacentHTML('beforeend', markup);
    await Promise.all(Array.from(element.querySelectorAll('img'), image => image.decode()));
  }, inlineMarkup);
  await editor.locator('#preview').click();
  human = 'completed';
  const proof = await store.preparationControl(operator, prepare.taskId);
  assert.ok(proof?.handoffSeq);
  const { submission } = await store.startManagedSubmission(operator, draft.id, { expectedRevision: draft.revision,
    idempotencyKey: 'fixture-dayu-submit', publishAuthorized: true, informationSource, preparationTaskId: prepare.taskId }, proof);
  const submit = await claim('publication', prepare.taskId);
  assert.deepEqual(submit.payload, { submissionId: submission.id, informationSource });
  const accepted = await runPublishingJob(store, browsers, submit, signal).catch(async error => {
    const list = await original.connection.execute('tabs_list', {}, signal);
    const tab = (list.data as { url: string; tabId: number }[] | undefined)?.find(candidate => candidate.url === DAYU_EDITOR_URL);
    const read = tab && await dayuPublishingPort(original.connection).inspect(tab.tabId, signal, media).catch(() => null);
    t.diagnostic(JSON.stringify({ visits, guards, finalClicks, proof: read?.probe }));
    throw error;
  });
  assert.equal(accepted.result.state, 'submitted');
  assert.equal(accepted.result.receipt?.platformArticleId, articleId);
  assert.equal(accepted.result.receipt?.url, DAYU_LIST_URL);
  assert.equal(finalClicks, 1);
  assert.equal(guards.filter(stage => stage === 'returned').length, 2);
  assert.deepEqual(new Set(assetLoads), new Set([...covers.map(image => image.id), ...imageRefs]));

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
  listedPublished = true;
  await store.startManagedVerification(operator, submission.id, 'fixture-dayu-verify');
  const verify = await claim('publication_verify');
  const confirmed = await runPublishingJob(store, browsers, verify, signal);
  assert.equal(confirmed.result.state, 'published');
  assert.equal(confirmed.result.dispatch, 'read_only');
  assert.equal(confirmed.result.receipt?.platformArticleId, articleId);
  assert.ok(visits.length > 0 && visits.every(url => url === DAYU_LIST_URL));
  assert.equal(finalClicks, 1);
  await settle(verify, confirmed);
}

test('Dayu Worker resumes the original editor, verifies ordered private images and records the original work', testOptions, t => exerciseDayuWorker(t));
test('Dayu Worker binds all ordered horizontal and vertical covers before recording and releasing the original work', testOptions, t => exerciseDayuWorker(t, true));
