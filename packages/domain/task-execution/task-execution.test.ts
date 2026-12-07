import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { migrate, Repository } from '../../storage/index.ts';
import { CheckpointCipher, maxCheckpointBytes } from './cipher.ts';
import { TaskExecutionStore } from './index.ts';
import { OperationsStore } from '../operations/index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const operator: Principal = { role: 'admin', orgId: 'execution-fixture', actorId: 'fixture-operator' };
const encryptionKey = 'isolated-fixture-key-task-execution-32-bytes';

async function fixture(t: TestContext) {
  const schema = `task_execution_${randomUUID().replaceAll('-', '')}`;
  const control = new Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  await pool.query(await readFile(new URL('./016-task-execution.sql', import.meta.url), 'utf8'));
  const repo = new Repository(pool);
  const controls = new TaskExecutionStore(pool);
  const worker = new TaskExecutionStore(pool, { encryptionKey });
  const { task } = await repo.createTask(operator, { title: 'Fixture', goal: 'Observe fixture', mode: 'agent', idempotencyKey: 'fixture-task' });
  const claim = async (workerId = 'fixture-worker') => {
    const job = await repo.claimJob(workerId, 35, 2);
    assert.ok(job);
    assert.equal(job.taskId, task.id);
    assert.equal(job.kind, 'agent');
    return job;
  };
  const expire = () => pool.query("UPDATE cloud_tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [task.id]);
  return { pool, repo, controls, worker, task, claim, expire };
}

test('checkpoints are bounded and authenticated to the workspace, task and job', () => {
  const cipher = new CheckpointCipher(encryptionKey);
  const scope = ['org-fixture', 'task-fixture', 'job-fixture'];
  const privateState = { message: 'private-tool-output', step: 1 };
  const sealed = cipher.encrypt(scope, privateState);
  assert.equal(sealed.includes(Buffer.from(privateState.message)), false);
  assert.deepEqual(cipher.decrypt(scope, sealed), privateState);
  assert.throws(() => cipher.decrypt(['other', ...scope.slice(1)], sealed), { code: 'task_checkpoint_unreadable' });
  assert.throws(() => new CheckpointCipher().decrypt(scope, sealed), { code: 'task_checkpoint_encryption_unavailable' });
  assert.throws(() => cipher.encrypt(scope, { message: 'a'.repeat(maxCheckpointBytes) }), { code: 'task_checkpoint_too_large' });
});

test('continuation re-encrypts the inherited checkpoint for its linked child job after source release', { skip }, async t => {
  const { pool, repo, worker, task, claim } = await fixture(t);
  const sourceJob = await claim();
  assert.ok(await repo.reserveBrowser(sourceJob, 2, 120));
  await repo.updateBrowser(sourceJob, { status: 'ready', sessionId: 'source-session' });
  const originalCheckpoint = { version: 1, steps: 2, spent: 321, messages: [{ role: 'system', content: 'system' }] };
  await worker.checkpoint(sourceJob, originalCheckpoint);
  await repo.completeJob(sourceJob, { ok: true }, { taskStatus: 'done' });

  const close = await repo.claimJob('fixture-worker', 35, 2);
  assert.ok(close);
  assert.equal(close.kind, 'close');
  await repo.updateBrowser(close, { status: 'released', billingStatus: 'waived', actualChargeCentipoints: 0 });
  await repo.completeJob(close, { ok: true }, { taskStatus: 'done' });

  await worker.assertContinuationAvailable(operator, task.id);
  const continued = await repo.createContinuationTask(operator, task.id, { goal: '检查新状态', idempotencyKey: 'continue-checkpoint' });
  const childJob = await repo.claimJob('child-worker', 35, 2);
  assert.ok(childJob);
  assert.equal(childJob.taskId, continued.task.id);
  assert.equal(childJob.kind, 'agent');

  const childRun = await worker.loadContinuation(childJob, task.id);
  assert.deepEqual(childRun.checkpoint, originalCheckpoint);
  assert.equal(await repo.getBrowser(continued.task.id), null);
  const checkpoints = await pool.query<{ task_id: string; checkpoint_ciphertext: Buffer }>(
    'SELECT task_id,checkpoint_ciphertext FROM cloud_task_execution WHERE task_id=ANY($1::uuid[]) ORDER BY task_id',
    [[task.id, continued.task.id]]);
  assert.equal(checkpoints.rowCount, 2);
  const sourceCiphertext = checkpoints.rows.find(row => row.task_id === task.id)!.checkpoint_ciphertext;
  const childCiphertext = checkpoints.rows.find(row => row.task_id === continued.task.id)!.checkpoint_ciphertext;
  const cipher = new CheckpointCipher(encryptionKey);
  assert.deepEqual(cipher.decrypt([operator.orgId, task.id, sourceJob.id], sourceCiphertext), originalCheckpoint);
  assert.deepEqual(cipher.decrypt([operator.orgId, continued.task.id, childJob.id], childCiphertext), originalCheckpoint);
  assert.throws(() => cipher.decrypt([operator.orgId, continued.task.id, childJob.id], sourceCiphertext), { code: 'task_checkpoint_unreadable' });
  assert.throws(() => cipher.decrypt([operator.orgId, task.id, sourceJob.id], childCiphertext), { code: 'task_checkpoint_unreadable' });
  assert.notDeepEqual(childCiphertext, sourceCiphertext);
});

test('pause and resume apply scoped optimistic revisions and deduplicate concurrent requests', { skip }, async t => {
  const { repo, controls, worker, task, claim } = await fixture(t);
  assert.equal((await controls.get(operator, task.id))?.revision, 0);
  const foreign = { ...operator, orgId: 'another' };
  const pause = { requestId: 'pause-receipt', expectedRevision: 0 };
  assert.equal(await controls.get(foreign, task.id), null);
  await assert.rejects(controls.requestPause(foreign, task.id, pause), { code: 'task_not_found' });
  await assert.rejects(controls.requestPause({ ...operator, role: 'external' }, task.id, pause), { code: 'permission_denied' });
  const { task: external } = await repo.createTask(operator, { title: 'Other', goal: 'Other mode', mode: 'external', idempotencyKey: 'other-mode' });
  assert.equal(await controls.get(operator, external.id), null);
  await assert.rejects(controls.requestPause(operator, external.id, pause), { code: 'task_control_unavailable' });
  const both = await Promise.all([controls.requestPause(operator, task.id, pause), controls.requestPause(operator, task.id, pause)]);
  assert.equal(both.filter((item) => item.replayed).length, 1);
  assert.deepEqual(both[0].execution, both[1].execution);
  assert.equal(both[0].execution.phase, 'paused');
  assert.equal((await repo.getTask(operator, task.id))?.status, 'queued');
  await assert.rejects(controls.requestResume(operator, task.id, pause), { code: 'idempotency_conflict' });
  await assert.rejects(controls.requestResume(operator, task.id, { ...pause, requestId: 'resume-conflict' }), { code: 'task_execution_changed' });
  const resume = await controls.requestResume(operator, task.id, { requestId: 'resume-receipt', expectedRevision: 1 });
  assert.equal(resume.execution.phase, 'resuming');
  const job = await claim();
  assert.equal((await worker.load(job)).checkpoint, undefined);
  assert.equal((await worker.activate(job)).phase, 'active');
  assert.deepEqual((await repo.listEvents(operator, task.id)).filter(({ type }) => type.startsWith('task.execution.')).map(({ type }) => type),
    ['task.execution.paused', 'task.execution.resuming', 'task.execution.active']);
});

test('a pause clears a browser wait and keeps parking eligible when a retry races with pause', { skip }, async t => {
  const { repo, controls, worker, task, claim } = await fixture(t);
  const first = await claim();
  await repo.deferJob(first, 120, 'browser_capacity');
  assert.equal((await repo.getTask(operator, task.id))?.browserWait?.reason, 'browser_capacity');
  const paused = await controls.requestPause(operator, task.id, { requestId: 'pause-browser-wait', expectedRevision: 0 });
  assert.equal(paused.execution.phase, 'paused');
  assert.equal((await repo.getTask(operator, task.id))?.browserWait, undefined);
  assert.equal(await repo.claimJob('another-worker', 35, 1), null);

  await controls.requestResume(operator, task.id, { requestId: 'resume-browser-wait', expectedRevision: paused.execution.revision });
  const retried = await claim();
  const active = await worker.activate(retried);
  const parking = await controls.requestPause(operator, task.id, { requestId: 'pause-browser-retry', expectedRevision: active.revision });
  assert.equal(parking.execution.phase, 'pausing');
  await repo.deferJob(retried, 120, 'provider_throttled');
  assert.equal((await repo.getJob(operator, task.id, first.id))?.browserWait, undefined);
  assert.equal((await repo.getTask(operator, task.id))?.browserWait, undefined);
  assert.equal((await worker.park(await claim())).phase, 'paused');
  const waitEvents = (await repo.listEvents(operator, task.id)).filter(event => event.type === 'task.deferred');
  assert.deepEqual(waitEvents.map(event => event.data.reason), ['browser_capacity']);
});

test('an ongoing tool saves its receipt while pausing and resumes on the same original job and browser', { skip }, async t => {
  const { pool, repo, controls, worker, task, claim } = await fixture(t);
  const job = await claim();
  const initial = { turn: 1, spent: 536, messages: ['private-tool-fixture'] };
  await worker.checkpoint(job, initial);
  const browser = await repo.reserveBrowser(job, 100, 120);
  assert.ok(browser);
  await repo.updateBrowser(job, { status: 'ready', sessionId: 'fixture-session' });
  await worker.beginTool(job, 'step1/call0', 'click', true);
  await assert.rejects(worker.checkpoint(job, {}), { code: 'task_tool_pending' });
  const pause = await controls.requestPause(operator, task.id, { requestId: 'pause-active', expectedRevision: 0 });
  assert.equal(pause.execution.phase, 'pausing');
  await assert.rejects(worker.beginTool(job, 'step1/call1', 'click', true), { code: 'task_execution_changed' });
  const receipt = { ...initial, messages: [...initial.messages, 'confirmed-result'] };
  await worker.finishTool(job, 'step1/call0', receipt);
  const parked = await worker.park(job);
  assert.equal(parked.phase, 'paused');
  const sealed = (await pool.query<{ checkpoint_ciphertext: Buffer }>('SELECT checkpoint_ciphertext FROM cloud_task_execution WHERE task_id=$1', [task.id])).rows[0];
  assert.equal(sealed.checkpoint_ciphertext.includes(Buffer.from('confirmed-result')), false);
  assert.doesNotMatch(JSON.stringify(await controls.get(operator, task.id)), /checkpoint|confirmed-result/);
  assert.equal((await repo.getTask(operator, task.id))?.status, 'running');
  assert.equal((await repo.getBrowser(task.id))?.sessionId, 'fixture-session');
  assert.equal((await repo.capacity()).used, 1);
  assert.equal((await repo.getJob(operator, task.id, job.id))?.status, 'queued');
  await assert.rejects(worker.load(job), { code: 'lease_lost' });
  await controls.requestResume(operator, task.id, { requestId: 'resume-active', expectedRevision: parked.revision });
  const resumed = await claim('different-worker');
  assert.equal(resumed.id, job.id);
  assert.ok(resumed.fence > job.fence);
  assert.deepEqual((await worker.load(resumed)).checkpoint, receipt);
  assert.equal((await worker.activate(resumed)).phase, 'active');
  await assert.rejects(worker.beginTool(resumed, 'step1/call0', 'click', true), { code: 'task_tool_already_recorded' });
  await repo.enqueue(operator, task.id, { kind: 'close', requestId: 'stop-before-tool', payload: { status: 'cancelled' } });
  await assert.rejects(worker.beginTool(resumed, 'step2/call0', 'click', true), { code: 'task_cancelled' });
});

test('expired fences discard an unfinished read and hold an unfinished write for verification', { skip }, async t => {
  const { controls, worker, task, claim, expire } = await fixture(t);
  const first = await claim();
  await worker.checkpoint(first, { step: 1 });
  await worker.beginTool(first, 'read/interrupted', 'read_page', false);
  await expire();
  const readRecovery = await claim('read-recovery');
  assert.equal(readRecovery.recovered, true);
  assert.deepEqual((await worker.load(readRecovery)).interrupted, { callId: 'read/interrupted', tool: 'read_page', mutating: false });
  assert.equal((await worker.load(readRecovery)).execution.phase, 'active');
  await assert.rejects(worker.finishTool(first, 'read/interrupted', {}), { code: 'lease_lost' });
  // The authoritative classification remains conservative even if a worker
  // accidentally labels a click as read-only.
  await worker.beginTool(readRecovery, 'write/interrupted', 'click', false);
  await expire();
  const writeRecovery = await claim('write-recovery');
  const loaded = await worker.load(writeRecovery);
  assert.deepEqual(loaded.interrupted, { callId: 'write/interrupted', tool: 'click', mutating: true });
  assert.equal(loaded.checkpoint, undefined);
  assert.equal(loaded.execution.phase, 'verification_required');
  assert.equal(loaded.execution.reason, 'unconfirmed_tool');
  await assert.rejects(worker.beginTool(writeRecovery, 'write/interrupted', 'click', true), { code: 'task_execution_changed' });
  assert.equal((await worker.park(writeRecovery)).phase, 'verification_required');
  await assert.rejects(controls.requestResume(operator, task.id, { requestId: 'resume-unsafe', expectedRevision: loaded.execution.revision }),
    { code: 'task_verification_required' });
});

test('park releases an unused reservation and closes a preserved session only after expiry', { skip }, async t => {
  const { controls, worker, task, claim, repo, pool } = await fixture(t);
  const initial = await claim();
  const neverStarted = await repo.reserveBrowser(initial, 1, 120);
  assert.ok(neverStarted);
  await controls.requestPause(operator, task.id, { requestId: 'park-before-start', expectedRevision: 0 });
  const parked = await worker.park(initial);
  assert.equal(await repo.getBrowser(task.id), null);
  assert.equal((await repo.capacity()).used, 0);
  assert.equal(await repo.claimJob('another-worker', 35, 1), null);

  await controls.requestResume(operator, task.id, { requestId: 'resume-before-start', expectedRevision: parked.revision });
  const resumed = await claim();
  assert.equal(resumed.id, initial.id);
  const active = await worker.activate(resumed);
  await repo.reserveBrowser(resumed, 1, 120);
  await repo.updateBrowser(resumed, { status: 'ready', sessionId: 'fixture-expiring-session', expiresAt: new Date(Date.now() + 60_000).toISOString() });
  await controls.requestPause(operator, task.id, { requestId: 'park-started-task', expectedRevision: active.revision });
  await worker.park(resumed);
  await pool.query("UPDATE cloud_tasks SET updated_at=clock_timestamp()-interval '1 hour' WHERE id=$1", [task.id]);
  assert.equal(await repo.enqueueIdleClosures(1), 0);
  assert.equal((await repo.capacity()).used, 1);
  assert.equal(await repo.claimJob('another-worker', 35, 1), null);

  await pool.query("UPDATE cloud_browser_runs SET expires_at=clock_timestamp()-interval '1 second' WHERE task_id=$1", [task.id]);
  assert.equal(await repo.enqueueIdleClosures(1), 1);
  assert.equal((await repo.capacity()).used, 1);
  const close = await repo.claimJob('another-worker', 35, 1);
  assert.ok(close);
  assert.equal(close.kind, 'close');
  assert.equal(close.taskId, task.id);
  await repo.updateBrowser(close, { status: 'released', sessionId: 'fixture-expiring-session' });
  await repo.completeJob(close, { ok: true }, { taskStatus: 'unknown' });
  assert.equal((await repo.capacity()).used, 0);
});

test('pausing and resuming a refused browser preserves its retry window and exact original create', { skip }, async t => {
  const { pool, repo, controls, worker, task, claim } = await fixture(t);
  const job = await claim();
  const reserved = await repo.reserveBrowser(job, 1, 120);
  assert.ok(reserved);
  await repo.updateBrowser(job, { createDispatched: true, createChecks: 1 });
  await repo.deferJob(job, 60, 'provider_throttled', reserved.createKey);
  const waiting = await repo.getBrowser(task.id);
  assert.ok(waiting?.reacquireCapacity && waiting.createRequest && waiting.createRetryAt);
  assert.equal((await repo.capacity()).used, 0);

  const pause = await controls.requestPause(operator, task.id, { requestId: 'pause-refused', expectedRevision: 0 });
  assert.equal(pause.execution.phase, 'paused');
  await controls.requestResume(operator, task.id, { requestId: 'resume-refused', expectedRevision: pause.execution.revision });
  const resumed = await claim('different-worker');
  assert.equal(resumed.id, job.id);
  const active = await worker.activate(resumed);
  await assert.rejects(repo.reserveBrowser(resumed, 1, 180), { code: 'cloud_browser_start_backoff' });
  assert.equal((await repo.getBrowser(task.id))?.createRetryAt, waiting.createRetryAt);
  assert.equal((await repo.capacity()).used, 0);

  await pool.query('UPDATE cloud_browser_runs SET create_retry_at=clock_timestamp() WHERE task_id=$1', [task.id]);
  const next = await repo.reserveBrowser(resumed, 1, 180);
  assert.equal(next?.createKey, reserved.createKey);
  assert.equal(next?.maxSeconds, reserved.maxSeconds);
  assert.deepEqual(next?.createRequest, waiting.createRequest);
  assert.equal((await repo.capacity()).used, 1);

  await controls.requestPause(operator, task.id, { requestId: 'pause-reacquired', expectedRevision: active.revision });
  assert.equal((await worker.park(resumed)).phase, 'paused');
  const parked = await repo.getBrowser(task.id);
  assert.equal(parked?.createKey, reserved.createKey);
  assert.equal(parked?.reacquireCapacity, true);
  assert.deepEqual(parked?.createRequest, waiting.createRequest);
  assert.equal((await repo.capacity()).used, 0);
});

test('an administrator can verify one uncertain call and continue the original job with a durable read-only fence', { skip }, async t => {
  const { controls, worker, task, claim, repo, pool, expire } = await fixture(t);
  const reviewer = { ...operator, actorId: 'fixture-reviewer' };
  assert.equal(await controls.getVerification(operator, task.id), null);
  const job = await claim();
  const originalCheckpoint = { steps: 4, spent: 678, evidence: 'original' };
  const sessionId = 'same-verification-session';
  const callId = 'step/4/tool/0';
  await worker.checkpoint(job, originalCheckpoint);
  await repo.reserveBrowser(job, 1, 120);
  await repo.updateBrowser(job, { status: 'ready', sessionId, expiresAt: new Date(Date.now() + 120_000).toISOString() });
  await worker.beginTool(job, callId, 'click', true);
  await worker.finishTool(job, callId, originalCheckpoint, { uncertain: true });
  assert.equal((await controls.getVerification(reviewer, task.id))?.canContinue, false);
  await worker.park(job);
  const pending = await controls.getVerification(reviewer, task.id);
  assert.ok(pending?.canContinue && pending.canClose);
  const request = { action: 'continue_read_only', outcome: 'not_applied', note: '已查看原页，提交记录没有变化。',
    expectedCallId: callId, expectedRevision: pending.revision, requestId: 'fixture-verification-continue' } as const;
  await assert.rejects(controls.resolveVerification({ ...reviewer, orgId: 'other' }, task.id, request), { code: 'task_not_found' });
  await assert.rejects(controls.resolveVerification(reviewer, task.id, { ...request, expectedCallId: 'forged' }), { code: 'task_execution_changed' });
  await assert.rejects(controls.resolveVerification(reviewer, task.id, { ...request, note: ' ' }), { code: 'invalid_args' });
  const receipts = await Promise.all([controls.resolveVerification(reviewer, task.id, request), controls.resolveVerification(reviewer, task.id, request)]);
  assert.equal(receipts.filter(receipt => receipt.replayed).length, 1);
  assert.deepEqual(receipts[0].verification, receipts[1].verification);
  assert.equal(receipts[0].verification.decision?.actorId, reviewer.actorId);
  assert.equal(receipts[0].verification.canClose, false);
  await assert.rejects(controls.resolveVerification(reviewer, task.id, { ...request, action: 'close' }), { code: 'idempotency_conflict' });
  const audit = await new OperationsStore(pool).listAudit(reviewer, { source: 'task' });
  const decision = audit.items.find(item => item.action === 'task.verification.recorded');
  assert.equal(decision?.actorId, reviewer.actorId);
  assert.equal(decision?.detail.outcome, request.outcome);
  assert.doesNotMatch(JSON.stringify(audit.items), /提交记录没有变化|same-verification-session/);
  const resumed = await claim('verification-worker');
  assert.equal(resumed.id, job.id);
  const loaded = await worker.load(resumed);
  assert.equal(loaded.execution.phase, 'resuming');
  assert.deepEqual(loaded.checkpoint, originalCheckpoint);
  assert.deepEqual(loaded.verification, { sessionId, callId, tool: 'click', outcome: request.outcome, note: request.note });
  await worker.activate(resumed);
  await assert.rejects(worker.beginTool(resumed, 'new/click', 'click', false), { code: 'task_verification_read_only' });
  await worker.beginTool(resumed, 'new/read', 'read_page', false);
  await worker.finishTool(resumed, 'new/read', originalCheckpoint);
  await expire();
  const recovered = await claim('recovered-verification-worker');
  assert.deepEqual((await worker.load(recovered)).verification, loaded.verification);
  await repo.completeJob(recovered, { ok: false }, { taskStatus: 'unknown' });
  assert.equal((await controls.getVerification(reviewer, task.id))?.decision?.outcome, request.outcome);
  assert.equal((await controls.resolveVerification(reviewer, task.id, request)).replayed, true);
  assert.equal((await pool.query('SELECT status FROM cloud_task_tool_deliveries WHERE call_id=$1', [callId])).rows[0].status, 'uncertain');
});

test('an expired original allows audited close and returns the slot only when the original cleanup confirms release', { skip }, async t => {
  const { controls, worker, task, claim, repo, pool } = await fixture(t);
  const job = await claim();
  const callId = 'step/1/tool/0';
  const sessionId = 'expired-verification-session';
  await repo.reserveBrowser(job, 1, 120);
  await repo.updateBrowser(job, { status: 'ready', sessionId, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  await worker.checkpoint(job, { steps: 1, spent: 123 });
  await worker.beginTool(job, callId, 'click', true);
  await worker.finishTool(job, callId, { steps: 1, spent: 123 }, { uncertain: true });
  await worker.park(job);
  await pool.query("UPDATE cloud_browser_runs SET expires_at=clock_timestamp()-interval '1 second' WHERE task_id=$1", [task.id]);
  const original = await controls.getVerification(operator, task.id);
  assert.ok(original?.canClose && !original.canContinue);
  const input = { requestId: 'fixture-verification-close', expectedCallId: callId, expectedRevision: original.revision };
  await assert.rejects(controls.resolveVerification(operator, task.id, { ...input, action: 'continue_read_only', outcome: 'applied', note: '已核对' }),
    { code: 'cloud_browser_not_ready' });
  await controls.resolveVerification(operator, task.id, { ...input, action: 'close', outcome: 'unresolved' });
  assert.equal(await repo.enqueueIdleClosures(1), 0);
  assert.equal((await repo.capacity()).used, 1);
  const closer = await repo.claimJob('verification-closer', 35, 1);
  assert.equal(closer?.kind, 'close');
  assert.equal(closer?.payload.status, 'unknown');
  await repo.updateBrowser(closer!, { status: 'release_pending', sessionId });
  assert.equal((await repo.capacity()).used, 1);
  await repo.updateBrowser(closer!, { status: 'released', sessionId });
  await repo.completeJob(closer!, { ok: true }, { taskStatus: 'unknown' });
  assert.equal((await repo.capacity()).used, 0);
  assert.equal((await controls.getVerification(operator, task.id))?.decision?.outcome, 'unresolved');
});

test('the original delivery can be annotated after the automatic release without a new job', { skip }, async t => {
  const { controls, worker, task, claim, repo, pool } = await fixture(t);
  const job = await claim();
  const callId = 'step/1/tool/0';
  const sessionId = 'finished-verification-session';
  await repo.reserveBrowser(job, 1, 120);
  await repo.updateBrowser(job, { status: 'ready', sessionId, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  await worker.checkpoint(job, { steps: 1 });
  await worker.beginTool(job, callId, 'click', true);
  await worker.finishTool(job, callId, { steps: 1 }, { uncertain: true });
  await worker.park(job);
  await pool.query("UPDATE cloud_browser_runs SET expires_at=clock_timestamp()-interval '1 second' WHERE task_id=$1", [task.id]);
  assert.equal(await repo.enqueueIdleClosures(1), 1);
  const closer = await repo.claimJob('auto-close', 35, 1);
  assert.ok(closer);
  assert.equal(closer.kind, 'close');
  await repo.updateBrowser(closer, { status: 'released', sessionId });
  await repo.completeJob(closer, { ok: true }, { taskStatus: 'unknown' });
  const original = await controls.getVerification(operator, task.id);
  assert.ok(original?.canClose && !original.canContinue);
  await controls.resolveVerification(operator, task.id, { requestId: 'fixture-annotation', expectedCallId: callId,
    expectedRevision: original.revision, action: 'close', outcome: 'applied', note: '在原站的历史记录中确认此操作。' });
  assert.equal((await controls.getVerification(operator, task.id))?.decision?.outcome, 'applied');
  assert.equal((await repo.getTask(operator, task.id))?.status, 'unknown');
  assert.equal(await repo.claimJob('later-worker', 35, 1), null);
});

test('a stop overtaking the read-only continuation retains the original unknown task outcome', { skip }, async t => {
  const { controls, worker, task, claim, repo } = await fixture(t);
  const job = await claim();
  const callId = 'step/1/tool/0';
  const sessionId = 'verification-stop-race';
  await repo.reserveBrowser(job, 1, 120);
  await repo.updateBrowser(job, { status: 'ready', sessionId, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  await worker.checkpoint(job, { steps: 1 });
  await worker.beginTool(job, callId, 'click', true);
  await worker.finishTool(job, callId, { steps: 1 }, { uncertain: true });
  const execution = await worker.park(job);
  await controls.resolveVerification(operator, task.id, { requestId: 'verify-then-stop', expectedCallId: callId,
    expectedRevision: execution.revision, action: 'continue_read_only', outcome: 'applied', note: '从原页面确认操作已生效。' });

  assert.equal(await repo.claimJob('worker-without-checkpoint-key', 35, 1, { checkpointEnabled: false }), null);
  await repo.enqueue(operator, task.id, { kind: 'close', requestId: 'stop-pending-read', payload: { status: 'cancelled' } });
  const closer = await repo.claimJob('stop-before-model', 35, 1, { checkpointEnabled: false });
  assert.ok(closer);
  assert.equal(closer.kind, 'close');
  await repo.updateBrowser(closer, { status: 'released', sessionId });
  await repo.completeJob(closer, { ok: true, cleanup: { status: 'released' } }, { taskStatus: 'cancelled' });
  const result = await repo.getTask(operator, task.id);
  assert.equal(result?.status, 'unknown');
  assert.equal(result?.browser?.status, 'released');
  assert.equal((await controls.getVerification(operator, task.id))?.decision?.action, 'continue_read_only');
  assert.equal(await repo.claimJob('no-replay', 35, 1), null);
});

test('an expired journaled job can be released by a worker that lacks the checkpoint key', { skip }, async t => {
  const { controls, worker, task, claim, repo, pool, expire } = await fixture(t);
  const job = await claim();
  const callId = 'step/1/tool/0';
  const sessionId = 'verification-expired-worker';
  await repo.reserveBrowser(job, 1, 120);
  await repo.updateBrowser(job, { status: 'ready', sessionId, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  await worker.checkpoint(job, { steps: 1 });
  await worker.beginTool(job, callId, 'click', true);
  await worker.finishTool(job, callId, { steps: 1 }, { uncertain: true });
  const execution = await worker.park(job);
  await controls.resolveVerification(operator, task.id, { requestId: 'verify-before-expiry', expectedCallId: callId,
    expectedRevision: execution.revision, action: 'continue_read_only', outcome: 'applied', note: '用户核对了原页面。' });
  const resumed = await claim();
  await worker.activate(resumed);
  await worker.beginTool(resumed, 'step/2/tool/0', 'read_page', false);
  await expire();
  await pool.query("UPDATE cloud_browser_runs SET expires_at=clock_timestamp()-interval '1 second' WHERE task_id=$1", [task.id]);
  assert.equal(await repo.enqueueIdleClosures(1), 1);

  const closer = await repo.claimJob('keyless-closer', 35, 1, { checkpointEnabled: false });
  assert.ok(closer);
  assert.equal(closer.kind, 'close');
  await repo.updateBrowser(closer, { status: 'released', sessionId });
  await repo.completeJob(closer, { ok: true, cleanup: { status: 'released' } }, { taskStatus: 'unknown' });
  assert.equal((await repo.getJob(operator, task.id, resumed.id))?.status, 'failed');
  assert.equal((await repo.capacity()).used, 0);
  assert.equal((await controls.getVerification(operator, task.id))?.decision?.outcome, 'applied');
});
