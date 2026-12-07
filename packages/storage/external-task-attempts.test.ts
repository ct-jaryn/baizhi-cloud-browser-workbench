import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { BROWSER_TARGET } from '../contracts/index.ts';
import type { JobSpec, Principal, Task, TaskInput, TerminalStatus } from '../contracts/index.ts';
import { migrate, Repository } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'attempt-fixture', actorId: 'original-owner', role: 'external' };
const sibling: Principal = { ...owner, actorId: 'sibling' };
const readJob: JobSpec = { kind: 'tool', requestId: 'original-read', payload: { name: 'tabs_list', args: {}, target: BROWSER_TARGET } };
const clickJob: JobSpec = { kind: 'tool', requestId: 'original-click', payload: { name: 'click', args: { tabId: 1, ref: 'e1' }, target: BROWSER_TARGET } };
const closeJob = (requestId: string, status: TerminalStatus): JobSpec => ({ kind: 'close', requestId, payload: { status } });

async function fixture(t: TestContext) {
  const schema = 'external_attempts_' + randomUUID().replaceAll('-', '');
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
  const start = async (name: string, input: Partial<TaskInput> = {}) => (await repo.createTask(owner, {
    title: name, goal: 'fixture', idempotencyKey: name, mode: 'external', ...input,
  })).task;
  const claim = async (id: string, worker = 'worker-first') => {
    const job = await repo.claimJob(worker, 40, 2);
    assert.ok(job);
    assert.equal(job.id, id);
    return job;
  };
  const finishWithoutBrowser = async (rootId: string, status: TerminalStatus, attempt?: number) => {
    const close = await repo.enqueueExternal(owner, rootId, closeJob(`close-${attempt ?? 1}`, status), attempt);
    await repo.completeJob(await claim(close.id), { ok: true, cleanup: { status: 'not_started' } }, { taskStatus: status });
  };
  return { pool, repo, start, claim, finishWithoutBrowser };
}

test('external attempts retain original release and job receipts while new work requires the current attempt', { skip }, async t => {
  const { pool, repo, start, claim, finishWithoutBrowser } = await fixture(t);
  const root = await start('external-root');
  assert.equal((await repo.getExternalTask(owner, root.id))?.attempt ?? 1, 1);
  const requests = [{ expectedAttempt: 1, requestId: 'resume-a' }, { expectedAttempt: 1, requestId: 'resume-b' }];
  const original = await repo.enqueueExternal(owner, root.id, readJob);
  const first = await claim(original.id);
  assert.equal(first.taskId, root.id);
  await assert.rejects(repo.resumeExternalTask(owner, root.id, requests[0]), { code: 'task_resume_pending' });
  assert.ok(await repo.reserveBrowser(first, 100, 60));
  const originalSession = 'fixture-original-session';
  await repo.updateBrowser(first, { status: 'ready', sessionId: originalSession });
  await repo.completeJob(first, { ok: true, data: [] });

  const finish = closeJob('original-close', 'failed');
  const close = await repo.enqueueExternal(owner, root.id, finish);
  const closing = await claim(close.id);
  await repo.updateBrowser(closing, { status: 'release_pending', stopRequested: true });
  await repo.deferJob(closing, 45, 'release_confirmation');
  const waiting = await repo.getExternalJob(owner, root.id, close.id);
  assert.equal(waiting?.browserWait?.reason, 'release_confirmation');
  assert.equal((await repo.capacity()).used, 1);
  await assert.rejects(repo.resumeExternalTask(owner, root.id, requests[0]), { code: 'task_resume_pending' });
  assert.deepEqual(await repo.getExternalJob(owner, root.id, close.id), waiting);

  await pool.query('UPDATE cloud_jobs SET available_at=clock_timestamp() WHERE id=$1', [close.id]);
  const cleanup = await claim(close.id, 'worker-release');
  await repo.updateBrowser(cleanup, { status: 'released', sessionId: originalSession });
  const receipt = { ok: true, cleanup: { status: 'released' } };
  await repo.completeJob(cleanup, receipt, { taskStatus: 'failed', summary: 'original outcome' });
  const oldBrowser = await repo.getBrowser(root.id);
  assert.equal(oldBrowser?.sessionId, originalSession);
  assert.equal(oldBrowser.status, 'released');
  assert.equal((await repo.capacity()).used, 0);
  await assert.rejects(repo.resumeExternalTask(sibling, root.id, requests[0]), { code: 'task_not_found' });

  const outcomes = await Promise.allSettled(requests.map(request => repo.resumeExternalTask(owner, root.id, request)));
  const accepted = outcomes.find(result => result.status === 'fulfilled');
  const rejected = outcomes.find(result => result.status === 'rejected');
  const acceptedRequest = requests[outcomes.findIndex(result => result.status === 'fulfilled')];
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(rejected?.reason.code, 'task_attempt_changed');
  assert.equal(accepted?.value.created, true);
  assert.equal(accepted.value.task.id, root.id);
  assert.equal(accepted.value.task.attempt, 2);
  assert.equal(accepted.value.task.status, 'queued');
  assert.equal(accepted.value.task.browser, undefined);
  assert.equal((await repo.capacity()).used, 0);

  assert.equal((await repo.enqueueExternal(owner, root.id, readJob)).id, original.id);
  assert.equal((await repo.enqueueExternal(owner, root.id, readJob, 2)).id, original.id);
  assert.equal((await repo.enqueueExternal(owner, root.id, finish, 1)).id, close.id);
  const originalClose = await repo.getExternalJob(owner, root.id, close.id);
  assert.equal(originalClose?.attempt, 1);
  assert.deepEqual(originalClose.result, receipt);
  assert.equal(await repo.getExternalJob(sibling, root.id, close.id), null);
  await assert.rejects(repo.enqueueExternal(owner, root.id, { ...readJob, payload: clickJob.payload }, 2), { code: 'idempotency_conflict' });
  const nextRead = { ...readJob, requestId: 'new-read' };
  await assert.rejects(repo.enqueueExternal(owner, root.id, nextRead), { code: 'task_attempt_changed' });
  await assert.rejects(repo.enqueueExternal(owner, root.id, closeJob('late-old-close', 'failed'), 1), { code: 'task_attempt_changed' });
  assert.equal(await repo.claimJob('worker-second', 40, 2), null);

  const next = await repo.enqueueExternal(owner, root.id, nextRead, 2);
  assert.notEqual(next.taskId, root.id);
  await assert.rejects(repo.enqueueExternal(owner, next.taskId, nextRead, 2), { code: 'task_not_found' });
  assert.equal(await repo.getExternalTask(owner, next.taskId), null);
  assert.equal(await repo.getBrowser(next.taskId), null);
  assert.equal((await repo.getExternalJob(owner, root.id, next.id))?.attempt, 2);
  await repo.completeJob(await claim(next.id), { ok: true, data: ['second-attempt'] });
  await finishWithoutBrowser(root.id, 'failed', 2);
  const third = await repo.resumeExternalTask(owner, root.id, { expectedAttempt: 2, requestId: 'resume-third' });
  assert.equal(third.task.attempt, 3);
  const replay = await repo.resumeExternalTask(owner, root.id, acceptedRequest);
  assert.equal(replay.created, false);
  assert.equal(replay.task.id, root.id);
  assert.equal(replay.task.attempt, 2);
  await assert.rejects(repo.resumeExternalTask(owner, root.id, { ...acceptedRequest, reviewedPreviousOutcome: true }),
    { code: 'idempotency_conflict' });
  assert.equal((await repo.getExternalTask(owner, root.id))?.attempt, 3);
  assert.deepEqual(await repo.getBrowser(root.id), oldBrowser);
  assert.equal(await repo.claimJob('worker-second', 40, 2), null);
});

test('uncertain external results require acknowledgement, even after the original close is confirmed', { skip }, async t => {
  const { repo, start, claim, finishWithoutBrowser } = await fixture(t);
  const request = { expectedAttempt: 1, requestId: 'reviewed-resume' };
  const unknown = await start('unknown-without-browser');
  await finishWithoutBrowser(unknown.id, 'unknown');
  await assert.rejects(repo.resumeExternalTask(owner, unknown.id, request), { code: 'task_verification_required' });
  assert.equal((await repo.resumeExternalTask(owner, unknown.id, { ...request, reviewedPreviousOutcome: true })).task.attempt, 2);

  const possiblyWritten = await start('possible-write');
  const click = await repo.enqueueExternal(owner, possiblyWritten.id, clickJob);
  const writing = await claim(click.id);
  assert.ok(await repo.reserveBrowser(writing, 100, 60));
  await repo.updateBrowser(writing, { status: 'ready', sessionId: 'fixture-write-session' });
  const unconfirmedWrite = { ok: false, code: 'device_command_unconfirmed' };
  await repo.completeJob(writing, unconfirmedWrite, { failed: true });
  const finish = await repo.enqueueExternal(owner, possiblyWritten.id, closeJob('cancel-write', 'cancelled'));
  const cleanup = await claim(finish.id);
  await repo.updateBrowser(cleanup, { status: 'released' });
  await repo.completeJob(cleanup, { ok: true, cleanup: { status: 'released' } }, { taskStatus: 'cancelled' });
  await assert.rejects(repo.resumeExternalTask(owner, possiblyWritten.id, request), { code: 'task_verification_required' });
  assert.equal((await repo.resumeExternalTask(owner, possiblyWritten.id, { ...request, reviewedPreviousOutcome: true })).task.attempt, 2);
  assert.equal((await repo.enqueueExternal(owner, possiblyWritten.id, clickJob, 1)).id, click.id);
  assert.deepEqual((await repo.getExternalJob(owner, possiblyWritten.id, click.id))?.result, unconfirmedWrite);
  assert.equal(await repo.claimJob('worker-second', 40, 2), null);
});

test('external resume rejects held browser capacity, completed runs, managed tasks and music batches', { skip }, async t => {
  const { pool, repo, start, claim, finishWithoutBrowser } = await fixture(t);
  const request = { expectedAttempt: 1, requestId: 'must-not-resume', reviewedPreviousOutcome: true };
  const held = await start('browser-held');
  const startJob = await repo.enqueueExternal(owner, held.id, readJob);
  const claimed = await claim(startJob.id);
  assert.ok(await repo.reserveBrowser(claimed, 100, 60));
  await repo.updateBrowser(claimed, { status: 'ready', sessionId: 'fixture-held-session' });
  await repo.completeJob(claimed, { ok: false });
  await pool.query("UPDATE cloud_tasks SET status='failed' WHERE id=$1", [held.id]);
  await assert.rejects(repo.resumeExternalTask(owner, held.id, request), { code: 'task_browser_release_pending' });
  assert.equal((await repo.capacity()).used, 1);

  const done = await start('already-done');
  await finishWithoutBrowser(done.id, 'done');
  const batch = await start('batch', { miaoxiangBatch: [{ lyricsSha256: 'a'.repeat(64), styleSha256: 'b'.repeat(64) }] });
  await finishWithoutBrowser(batch.id, 'cancelled');
  const managed = await start('managed');
  await pool.query("UPDATE cloud_tasks SET status='cancelled',purpose='publication_prepare' WHERE id=$1", [managed.id]);
  for (const task of [done, batch, managed]) {
    await assert.rejects(repo.resumeExternalTask(owner, task.id, request), { code: 'task_resume_unavailable' });
  }
});

test('admin task history and workbench lists keep resumed external rounds grouped by their root', { skip }, async t => {
  const { pool, repo, start, claim, finishWithoutBrowser } = await fixture(t);
  const admin: Principal = { ...owner, role: 'admin' };
  const root = await start('three-round-history');

  const firstAction = await repo.enqueueExternal(owner, root.id, readJob, 1);
  const firstClaim = await claim(firstAction.id, 'history-worker');
  assert.ok(await repo.reserveBrowser(firstClaim, 100, 60));
  const firstSession = 'fixture-attempt-one-released-session';
  await repo.updateBrowser(firstClaim, { status: 'ready', sessionId: firstSession });
  await repo.completeJob(firstClaim, { ok: true, data: [] });
  const firstClose = await repo.enqueueExternal(owner, root.id, closeJob('history-close-one', 'failed'), 1);
  const firstCloseClaim = await claim(firstClose.id, 'history-worker');
  await repo.updateBrowser(firstCloseClaim, { status: 'released', sessionId: firstSession });
  await repo.completeJob(firstCloseClaim, { ok: true, cleanup: { status: 'released' } }, { taskStatus: 'failed' });
  assert.equal((await repo.getBrowser(root.id))?.status, 'released');

  const second = await repo.resumeExternalTask(owner, root.id, { expectedAttempt: 1, requestId: 'history-resume-two' });
  assert.equal(second.task.attempt, 2);
  const secondPhysicalId = await repo.externalTaskRunId(owner, root.id, 2);
  assert.ok(secondPhysicalId);
  await finishWithoutBrowser(root.id, 'cancelled', 2);

  const third = await repo.resumeExternalTask(owner, root.id, { expectedAttempt: 2, requestId: 'history-resume-three' });
  assert.equal(third.task.attempt, 3);
  const thirdPhysicalId = await repo.externalTaskRunId(owner, root.id, 3);
  assert.ok(thirdPhysicalId);
  const thirdAction = await repo.enqueueExternal(owner, root.id,
    { ...readJob, requestId: 'history-read-three' }, 3);
  const thirdClaim = await claim(thirdAction.id, 'history-worker-three');
  assert.equal(thirdClaim.taskId, thirdPhysicalId);
  assert.ok(await repo.reserveBrowser(thirdClaim, 100, 60));
  await repo.updateBrowser(thirdClaim, { status: 'ready', sessionId: 'fixture-attempt-three-current-session' });
  await repo.completeJob(thirdClaim, { ok: true, data: [] });

  const historyByRoot = await repo.externalAttemptHistory(admin, root.id);
  assert.equal(historyByRoot.rootId, root.id);
  assert.equal(historyByRoot.currentTaskId, thirdPhysicalId);
  assert.deepEqual(historyByRoot.attempts.map(attempt => attempt.attempt), [3, 2, 1]);
  assert.deepEqual(historyByRoot.attempts.map(attempt => attempt.taskId), [thirdPhysicalId, secondPhysicalId, root.id]);
  assert.deepEqual(historyByRoot.attempts.map(attempt => attempt.status), ['running', 'cancelled', 'failed']);
  assert.equal(historyByRoot.attempts[0].browser?.status, 'ready');
  assert.equal(historyByRoot.attempts[1].browser, undefined);
  assert.equal(historyByRoot.attempts[2].browser?.status, 'released');

  const historyByOldPhysicalId = await repo.externalAttemptHistory(admin, root.id);
  const historyByCurrentPhysicalId = await repo.externalAttemptHistory(admin, thirdPhysicalId);
  assert.deepEqual(historyByOldPhysicalId, historyByRoot);
  assert.deepEqual(historyByCurrentPhysicalId, historyByRoot);
  await assert.rejects(repo.externalAttemptHistory(owner, root.id), { code: 'permission_denied' });
  await assert.rejects(repo.externalAttemptHistory({ ...admin, orgId: 'attempt-other-org' }, root.id), { code: 'task_not_found' });

  const agent = (await repo.createTask(admin, {
    title: 'No external attempt history', goal: 'fixture', idempotencyKey: 'attempt-history-agent', mode: 'agent',
  })).task;
  const nonExternal = await repo.externalAttemptHistory(admin, agent.id);
  assert.deepEqual(nonExternal.attempts, [], 'non-external tasks have no external attempt history');

  const newer = await start('history-pagination-newer');
  const older = await start('history-pagination-older');
  await pool.query(`UPDATE cloud_tasks SET created_at=CASE id
      WHEN $1 THEN timestamptz '2026-11-19 00:00:03.000000+00'
      WHEN $2 THEN timestamptz '2026-11-19 00:00:02.000000+00'
      WHEN $3 THEN timestamptz '2026-11-19 00:00:01.000000+00'
      WHEN $4 THEN timestamptz '2026-11-18 00:00:00.000000+00' END,
    updated_at=clock_timestamp() WHERE id=ANY($5::uuid[])`, [newer.id, root.id, older.id, agent.id,
    [newer.id, root.id, older.id, agent.id]]);
  await pool.query("UPDATE cloud_tasks SET status='done' WHERE id=ANY($1::uuid[])", [[newer.id, older.id, agent.id]]);

  const active = await repo.listTaskPage(admin, { status: 'active', limit: 20 });
  const familyActive = active.tasks.filter(task => task.externalRootId === root.id || task.id === root.id);
  assert.equal(familyActive.length, 1);
  assert.equal(familyActive[0].id, thirdPhysicalId);
  assert.equal(familyActive[0].attempt, 3);
  assert.equal(familyActive[0].externalRootId, root.id);
  assert.equal(familyActive[0].status, 'running');
  assert.equal(familyActive[0].browser?.status, 'ready');
  const finishedSearch = await repo.listTaskPage(admin, { query: root.id, status: 'finished', limit: 20 });
  assert.deepEqual(finishedSearch.tasks, [], 'status filtering uses the current round, not a finished older round');

  for (const physicalId of [root.id, secondPhysicalId, thirdPhysicalId]) {
    const match = await repo.listTaskPage(admin, { query: physicalId, status: 'all', limit: 20 });
    assert.equal(match.tasks.length, 1, 'searching any physical round locates the logical task card');
    assert.equal(match.tasks[0].id, thirdPhysicalId);
    assert.equal(match.tasks[0].externalRootId, root.id);
    assert.equal(match.tasks[0].attempt, 3);
  }

  const all = await repo.listTaskPage(admin, { status: 'all', limit: 20 });
  const logicalFamily = all.tasks.filter(task => task.externalRootId === root.id || task.id === root.id);
  assert.equal(logicalFamily.length, 1, 'listTaskPage emits one card for all physical rounds');
  assert.equal(logicalFamily[0].id, thirdPhysicalId);
  assert.equal(logicalFamily[0].attempt, 3);

  const firstPage = await repo.listTaskPage(admin, { status: 'all', limit: 1 });
  assert.equal(firstPage.tasks[0].id, newer.id);
  assert.ok(firstPage.nextCursor);
  await pool.query('UPDATE cloud_tasks SET updated_at=timestamptz \'2027-11-19 00:00:00+00\' WHERE id=$1', [thirdPhysicalId]);
  const secondPage = await repo.listTaskPage(admin, { status: 'all', limit: 1, before: firstPage.nextCursor });
  assert.equal(secondPage.tasks[0].id, thirdPhysicalId);
  assert.ok(secondPage.nextCursor);
  const thirdPage = await repo.listTaskPage(admin, { status: 'all', limit: 1, before: secondPage.nextCursor });
  assert.equal(thirdPage.tasks[0].id, older.id);
  assert.ok(thirdPage.nextCursor);
  const fourthPage = await repo.listTaskPage(admin, { status: 'all', limit: 1, before: thirdPage.nextCursor });
  assert.equal(fourthPage.tasks[0].id, agent.id);
  assert.equal(fourthPage.nextCursor, undefined);
  assert.deepEqual([firstPage.tasks[0].id, secondPage.tasks[0].id, thirdPage.tasks[0].id, fourthPage.tasks[0].id],
    [newer.id, thirdPhysicalId, older.id, agent.id]);

  const connectionHistory = await repo.listConnectionTasks(admin, owner.actorId, { status: 'all', limit: 20 });
  const connectionFamily = connectionHistory.tasks.filter(task => [root.id, secondPhysicalId, thirdPhysicalId].includes(task.id));
  assert.equal(connectionFamily.length, 1, 'the approved connection history groups attempts into one task');
  assert.equal(connectionFamily[0].id, thirdPhysicalId, 'connection history identifies the latest physical task');
});
