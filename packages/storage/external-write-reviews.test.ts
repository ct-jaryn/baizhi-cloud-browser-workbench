import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import pg from 'pg';
import { BROWSER_START_JOB } from '../contracts/index.ts';
import type { ClaimedJob, Principal } from '../contracts/index.ts';
import { migrate, Repository } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'write-review-fixture', actorId: 'owner', role: 'external' };
const admin: Principal = { ...owner, actorId: 'admin', role: 'admin' };
const foreign: Principal = { ...owner, orgId: 'other-workspace' };

async function fixture(t: TestContext) {
  const schema = `external_write_review_${randomUUID().replaceAll('-', '')}`;
  const control = new pg.Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    try {
      await pool.end();
      await control.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const { task } = await repo.createTask(owner, { title: 'Write review fixture', goal: 'Update the original page',
    idempotencyKey: 'write-review-fixture', mode: 'external' });
  return { pool, repo, task, tool: (requestId: string, name = 'click') => repo.enqueueExternal(owner, task.id,
    { kind: 'tool', requestId, payload: { name, args: { tabId: 1 } } }) };
}

async function claim(repo: Repository, expected: string, workerId = 'review-worker'): Promise<ClaimedJob> {
  const job = await repo.claimJob(workerId, 35, 4);
  assert.ok(job);
  assert.equal(job.id, expected);
  return job;
}

test('an uncertain write gates queued and new writes until the owner records a later successful read', { skip }, async t => {
  const { repo, task, tool } = await fixture(t);
  const tooEarly = await tool('old-read', 'read_page');
  await repo.completeJob(await claim(repo, tooEarly.id), { ok: true });
  const original = await tool('original');
  const blocked = await tool('blocked', 'type_text');
  const rejectedRead = await tool('failed-read', 'query_elements');
  const wrongTool = await tool('observe-tabs', 'tabs_list');
  const evidence = await tool('evidence', 'read_page');
  const writer = await claim(repo, original.id);
  const originalResult = { ok: false, code: 'click_uncertain', text: 'private result marker' };
  await repo.completeJob(writer, originalResult, { failed: true });

  const verification = { jobId: original.id, name: 'click' };
  assert.deepEqual((await repo.getExternalTask(owner, task.id))?.externalWriteReview, verification);
  assert.deepEqual((await repo.getTask(admin, task.id))?.externalWriteReview, verification);
  assert.equal(await repo.getExternalTask(foreign, task.id), null);
  const sameWrite = await tool('original');
  assert.equal(sameWrite.id, original.id);
  assert.deepEqual(sameWrite.result, originalResult);
  const sameBlocked = await tool('blocked', 'type_text');
  assert.equal(sameBlocked.id, blocked.id);
  assert.equal(sameBlocked.status, 'failed');
  assert.deepEqual(sameBlocked.result, { ok: false, code: 'task_verification_required',
    text: '原网页写操作结果待核对，请先进行只读检查。', blockingJobId: original.id });
  await assert.rejects(tool('new-write'), { code: 'task_verification_required', status: 409, blockingJobId: original.id });
  const explicitStart = await tool('explicit-start', BROWSER_START_JOB);

  await repo.completeJob(await claim(repo, rejectedRead.id), { ok: false }, { failed: true });
  await repo.completeJob(await claim(repo, wrongTool.id), { ok: true });
  const read = await claim(repo, evidence.id);
  await repo.assertExternalWriteAllowed(read);
  await repo.completeJob(read, { ok: true });
  await repo.assertExternalWriteAllowed(await claim(repo, explicitStart.id));
  const input = { jobId: original.id, readJobId: evidence.id, outcome: 'applied' } as const;
  for (const readJobId of [tooEarly.id, rejectedRead.id, wrongTool.id, randomUUID()]) {
    await assert.rejects(repo.verifyExternalWrite(owner, task.id, { ...input, readJobId }), { code: 'external_write_review_evidence_invalid' });
  }
  await assert.rejects(repo.verifyExternalWrite(admin, task.id, input), { code: 'task_not_found' });
  await assert.rejects(repo.verifyExternalWrite(foreign, task.id, input), { code: 'task_not_found' });
  const first = await repo.verifyExternalWrite({ ...owner, role: 'admin' }, task.id, input);
  assert.deepEqual(first, { ...input, verifiedAt: first.verifiedAt, replayed: false });
  const repeat = await repo.verifyExternalWrite(owner, task.id, { ...input, readJobId: evidence.id.toUpperCase() });
  assert.deepEqual(repeat, { ...first, replayed: true });
  await assert.rejects(repo.verifyExternalWrite(owner, task.id, { ...input, outcome: 'not_applied' }), { code: 'idempotency_conflict' });
  assert.equal((await repo.getExternalTask(owner, task.id))?.externalWriteReview, undefined);
  assert.equal((await tool('new-write')).status, 'queued');
  assert.equal((await tool('blocked', 'type_text')).status, 'failed');

  const { events } = await repo.listExternalEvents(owner, task.id);
  assert.deepEqual(events.filter(event => event.type.startsWith('external.write.')).map(event => event.data), [verification, input]);
  assert.doesNotMatch(JSON.stringify(events), /private result marker/);
});

test('historical uncertain results fence old queued writes and preserve an unknown business outcome after release', { skip }, async t => {
  const { pool, repo, task, tool } = await fixture(t);
  const original = await tool('old-original', 'click');
  const staleNext = await tool('old-queued-write', 'fill_editor');
  const evidence = await tool('read-original', 'query_elements');
  const writer = await claim(repo, original.id);
  await repo.reserveBrowser(writer, 100, 180);
  await repo.updateBrowser(writer, { status: 'ready', sessionId: 'fixture-original-browser' });
  // Simulate a release from the pre-review version with two already enqueued jobs.
  await pool.query("UPDATE cloud_jobs SET status='failed',result=$2::jsonb WHERE id=$1", [writer.id,
    JSON.stringify({ ok: false, effect: { uncertain: true } })]);
  const next = await claim(repo, staleNext.id);
  await assert.rejects(repo.assertExternalWriteAllowed(writer), { code: 'lease_lost' });
  await assert.rejects(repo.assertExternalWriteAllowed(next), { code: 'task_verification_required', blockingJobId: writer.id });
  await repo.completeJob(next, { ok: false, code: 'task_verification_required', blockingJobId: writer.id }, { failed: true });
  const reader = await claim(repo, evidence.id);
  await repo.completeJob(reader, { ok: true });
  const close = await repo.enqueueExternal(owner, task.id,
    { kind: 'close', requestId: 'end-original', payload: { status: 'done', summary: 'claimed success' } });
  const review = { jobId: original.id, readJobId: evidence.id, outcome: 'not_applied' } as const;
  await assert.rejects(repo.verifyExternalWrite(owner, task.id, review), { code: 'task_closing' });
  const closer = await claim(repo, close.id);
  assert.equal((await repo.getBrowser(task.id))?.sessionId, 'fixture-original-browser');
  await repo.updateBrowser(closer, { status: 'released' });
  const release = { ok: true, cleanup: { status: 'released' } };
  await repo.completeJob(closer, release, { taskStatus: 'done', summary: 'claimed success' });
  const finished = await repo.getExternalTask(owner, task.id);
  assert.equal(finished?.status, 'unknown');
  assert.equal(finished?.browser?.status, 'released');
  assert.match(finished?.summary ?? '', /待核对/);
  assert.deepEqual(finished?.externalWriteReview, { jobId: writer.id, name: 'click' });
  assert.deepEqual((await repo.getExternalJob(owner, task.id, close.id))?.result, release);
  assert.equal((await repo.capacity()).used, 0);
  await assert.rejects(repo.verifyExternalWrite(owner, task.id, review), { code: 'task_closed' });
  const resumed = await repo.resumeExternalTask(owner, task.id, { expectedAttempt: 1, requestId: 'reviewed-resume', reviewedPreviousOutcome: true });
  assert.equal(resumed.task.attempt, 2);
  await assert.rejects(repo.verifyExternalWrite(owner, task.id, review), { code: 'task_attempt_changed' });
  await assert.rejects(repo.verifyExternalWrite(owner, task.id, { ...review, expectedAttempt: 2 }), { code: 'external_write_review_evidence_invalid' });
  assert.equal((await repo.getExternalTask(owner, task.id))?.externalWriteReview, undefined);
});
