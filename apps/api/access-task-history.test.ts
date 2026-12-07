import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal, TaskStatus } from '../../packages/contracts/index.ts';
import type { ConnectionTaskHistory } from '../../packages/contracts/access-history.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { ExternalAccess } from '../../packages/storage/access.ts';
import { accessRoutes } from './access-routes.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const orgId = 'access-task-history-fixture-org';
const admin: Principal = { orgId, actorId: 'fixture-admin', role: 'admin' };
const historyStatuses: TaskStatus[] = ['queued', 'running', 'done', 'failed', 'cancelled', 'unknown'];

async function fixture(t: TestContext) {
  const schema = 'access_task_history_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 3500, options: '-c search_path=' + schema });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const repo = new Repository(pool);
  const access = new ExternalAccess(pool);
  const connect = async (workspaceId: string, name: string, approve = true) => {
    const key = await access.createKey(workspaceId, 'fixture ' + name);
    const requested = await access.request(key.apiKey, name);
    const request = await access.decide(workspaceId, requested.requestId, approve);
    if (approve) assert.ok(request);
    const principal = approve ? await access.authenticate(requested.accessToken) : undefined;
    if (approve) assert.ok(principal);
    return { key, requested, request, principal };
  };
  const read = async (requestId: string, search = '', caller: Principal | null = admin) => {
    const url = new URL(`/api/agent/requests/${requestId}/tasks${search}`, 'http://127.0.0.1');
    const result = await accessRoutes({ access, repo, url, pathname: url.pathname, method: 'GET', principal: caller ?? undefined,
      bearer: '', body: async () => undefined });
    assert.ok(result, 'access task history route should match');
    assert.equal(result.status, 200);
    return result.data as ConnectionTaskHistory;
  };
  const createTask = async (principal: Principal, title: string, options: {
    mode?: 'agent' | 'external'; status?: TaskStatus; createdAt?: string; purpose?: string;
  } = {}) => {
    const mode = options.mode ?? 'external';
    const creationPrincipal = mode === 'agent' ? { ...principal, role: 'admin' as const } : principal;
    const { task } = await repo.createTask(creationPrincipal, { title, goal: 'private-history-goal-marker', mode,
      idempotencyKey: randomUUID() });
    if (options.status || options.createdAt || options.purpose) {
      await pool.query(`UPDATE cloud_tasks SET status=coalesce($1,status),created_at=coalesce($2,created_at),
        updated_at=coalesce($2,updated_at),purpose=coalesce($3,purpose) WHERE id=$4`,
      [options.status ?? null, options.createdAt ?? null, options.purpose ?? null, task.id]);
    }
    return task.id;
  };
  return { access, pool, repo, connect, read, createTask };
}

test('approved connection history is actor scoped, compact, status-filterable and pages equal-time rows', { skip, timeout: 60_000 }, async t => {
  const { access, pool, connect, read, createTask } = await fixture(t);
  const approved = await connect(orgId, 'history owner');
  const owner = approved.principal;
  assert.ok(owner);
  assert.equal(owner.orgId, orgId);
  assert.equal(owner.role, 'external');
  assert.equal(owner.actorId, 'external-' + approved.requested.requestId);

  const literalTitle = await createTask(owner, 'Owner external task task', { status: 'queued' });
  const agentTask = await createTask(owner, 'General agent task task', { mode: 'agent', status: 'done' });
  await pool.query(`INSERT INTO cloud_browser_runs
    (task_id,slot,status,create_key,max_seconds,profile_id,egress_line_id,session_id,expires_at,save_status,billing_status,actual_charge_centipoints)
    VALUES ($1,1,'release_pending',$2,60,'private-history-profile','private-history-egress','private-provider-session-marker',
      clock_timestamp()+interval '1 hour','saved','waived',0)`, [agentTask, randomUUID()]);

  const sibling = await connect(orgId, 'history sibling');
  const siblingPrincipal = sibling.principal;
  assert.ok(siblingPrincipal);
  const siblingTask = await createTask(siblingPrincipal, 'Sibling private task');
  const foreignOrgTask = await createTask({ ...owner, orgId: 'access-task-history-foreign-org' }, 'Foreign workspace task');
  const managedTask = await createTask(owner, 'Managed publication task', { purpose: 'publication' });

  // A 101-row, same-microsecond history verifies the 100-row cap and UUID tie-break cursor
  // without reserving browser slots or touching the global deployment capacity.
  const { rows: [scaleClock] } = await pool.query<{ created_at: string }>(`SELECT to_char(
    (clock_timestamp()-interval '1 day') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at`);
  const scaleCreatedAt = scaleClock.created_at;
  const scaleIds: string[] = [];
  for (let index = 0; index < 101; index++) {
    const id = randomUUID();
    scaleIds.push(id);
    await pool.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,'private-scale-goal-marker','external',$6,$7,$7)`,
    [id, orgId, owner.actorId, randomUUID(), `Scale Entry ${String(index).padStart(3, '0')}`,
      historyStatuses[index % historyStatuses.length], scaleCreatedAt]);
  }

  const defaultPage = await read(approved.requested.requestId);
  assert.equal(defaultPage.tasks.length, 25);
  assert.ok(defaultPage.nextCursor);
  assert.deepEqual(Object.keys(defaultPage).sort(), ['connection', 'nextCursor', 'tasks']);
  assert.equal(defaultPage.connection.requestId, approved.requested.requestId);
  assert.equal(defaultPage.connection.status, 'approved');
  assert.equal(defaultPage.connection.wasApproved, true);
  assert.doesNotMatch(JSON.stringify(defaultPage), /jaryn_key_|jaryn_agent_|private-history-goal-marker|private-scale-goal-marker|private-provider-session-marker|private-history-profile|private-history-egress|controlUrl|targetUrl/);
  assert.ok(Object.keys(defaultPage.connection).every(key => ['requestId', 'keyId', 'name', 'status', 'wasApproved', 'createdAt',
    'expiresAt', 'decidedAt', 'lastSeenAt', 'revokedAt'].includes(key)));
  for (const task of defaultPage.tasks) {
    assert.ok(Object.keys(task).every(key => ['id', 'title', 'mode', 'status', 'createdAt', 'browser'].includes(key)));
    if (task.browser) assert.ok(Object.keys(task.browser).every(key =>
      ['status', 'expiresAt', 'saveStatus', 'billingStatus', 'actualChargeCentipoints'].includes(key)));
  }
  const firstTask = defaultPage.tasks.find(task => task.id === agentTask);
  assert.ok(firstTask);
  assert.deepEqual(Object.keys(firstTask).sort(), ['browser', 'createdAt', 'id', 'mode', 'status', 'title']);
  assert.equal(firstTask.mode, 'agent');
  assert.equal(firstTask.status, 'done');
  assert.deepEqual(firstTask.browser && Object.keys(firstTask.browser).sort(),
    ['actualChargeCentipoints', 'billingStatus', 'expiresAt', 'saveStatus', 'status']);
  assert.equal(firstTask.browser?.status, 'release_pending');
  assert.equal(firstTask.browser?.billingStatus, 'waived');
  assert.equal(firstTask.browser?.actualChargeCentipoints, 0);
  assert.ok(!defaultPage.tasks.some(task => [siblingTask, foreignOrgTask, managedTask].includes(task.id)));

  const filteredBeforePaging = await read(approved.requested.requestId, '?status=done&limit=1');
  assert.deepEqual(filteredBeforePaging.tasks.map(task => task.id), [agentTask]);
  assert.ok(filteredBeforePaging.nextCursor);

  for (const status of historyStatuses) {
    const page = await read(approved.requested.requestId, '?status=' + status);
    assert.ok(page.tasks.length > 0);
    assert.ok(page.tasks.every(task => task.status === status));
  }
  const allStatuses = await read(approved.requested.requestId, '?status=all&limit=100');
  assert.equal(allStatuses.tasks.length, 100);
  assert.ok(allStatuses.nextCursor);
  const equalTimeIds = [...allStatuses.tasks.map(task => task.id)];
  const secondPage = await read(approved.requested.requestId, '?status=all&limit=100&before=' + encodeURIComponent(allStatuses.nextCursor));
  assert.equal(secondPage.tasks.length, 3);
  assert.equal(secondPage.nextCursor, undefined);
  equalTimeIds.push(...secondPage.tasks.map(task => task.id));
  assert.equal(new Set(equalTimeIds).size, 103);
  assert.deepEqual(new Set(equalTimeIds), new Set([literalTitle, agentTask, ...scaleIds]));

  for (const invalid of [
    '?unknown=1', '?q=one', '?status=all&status=done', '?limit=1&limit=2', '?before=x&before=y',
    '?status=ready', '?limit=0', '?limit=101', '?limit=1.5', '?before=v1.invalid',
  ]) {
    await assert.rejects(read(approved.requested.requestId, invalid), { code: 'invalid_args', status: 400 }, invalid);
  }
  const nonAdmin: Principal = { ...admin, role: 'external' };
  await assert.rejects(read(approved.requested.requestId, '', nonAdmin), { code: 'permission_denied', status: 403 });
  await assert.rejects(read(approved.requested.requestId, '', null), { code: 'permission_denied', status: 403 });

  const pendingKey = await access.createKey(orgId, 'pending fixture');
  const pending = await access.request(pendingKey.apiKey, 'pending fixture');
  await assert.rejects(read(pending.requestId), { status: 404 });
  const rejected = await connect(orgId, 'rejected fixture', false);
  await assert.rejects(read(rejected.requested.requestId), { status: 404 });
  await assert.rejects(read(randomUUID()), { status: 404 });
  const foreign = await connect('access-task-history-other-org', 'foreign connection');
  await assert.ok(foreign.principal);
  await assert.rejects(read(foreign.requested.requestId), { status: 404 });
});

test('retained task history remains readable after expiry, connection revoke and key revoke', { skip, timeout: 30_000 }, async t => {
  const { access, pool, connect, read, createTask } = await fixture(t);

  const expired = await connect(orgId, 'expired history');
  const expiredPrincipal = expired.principal;
  assert.ok(expiredPrincipal);
  const expiredTask = await createTask(expiredPrincipal, 'Expired connection task record');
  await pool.query("UPDATE cloud_access_requests SET access_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [expired.requested.requestId]);
  const afterExpiry = await read(expired.requested.requestId);
  assert.equal(afterExpiry.connection.status, 'expired');
  assert.deepEqual(afterExpiry.tasks.map(task => task.id), [expiredTask]);

  const revoked = await connect(orgId, 'revoked history');
  const revokedPrincipal = revoked.principal;
  assert.ok(revokedPrincipal);
  const revokedTask = await createTask(revokedPrincipal, 'Revoked connection task record');
  assert.equal(await access.revokeConnection(orgId, revoked.requested.requestId, admin.actorId), true);
  const afterConnectionRevoke = await read(revoked.requested.requestId);
  assert.equal(afterConnectionRevoke.connection.status, 'revoked');
  assert.deepEqual(afterConnectionRevoke.tasks.map(task => task.id), [revokedTask]);

  const keyRevoked = await connect(orgId, 'key revoked history');
  const keyRevokedPrincipal = keyRevoked.principal;
  assert.ok(keyRevokedPrincipal);
  const keyRevokedTask = await createTask(keyRevokedPrincipal, 'Key revoked task record');
  assert.equal(await access.revokeKey(orgId, keyRevoked.key.keyId, admin.actorId), true);
  const afterKeyRevoke = await read(keyRevoked.requested.requestId);
  assert.equal(afterKeyRevoke.connection.status, 'revoked');
  assert.deepEqual(afterKeyRevoke.tasks.map(task => task.id), [keyRevokedTask]);
});
