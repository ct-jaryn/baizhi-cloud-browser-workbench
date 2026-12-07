import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import pg from 'pg';
import type { ClaimedJob, Principal } from '../contracts/index.ts';
import { migrate, Repository } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { role: 'admin', orgId: 'continuation-fixture', actorId: 'fixture-admin' };
const secondAdmin: Principal = { ...admin, actorId: 'another-fixture-admin' };
const otherOrg: Principal = { ...admin, orgId: 'another-continuation-fixture' };
const modelId = 'afe9532a-f113-4cc1-8c4e-b1c8920e861a';

async function fixture(t: TestContext) {
  const schema = `task_continuation_${randomUUID().replaceAll('-', '')}`;
  const control = new pg.Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);

  async function createSource({ mode = 'agent', withBrowser = true }: { mode?: 'agent' | 'external'; withBrowser?: boolean } = {}) {
    const { task } = await repo.createTask(admin, {
      title: '原任务', goal: '读取并核对原页面', mode, idempotencyKey: `source-${randomUUID()}`,
      ...(mode === 'agent' ? { modelId, modelRevision: 4, taskModeId: 'douyin',
        projectIds: ['445d4615-1375-4210-8ae6-a415fdd4b4e2'], memoryGroupIds: ['d0043880-6a50-4b03-b046-8feaa18f2b14'] } : {}),
      profileId: 'fixture-profile', egressLineId: 'fixture-egress',
    });
    const workerId = `source-worker-${task.id}`;
    const job = await repo.claimJob(workerId, 35, 4);
    if (mode === 'agent') assert.equal(job?.kind, 'agent');
    if (withBrowser && job) {
      const browser = await repo.reserveBrowser(job, 100, 600);
      assert.ok(browser);
      await repo.updateBrowser(job, { status: 'ready', sessionId: `session-${task.id}` });
    }
    if (job) await repo.completeJob(job, { ok: true }, { taskStatus: 'done' });
    else await pool.query("UPDATE cloud_tasks SET status='done' WHERE id=$1", [task.id]);
    return { task, job: job as ClaimedJob | null, workerId };
  }

  async function release(source: { task: { id: string }; job: ClaimedJob | null; workerId: string }) {
    if (!source.job) return;
    if (!await repo.getBrowser(source.task.id)) return;
    const close = await repo.claimJob(source.workerId, 35, 4);
    assert.ok(close);
    assert.equal(close.kind, 'close');
    await repo.updateBrowser(close, { status: 'released', billingStatus: 'waived', actualChargeCentipoints: 0 });
    await repo.completeJob(close, { ok: true }, { taskStatus: 'done' });
  }

  return { pool, repo, createSource, release };
}

test('continuation locks a finished source, copies only its agent selection and replays exact requests', { skip }, async t => {
  const { pool, repo, createSource, release } = await fixture(t);
  const source = await createSource();
  await assert.rejects(repo.createContinuationTask(admin, source.task.id, { goal: '检查新增内容', idempotencyKey: 'continue-first' }),
    { code: 'task_continuation_pending' });
  await release(source);

  const requests = await Promise.all([
    repo.createContinuationTask(secondAdmin, source.task.id, { goal: '  检查新增内容  ', idempotencyKey: ' continue-first ' }),
    repo.createContinuationTask(secondAdmin, source.task.id, { goal: '检查新增内容', idempotencyKey: 'continue-first' }),
  ]);
  assert.equal(requests.filter(result => result.created).length, 1);
  assert.equal(requests[0].task.id, requests[1].task.id);
  assert.equal(requests[0].task.continuationOf, source.task.id);
  assert.equal(requests[0].task.goal, '检查新增内容');
  assert.deepEqual(await repo.createContinuationTask(admin, source.task.id,
    { goal: '检查新增内容', idempotencyKey: 'continue-first' }), { task: requests[0].task, created: false });
  const originalAdminReplay = await repo.createContinuationTask(admin, source.task.id,
    { goal: '检查新增内容', idempotencyKey: 'continue-first' });
  assert.deepEqual(originalAdminReplay, { task: requests[0].task, created: false });
  await assert.rejects(repo.createContinuationTask(admin, source.task.id,
    { goal: '其他要求', idempotencyKey: 'continue-first' }), { code: 'idempotency_conflict' });
  await assert.rejects(repo.createContinuationTask({ ...admin, role: 'external' }, source.task.id,
    { goal: '检查页面', idempotencyKey: 'continue-external' }), { code: 'permission_denied' });
  await assert.rejects(repo.createContinuationTask(otherOrg, source.task.id,
    { goal: '检查页面', idempotencyKey: 'continue-other-org' }), { code: 'task_not_found' });

  const childJob = await pool.query<{ payload: Record<string, unknown> }>(
    "SELECT payload FROM cloud_jobs WHERE task_id=$1 AND request_id='internal:agent'", [requests[0].task.id]);
  assert.deepEqual(childJob.rows[0].payload, {
    projectIds: ['445d4615-1375-4210-8ae6-a415fdd4b4e2'], memoryGroupIds: ['d0043880-6a50-4b03-b046-8feaa18f2b14'],
    modelId, modelRevision: 4, taskModeId: 'douyin', continuationOf: source.task.id,
  });
  const childTask = await pool.query<{ actor_id: string; profile_id: string; egress_line_id: string; continuation_of: string; title: string }>(
    'SELECT actor_id,profile_id,egress_line_id,continuation_of,title FROM cloud_tasks WHERE id=$1', [requests[0].task.id]);
  assert.equal(childTask.rows[0].actor_id, admin.actorId, '续接任务保留原 task 的 owner actor，而不是发起的另一位管理员');
  assert.equal(childTask.rows[0].profile_id, 'fixture-profile');
  assert.equal(childTask.rows[0].egress_line_id, 'fixture-egress');
  assert.equal(childTask.rows[0].continuation_of, source.task.id);
  assert.equal(childTask.rows[0].title, '原任务');
  const sourceEvents = await repo.listEvents(admin, source.task.id);
  assert.ok(sourceEvents.some(event => event.type === 'task.continuation.created' && event.data.taskId === requests[0].task.id));
  const childEvents = await repo.listEvents(admin, requests[0].task.id);
  assert.ok(childEvents.some(event => event.type === 'task.continuation.created' && event.data.continuationOf === source.task.id));
});

test('concurrent continuation requests cannot reuse one idempotency key across different sources', { skip }, async t => {
  const { repo, createSource, release } = await fixture(t);
  const left = await createSource();
  await release(left);
  const right = await createSource();
  await release(right);
  const results = await Promise.allSettled([
    repo.createContinuationTask(admin, left.task.id, { goal: '检查左侧来源', idempotencyKey: 'cross-source-key' }),
    repo.createContinuationTask(admin, right.task.id, { goal: '检查右侧来源', idempotencyKey: 'cross-source-key' }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected');
  assert.equal(rejected?.status, 'rejected');
  if (rejected?.status === 'rejected') assert.equal(rejected.reason.code, 'idempotency_conflict');
});

test('continuation rejects non-agent, unknown, unresolved, scheduled-loop and unreleased sources', { skip }, async t => {
  const { pool, repo, createSource, release } = await fixture(t);
  const external = await createSource({ mode: 'external', withBrowser: false });
  await assert.rejects(repo.createContinuationTask(admin, external.task.id, { goal: '继续', idempotencyKey: 'continue-external-task' }),
    { code: 'task_continuation_unavailable' });

  const unknown = await createSource({ withBrowser: false });
  await pool.query("UPDATE cloud_tasks SET status='unknown' WHERE id=$1", [unknown.task.id]);
  await assert.rejects(repo.createContinuationTask(admin, unknown.task.id, { goal: '继续', idempotencyKey: 'continue-unknown' }),
    { code: 'task_continuation_unavailable' });

  const pending = await createSource({ withBrowser: false });
  await pool.query('INSERT INTO cloud_task_execution(task_id) VALUES($1)', [pending.task.id]);
  await pool.query(`INSERT INTO cloud_task_tool_deliveries(task_id,job_id,call_id,tool,mutating,fence,status)
    VALUES($1,$2,'step/1/tool/0','click',true,1,'uncertain')`, [pending.task.id, pending.job!.id]);
  await assert.rejects(repo.createContinuationTask(admin, pending.task.id, { goal: '继续', idempotencyKey: 'continue-uncertain' }),
    { code: 'task_verification_required' });

  const begun = await createSource({ withBrowser: false });
  await pool.query('INSERT INTO cloud_task_execution(task_id) VALUES($1)', [begun.task.id]);
  await pool.query(`INSERT INTO cloud_task_tool_deliveries(task_id,job_id,call_id,tool,mutating,fence,status)
    VALUES($1,$2,'step/1/tool/0','click',true,1,'begun')`, [begun.task.id, begun.job!.id]);
  await assert.rejects(repo.createContinuationTask(admin, begun.task.id, { goal: '继续', idempotencyKey: 'continue-begun' }),
    { code: 'task_verification_required' });

  const scheduled = await createSource({ withBrowser: false });
  await pool.query(`UPDATE cloud_jobs SET payload=payload || '{"scheduleLoop":{"scheduleId":"efc0eb82-035f-455f-9679-c18c008dd4b4"}}'::jsonb
    WHERE task_id=$1 AND request_id='internal:agent'`, [scheduled.task.id]);
  await assert.rejects(repo.createContinuationTask(admin, scheduled.task.id, { goal: '继续', idempotencyKey: 'continue-schedule' }),
    { code: 'task_continuation_unavailable' });

  const unreleased = await createSource();
  const close = await repo.claimJob(unreleased.workerId, 35, 4);
  assert.ok(close);
  await repo.updateBrowser(close, { status: 'release_pending' });
  await repo.completeJob(close, { ok: true }, { taskStatus: 'done' });
  await assert.rejects(repo.createContinuationTask(admin, unreleased.task.id, { goal: '继续', idempotencyKey: 'continue-unreleased' }),
    { code: 'task_browser_release_pending' });
});
