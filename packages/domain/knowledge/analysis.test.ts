import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { migrate, Repository } from '../../storage/index.ts';
import { KnowledgeRepository } from './index.ts';
import { KnowledgeAnalysisStore } from './analysis.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { orgId: 'analysis-fixture', actorId: 'original-admin', role: 'admin' };
const validate = async () => {};

async function fixture(t: TestContext) {
  const schema = 'knowledge_analysis_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 4000 });
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, max: 1, connectionTimeoutMillis: 4000 });
  await control.query('CREATE SCHEMA ' + schema);
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const knowledge = new KnowledgeRepository(pool);
  const analysis = new KnowledgeAnalysisStore(pool);
  const project = await knowledge.createProject(admin, { name: '整理夹具' });
  return { pool, repo, knowledge, analysis, project };
}

test('AI 整理的模型版本与正文绑定，预览按身份隔离，保存仍由文档接口执行', { skip }, async t => {
  const { pool, repo, knowledge, analysis, project } = await fixture(t);
  const input = { requestId: randomUUID(), text: '原文只有一个重要数字 37。', modelId: randomUUID(), modelRevision: 3 };
  const unavailable = async () => { throw new Error('changed model configuration'); };
  await assert.rejects(analysis.create(admin, project.id, input, unavailable), /changed model configuration/);
  assert.equal((await pool.query('SELECT 1 FROM cloud_tasks')).rowCount, 0);
  let validated = 0;
  const modelCheck = async (db: Pick<Pool, 'query'>) => { validated++; await db.query('SELECT 1'); };
  const [attempt, replay] = await Promise.all([
    analysis.create(admin, project.id, input, modelCheck), analysis.create(admin, project.id, input, modelCheck),
  ]);
  assert.equal(attempt.status, 'queued');
  assert.equal(replay.id, attempt.id);
  assert.equal(validated, 1);
  assert.equal((await analysis.create(admin, project.id, input, unavailable)).id, attempt.id);
  await assert.rejects(analysis.create(admin, project.id, { ...input, modelRevision: 4 }, validate), { code: 'idempotency_conflict' });
  await assert.rejects(analysis.create(admin, project.id, { ...input, text: '改过的正文' }, validate), { code: 'idempotency_conflict' });
  await assert.rejects(analysis.get({ ...admin, actorId: 'other' }, project.id, attempt.id), { code: 'knowledge_analysis_not_found' });
  await assert.rejects(analysis.get({ ...admin, orgId: 'other' }, project.id, attempt.id), { code: 'knowledge_analysis_not_found' });
  await assert.rejects(analysis.get({ ...admin, role: 'external' }, project.id, attempt.id), { code: 'permission_denied' });
  await assert.rejects(repo.enqueue(admin, attempt.id, { kind: 'tool', requestId: 'outside', payload: {} }), { code: 'permission_denied' });
  await assert.rejects(repo.enqueue(admin, attempt.id, { kind: 'close', requestId: 'outside', payload: { status: 'done' } }),
    { code: 'knowledge_analysis_control_reserved' });
  assert.deepEqual((await repo.listExternalTasks(admin, { limit: 5 })).tasks, []);
  // Rerunning migration with live analysis records preserves the queue and purpose constraints.
  await migrate(pool);
  const job = await repo.claimJob('analysis-worker', 35, 1);
  assert.ok(job);
  assert.equal(job.kind, 'knowledge_analysis');
  assert.deepEqual(job.payload, {});
  await assert.rejects(repo.reserveBrowser(job, 1, 120), { code: 'knowledge_analysis_control_reserved' });
  assert.deepEqual(await analysis.readForWorker(job), { started: false, organized: false, modelId: input.modelId, modelRevision: 3 });
  assert.equal(await analysis.beginAnalysis(job), input.text);
  assert.equal((await pool.query('SELECT source_text FROM cloud_knowledge_analyses')).rows[0].source_text, null);
  await assert.rejects(analysis.beginAnalysis(job), { code: 'knowledge_analysis_unconfirmed' });
  const organized = '## 摘要\n正文记载 37。\n## 关键要点\n- 37\n## 详细内容\n保留原始数字。';
  await analysis.recordAnalysis(job, organized);
  await repo.completeJob(job, { ok: true }, { taskStatus: 'done' });
  assert.equal((await analysis.get(admin, project.id, attempt.id)).text, organized);
  assert.equal((await knowledge.listDocuments(admin, project.id)).length, 0);
  assert.equal(await repo.claimJob('analysis-worker', 35, 1), null);
  assert.equal((await repo.capacity()).used, 0);
  assert.doesNotMatch(JSON.stringify(await repo.listEvents(admin, attempt.id)), /原文只有|保留原始数字/);
  const doc = await knowledge.createDocument(admin, project.id, { title: '已审核', content: organized });
  const newer = await knowledge.updateDocument(admin, project.id, doc.id, { title: '已改名' }, doc.revision);
  assert.equal(newer.revision, doc.revision + 1);
  await assert.rejects(knowledge.updateDocument(admin, project.id, doc.id, { content: '旧草稿' }, doc.revision),
    { code: 'knowledge_document_changed' });
  await pool.query('UPDATE cloud_knowledge_analyses SET expires_at=clock_timestamp() WHERE task_id=$1', [attempt.id]);
  const lapsed = await analysis.get(admin, project.id, attempt.id);
  assert.equal(lapsed.status, 'expired');
  assert.equal(lapsed.text, undefined);
  await analysis.pruneExpired();
  await assert.rejects(analysis.create(admin, project.id, input, validate), { code: 'knowledge_analysis_expired' });
  assert.equal((await knowledge.getDocument(admin, project.id, doc.id)).content, organized);
});

test('过期清理会删除尚未派发的原文，并保留原请求编号的保护', { skip }, async t => {
  const { pool, repo, analysis, project } = await fixture(t);
  const input = { requestId: randomUUID(), text: '超过保留期的原文' };
  const attempt = await analysis.create(admin, project.id, input, validate);
  await pool.query('UPDATE cloud_knowledge_analyses SET expires_at=clock_timestamp() WHERE task_id=$1', [attempt.id]);
  await analysis.pruneExpired();
  assert.equal((await pool.query('SELECT source_text FROM cloud_knowledge_analyses WHERE task_id=$1', [attempt.id])).rowCount, 0);
  await assert.rejects(analysis.create(admin, project.id, input, validate), { code: 'knowledge_analysis_expired' });
  const job = await repo.claimJob('late-worker', 35, 1);
  assert.ok(job);
  await assert.rejects(analysis.readForWorker(job), { code: 'knowledge_analysis_not_found' });
});

test('接管过期租约时只能读取原模型发出标记，项目删除时任务可结束', { skip }, async t => {
  const { pool, repo, knowledge, analysis, project } = await fixture(t);
  const attempt = await analysis.create(admin, project.id, { requestId: randomUUID(), text: '待整理的资料' }, validate);
  const original = await repo.claimJob('original-worker', 35, 1);
  assert.ok(original);
  await analysis.beginAnalysis(original);
  await pool.query('UPDATE cloud_tasks SET lease_until=clock_timestamp() WHERE id=$1', [attempt.id]);
  const recovered = await repo.claimJob('replacement-worker', 35, 1);
  assert.ok(recovered?.recovered);
  assert.equal((await analysis.readForWorker(recovered)).started, true);
  await assert.rejects(analysis.beginAnalysis(recovered), { code: 'knowledge_analysis_unconfirmed' });
  await assert.rejects(analysis.recordAnalysis(original, '迟到的响应'), { code: 'lease_lost' });
  await knowledge.deleteProject(admin, project.id);
  await assert.rejects(analysis.readForWorker(recovered), { code: 'knowledge_analysis_not_found' });
  await repo.completeJob(recovered, { ok: false, code: 'knowledge_analysis_not_found' }, { failed: true, taskStatus: 'failed' });
  assert.equal((await repo.getTask(admin, attempt.id))?.status, 'failed');
});
