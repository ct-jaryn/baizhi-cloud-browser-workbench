import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../contracts/index.ts';
import { AutomationStore } from '../domain/automation/index.ts';
import { CollectionStore } from '../domain/collection/index.ts';
import { assertEmptyDeploymentTarget, inspectDeploymentState, prepareRestoredDeployment } from './deployment-state.ts';
import { migrate, Repository } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = !connectionString && 'JARYN_TEST_DATABASE_URL 未配置';
const principal: Principal = { orgId: 'offline-fixture', actorId: 'operator', role: 'admin' };
const options = { connectionTimeoutMillis: 4_000, max: 2 };
const zeros = { schedulesDisabled: 0, billingChecksDisabled: 0, taskLeasesCleared: 0, publishingPermitsRevoked: 0,
  expiredControlRequestsCleared: 0, expiredExternalSyncsCleared: 0, externalConnectionsRevoked: 0, enrollmentKeysRevoked: 0 };

async function appSchema(t: TestContext) {
  const name = 'offline_state_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, ...options });
  const pool = new Pool({ connectionString, ...options, options: '-c search_path=' + name });
  let created = false;
  t.after(async () => {
    try { await pool.end(); if (created) await control.query(`DROP SCHEMA ${name} CASCADE`); }
    finally { await control.end(); }
  });
  await control.query(`CREATE SCHEMA ${name}`);
  created = true;
  await migrate(pool);
  return pool;
}

async function task(pool: Pool, status: string, worker?: string) {
  const id = randomUUID();
  await pool.query(`INSERT INTO cloud_tasks(id,org_id,actor_id,idempotency_key,title,goal,mode,status,worker_id,lease_until)
    VALUES($1::uuid,$2,$3,$1::uuid::text,'Offline fixture','Read fixture','external',$4,$5,
      CASE WHEN $5::text IS NULL THEN NULL ELSE statement_timestamp()+interval '30 seconds' END)`,
  [id, principal.orgId, principal.actorId, status, worker ?? null]);
  return id;
}

async function schedule(pool: Pool) {
  return new AutomationStore(pool).create(principal, {
    title: 'Past due schedule', goal: 'Read fixture', timezone: 'Asia/Shanghai', cadence: { kind: 'interval', minutes: 10 }, enabled: true,
  });
}

test('exclusive restore target accepts blank public or selected schema and only the expected control registry', { skip }, async t => {
  const name = 'offline_target_' + randomUUID().replaceAll('-', '');
  const base = new URL(connectionString!);
  const control = new Pool({ connectionString, ...options });
  base.pathname = '/' + name;
  const target = new Pool({ connectionString: base.href, ...options, max: 1 });
  let created = false;
  t.after(async () => {
    try { await target.end(); if (created) await control.query(`DROP DATABASE ${name}`); }
    finally { await control.end(); }
  });
  await control.query(`CREATE DATABASE ${name}`);
  created = true;
  await assertEmptyDeploymentTarget(target);
  await target.query('CREATE SCHEMA restore_fixture');
  await assert.rejects(assertEmptyDeploymentTarget(target), { code: 'deployment_target_not_empty' });
  await target.query('SET search_path=restore_fixture,public');
  await assertEmptyDeploymentTarget(target);
  await target.query('CREATE SCHEMA jaryn_recovery');
  await assert.rejects(assertEmptyDeploymentTarget(target), { code: 'deployment_target_not_empty' });
  await target.query(`CREATE TABLE jaryn_recovery.restore_state(schema_name text PRIMARY KEY,archive_id uuid NOT NULL,archive_digest text NOT NULL,
    phase text NOT NULL,receipt jsonb,updated_at timestamptz NOT NULL DEFAULT clock_timestamp())`);
  await target.query(`INSERT INTO jaryn_recovery.restore_state(schema_name,archive_id,archive_digest,phase) VALUES('restore_fixture',$1,$2,'restoring')`,
    [randomUUID(), 'a'.repeat(64)]);
  await assertEmptyDeploymentTarget(target);
  await target.query(`INSERT INTO jaryn_recovery.restore_state(schema_name,archive_id,archive_digest,phase) VALUES('old_fixture',$1,$2,'restoring')`,
    [randomUUID(), 'b'.repeat(64)]);
  await assert.rejects(assertEmptyDeploymentTarget(target), { code: 'deployment_target_not_empty' });
  await target.query(`DELETE FROM jaryn_recovery.restore_state WHERE schema_name='old_fixture'`);

  for (const [create, drop] of [
    ['CREATE TABLE restore_fixture.unexpected(id integer)', 'DROP TABLE restore_fixture.unexpected'],
    ['CREATE SEQUENCE public.unexpected', 'DROP SEQUENCE public.unexpected'],
    ['CREATE FUNCTION public.unexpected() RETURNS integer LANGUAGE SQL AS $$ SELECT 1 $$', 'DROP FUNCTION public.unexpected()'],
    ['CREATE TYPE restore_fixture.unexpected AS ENUM (\'x\')', 'DROP TYPE restore_fixture.unexpected'],
    ['CREATE TABLE jaryn_recovery.extra(id integer)', 'DROP TABLE jaryn_recovery.extra'],
    ['CREATE INDEX unexpected_index ON jaryn_recovery.restore_state(archive_id)', 'DROP INDEX jaryn_recovery.unexpected_index'],
    ['CREATE SCHEMA unrelated', 'DROP SCHEMA unrelated'],
  ]) {
    await target.query(create);
    await assert.rejects(assertEmptyDeploymentTarget(target), { code: 'deployment_target_not_empty' });
    await target.query(drop);
  }
  await assertEmptyDeploymentTarget(target);
});

test('quiescence rejects runnable work and unconfirmed cloud allocation even after expiry', { skip }, async t => {
  const pool = await appSchema(t);
  const unknown = await task(pool, 'unknown');
  const queued = await task(pool, 'queued');
  const pendingSchedule = await schedule(pool);
  await new AutomationStore(pool).runNow(principal, pendingSchedule.id, 'queued-fixture-run');
  await pool.query(`INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload,status) VALUES($1,$2,'close','fixture-close','{}','queued')`, [randomUUID(), unknown]);
  await pool.query(`INSERT INTO cloud_browser_runs(task_id,slot,status,create_key,max_seconds,expires_at,create_dispatched)
    VALUES($1,1,'release_pending',$2,120,statement_timestamp()-interval '1 day',true)`, [queued, randomUUID()]);
  const failed = await task(pool, 'failed');
  await pool.query(`INSERT INTO cloud_browser_runs(task_id,status,create_key,max_seconds,create_dispatched)
    VALUES($1,'failed',$2,120,true)`, [failed, randomUUID()]);
  const collection = new CollectionStore(pool);
  const dataset = await collection.createDataset(principal, { name: 'Fixture dataset', dedupeFields: ['title'] });
  await collection.createSchema(principal, dataset.datasetId, { fields: [{ name: 'title', type: 'string' }] });
  const config = await collection.createTask(principal, { datasetId: dataset.datasetId, name: 'Fixture collection', entryUrls: ['https://example.test/'] });
  await collection.startRun(principal, config.taskId, { idempotencyKey: 'collection-pending' });
  const state = await inspectDeploymentState(pool);
  assert.equal(state.counts.unknownTasks, 1);
  assert.deepEqual(Object.fromEntries(state.blockers.map(row => [row.key, row.count])), {
    activeTasks: 1, activeJobs: 1, unreleasedBrowsers: 2, pendingScheduleRuns: 1, activeCollectionRuns: 1, activeCollectionSources: 1,
  });
  await assert.rejects(prepareRestoredDeployment(pool), { code: 'deployment_not_quiescent' });
  assert.equal((await pool.query('SELECT enabled FROM cloud_schedules WHERE id=$1', [pendingSchedule.id])).rows[0].enabled, true);
});

test('an enabled writing plan blocks offline recovery before it queues any work', { skip }, async t => {
  const pool = await appSchema(t);
  const identityTask = await task(pool, 'done'), identityJob = randomUUID(), account = randomUUID(), plan = randomUUID();
  await pool.query(`INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload,status)
    VALUES($1,$2,'tool','writing-identity-fixture','{}','done')`, [identityJob,identityTask]);
  await pool.query(`INSERT INTO publishing_accounts(id,org_id,platform_id,platform_account_id,profile_id,display_name,identity_job_id,verified_at)
    VALUES($1,$2,'csdn','writing.author','prof_fixture_writing','Fixture',$3,clock_timestamp())`, [account,principal.orgId,identityJob]);
  await pool.query(`INSERT INTO publishing_writing_plans(id,org_id,actor_id,account_id,create_key,create_hash,settings,next_run_at,next_check_at)
    VALUES($1,$2,$3,$4,'writing-plan-fixture','hash','{}',clock_timestamp()+interval '1 day',clock_timestamp()+interval '1 day')`,
  [plan,principal.orgId,principal.actorId,account]);
  assert.deepEqual((await inspectDeploymentState(pool)).blockers, [{ key: 'activePublishingWritingPlans', count: 1 }]);
  await assert.rejects(prepareRestoredDeployment(pool), { code: 'deployment_not_quiescent' });
  await pool.query("UPDATE publishing_writing_plans SET status='paused',next_check_at=NULL WHERE id=$1", [plan]);
  assert.deepEqual(await prepareRestoredDeployment(pool), zeros);
  assert.equal((await pool.query('SELECT status FROM publishing_writing_plans WHERE id=$1', [plan])).rows[0].status, 'paused');
});

test('restore neutralizes automatic work and credentials while preserving terminal ambiguity, ledger and provider history', { skip }, async t => {
  const pool = await appSchema(t);
  const unknown = await task(pool, 'unknown', 'old-worker');
  const done = await task(pool, 'done');
  const job = randomUUID();
  await pool.query(`INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload,status) VALUES($1,$2,'tool','done-fixture','{}','done')`, [job, unknown]);
  await pool.query('INSERT INTO cloud_task_execution(task_id) VALUES($1)', [unknown]);
  await pool.query(`INSERT INTO cloud_task_tool_deliveries(task_id,job_id,call_id,tool,mutating,fence,status)
    VALUES($1,$2,'step/1/tool/0','click',true,1,'uncertain')`, [unknown, job]);
  await pool.query(`INSERT INTO cloud_browser_runs(task_id,status,create_key,max_seconds,session_id,save_status,billing_status,
    create_dispatched,next_billing_check_at) VALUES($1,'released',$2,120,'fixture_old_browser','saved','reserved',true,statement_timestamp())`,
  [unknown, randomUUID()]);
  await pool.query(`INSERT INTO cloud_task_handoff_requests(task_id,request_id,actor_id,session_id,action,expected_revision,expected_status,deadline_at)
    VALUES($1,'fixture-handoff',$2,'fixture_old_browser','begin',0,'none',statement_timestamp()-interval '1 hour')`, [unknown, principal.actorId]);
  await pool.query(`INSERT INTO cloud_task_egress_requests(task_id,request_id,actor_id,session_id,provider_key,expected_revision,expected_version,target_line_id,deadline_at)
    VALUES($1,'fixture-egress',$2,'fixture_old_browser',$3,0,1,'fixture-line',statement_timestamp()-interval '1 hour')`, [unknown, principal.actorId, randomUUID()]);
  await pool.query(`INSERT INTO cloud_external_kb_sources(id,org_id,actor_id,name,index_url,media_types,sync_token,sync_until)
    VALUES($1,$2,$3,'Fixture','https://example.test/',ARRAY['image']::text[],$4,statement_timestamp()-interval '1 hour')`,
  [randomUUID(), principal.orgId, principal.actorId, randomUUID()]);
  const key = randomUUID();
  await pool.query(`INSERT INTO cloud_enrollment_keys(id,org_id,label,key_digest) VALUES($1,$2,'Old external key',$3)`, [key, principal.orgId, 'a'.repeat(64)]);
  await pool.query(`INSERT INTO cloud_access_requests(id,key_id,name,token_digest,status,decided_at,access_expires_at) VALUES
    ($1,$4,'Approved',$5,'approved',statement_timestamp(),statement_timestamp()+interval '1 day'),
    ($2,$4,'Pending',$6,'pending',NULL,NULL), ($3,$4,'Rejected',$7,'rejected',NULL,NULL)`,
  [randomUUID(), randomUUID(), randomUUID(), key, 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64)]);
  const account = randomUUID(), draft = randomUUID(), unknownDraft = randomUUID(), permit = randomUUID(), unknownPermit = randomUUID();
  await pool.query(`INSERT INTO publishing_accounts(id,org_id,platform_id,platform_account_id,profile_id,display_name,identity_job_id,verified_at)
    VALUES($1,$2,'csdn','fixture.author','prof_fixture_restore','Fixture',$3,statement_timestamp())`, [account, principal.orgId, job]);
  await pool.query(`INSERT INTO publishing_drafts(id,org_id,account_id,created_by,create_key,create_hash,content,state)
    VALUES($1,$3,$4,$5,'draft-1','hash','{}','authorized'),($2,$3,$4,$5,'draft-2','hash','{}','unknown')`, [draft, unknownDraft, principal.orgId, account, principal.actorId]);
  await pool.query(`INSERT INTO publishing_submissions(id,org_id,draft_id,account_id,task_id,content_revision,authorizing_actor_id,authorize_key,
    content_snapshot,expires_at,state,dispatched_at,dispatch_job_id,dispatch_fence,body_fingerprint) VALUES
    ($1,$3,$4,$6,$7,1,$9,'permit-1','{}',statement_timestamp(),'authorized',NULL,NULL,NULL,NULL),
    ($2,$3,$5,$6,$8,1,$9,'permit-2','{}',statement_timestamp(),'unknown',statement_timestamp(),$10,1,'original-body')`,
  [permit, unknownPermit, principal.orgId, draft, unknownDraft, account, done, unknown, principal.actorId, job]);
  const enabled = await schedule(pool);
  const collection = new CollectionStore(pool);
  const dataset = await collection.createDataset(principal, { name: 'Recoverable history', dedupeFields: ['title'] });
  await collection.createSchema(principal, dataset.datasetId, { fields: [{ name: 'title', type: 'string' }] });
  const config = await collection.createTask(principal, { datasetId: dataset.datasetId, name: 'Historical collection', entryUrls: ['https://example.test/'] });
  const historic = await collection.startRun(principal, config.taskId, { idempotencyKey: 'already-unconfirmed' });
  await pool.query(`UPDATE cloud_collection_runs SET status='recoverable' WHERE id=$1`, [historic.runId]);

  await pool.query(`UPDATE cloud_task_tool_deliveries SET status='begun';
    UPDATE publishing_submissions SET state='dispatching' WHERE state='unknown';
    UPDATE cloud_task_handoff_requests SET deadline_at=statement_timestamp()+interval '1 minute';
    UPDATE cloud_task_egress_requests SET deadline_at=statement_timestamp()+interval '1 minute';
    UPDATE cloud_external_kb_sources SET sync_until=statement_timestamp()+interval '1 minute'`);
  assert.deepEqual((await inspectDeploymentState(pool)).blockers.map(blocker => blocker.key),
    ['pendingToolDeliveries','inFlightPublishing','inFlightBrowserHandoffs','inFlightBrowserEgress','inFlightExternalSyncs']);
  await assert.rejects(prepareRestoredDeployment(pool), { code: 'deployment_not_quiescent' });
  assert.equal((await pool.query('SELECT revoked_at FROM cloud_enrollment_keys WHERE id=$1', [key])).rows[0].revoked_at, null);
  await pool.query(`UPDATE cloud_task_tool_deliveries SET status='uncertain';
    UPDATE publishing_submissions SET state='unknown' WHERE state='dispatching';
    UPDATE cloud_task_handoff_requests SET deadline_at=statement_timestamp()-interval '1 hour';
    UPDATE cloud_task_egress_requests SET deadline_at=statement_timestamp()-interval '1 hour';
    UPDATE cloud_external_kb_sources SET sync_until=statement_timestamp()-interval '1 hour'`);

  const before = await inspectDeploymentState(pool);
  assert.deepEqual(before.blockers, []);
  assert.equal(before.counts.unknownTasks, 1);
  assert.equal(before.counts.pendingBillingChecks, 1);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    assert.equal((await prepareRestoredDeployment(client)).schedulesDisabled, 1);
    await client.query('ROLLBACK');
    assert.equal((await inspectDeploymentState(client)).counts.enabledSchedules, 1);
    await client.query('BEGIN');
    assert.deepEqual(await prepareRestoredDeployment(client), { schedulesDisabled: 1, billingChecksDisabled: 1, taskLeasesCleared: 1,
      publishingPermitsRevoked: 1, expiredControlRequestsCleared: 2, expiredExternalSyncsCleared: 1, externalConnectionsRevoked: 2, enrollmentKeysRevoked: 1 });
    await client.query('COMMIT');
  } finally { await client.query('ROLLBACK'); client.release(); }

  const repo = new Repository(pool);
  assert.equal(await repo.claimJob('restore-worker', 30, 2), null);
  assert.deepEqual(await repo.claimBillingChecks(), []);
  assert.equal((await repo.getBrowser(unknown))?.sessionId, 'fixture_old_browser');
  assert.equal((await repo.getBrowser(unknown))?.billingStatus, 'reserved');
  assert.equal((await repo.getTask(principal, unknown))?.status, 'unknown');
  assert.deepEqual(await new AutomationStore(pool).dispatchDue(async () => assert.fail('schedule resurrected')),
    { scheduled: 0, dispatched: 0 });
  assert.equal((await pool.query('SELECT enabled,next_run_at FROM cloud_schedules WHERE id=$1', [enabled.id])).rows[0].next_run_at, null);
  assert.deepEqual(await collection.dispatchPending(async () => assert.fail('collection run resurrected')), { dispatched: 0, reconciled: 0 });
  assert.equal((await collection.getRun(principal, historic.runId)).status, 'recoverable');
  const submissions = (await pool.query('SELECT state,body_fingerprint FROM publishing_submissions ORDER BY state')).rows;
  assert.deepEqual(submissions, [{ state: 'revoked', body_fingerprint: null }, { state: 'unknown', body_fingerprint: 'original-body' }]);
  assert.deepEqual((await pool.query('SELECT action FROM cloud_access_audit ORDER BY action')).rows.map(row => row.action),
    ['connection.revoked','connection.revoked','key.revoked']);
  assert.deepEqual((await pool.query('SELECT status FROM cloud_access_requests ORDER BY status')).rows.map(row => row.status),
    ['rejected','revoked','revoked']);
  assert.deepEqual(await prepareRestoredDeployment(pool), zeros);
});
