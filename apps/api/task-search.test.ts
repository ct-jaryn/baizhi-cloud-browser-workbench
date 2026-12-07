import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { BROWSER_TARGET } from '../../packages/contracts/index.ts';
import type { Principal, Task } from '../../packages/contracts/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { searchTasks } from './task-search.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'task-search-workspace', actorId: 'task-search-owner', role: 'external' };
const sibling: Principal = { ...owner, actorId: 'task-search-sibling' };
const admin: Principal = { ...owner, actorId: 'task-search-admin', role: 'admin' };
const foreignAdmin: Principal = { ...admin, orgId: 'task-search-foreign-workspace' };
const route = (suffix = '') => new URL('/api/tasks/search' + suffix, 'http://127.0.0.1');
const cursorFor = (createdAt: string, id: string) => `v1.${Buffer.from(`${createdAt}|${id}`).toString('base64url')}`;

type SearchRepo = Parameters<typeof searchTasks>[0];
type SearchOptions = Parameters<SearchRepo['listTaskPage']>[1];

test('task search strictly parses and normalizes the supported query parameters', async () => {
  const calls: Array<{ principal: Principal; options: SearchOptions }> = [];
  const repo: SearchRepo = {
    async listTaskPage(principal, options) {
      calls.push({ principal, options });
      return { tasks: [] };
    },
  };
  assert.deepEqual(await searchTasks(repo, owner, route()), { tasks: [] });
  assert.deepEqual(await searchTasks(repo, owner, route('?q=%20%20Mixed%20Case%20&status=active&limit=12&before=' +
    encodeURIComponent(cursorFor('2026-11-18T03:00:00.123456Z', 'ab000000-0000-4000-8000-000000000001')))), { tasks: [] });
  const taskId = 'ab000000-0000-4000-8000-000000000002';
  await searchTasks(repo, admin, route(`?q=${taskId}&status=finished&limit=1`));
  await searchTasks(repo, admin, route('?q=' + 'x'.repeat(180)));
  assert.deepEqual(calls, [
    { principal:owner, options:{ status:'all', limit:30 } },
    { principal:owner, options:{ query:'Mixed Case', status:'active', limit:12,
      before:cursorFor('2026-11-18T03:00:00.123456Z', 'ab000000-0000-4000-8000-000000000001') } },
    { principal:admin, options:{ query:taskId, status:'finished', limit:1 } },
    { principal:admin, options:{ query:'x'.repeat(180), status:'all', limit:30 } },
  ]);

  for (const invalid of [
    '?q=' + 'x'.repeat(181), '?q=%00', '?q=' + encodeURIComponent('bad\nquery'), '?q=one&q=two',
    '?status=queued', '?status=', '?status=all&status=all', '?limit=0', '?limit=101', '?limit=-1', '?limit=1.5',
    '?limit=abc', '?before=bad', '?before=one&before=two', '?orgId=other', '?q=x&sort=updated',
  ]) {
    await assert.rejects(async () => searchTasks(repo, owner, route(invalid)), { code:'invalid_args', status:400 }, invalid);
  }
  assert.equal(calls.length, 4, 'invalid query parameters must be rejected before reaching the repository');
});

test('task search filters before paging, matches literal titles or complete UUIDs, and preserves authorized projections', {
  skip, timeout: 20_000,
}, async t => {
  const schema = 'task_search_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const scopedUrl = new URL(connectionString!);
  scopedUrl.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString: scopedUrl.href, connectionTimeoutMillis: 3500 });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const repo = new Repository(pool);
  const insert = async (input: {
    id?: string; principal?: Principal; title: string; status: Task['status']; createdAt: string;
  }) => {
    const id = input.id ?? randomUUID();
    const principal = input.principal ?? owner;
    await pool.query(`INSERT INTO cloud_tasks
      (id,org_id,actor_id,idempotency_key,title,goal,mode,status,created_at,updated_at)
      VALUES ($1,$2,$3,$1::uuid::text,$4,'Fixture goal','external',$5,$6,$6)`,
    [id, principal.orgId, principal.actorId, input.title, input.status, input.createdAt]);
    return id;
  };

  // More than a page of newer rows in the opposite status bucket must not
  // hide the older matching row when status filtering is applied.
  for (let index = 0; index < 110; index++) {
    const createdAt = new Date(Date.UTC(2026, 10, 13, 0, 0, index)).toISOString();
    await insert({ title:`Needle active cohort ${index}`, status:index % 2 ? 'done' : 'failed', createdAt });
  }
  const olderActive = await insert({ title:'Older Needle active match', status:'running', createdAt:'2026-11-12T00:00:00.000Z' });
  for (let index = 0; index < 110; index++) {
    const createdAt = new Date(Date.UTC(2026, 10, 15, 0, 0, index)).toISOString();
    await insert({ title:`Needle finished cohort ${index}`, status:index % 2 ? 'queued' : 'running', createdAt });
  }
  const olderFinished = await insert({ title:'Older Needle finished match', status:'cancelled', createdAt:'2026-11-14T00:00:00.000Z' });
  const active = await searchTasks(repo, owner, route('?q=needle%20active&status=active&limit=1'));
  assert.deepEqual(active.tasks.map(task => task.id), [olderActive]);
  const finished = await searchTasks(repo, owner, route('?q=needle%20finished&status=finished&limit=1'));
  assert.deepEqual(finished.tasks.map(task => task.id), [olderFinished]);

  const literal = await insert({ title:'Literal marker %_ in title', status:'done', createdAt:'2026-11-17T00:00:00.000Z' });
  await insert({ title:'Literal marker AB in title', status:'done', createdAt:'2026-11-17T00:00:01.000Z' });
  const literalMatch = await searchTasks(repo, owner, route('?q=%20%25_%20'));
  assert.deepEqual(literalMatch.tasks.map(task => task.id), [literal]);

  const mixedCase = await insert({ title:'A MiXeD CaSe title', status:'done', createdAt:'2026-11-17T00:00:02.000Z' });
  assert.deepEqual((await searchTasks(repo, owner, route('?q=%20mixed%20case%20'))).tasks.map(task => task.id), [mixedCase]);

  const uuidOnly = 'ab000000-0000-4000-8000-000000000010';
  await insert({ id:uuidOnly, title:'Title unrelated to identifier', status:'failed', createdAt:'2026-11-17T00:00:03.000Z' });
  assert.deepEqual((await searchTasks(repo, owner, route('?q=' + uuidOnly))).tasks.map(task => task.id), [uuidOnly]);
  assert.deepEqual((await searchTasks(repo, owner, route('?q=ab000000-0000'))).tasks, []);

  const ownerScoped = await insert({ title:'Workspace auth marker', status:'running', createdAt:'2026-11-18T00:00:00.000Z' });
  const siblingScoped = await insert({ principal:sibling, title:'Workspace auth marker sibling', status:'done', createdAt:'2026-11-18T00:00:01.000Z' });
  const foreignScoped = await insert({ principal:foreignAdmin, title:'Workspace auth marker foreign', status:'done', createdAt:'2026-11-18T00:00:02.000Z' });
  assert.deepEqual((await searchTasks(repo, owner, route('?q=workspace%20auth%20marker'))).tasks.map(task => task.id), [ownerScoped]);
  const workspaceAdmin = await searchTasks(repo, admin, route('?q=workspace%20auth%20marker'));
  assert.deepEqual(new Set(workspaceAdmin.tasks.map(task => task.id)), new Set([ownerScoped, siblingScoped]));
  assert.deepEqual((await searchTasks(repo, foreignAdmin, route('?q=workspace%20auth%20marker'))).tasks.map(task => task.id), [foreignScoped]);
  await assert.rejects(searchTasks(repo, owner, route('?before=v1.YmFk')), { code:'invalid_args', status:400 });

  const stableIds = [1, 2, 3, 4].map(value => `cd000000-0000-4000-8000-${String(value).padStart(12,'0')}`);
  for (const id of stableIds) await insert({ id, title:'Stable page marker', status:'queued', createdAt:'2026-11-18T03:04:05.123456Z' });
  const firstPage = await searchTasks(repo, owner, route('?q=stable%20page&limit=2'));
  assert.deepEqual(firstPage.tasks.map(task => task.id), stableIds.slice(2).reverse());
  assert.ok(firstPage.nextCursor);
  await pool.query('UPDATE cloud_tasks SET updated_at=clock_timestamp() WHERE id=$1', [stableIds[0]]);
  const secondPage = await searchTasks(repo, owner, route('?q=stable%20page&limit=2&before=' + encodeURIComponent(firstPage.nextCursor)));
  assert.deepEqual(secondPage.tasks.map(task => task.id), stableIds.slice(0, 2).reverse());
  assert.equal(secondPage.nextCursor, undefined);
  assert.equal(new Set([...firstPage.tasks, ...secondPage.tasks].map(task => task.id)).size, 4,
    'same-microsecond pagination must have no duplicate or missing task after an old row update');

  const projection = await insert({ title:'Browser wait projection marker', status:'running', createdAt:'2026-11-18T05:00:00.000Z' });
  const expiresAt = '2026-11-18T06:00:00.000Z';
  const retryAt = '2026-11-18T05:05:00.000Z';
  await pool.query(`INSERT INTO cloud_browser_runs
    (task_id,slot,status,create_key,max_seconds,session_id,expires_at,billing_status,actual_charge_centipoints)
    VALUES ($1,1,'ready',$2,300,'private-provider-session-search', $3,'settled',42)`, [projection, randomUUID(), expiresAt]);
  await pool.query(`INSERT INTO cloud_jobs (id,task_id,kind,request_id,payload,status,available_at,browser_wait_reason)
    VALUES (gen_random_uuid(),$1,'tool','search-projection-wait',$2::jsonb,'queued',$3,'session_starting')`,
  [projection, JSON.stringify({ name:'tabs_list', args:{}, target:BROWSER_TARGET }), retryAt]);
  const projected = (await searchTasks(repo, owner, route('?q=browser%20wait%20projection'))).tasks[0];
  assert.ok(projected);
  assert.deepEqual(projected.browser, { status:'ready', expiresAt, billingStatus:'settled', actualChargeCentipoints:42 });
  assert.deepEqual(projected.browserWait, { reason:'session_starting', retryAt });
  assert.doesNotMatch(JSON.stringify(projected), /private-provider-session-search|create_key|session_id|worker_id/);
});
