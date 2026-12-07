import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { OperationsStore } from './index.ts';
import { safeText, stableHash } from './manifest.ts';

test('snapshot scrub removes signed links and assignment secrets without modifying normal prose', () => {
  const input = 'reference https://site.example/doc?token=mystery#state, password=do-not-copy, wss://app.baizhi.cloud/cdp/access';
  let changes = 0;
  const output = safeText(input, () => { changes++; });
  assert.match(output, /reference https:\/\/site\.example\/doc,/);
  assert.doesNotMatch(output, /mystery|state|do-not-copy|wss:/);
  assert.equal(safeText(output, () => { assert.fail('Redaction must be idempotent'); }), output);
  assert.equal(changes, 3);
  assert.equal(stableHash({ a: 1, b: [true] }), stableHash({ b: [true], a: 1 }));
});

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const principal: Principal = { role: 'admin', actorId: 'admin', orgId: 'snapshot-org' };

test('organization backup, audit and import preflight observe projection, pagination and checksum', { skip }, async t => {
  const schema = `jaryn_operations_${randomUUID().replaceAll('-', '')}`;
  const control = new pg.Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  for (const migration of ['../../storage/001-foundation.sql', '../../storage/002-external-access.sql', '../automation/003-automation.sql',
    '../collection/004-collection.sql', '../publishing/store/005-publishing.sql', '../assets/006-assets.sql', './009-operations.sql',
    './011-operations-import.sql', '../automation/012-automation-variants.sql', '../automation/023-schedule-execution.sql', './027-collection-data-restore.sql']) {
    await pool.query(await readFile(new URL(migration, import.meta.url), 'utf8'));
  }
  const operations = new OperationsStore(pool);
  const ownId = randomUUID(), otherId = randomUUID(), ownAgent = randomUUID(), providerProfile = 'hidden-provider-profile';
  await pool.query(`INSERT INTO cloud_tasks(id,org_id,actor_id,idempotency_key,title,goal,mode,status,profile_id,summary) VALUES
    ($1,$3,'admin','own-key','private title','hidden-goal','agent','done',$4,'secret draft body'),
    ($2,'other','admin','other-key','Other title','other-secret','external','done',NULL,NULL)`, [ownId, otherId, principal.orgId, providerProfile]);
  await pool.query(`INSERT INTO cloud_task_events(task_id,type,data,created_at) VALUES
    ($1,'tool.completed','{"code":"ok","text":"bearer hidden-page-result"}','2026-11-17T00:00:00.100001Z'),
    ($1,'agent.usage','{"step":1,"tokens":9,"usage":{"token":"hidden-nested"}}','2026-11-17T00:00:00.100002Z'),
    ($2,'foreign.task','{}','2026-11-17T00:00:00.100003Z')`, [ownId, otherId]);
  await pool.query(`INSERT INTO cloud_access_audit(org_id,actor_id,action,key_id,created_at) VALUES
    ($1,'admin','key.created',$2,'2026-11-17T00:00:00.100000Z')`, [principal.orgId, ownAgent]);
  await pool.query(`INSERT INTO cloud_schedules(id,org_id,actor_id,creation_digest,title,goal,timezone,cadence,enabled,profile_id)
    VALUES ($1,$2,'admin','fixture','Watch','Observe https://public.example/a?token=hidden-query and apiKey=hidden-secret','UTC','{"kind":"interval","minutes":5}',true,$3)`,
  [randomUUID(), principal.orgId, providerProfile]);
  await assert.rejects(operations.exportBackup({ ...principal, role: 'external' }), { code: 'permission_denied' });
  const backup = await operations.exportBackup(principal);
  assert.deepEqual(backup.sections.tasks.map(row => row.id), [ownId]);
  assert.equal(backup.redactions, 2);
  const serialized = JSON.stringify(backup);
  assert.doesNotMatch(serialized, /other-secret|hidden-provider-profile|hidden-goal|secret draft body|hidden-secret|hidden-query|own-key/);
  assert.equal(backup.sections.schedules[0].goal, 'Observe https://public.example/a and apiKey=[已隐藏凭据]');
  assert.equal('variants' in backup.sections.schedules[0], false);
  assert.equal('rotation' in backup.sections.schedules[0], false);
  const preflight = await operations.dryRunImport(principal, serialized);
  assert.equal(preflight.canApply, false);
  assert.equal(preflight.counts.tasks, 1);
  const altered = structuredClone(backup);
  altered.sections.tasks[0].status = 'unknown';
  await assert.rejects(operations.dryRunImport(principal, altered), { code: 'backup_checksum_mismatch' });
  const forbidden = structuredClone(backup) as unknown as Record<string, unknown>;
  forbidden.apiKey = 'illegal';
  await assert.rejects(operations.dryRunImport(principal, forbidden), { code: 'backup_invalid' });
  const validHash = structuredClone(backup);
  validHash.sections.schedules[0].goal = 'apiKey=attempted-injected';
  const { integrity, ...rest } = validHash;
  validHash.integrity = { ...integrity, digest: stableHash(rest) };
  await assert.rejects(operations.dryRunImport(principal, validHash), { code: 'backup_invalid' });
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM cloud_tasks')).rows[0].count, 2);
  const one = await operations.listAudit(principal, { source: 'task', limit: 1 });
  assert.equal(one.items[0].action, 'agent.usage');
  const two = await operations.listAudit(principal, { source: 'task', before: one.nextCursor!, limit: 1 });
  assert.equal(two.items[0].action, 'tool.completed');
  assert.equal(two.nextCursor, null);
  assert.doesNotMatch(JSON.stringify([one, two]), /hidden-page-result|hidden-nested|foreign.task/);
  assert.equal((await operations.listAudit(principal, { source: 'operations' })).items.length, 5);
  assert.equal((await operations.listAudit(principal, { source: 'access' })).items[0].entityId, ownAgent);
});
