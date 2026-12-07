import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { ZodError } from 'zod';
import type { Principal } from '../../packages/contracts/index.ts';
import { TaskExecutionStore } from '../../packages/domain/task-execution/index.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { catalog, dispatch } from './external.ts';
import { taskVerificationRoute } from './task-execution.ts';

const admin: Principal = { role: 'admin', orgId: 'task-verification-fixture', actorId: 'fixture-admin' };
const external: Principal = { ...admin, role: 'external', actorId: 'fixture-external' };
const foreign = { ...admin, orgId: 'different-workspace' };
const noBody = async () => assert.fail('unexpected body read');
const store = { getVerification: noBody, resolveVerification: noBody };
const taskId = randomUUID();
const expectedCallId = 'step/1/tool/0';
const valid = { requestId: 'fixture-verification', expectedRevision: 1, expectedCallId, action: 'continue_read_only', outcome: 'applied',
  note: '原页面显示提交回执' } as const;

test('verification checks administrator and enabled checkpoint support before any body or domain read', async () => {
  for (const method of ['GET','POST'] as const) {
    await assert.rejects(taskVerificationRoute({ method, principal: external, executions: store, taskId, body: noBody }),
      { code: 'permission_denied', status: 403 });
    await assert.rejects(taskVerificationRoute({ method, principal: admin, taskId, body: noBody }),
      { code: 'task_control_unavailable', status: 503 });
  }
  assert.equal(catalog(false).commands.some(command => command.includes('verification')), false);
  await assert.rejects(dispatch({} as Repository, external, 'external.task.verification', { externalTaskId: taskId }, { browserConfigured: false }),
    { code: 'unknown_command' });
});

test('verification accepts only the precise revision, call ID and decision body', async () => {
  const cases = [
    { ...valid, requestId: 'short' }, { ...valid, expectedRevision: -1 }, { ...valid, expectedRevision: 2 ** 31 - 1 },
    { ...valid, expectedRevision: '1' }, { ...valid, expectedCallId: '' }, { ...valid, expectedCallId: 'a b' },
    { ...valid, expectedCallId: 'a'.repeat(193) }, { ...valid, action: 'resume' }, { ...valid, outcome: 'unresolved' },
    { ...valid, note: ' \n ' }, { ...valid, note: 'a'.repeat(501) }, { ...valid, note: 'bad\0value' },
    { ...valid, note: undefined }, { ...valid, providerSessionId: 'untrusted' }, { ...valid, taskId },
  ];
  for (const input of cases) {
    await assert.rejects(taskVerificationRoute({ method: 'POST', principal: admin, executions: store, taskId, body: async () => input }), ZodError);
  }
});

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';

async function fixture(t: TestContext) {
  const schema = 'verify_route_' + randomUUID().replaceAll('-', '');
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
  const executions = new TaskExecutionStore(pool, { encryptionKey: 'fixture-only-checkpoint-encryption-32-bytes' });
  const { task } = await repo.createTask(admin, { title: 'Fixture', goal: 'Observe fixture', mode: 'agent', idempotencyKey: 'fixture-task' });
  const route = (method: 'GET' | 'POST', body: () => Promise<unknown> = noBody, principal = admin) =>
    taskVerificationRoute({ method, executions, principal, taskId: task.id, body });
  const job = await repo.claimJob('fixture-worker', 35, 2);
  assert.ok(job);
  assert.equal(job.task.id, task.id);
  await repo.reserveBrowser(job, 100, 120);
  await repo.updateBrowser(job, { status: 'ready', sessionId: 'fixture-private-session', expiresAt: new Date(Date.now() + 120_000).toISOString() });
  await executions.checkpoint(job, { prior: 'fixture-private-checkpoint' });
  await executions.beginTool(job, expectedCallId, 'click', true);
  await executions.finishTool(job, expectedCallId, { receipt: 'fixture-private-uncertain-receipt' }, { uncertain: true });
  const parked = await executions.park(job);
  assert.equal(parked.phase, 'verification_required');
  return { route, executions, repo, task, parked };
}

test('verification returns safe original-call state and sends 202 once then 200 for a replay', { skip }, async t => {
  const { route, executions, task, parked } = await fixture(t);
  const get = await route('GET');
  assert.equal(get.status, 200);
  assert.deepEqual(get.data, { verification: await executions.getVerification(admin, task.id) });
  assert.ok(get.data.verification);
  assert.equal(get.data.verification.callId, expectedCallId);
  assert.equal(get.data.verification.tool, 'click');
  assert.equal(get.data.verification.canContinue, true);
  assert.equal(get.data.verification.canClose, true);
  assert.doesNotMatch(JSON.stringify(get.data.verification), /fixture-private-session|fixture-private-checkpoint|fixture-private-uncertain-receipt/);
  await assert.rejects(route('POST', async () => ({ ...valid, expectedRevision: parked.revision }), foreign), { status: 404 });
  const decision = { ...valid, expectedRevision: parked.revision, note: '\n 原页面显示提交回执 \t' };
  const accepted = await route('POST', async () => decision);
  assert.equal(accepted.status, 202);
  assert.ok('replayed' in accepted.data && !accepted.data.replayed);
  assert.equal(accepted.data.verification.decision?.note, decision.note.trim());
  const replay = await route('POST', async () => ({ ...decision, note: decision.note.trim() }));
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.data, { ...accepted.data, replayed: true });
});

test('unresolved close stays unknown and remains queryable after the original browser is released', { skip }, async t => {
  const { route, repo, task, parked } = await fixture(t);
  const response = await route('POST', async () => ({
    requestId: 'fixture-unresolved-close', expectedRevision: parked.revision, expectedCallId, action: 'close', outcome: 'unresolved',
  }));
  assert.equal(response.status, 202);
  assert.ok('replayed' in response.data && !response.data.replayed);
  const close = await repo.claimJob('fixture-close-worker', 35, 2);
  assert.ok(close);
  assert.equal(close.kind, 'close');
  assert.equal(close.taskId, task.id);
  assert.equal(close.payload.status, 'unknown');
  await repo.updateBrowser(close, { status: 'released' });
  await repo.completeJob(close, { ok: true, cleanup: { status: 'released' } }, { taskStatus: 'unknown' });
  const final = await route('GET');
  assert.equal(final.status, 200);
  assert.deepEqual(final.data.verification, response.data.verification);
  assert.equal(final.data.verification?.decision?.outcome, 'unresolved');
  assert.equal((await repo.getTask(admin, task.id))?.status, 'unknown');
});
