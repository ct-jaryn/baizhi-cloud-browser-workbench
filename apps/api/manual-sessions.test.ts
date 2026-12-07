import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { BROWSER_TARGET } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { manualInputSchema, manualSessionInput, manualSessionRoutes } from './manual-sessions.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { orgId: 'manual-session', actorId: 'admin', role: 'admin' };
const external: Principal = { ...admin, actorId: 'external-agent', role: 'external' };

async function fixture(t: TestContext) {
  const control = new Pool({ connectionString });
  const schema = `manual_${randomUUID().replaceAll('-', '')}`;
  await control.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(connectionString!);
  scoped.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString: scoped.href, max: 2, connectionTimeoutMillis: 5000 });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  return { pool, repo: new Repository(pool) };
}

test('manual sessions accept only https entry pages and bounded ids', () => {
  assert.equal(manualSessionInput.safeParse({ url: 'https://example.com/login' }).success, true);
  assert.equal(manualSessionInput.safeParse({}).success, true);
  assert.equal(manualSessionInput.safeParse({ url: 'http://example.com/' }).success, false);
  assert.equal(manualSessionInput.safeParse({ url: 'javascript:alert(1)' }).success, false);
  // strictObject：不接受额外字段，避免顺带塞入任务参数。
  assert.equal(manualSessionInput.safeParse({ url: 'https://example.com/', mode: 'agent' }).success, false);
  assert.equal(manualSessionInput.safeParse({ idempotencyKey: 'short' }).success, false);
});

test('an administrator opens one task-bound session and can end it', { skip, timeout: 60_000 }, async t => {
  const { pool, repo } = await fixture(t);
  await assert.rejects(repo.createManualSession(external, {
    idempotencyKey: 'manual-external-request', title: '手动会话', goal: '手动打开',
  }), { code: 'permission_denied' });

  const first = await repo.createManualSession(admin, {
    idempotencyKey: 'manual-session-fixture-01', title: '手动会话 · example.com', goal: '手动打开的云浏览器：https://example.com/',
    profileId: 'profile_fixture', egressLineId: 'line_fixture',
  });
  assert.equal(first.created, true);
  assert.equal(first.task.mode, 'external');
  assert.equal(first.task.status, 'queued');
  assert.equal(first.task.purpose, 'manual_session');
  // 任务视图不直接暴露 Profile 和线路编号，从库里核对实际绑定。
  const bound = await pool.query<{ profile_id: string | null; egress_line_id: string | null }>(
    'SELECT profile_id, egress_line_id FROM cloud_tasks WHERE id=$1', [first.task.id]);
  assert.equal(bound.rows[0].profile_id, 'profile_fixture');
  assert.equal(bound.rows[0].egress_line_id, 'line_fixture');

  // 同一请求编号返回原任务；参数不同则拒绝。
  const replay = await repo.createManualSession(admin, {
    idempotencyKey: 'manual-session-fixture-01', title: '手动会话 · example.com', goal: '手动打开的云浏览器：https://example.com/',
    profileId: 'profile_fixture', egressLineId: 'line_fixture',
  });
  assert.equal(replay.created, false);
  assert.equal(replay.task.id, first.task.id);
  await assert.rejects(repo.createManualSession(admin, {
    idempotencyKey: 'manual-session-fixture-01', title: '手动会话', goal: '手动打开', profileId: 'another_profile',
  }), { code: 'idempotency_conflict' });

  // 管理员可以按普通任务收尾，会话释放走既有 close 作业。
  await repo.enqueue(admin, first.task.id, {
    kind: 'close', requestId: 'manual-session:end-fixture', payload: { status: 'done', summary: '手动会话已结束' },
  });
  const closeJob = await repo.claimJob('manual-session-worker', 30, 4);
  assert.ok(closeJob);
  assert.equal(closeJob.taskId, first.task.id);
  assert.equal(closeJob.kind, 'close');

  const rows = await pool.query<{ purpose: string; status: string }>(
    'SELECT purpose, status FROM cloud_tasks WHERE id=$1', [first.task.id]);
  assert.equal(rows.rows[0].purpose, 'manual_session');
});

test('idle closure keeps manual sessions alive until the provider session expires', { skip, timeout: 60_000 }, async t => {
  const { pool, repo } = await fixture(t);
  const { task } = await repo.createManualSession(admin, {
    idempotencyKey: 'manual-session-idle-01', title: '手动会话', goal: '手动打开',
  });
  // 与接口一致：先排队 browser_start 作业，Worker 领取后任务进入 running。
  await repo.enqueue(admin, task.id, { kind: 'tool', requestId: 'manual-session:start',
    payload: { name: 'browser_start', args: {}, target: BROWSER_TARGET } });
  const job = await repo.claimJob('manual-session-idle-worker', 60, 4);
  assert.ok(job);
  // 伪造一个已占名额的浏览器记录，并把任务改成很久没更新。
  await pool.query(`INSERT INTO cloud_browser_runs (task_id, slot, status, create_key, max_seconds, session_id, expires_at, create_dispatched)
    VALUES ($1, 1, 'ready', $2, 900, 'manual-session-fixture', clock_timestamp() + interval '15 minutes', true)`,
  [task.id, randomUUID()]);
  await pool.query(`UPDATE cloud_tasks SET updated_at = clock_timestamp() - interval '1 hour' WHERE id=$1`, [task.id]);
  await repo.completeJob(job, { ok: true, text: '已就绪' });

  // 空闲 120 秒不足以关闭手动会话。
  assert.equal(await repo.enqueueIdleClosures(120), 0);
  const open = await pool.query<{ id: string }>(`SELECT id FROM cloud_jobs WHERE task_id=$1 AND kind='close'`, [task.id]);
  assert.equal(open.rowCount, 0);

  // 原会话到期后由同一巡检收尾。
  await pool.query(`UPDATE cloud_browser_runs SET expires_at = clock_timestamp() - interval '1 minute' WHERE task_id=$1`, [task.id]);
  assert.equal(await repo.enqueueIdleClosures(120), 1);
  const closed = await pool.query<{ payload: { status: string } }>(`SELECT payload FROM cloud_jobs WHERE task_id=$1 AND kind='close'`, [task.id]);
  assert.equal(closed.rowCount, 1);
  assert.equal(closed.rows[0].payload.status, 'unknown');
});

/* ---------- 路由层 ---------- */

function stubRepo() {
  const enqueued: Array<{ taskId: string; spec: { kind: string; requestId: string; payload: Record<string, unknown> } }> = [];
  const created: Array<{ idempotencyKey: string; profileId?: string; egressLineId?: string }> = [];
  const repo = {
    async createManualSession(principal: Principal, input: { idempotencyKey: string; title: string; goal: string; profileId?: string; egressLineId?: string }) {
      assert.equal(principal.role, 'admin');
      created.push({ idempotencyKey: input.idempotencyKey, profileId: input.profileId, egressLineId: input.egressLineId });
      return { task: { id: '86fe89cb-541b-4c29-ba15-7e8c7632289d', mode: 'external', status: 'queued', purpose: 'manual_session' }, created: true };
    },
    async enqueue(principal: Principal, taskId: string, spec: { kind: string; requestId: string; payload: Record<string, unknown> }) {
      assert.equal(principal.role, 'admin');
      enqueued.push({ taskId, spec });
      const name = String((spec.payload as { name?: string }).name ?? '');
      const id = name === 'manual_frame' ? 'frame-1' : name === 'manual_input' ? 'input-1' : 'job';
      return { ...spec, id, taskId, status: 'queued' };
    },
    async getTask(_principal: Principal, taskId: string) {
      return taskId === '86fe89cb-541b-4c29-ba15-7e8c7632289d'
        ? { id: taskId, status: 'running', purpose: 'manual_session', browser: { status: 'ready' } } : null;
    },
    async listManualSessions() {
      return [{ id: '86fe89cb-541b-4c29-ba15-7e8c7632289d', status: 'running', purpose: 'manual_session' }];
    },
    async pendingManualToolJob() { return null; },
    async getJob(_principal: Principal, taskId: string, jobId: string) {
      if (jobId.startsWith('frame-')) return { id: jobId, taskId, status: 'done',
        result: { ok: true, image: { mimeType: 'image/jpeg', data: 'ZmFrZQ==' },
          data: { tabId: 42, url: 'https://example.com/', viewport: { width: 1440, height: 900 } } } };
      if (jobId.startsWith('input-')) return { id: jobId, taskId, status: 'done', result: { ok: true } };
      return null;
    },
    async openManualSessionPage(principal: Principal, taskId: string, url: string) {
      assert.equal(principal.role, 'admin');
      enqueued.push({ taskId, spec: { kind: 'tool', requestId: 'manual-session:open', payload: { name: 'tabs_create', args: { url, reuse: true } } } });
    },
  } as unknown as Repository;
  return { repo, enqueued, created };
}

test('manual session routes validate admin and provider, then queue the session jobs', async () => {
  const { repo, enqueued, created } = stubRepo();
  await assert.rejects(manualSessionRoutes(repo, external, 'POST', '/api/browser/manual-sessions',
    async () => ({ url: 'https://example.com/' }), { browserConfigured: true }), { code: 'permission_denied' });
  await assert.rejects(manualSessionRoutes(repo, admin, 'POST', '/api/browser/manual-sessions',
    async () => ({ url: 'https://example.com/' }), { browserConfigured: false }), { code: 'cloud_browser_unavailable' });

  const created201 = await manualSessionRoutes(repo, admin, 'POST', '/api/browser/manual-sessions',
    async () => ({ idempotencyKey: 'manual-route-fixture', url: 'https://example.com/login', profileId: 'profile-1' }),
    { browserConfigured: true });
  assert.equal(created201?.status, 201);
  assert.deepEqual(created, [{ idempotencyKey: 'manual-route-fixture', profileId: 'profile-1', egressLineId: undefined }]);
  assert.deepEqual(enqueued.map(entry => entry.spec.requestId), ['manual-session:start', 'manual-session:open']);
  assert.deepEqual(enqueued.map(entry => entry.spec.payload.name), ['browser_start', 'tabs_create']);
  assert.deepEqual(enqueued[1].spec.payload.args, { url: 'https://example.com/login', reuse: false });

  const listed = await manualSessionRoutes(repo, admin, 'GET', '/api/browser/manual-sessions', async () => ({}), { browserConfigured: true });
  assert.equal(listed?.status, 200);
  assert.equal((listed?.data as { sessions: unknown[] }).sessions.length, 1);

  const opened = await manualSessionRoutes(repo, admin, 'POST',
    '/api/browser/manual-sessions/86fe89cb-541b-4c29-ba15-7e8c7632289d/open',
    async () => ({ url: 'https://example.com/login' }), { browserConfigured: true });
  assert.equal(opened?.status, 202);
  assert.deepEqual(enqueued.at(-1)?.spec.payload, { name: 'tabs_create', args: { url: 'https://example.com/login', reuse: true } });
  // 只接受 https 地址。
  await assert.rejects(manualSessionRoutes(repo, admin, 'POST',
    '/api/browser/manual-sessions/86fe89cb-541b-4c29-ba15-7e8c7632289d/open',
    async () => ({ url: 'http://example.com/' }), { browserConfigured: true }), { name: 'ZodError' });

  const frame = await manualSessionRoutes(repo, admin, 'POST',
    '/api/browser/manual-sessions/86fe89cb-541b-4c29-ba15-7e8c7632289d/frame', async () => ({}), { browserConfigured: true });
  assert.equal(frame?.status, 200);
  assert.deepEqual((frame?.data as { image: { mimeType: string } }).image.mimeType, 'image/jpeg');
  assert.equal(enqueued.at(-1)?.spec.payload.name, 'manual_frame');

  const click = await manualSessionRoutes(repo, admin, 'POST',
    '/api/browser/manual-sessions/86fe89cb-541b-4c29-ba15-7e8c7632289d/input',
    async () => ({ kind: 'click', x: 0.5, y: 0.25 }), { browserConfigured: true });
  assert.equal(click?.status, 202);
  assert.deepEqual(enqueued.at(-1)?.spec.payload.args, { kind: 'click', x: 0.5, y: 0.25 });
  await assert.rejects(manualSessionRoutes(repo, admin, 'POST',
    '/api/browser/manual-sessions/86fe89cb-541b-4c29-ba15-7e8c7632289d/input',
    async () => ({ kind: 'key', key: 'F5' }), { browserConfigured: true }), { name: 'ZodError' });

  const ended = await manualSessionRoutes(repo, admin, 'POST',
    '/api/browser/manual-sessions/86fe89cb-541b-4c29-ba15-7e8c7632289d/end', async () => ({}), { browserConfigured: true });
  assert.equal(ended?.status, 202);
  assert.equal(enqueued.at(-1)?.spec.kind, 'close');
});

test('embedded takeover input accepts only bounded click, text, key and scroll events', () => {
  assert.equal(manualInputSchema.safeParse({ kind: 'click', x: 0.4, y: 0.6 }).success, true);
  assert.equal(manualInputSchema.safeParse({ kind: 'click', x: 1.4, y: 0.6 }).success, false);
  assert.equal(manualInputSchema.safeParse({ kind: 'text', text: '账号' }).success, true);
  assert.equal(manualInputSchema.safeParse({ kind: 'text', text: '' }).success, false);
  assert.equal(manualInputSchema.safeParse({ kind: 'key', key: 'Enter' }).success, true);
  assert.equal(manualInputSchema.safeParse({ kind: 'key', key: 'F5' }).success, false);
  assert.equal(manualInputSchema.safeParse({ kind: 'scroll', x: 0.5, y: 0.5, deltaY: 400 }).success, true);
  assert.equal(manualInputSchema.safeParse({ kind: 'scroll', x: 0.5, y: 0.5, deltaY: 9000 }).success, false);
  assert.equal(manualInputSchema.safeParse({ kind: 'paste', data: 'x' }).success, false);
});
