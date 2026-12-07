import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Pool } from 'pg';
import type { Principal } from '../contracts/index.ts';
import { AssetRepository, DiskAssetObjects } from '../domain/assets/index.ts';
import { AutomationStore } from '../domain/automation/index.ts';
import { KnowledgeRepository } from '../domain/knowledge/index.ts';
import { ModelSettingsRepository } from '../domain/model-settings/index.ts';
import { ExternalAccess } from './access.ts';
import { acquireDeploymentLock } from './deployment-lock.ts';
import { migrate, Repository } from './index.ts';

const testDatabase = process.env.JARYN_TEST_DATABASE_URL, toolsDirectory = process.env.PG_BIN_DIR;
const skip = !testDatabase ? 'JARYN_TEST_DATABASE_URL 未配置' : !toolsDirectory ? 'PG_BIN_DIR 未配置' : false;
const fixtureAdmin: Principal = { orgId: 'default', actorId: 'admin', role: 'admin' };
const secret = 'deployment-exact-model-fixture-key-only';
const wrongSecret = 'deployment-incorrect-model-fixture-key-only';
const password = 'restored-api-fixture-password';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zg1sAAAAASUVORK5CYII=', 'base64');
const cli = fileURLToPath(new URL('../../scripts/deployment-recovery.ts', import.meta.url));

function run(action: 'backup' | 'verify' | 'restore', location: string, database?: string, objects?: string, key = secret) {
  const result = spawnSync(process.execPath, [cli, action, action === 'backup' ? '--output' : '--archive', location], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PG_BIN_DIR: toolsDirectory,
      DATABASE_URL: database, ASSET_OBJECT_DIRECTORY: objects, MODEL_SETTINGS_SECRET: key },
    encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(result.error, undefined);
  assert.doesNotMatch(result.stdout + result.stderr, /deployment-(?:exact|incorrect)-model-fixture-key-only|fixture-cache-credential/);
  return { status: result.status, data: JSON.parse(result.status === 0 ? result.stdout : result.stderr) };
}

function runMigration(database: string) {
  const entry = fileURLToPath(new URL('../../scripts/migrate.ts', import.meta.url));
  const result = spawnSync(process.execPath, [entry], { env: { PATH: process.env.PATH, DATABASE_URL: database },
    encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.error, undefined);
  return result;
}

async function withRestoredApi(database: string, objects: string, check: (origin: string) => Promise<void>) {
  const reservation = createServer();
  const listening = once(reservation, 'listening');
  reservation.listen(0, '127.0.0.1');
  await listening;
  const address = reservation.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  const origin = `http://127.0.0.1:${address.port}`;
  const entry = fileURLToPath(new URL('../../apps/api/index.ts', import.meta.url));
  const noOutbound = 'globalThis.fetch = async () => { throw new Error("unexpected_fixture_outbound"); };';
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(noOutbound), entry], {
    env: { PATH: process.env.PATH, NODE_ENV: 'production', DATABASE_URL: database, ASSET_OBJECT_DIRECTORY: objects, APP_HOST: '127.0.0.1',
      PORT: String(address.port), APP_ADMIN_PASSWORD: password, APP_SESSION_SECRET: 'restored-target-fixture-session-signing-secret',
    }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = once(child, 'close');
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-1400); });
  try {
    const deadline = Date.now() + 8000;
    let ready = false;
    while (!ready && Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      ready = await fetch(origin + '/health', { signal: AbortSignal.timeout(500) }).then(response => response.ok, () => false);
      if (!ready) await delay(50);
    }
    assert.ok(ready, `Restored API did not start. ${stderr}`);
    await check(origin);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      if (!await Promise.race([exited.then(() => true), delay(3000, false, { ref: false })])) child.kill('SIGKILL');
    }
    await exited;
  }
}

test('deployment CLI verifies and restores a real database and object volume, resumes a loaded target and protects the original pair', {
  skip, timeout: 120_000,
}, async t => {
  const parent = await mkdtemp(join(tmpdir(), 'jaryn-deployment-test-'));
  const archive = join(parent, 'archive'), backupAgain = join(parent, 're-archive'), sourceObjects = join(parent, 'source'),
    targetObjects = join(parent, 'target'), unrelatedRoot = join(parent, 'unrelated');
  const sourceName = 'jaryn_recovery_' + randomUUID().replaceAll('-', ''), targetName = 'jaryn_recovery_' + randomUUID().replaceAll('-', '');
  const wrongName = 'jaryn_recovery_' + randomUUID().replaceAll('-', '');
  const control = new Client({ connectionString: testDatabase });
  await control.connect();
  const connection = (name: string) => {
    const url = new URL(testDatabase!);
    url.pathname = '/' + name;
    return url.href;
  };
  const sourceUrl = connection(sourceName), targetUrl = connection(targetName), wrongUrl = connection(wrongName);
  const source = new Pool({ connectionString: sourceUrl }), target = new Pool({ connectionString: targetUrl }), unrelated = new Pool({ connectionString: wrongUrl });
  t.after(async () => {
    try {
      await Promise.all([source.end(), target.end(), unrelated.end()]);
      for (const db of [sourceName, targetName, wrongName]) await control.query(`DROP DATABASE IF EXISTS ${db}`);
    } finally { await control.end(); await rm(parent, { recursive: true, force: true }); }
  });
  for (const db of [sourceName, targetName, wrongName]) await control.query(`CREATE DATABASE ${db}`);
  await migrate(source);
  await mkdir(sourceObjects, { mode: 0o700 });
  const objects = new DiskAssetObjects(sourceObjects), assets = new AssetRepository(source, objects);
  const library = await assets.createLibrary(fixtureAdmin, { name: '恢复对象库' });
  const asset = await assets.addItem(fixtureAdmin, library.id, { filename: '示例.png', bytes: png });
  const cacheId = randomUUID(), origin = randomUUID(), cache = Buffer.from('test-only cached media');
  await objects.put(cacheId, cache);
  await source.query(`INSERT INTO cloud_external_kb_sources(id,org_id,actor_id,name,index_url,media_types)
    VALUES($1,$2,$3,'fixture','https://example.test/index?auth=fixture-cache-credential',ARRAY['video'])`,
  [origin, fixtureAdmin.orgId, fixtureAdmin.actorId]);
  await source.query(`INSERT INTO cloud_external_kb_items(id,org_id,source_id,remote_url,kind,title,description,tags,filename,
    object_id,object_mime,object_size,object_sha256)
    VALUES($1,$2,$3,'https://example.test/video','video','cached video','','{}','video.mp4',$4,'video/mp4',$5,$6)`,
  [randomUUID(), fixtureAdmin.orgId, origin, cacheId, cache.length, createHash('sha256').update(cache).digest('hex')]);
  const stale = randomUUID();
  await source.query('INSERT INTO cloud_external_kb_garbage(id,not_before) VALUES($1,clock_timestamp())', [stale]);
  await writeFile(join(sourceObjects, stale + '.part'), 'abandoned upload fixture', { mode: 0o600 });
  const knowledge = new KnowledgeRepository(source), project = await knowledge.createProject(fixtureAdmin, { name: '原始项目' });
  const raw = '  # 恢复文本\r\n原样保留。  ';
  const document = await knowledge.createDocument(fixtureAdmin, project.id, { title: '原稿', content: raw });
  const model = new ModelSettingsRepository(source, { encryptionKey: secret, allowedOrigins: ['https://example.test'] });
  await model.create(fixtureAdmin, { name: '模型', endpoint: 'https://example.test/v1', model: 'fixture', apiKey: 'model-api-fixture' });
  const repository = new Repository(source);
  const { task } = await repository.createTask(fixtureAdmin, { mode: 'external', title: '历史浏览器任务', goal: '读取演练页', idempotencyKey: 'restore-history' });
  const close = await repository.enqueue(fixtureAdmin, task.id, { kind: 'close', requestId: 'restore-history-close', payload: { status: 'done' } });
  const claimed = await repository.claimJob('restore-fixture-worker', 30, 2);
  assert.ok(claimed);
  assert.equal(claimed.id, close.id);
  const summary = '恢复后仍可读取的原任务结果';
  await repository.completeJob(claimed, { ok: true }, { taskStatus: 'done', summary });
  const automation = new AutomationStore(source);
  const schedule = await automation.create(fixtureAdmin, { title: '恢复后停用的计划', goal: '读取演练页', timezone: 'UTC',
    cadence: { kind: 'interval', minutes: 60 }, enabled: true });
  assert.ok(schedule.nextRunAt);
  const access = new ExternalAccess(source);
  const enrollment = await access.createKey(fixtureAdmin.orgId, '恢复前登记密钥');
  const oldAccess = await access.request(enrollment.apiKey, '恢复前外部工具');
  assert.equal((await access.decide(fixtureAdmin.orgId, oldAccess.requestId, true))?.status, 'approved');

  const shared = await acquireDeploymentLock(sourceUrl);
  try { assert.equal(run('backup', archive, sourceUrl, sourceObjects).data.code, 'deployment_lock_busy'); }
  finally { await shared.close(); }
  const backed = run('backup', archive, sourceUrl, sourceObjects);
  assert.equal(backed.status, 0, JSON.stringify(backed.data));
  assert.deepEqual(backed.data.requiredKeys, ['MODEL_SETTINGS_SECRET']);
  assert.equal(backed.data.objectCount, 2);
  assert.deepEqual((await readdir(join(archive, 'objects'))).sort(), [asset.id, cacheId].sort());
  assert.equal(run('verify', archive).data.verified, true);
  await writeFile(join(archive, 'objects', cacheId), Buffer.alloc(cache.length));
  assert.equal(run('restore', archive, targetUrl, targetObjects).data.code, 'deployment_archive_integrity');
  assert.equal((await target.query("SELECT to_regnamespace('jaryn_recovery') IS NULL AS clean")).rows[0].clean, true);
  await writeFile(join(archive, 'objects', cacheId), cache);

  await unrelated.query('CREATE TABLE unrelated_data(marker text)');
  await unrelated.query("INSERT INTO unrelated_data VALUES('preserve')");
  assert.equal(run('restore', archive, wrongUrl, unrelatedRoot).data.code, 'deployment_target_not_empty');
  assert.deepEqual((await unrelated.query('SELECT * FROM unrelated_data')).rows, [{ marker: 'preserve' }]);
  const interrupted = run('restore', archive, targetUrl, targetObjects, wrongSecret);
  assert.equal(interrupted.data.code, 'deployment_secret_invalid');
  assert.equal((await target.query('SELECT phase FROM jaryn_recovery.restore_state')).rows[0].phase, 'loaded');
  await assert.rejects(acquireDeploymentLock(targetUrl), { code: 'deployment_restore_pending' });
  const pendingMigration = runMigration(targetUrl);
  assert.equal(pendingMigration.status, 1);
  assert.match(pendingMigration.stderr, /deployment_restore_pending/);
  assert.equal(run('restore', archive, targetUrl, unrelatedRoot).data.code, 'deployment_restore_location');
  assert.equal(run('backup', backupAgain, targetUrl, targetObjects).data.code, 'deployment_restore_pending');
  const restored = run('restore', archive, targetUrl, targetObjects);
  assert.equal(restored.status, 0, JSON.stringify(restored.data));
  assert.equal(restored.data.replayed, false);
  assert.equal(restored.data.archiveId, backed.data.archiveId);
  assert.equal(restored.data.schedulesDisabled, 1);
  assert.equal(restored.data.externalConnectionsRevoked, 1);
  assert.equal(restored.data.enrollmentKeysRevoked, 1);
  const completedMigration = runMigration(targetUrl);
  assert.equal(completedMigration.status, 0, completedMigration.stderr);
  assert.equal(run('restore', archive, targetUrl, targetObjects).data.replayed, true);
  await assert.rejects(acquireDeploymentLock(targetUrl, { objects: { directory: sourceObjects } }), { code: 'deployment_restore_location' });
  const opened = await acquireDeploymentLock(targetUrl, { objects: { directory: targetObjects } });
  await opened.close();
  assert.deepEqual(await readFile(join(targetObjects, asset.id)), png);
  assert.deepEqual(await readFile(join(targetObjects, cacheId)), cache);
  assert.equal((await target.query('SELECT content FROM cloud_knowledge_items WHERE id=$1', [document.id])).rows[0].content, raw);
  const placement = join(targetObjects, '.jaryn-recovery.json'), withheldPlacement = join(parent, 'withheld-placement.json');
  await rename(placement, withheldPlacement);
  try {
    const unpaired = run('backup', backupAgain, targetUrl, targetObjects);
    assert.equal(unpaired.data.code, 'deployment_object_invalid');
    assert.equal(unpaired.status, 1);
    assert.ok(!(await readdir(parent)).includes('re-archive'));
  } finally { await rename(withheldPlacement, placement); }
  assert.equal(run('backup', backupAgain, targetUrl, targetObjects).data.objectCount, 2);
  assert.deepEqual((await readdir(join(backupAgain, 'objects'))).sort(), [asset.id, cacheId].sort());
  assert.deepEqual(await readFile(join(sourceObjects, asset.id)), png);

  await withRestoredApi(targetUrl, targetObjects, async origin => {
    const send = (path: string, options?: RequestInit) => fetch(origin + path, { signal: AbortSignal.timeout(3500), ...options });
    const login = await send('/api/auth/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    const get = async (path: string) => {
      const response = await send(path, { headers: { Cookie: cookie } });
      assert.equal(response.status, 200, path);
      return response;
    };
    const getJson = async (path: string) => (await get(path)).json();
    const { task: historical } = await getJson(`/api/tasks/${task.id}`);
    assert.equal(historical.id, task.id);
    assert.equal(historical.status, 'done');
    assert.equal(historical.summary, summary);
    const { document: restoredDocument } = await getJson(`/api/knowledge/projects/${project.id}/documents/${document.id}`);
    assert.equal(restoredDocument.content, raw);
    const download = await get(`/api/assets/items/${asset.id}/content`);
    assert.equal(download.headers.get('content-type'), 'image/png');
    assert.equal(download.headers.get('x-content-sha256'), createHash('sha256').update(png).digest('hex'));
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
    const { schedule: restoredSchedule } = await getJson(`/api/automation/schedules/${schedule.id}`);
    assert.equal(restoredSchedule.enabled, false);
    assert.equal(restoredSchedule.revision, schedule.revision + 1);
    assert.equal(restoredSchedule.nextRunAt, undefined);
    const { requests } = await getJson('/api/agent/requests');
    assert.deepEqual(requests.map(({ requestId, status }: { requestId: string; status: string }) => ({ requestId, status })),
      [{ requestId: oldAccess.requestId, status: 'revoked' }]);
    assert.equal((await send('/api/tasks', { headers: { Authorization: 'Bearer ' + oldAccess.accessToken } })).status, 401);
    const rejectedEnrollment = await send('/api/agent/connect', { method: 'POST', headers: {
      Origin: origin, Authorization: 'Bearer ' + enrollment.apiKey, 'Content-Type': 'application/json',
    }, body: JSON.stringify({ name: '恢复后重新申请的旧密钥' }) });
    assert.equal(rejectedEnrollment.status, 401);
    assert.equal((await rejectedEnrollment.json()).error.code, 'invalid_api_key');
  });
  assert.deepEqual(await automation.get(fixtureAdmin, schedule.id), schedule);
  assert.ok(await access.authenticate(oldAccess.accessToken));
});
