import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { readDeploymentMetrics } from '../../packages/storage/metrics.ts';
import type { DeploymentMetrics } from '../../packages/storage/metrics.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { renderMetrics } from './metrics.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { orgId: 'metrics-workspace', actorId: 'admin', role: 'admin' };

const sample: DeploymentMetrics = {
  observedAt: '2026-11-19T08:00:00.000Z',
  tasks: [{ status: 'queued', count: 2 }, { status: 'running', count: 1 }],
  jobs: [{ kind: 'close', status: 'queued', count: 1 }, { kind: 'tool', status: 'queued', count: 3 }],
  slots: { used: 4, limit: 100 },
  runs: [{ status: 'ready', count: 3 }, { status: 'release_pending', count: 1 }],
  releasePending: 1,
  createUnconfirmed: 2,
  unownedSlots: 1,
  unsettledRuns: 5,
  waitingForCapacity: 6,
  workers: { online: 2, accepting: 1, configured: 3 },
};

test('metrics render as Prometheus text with escaped labels and every gauge', () => {
  const text = renderMetrics({
    ...sample,
    tasks: [...sample.tasks, { status: 'weird"label', count: 7 }],
  });
  assert.match(text, /^# HELP jaryn_metrics_observed_at_seconds /m);
  assert.match(text, /^# TYPE jaryn_tasks gauge$/m);
  assert.match(text, /^jaryn_tasks\{status="queued"\} 2$/m);
  assert.match(text, /^jaryn_tasks\{status="weird\\"label"\} 7$/m);
  assert.match(text, /^jaryn_jobs_pending\{kind="tool",status="queued"\} 3$/m);
  assert.match(text, /^jaryn_browser_slots_used 4$/m);
  assert.match(text, /^jaryn_browser_slots_limit 100$/m);
  assert.match(text, /^jaryn_browser_runs\{status="release_pending"\} 1$/m);
  assert.match(text, /^jaryn_browser_release_pending 1$/m);
  assert.match(text, /^jaryn_browser_create_unconfirmed 2$/m);
  assert.match(text, /^jaryn_browser_unowned_slots 1$/m);
  assert.match(text, /^jaryn_browser_unsettled_runs 5$/m);
  assert.match(text, /^jaryn_browser_waiting_capacity 6$/m);
  assert.match(text, /^jaryn_workers_online 2$/m);
  assert.match(text, /^jaryn_workers_accepting 1$/m);
  assert.match(text, /^jaryn_workers_configured 3$/m);
  assert.equal(text, renderMetrics({ ...sample, tasks: [...sample.tasks, { status: 'weird"label', count: 7 }] }),
    'the exposition must be deterministic for the same snapshot');
  // 时间戳取秒级整数，避免抓取端收到小数。
  assert.match(text, /^jaryn_metrics_observed_at_seconds \d{10}$/m);
});

test('deployment metrics read queue, slot, billing and worker gauges from one snapshot', { skip, timeout: 60_000 }, async t => {
  const control = new Pool({ connectionString });
  const schema = `metrics_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(connectionString!);
  scoped.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString: scoped.href, max: 2, connectionTimeoutMillis: 5000 });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);

  const empty = await readDeploymentMetrics(pool);
  assert.equal(empty.slots.used, 0);
  assert.equal(empty.slots.limit, 100);
  assert.equal(empty.waitingForCapacity, 0);
  assert.equal(empty.workers.online, 0);
  assert.deepEqual(empty.tasks, []);
  assert.deepEqual(empty.runs, []);

  // 一个占着名额的普通任务和一个等待收尾的任务。
  const { task: live } = await repo.createTask(admin, { title: '占名额', goal: '读取页面', mode: 'external', idempotencyKey: 'metrics-live' });
  await repo.enqueue(admin, live.id, { kind: 'tool', requestId: 'metrics-live-tool', payload: { name: 'tabs_list', args: {} } });
  const job = await repo.claimJob('metrics-worker', 60, 5);
  assert.ok(job);
  await repo.reserveBrowser(job, 100, 120);

  const { task: waiting } = await repo.createTask(admin, { title: '等名额', goal: '读取页面', mode: 'external', idempotencyKey: 'metrics-wait' });
  await repo.enqueue(admin, waiting.id, { kind: 'tool', requestId: 'metrics-wait-tool', payload: { name: 'tabs_list', args: {} } });
  const waitingJob = await repo.claimJob('metrics-wait-worker', 60, 5);
  assert.ok(waitingJob);
  await repo.deferJob(waitingJob, 30, 'browser_capacity');

  // 已结束但还没有扣费回执的运行，应计入未结。
  await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status)
    VALUES ($1,$2,$3,'metrics-settled','已结束','已结束','external','done')`, [randomUUID(), admin.orgId, admin.actorId]);
  const releasedTask = await pool.query<{ id: string }>(`SELECT id FROM cloud_tasks WHERE idempotency_key='metrics-settled'`);
  await pool.query(`INSERT INTO cloud_browser_runs (task_id,status,create_key,max_seconds,create_dispatched)
    VALUES ($1,'released',$2,120,true)`, [releasedTask.rows[0].id, randomUUID()]);

  await pool.query(`INSERT INTO cloud_worker_runtime (worker_id,connection_limit,active_jobs,browser_configured)
    VALUES ('metrics-worker',5,1,true),('metrics-idle',5,0,true) ON CONFLICT (worker_id) DO NOTHING`);

  const snapshot = await readDeploymentMetrics(pool);
  assert.equal(snapshot.slots.used, 1);
  assert.equal(snapshot.waitingForCapacity, 1);
  assert.equal(snapshot.unsettledRuns, 1);
  // 等名额的任务仍由原作业持有任务状态 running，作业本身已回到 queued。
  assert.deepEqual(snapshot.tasks, [{ status: 'done', count: 1 }, { status: 'running', count: 2 }]);
  assert.equal(snapshot.workers.online, 2);
  assert.equal(snapshot.workers.configured, 2);
  // 两个 Worker 的上限都还有空位，供应商与工作区名额才是真正的拦路条件。
  assert.equal(snapshot.workers.accepting, 2);
  const running = snapshot.jobs.filter(entry => entry.status === 'running').length;
  assert.ok(running >= 1, 'the claimed tool job is counted as running');
  assert.match(renderMetrics(snapshot), /^jaryn_browser_slots_used 1$/m);
});
