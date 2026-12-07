import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { CapyBrowser } from '../../packages/browser/index.ts';
import type { Principal, Task } from '../../packages/contracts/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { browserObservation } from './browser-observation.ts';
import { taskBrowserDownloads, withBrowserDownloadTransfer } from './browser-downloads.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId:'browser-downloads-workspace', actorId:'downloads-owner', role:'external' };
const sibling: Principal = { ...owner, actorId:'downloads-sibling' };
const admin: Principal = { ...owner, actorId:'downloads-admin', role:'admin' };
const foreignAdmin: Principal = { ...admin, orgId:'browser-downloads-foreign-workspace' };
const forbiddenBody = async () => assert.fail('unexpected request body read');
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown) => new Response(JSON.stringify(value), {
  status:200, headers:{ 'content-type':'application/json' },
});

function providerFixture() {
  const runs = new Map<string, 'starting' | 'ready' | 'released' | 'failed'>();
  const entries = new Map<string, unknown[]>();
  const files = new Map<string, { bytes: Buffer; sha256?: string }>();
  const requests: string[] = [];
  const provider = new CapyBrowser({ apiKey:'injected-download-fixture-key', fetchImpl:async (input, init) => {
    const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url.pathname}`);
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'openapi' || parts[1] !== 'v1' || parts[2] !== 'browser' || parts[3] !== 'sessions') {
      return json({ code:'not_found', data:{} });
    }
    const sessionId = parts[4];
    if (parts.length === 5 && method === 'GET') {
      return json({ code:'ok', data:{ session_id:sessionId, status:runs.get(sessionId) ?? 'ready' } });
    }
    if (parts.length === 6 && parts[5] === 'downloads' && method === 'GET') {
      return json({ code:'ok', data:{ downloads:entries.get(sessionId) ?? [] } });
    }
    if (parts.length === 8 && parts[5] === 'downloads' && parts[7] === 'content' && method === 'GET') {
      const file = files.get(parts[6]);
      if (!file) return json({ code:'not_found', data:{} });
      return new Response(new Uint8Array(file.bytes), { status:200, headers:{
        'content-type':'application/octet-stream', 'content-length':String(file.bytes.length),
        'x-content-sha256':file.sha256 ?? sha256(file.bytes),
      } });
    }
    return json({ code:'not_found', data:{} });
  } });
  return { provider, runs, entries, files, requests };
}

test('browser download helper requires an ordinary owner task and a live original session', { skip }, async t => {
  const schema = 'browser_downloads_scope_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis:3500 });
  const scopedUrl = new URL(connectionString!);
  scopedUrl.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString:scopedUrl.href, connectionTimeoutMillis:3500 });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const repo = new Repository(pool);
  const taskId = (index: number) => `d9957f97-21ab-408e-8b74-${String(index).padStart(12,'0')}`;
  const addTask = async (index: number, input: {
    principal?: Principal; mode?: Task['mode']; purpose?: Task['purpose']; sessionId?: string | null;
    sessionStatus?: 'starting' | 'ready' | 'released' | 'failed';
  } = {}) => {
    const principal = input.principal ?? owner;
    await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status,purpose)
      VALUES ($1,$2,$3,$1::uuid::text,'Download fixture','Fixture task','${input.mode ?? 'external'}','running',$4)`,
    [taskId(index), principal.orgId, principal.actorId, input.purpose ?? null]);
    if (input.sessionId !== undefined) {
      const status = input.sessionStatus ?? 'ready';
      const slot = status === 'released' || status === 'failed' ? null : index;
      await pool.query(`INSERT INTO cloud_browser_runs (task_id,slot,status,create_key,max_seconds,session_id)
        VALUES ($1,$2,$3,$4,60,$5)`, [taskId(index), slot, status, randomUUID(), input.sessionId]);
    }
  };
  await addTask(1, { sessionId:'session-owner', sessionStatus:'ready' });
  await addTask(2, { principal:sibling, sessionId:'session-sibling', sessionStatus:'ready' });
  await addTask(3, { mode:'agent', principal:owner, sessionId:'session-agent', sessionStatus:'ready' });
  await addTask(4, { purpose:'publication', principal:owner, sessionId:'session-publication', sessionStatus:'ready' });
  await addTask(5, { purpose:'knowledge_preview', principal:owner, sessionId:'session-knowledge-preview', sessionStatus:'ready' });
  await addTask(6, { principal:foreignAdmin, sessionId:'session-foreign', sessionStatus:'ready' });
  await addTask(7, { sessionId:null });
  await addTask(8, { sessionId:'session-starting', sessionStatus:'starting' });
  await addTask(9, { sessionId:'session-released', sessionStatus:'released' });
  await addTask(10, { sessionId:'session-failed', sessionStatus:'failed' });

  const fixture = providerFixture();
  const readyBytes = Buffer.from('original browser download fixture');
  fixture.runs.set('session-owner', 'ready');
  fixture.runs.set('session-starting', 'starting');
  fixture.runs.set('session-released', 'released');
  fixture.runs.set('session-failed', 'failed');
  fixture.entries.set('session-owner', [{ id:'ready-file', filename:'原始文件.txt', state:'ready', size_bytes:readyBytes.length,
    sha256:sha256(readyBytes), download_url:'https://provider.example/private-token', provider_session_id:'provider-private-session' }]);
  fixture.files.set('ready-file', { bytes:readyBytes });
  const startingBytes = Buffer.from('starting session is still available');
  fixture.entries.set('session-starting', [{ id:'starting-file', filename:'starting.txt', state:'ready', size_bytes:startingBytes.length,
    sha256:sha256(startingBytes) }]);
  fixture.files.set('starting-file', { bytes:startingBytes });

  const base = { repo, provider:fixture.provider, taskId:taskId(1) };
  assert.deepEqual(await taskBrowserDownloads({ ...base, principal:owner }), {
    status:200, data:{ downloads:[{
      id:'ready-file', filename:'原始文件.txt', state:'ready', bytes:readyBytes.length, sha256:sha256(readyBytes),
      downloadPath:`/api/tasks/${taskId(1)}/browser/downloads/ready-file`,
    }] },
  });
  assert.doesNotMatch(JSON.stringify(await taskBrowserDownloads({ ...base, principal:owner })),
    /injected-download-fixture-key|provider\.example|private-token|provider-private-session/);

  const resumed = await taskBrowserDownloads({ ...base, principal: owner, publicTask: { id: taskId(9), attempt: 2 } });
  assert.equal(resumed.data?.downloads[0].downloadPath, `/api/tasks/${taskId(9)}/browser/downloads/ready-file?attempt=2`);

  const beforeDenied = fixture.requests.length;
  await assert.rejects(taskBrowserDownloads({ ...base, principal:owner, taskId:taskId(2) }), { code:'task_not_found', status:404 });
  await assert.rejects(taskBrowserDownloads({ ...base, principal:owner, taskId:taskId(3) }), { code:'task_not_found', status:404 });
  await assert.rejects(taskBrowserDownloads({ ...base, principal:owner, taskId:taskId(4) }), { code:'task_not_found', status:404 });
  await assert.rejects(taskBrowserDownloads({ ...base, principal:admin, taskId:taskId(6) }), { code:'task_not_found', status:404 });
  await assert.rejects(taskBrowserDownloads({ ...base, principal:owner, taskId:taskId(7) }), { code:'browser_not_started', status:409 });
  for (const id of [taskId(9), taskId(10)]) {
    await assert.rejects(taskBrowserDownloads({ ...base, principal:owner, taskId:id }), { code:'download_gone', status:410 });
    await assert.rejects(taskBrowserDownloads({ ...base, principal:owner, taskId:id, downloadId:'ready-file' }),
      { code:'download_gone', status:410 });
  }
  assert.equal(fixture.requests.length, beforeDenied,
    'task scope, missing sessions, and locally released/failed sessions reject before provider access');

  await assert.rejects(browserObservation({ repo, provider:fixture.provider, principal:admin, taskId:taskId(5),
    action:'downloads', method:'GET', body:forbiddenBody }), { code:'knowledge_preview_control_reserved', status:409 });
  const starting = await taskBrowserDownloads({ ...base, principal:owner, taskId:taskId(8) });
  if (!starting.data) assert.fail('a session listing should return download metadata');
  assert.deepEqual(starting.data.downloads.map(file => file.id), ['starting-file']);
  const startingFile = await taskBrowserDownloads({ ...base, principal:owner, taskId:taskId(8), downloadId:'starting-file' });
  if (!startingFile.download) assert.fail('a starting original session may expose its ready file');
  assert.deepEqual(startingFile.download.bytes, startingBytes);

  const adminDownload = await taskBrowserDownloads({ ...base, principal:admin });
  assert.equal(adminDownload.status, 200, 'workspace admin retains same-workspace ordinary-session access');
  const adminAgent = await taskBrowserDownloads({ ...base, principal:admin, taskId:taskId(3) });
  if (!adminAgent.data) assert.fail('workspace admin retains existing observation of managed browser runs');
  assert.deepEqual(adminAgent.data.downloads, []);
});

test('download listing and content enforce state, uniqueness, byte limits and integrity', { skip }, async t => {
  const schema = 'browser_downloads_content_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis:3500 });
  const scopedUrl = new URL(connectionString!);
  scopedUrl.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString:scopedUrl.href, connectionTimeoutMillis:3500 });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const repo = new Repository(pool);
  const taskId = 'e9957f97-21ab-408e-8b74-000000000001';
  await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status)
    VALUES ($1,$2,$3,$1::uuid::text,'Download fixture','Fixture task','external','running')`, [taskId, owner.orgId, owner.actorId]);
  await pool.query(`INSERT INTO cloud_browser_runs (task_id,slot,status,create_key,max_seconds,session_id)
    VALUES ($1,1,'ready',$2,60,'session-content')`, [taskId, randomUUID()]);

  const fixture = providerFixture();
  fixture.runs.set('session-content', 'ready');
  const small = Buffer.from('verified small file');
  const exactInlineLimit = Buffer.alloc(1024 * 1024, 0x62);
  const aboveInlineLimit = Buffer.alloc(1024 * 1024 + 1, 0x63);
  const mismatchBody = Buffer.from('content whose hash will not match');
  const wrongLengthBody = Buffer.from('short body');
  const tooLarge = 16 * 1024 * 1024 + 1;
  const metadata = [
    { id:'small-file', filename:'small.txt', state:'ready', size_bytes:small.length, sha256:sha256(small), download_url:'https://provider.invalid/small-secret' },
    { id:'receiving-file', filename:'receiving.bin', state:'receiving', size_bytes:12, error_code:'private-receiving-code' },
    { id:'failed-file', filename:'failed.bin', state:'failed', size_bytes:12, error_code:'private-failure-code' },
    { id:'exact-inline-limit', filename:'exact.bin', state:'ready', size_bytes:exactInlineLimit.length, sha256:sha256(exactInlineLimit) },
    { id:'above-inline-limit', filename:'above.bin', state:'ready', size_bytes:aboveInlineLimit.length, sha256:sha256(aboveInlineLimit) },
    { id:'over-http-limit', filename:'too-large.bin', state:'ready', size_bytes:tooLarge, sha256:'a'.repeat(64), provider_token:'private-size-token' },
    { id:'wrong-hash', filename:'wrong-hash.bin', state:'ready', size_bytes:mismatchBody.length, sha256:'0'.repeat(64) },
    { id:'wrong-length', filename:'wrong-length.bin', state:'ready', size_bytes:wrongLengthBody.length + 1, sha256:sha256(wrongLengthBody) },
  ];
  fixture.entries.set('session-content', metadata);
  fixture.files.set('small-file', { bytes:small });
  fixture.files.set('exact-inline-limit', { bytes:exactInlineLimit });
  fixture.files.set('above-inline-limit', { bytes:aboveInlineLimit });
  fixture.files.set('wrong-hash', { bytes:mismatchBody });
  fixture.files.set('wrong-length', { bytes:wrongLengthBody });

  const input = { repo, provider:fixture.provider, principal:owner, taskId };
  const listed = await taskBrowserDownloads(input);
  assert.equal(listed.status, 200);
  if (!listed.data) assert.fail('a download listing should return metadata');
  assert.deepEqual(listed.data.downloads.map(file => file.id), metadata.map(file => file.id));
  const smallListing = listed.data.downloads.find(file => file.id === 'small-file');
  if (!smallListing) assert.fail('ready file must be listed');
  if (!smallListing.downloadPath) assert.fail('ready in-limit downloads must include a relative path');
  assert.ok(smallListing.downloadPath.startsWith(`/api/tasks/${taskId}/browser/downloads/`));
  assert.equal(new URL(smallListing.downloadPath, 'http://local.test').origin, 'http://local.test');
  const aboveInlineListing = listed.data.downloads.find(file => file.id === 'above-inline-limit');
  if (!aboveInlineListing) assert.fail('above-inline-limit file must be listed');
  if (!aboveInlineListing.downloadPath) assert.fail('an in-HTTP-limit file must retain its relative path');
  assert.equal(new URL(aboveInlineListing.downloadPath, 'http://local.test').origin, 'http://local.test');
  assert.ok(!listed.data.downloads.find(file => file.id === 'receiving-file')?.downloadPath);
  assert.ok(!listed.data.downloads.find(file => file.id === 'failed-file')?.downloadPath);
  assert.ok(!listed.data.downloads.find(file => file.id === 'over-http-limit')?.downloadPath);
  assert.doesNotMatch(JSON.stringify(listed), /provider\.invalid|small-secret|private-receiving-code|private-failure-code|private-size-token|provider_token/);

  const direct = await taskBrowserDownloads({ ...input, downloadId:'small-file' });
  assert.equal(direct.status, 200);
  if (!direct.download) assert.fail('download retrieval should return verified bytes');
  assert.deepEqual(direct.download, { bytes:small, filename:'small.txt', sha256:sha256(small) });
  const inlineAtLimit = await taskBrowserDownloads({ ...input, downloadId:'exact-inline-limit', inline:true });
  if (!inlineAtLimit.download) assert.fail('a file exactly at the MCP inline limit should be returned inline');
  assert.equal(inlineAtLimit.download.bytes.length, 1024 * 1024);
  const beforeLargeInline = fixture.requests.length;
  await assert.rejects(taskBrowserDownloads({ ...input, downloadId:'above-inline-limit', inline:true }),
    { code:'download_http_required', status:413 });
  assert.equal(fixture.requests.slice(beforeLargeInline).some(request => request.endsWith('/content')), false,
    'MCP oversize check runs before fetching file content');
  const aboveInlineViaHttp = await taskBrowserDownloads({ ...input, downloadId:'above-inline-limit', inline:false });
  if (!aboveInlineViaHttp.download) assert.fail('HTTP can retrieve files above the MCP inline limit');
  assert.equal(aboveInlineViaHttp.download.bytes.length, 1024 * 1024 + 1);
  const beforeHttpLimit = fixture.requests.length;
  await assert.rejects(taskBrowserDownloads({ ...input, downloadId:'over-http-limit' }),
    { code:'download_limit_exceeded', status:413 });
  assert.equal(fixture.requests.slice(beforeHttpLimit).some(request => request.endsWith('/content')), false,
    'HTTP over-limit checks run before fetching file content');
  for (const id of ['receiving-file', 'failed-file']) {
    await assert.rejects(taskBrowserDownloads({ ...input, downloadId:id }), { code:'download_not_ready', status:409 });
  }
  await assert.rejects(taskBrowserDownloads({ ...input, downloadId:'not-in-list' }), { code:'download_not_found', status:404 });
  for (const id of ['wrong-hash', 'wrong-length']) {
    await assert.rejects(taskBrowserDownloads({ ...input, downloadId:id }),
      { code:'cloud_browser_download_unconfirmed', status:502 });
  }
  const originalEntries = fixture.entries.get('session-content')!;
  fixture.entries.set('session-content', [metadata[0], { ...metadata[0], filename:'duplicate.txt' }]);
  await assert.rejects(taskBrowserDownloads(input), { code:'cloud_browser_invalid_response', status:502 });
  fixture.entries.set('session-content', originalEntries);
});

test('download errors are stable and browser observation opens only external GET downloads', { skip }, async t => {
  const schema = 'browser_downloads_route_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis:3500 });
  const scopedUrl = new URL(connectionString!);
  scopedUrl.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString:scopedUrl.href, connectionTimeoutMillis:3500 });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const repo = new Repository(pool);
  const taskId = 'f9957f97-21ab-408e-8b74-000000000001';
  await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status)
    VALUES ($1,$2,$3,$1::uuid::text,'Download route fixture','Fixture task','external','running')`, [taskId, owner.orgId, owner.actorId]);
  await pool.query(`INSERT INTO cloud_browser_runs (task_id,slot,status,create_key,max_seconds,session_id)
    VALUES ($1,1,'ready',$2,60,'session-route')`, [taskId, randomUUID()]);

  const fixture = providerFixture();
  fixture.runs.set('session-route', 'ready');
  const bytes = Buffer.from('route download fixture');
  fixture.entries.set('session-route', [{ id:'route-file', filename:'route.txt', state:'ready', size_bytes:bytes.length, sha256:sha256(bytes) }]);
  fixture.files.set('route-file', { bytes });
  const response = await browserObservation({ repo, provider:fixture.provider, principal:owner, taskId,
    action:'downloads', method:'GET', body:forbiddenBody });
  assert.deepEqual(response, { status:200, data:{ downloads:[{
    id:'route-file', filename:'route.txt', state:'ready', bytes:bytes.length, sha256:sha256(bytes),
    downloadPath:`/api/tasks/${taskId}/browser/downloads/route-file`,
  }] } });
  const content = await browserObservation({ repo, provider:fixture.provider, principal:owner, taskId,
    action:'downloads', method:'GET', resourceId:'route-file', body:forbiddenBody });
  assert.deepEqual(content, { status:200, download:{ bytes, filename:'route.txt', sha256:sha256(bytes) } });

  const requestsBeforeDenied = fixture.requests.length;
  for (const [action, method] of [
    ['state','GET'], ['view','GET'], ['view','POST'], ['handoff','GET'], ['handoff','POST'],
    ['egress','GET'], ['egress','POST'], ['downloads','POST'],
  ] as const) {
    await assert.rejects(browserObservation({ repo, provider:fixture.provider, principal:owner, taskId, action, method, body:forbiddenBody }),
      { code:'permission_denied', status:403 });
  }
  assert.equal(fixture.requests.length, requestsBeforeDenied, 'disallowed external observations must not contact the provider');

  const adminState = await browserObservation({ repo, provider:fixture.provider, principal:admin, taskId, action:'state', method:'GET', body:forbiddenBody });
  assert.deepEqual(adminState, { status:200, data:{ browser:{ id:'session-route', status:'ready' } } });
});


test('browser download transfer slots survive until response completion and release on errors or disconnect', async () => {
  const responses = Array.from({ length: 5 }, () => new EventEmitter() as unknown as ServerResponse);
  const [first, second, third, fourth, fifth] = responses;
  try {
    for (const res of responses.slice(0, 4)) {
      assert.equal(await withBrowserDownloadTransfer(res, async () => 'buffered'), 'buffered');
    }
    await assert.rejects(withBrowserDownloadTransfer(fifth, async () => assert.fail('busy slots must not start a transfer')),
      { code:'browser_download_busy', status:429 });
    first.emit('finish');
    first.emit('close');
    const failure = new Error('request failed');
    await assert.rejects(withBrowserDownloadTransfer(fifth, async () => { throw failure; }), failure);
    await withBrowserDownloadTransfer(fifth, async () => 'replacement transfer');
    await assert.rejects(withBrowserDownloadTransfer(first, async () => 'must remain busy'), { code:'browser_download_busy' });
    second.emit('close');
    await withBrowserDownloadTransfer(first, async () => 'slot returned on disconnect');
    assert.equal(first.listenerCount('finish'),1);
    assert.equal(third.listenerCount('finish'),1);
    assert.equal(fourth.listenerCount('finish'),1);
  } finally {
    for (const res of responses) res.emit('close');
  }
});
