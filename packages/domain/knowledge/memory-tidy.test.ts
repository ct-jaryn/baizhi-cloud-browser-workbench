import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { migrate, Repository } from '../../storage/index.ts';
import { OperationsStore } from '../operations/index.ts';
import { KnowledgeRepository } from './index.ts';
import { MemoryTidyStore } from './memory-tidy.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const admin: Principal = { orgId: 'memory-tidy-fixture', actorId: 'creator', role: 'admin' };
const reviewer = { ...admin, actorId: 'reviewer' };
const validate = async () => {};

async function fixture(t: TestContext) {
  const schema = 'memory_tidy_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 4000 });
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, max: 4, connectionTimeoutMillis: 4000 });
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
  const tidy = new MemoryTidyStore(pool);
  const operations = new OperationsStore(pool);
  const group = await knowledge.createMemoryGroup(admin, { name: '经验整理测试' });
  return { pool, repo, knowledge, tidy, operations, group };
}

test('整理产生组织内可见预览，应用和撤销只写批准的记忆，并保留无关编辑与实际确认者', { skip }, async t => {
  const { pool, repo, knowledge, tidy, group, operations } = await fixture(t);
  const anchor = await knowledge.createMemory(admin, group.id, { title: '保留条目', content: '保留输入的原始版本。' });
  const absorbed = await knowledge.createMemory(admin, group.id, { title: '重复条目', content: '同时保留原始版本。' });
  const sourceOnly = await knowledge.createMemory(admin, group.id, { title: '追加来源', content: '检查输入上限。' });
  const unrelated = await knowledge.createMemory(admin, group.id, { title: '无关条目', content: '不在范围内。' });
  const modelId = randomUUID();
  const input = { requestId: randomUUID(), itemIds: [absorbed.id, anchor.id, sourceOnly.id], modelId, modelRevision: 2 };
  let validations = 0;
  const modelCheck = async () => { validations++; };
  const [attempt, replay] = await Promise.all([tidy.create(admin, group.id, input, modelCheck), tidy.create(admin, group.id, input, modelCheck)]);
  assert.equal(attempt.id, replay.id);
  assert.equal(validations, 1);
  assert.equal(attempt.scopeSize, 3);
  await assert.rejects(tidy.create(admin, group.id, { ...input, itemIds: [anchor.id] }, validate), { code: 'idempotency_conflict' });
  await assert.rejects(tidy.get({ ...admin, orgId: 'other' }, group.id, attempt.id), { code: 'memory_tidy_not_found' });
  await assert.rejects(tidy.get({ ...admin, role: 'external' }, group.id, attempt.id), { code: 'permission_denied' });
  const otherGroup = await knowledge.createMemoryGroup(admin, { name: '其他分组' });
  await assert.rejects(tidy.create(admin, otherGroup.id, { requestId: randomUUID(), itemIds: [anchor.id] }, validate), { code: 'memory_tidy_source_invalid' });
  await assert.rejects(tidy.decide(reviewer, group.id, attempt.id, 'apply'), { code: 'memory_tidy_state_changed' });
  await migrate(pool);
  const job = await repo.claimJob('tidy-worker', 35, 1);
  assert.ok(job);
  assert.equal(job.kind, 'memory_tidy');
  assert.deepEqual(job.payload, {});
  await assert.rejects(repo.reserveBrowser(job, 1, 120), { code: 'memory_tidy_control_reserved' });
  const items = await tidy.begin(job);
  const ref = (id: string) => items.findIndex(item => item.id === id) + 1;
  await tidy.record(job, { keep: [{ ref: ref(anchor.id), merge: [ref(absorbed.id)] }, { ref: ref(sourceOnly.id) }], remove: [],
    add: [{ title: '操作要求', content: '检查输入上限并保留原始版本。', sourceRefs: [ref(anchor.id), ref(sourceOnly.id)] }] });
  await repo.completeJob(job, { ok: true }, { taskStatus: 'done' });
  const preview = await tidy.get(reviewer, group.id, attempt.id);
  assert.equal(preview.status, 'preview');
  assert.equal(preview.changeCount, 2);
  assert.ok(preview.references?.some(reference => reference.id === anchor.id && reference.content === anchor.content));
  assert.equal((await tidy.list(reviewer, group.id))[0].changes, undefined);
  assert.equal((await tidy.list(reviewer, group.id))[0].references, undefined);
  assert.equal((await knowledge.getMemory(admin, group.id, absorbed.id)).content, absorbed.content);
  await knowledge.updateMemory(admin, group.id, unrelated.id, { content: '独立更新不应被撤销。' }, unrelated.revision);
  const [confirmed, repeated] = await Promise.all([tidy.decide(reviewer, group.id, attempt.id, 'apply'), tidy.decide(reviewer, group.id, attempt.id, 'apply')]);
  assert.equal(confirmed.status, 'applied');
  assert.equal(confirmed.appliedAt, repeated.appliedAt);
  await assert.rejects(knowledge.getMemory(admin, group.id, absorbed.id), { code: 'knowledge_not_found' });
  const addition = confirmed.changes!.find(change => change.kind === 'add')!;
  assert.equal((await knowledge.getMemory(admin, group.id, addition.id)).content, addition.after?.content);
  await knowledge.updateMemory(admin, group.id, anchor.id, { content: '确认后对保留条目的独立更新。' }, anchor.revision);
  await knowledge.updateMemory(admin, group.id, sourceOnly.id, { content: '确认后对来源的独立更新。' }, sourceOnly.revision);
  await pool.query(`UPDATE cloud_memory_tidy_plans SET expires_at=clock_timestamp() WHERE task_id=$1`, [attempt.id]);
  await tidy.maintain();
  const undone = await tidy.decide(admin, group.id, attempt.id, 'undo');
  assert.equal(undone.status, 'undone');
  assert.equal((await tidy.decide(admin, group.id, attempt.id, 'undo')).undoneAt, undone.undoneAt);
  const restored = await knowledge.getMemory(admin, group.id, absorbed.id);
  assert.equal(restored.content, absorbed.content);
  assert.equal(restored.createdAt, absorbed.createdAt);
  assert.equal(restored.revision, absorbed.revision + 1);
  await assert.rejects(knowledge.deleteMemory(admin, group.id, restored.id, absorbed.revision), { code: 'knowledge_memory_changed' });
  await assert.rejects(knowledge.getMemory(admin, group.id, addition.id), { code: 'knowledge_not_found' });
  assert.match((await knowledge.getMemory(admin, group.id, unrelated.id)).content, /独立更新/);
  assert.match((await knowledge.getMemory(admin, group.id, anchor.id)).content, /确认后/);
  assert.match((await knowledge.getMemory(admin, group.id, sourceOnly.id)).content, /确认后/);
  assert.equal((await repo.capacity()).used, 0);
  assert.doesNotMatch(JSON.stringify(await repo.listEvents(admin, attempt.id)), /操作要求|检查输入上限/);
  const audit = (await operations.listAudit(admin, { source: 'task' })).items;
  assert.equal(audit.find(entry => entry.action === 'task.memory_tidy.applied')?.actorId, reviewer.actorId);
  assert.equal(audit.find(entry => entry.action === 'task.memory_tidy.undone')?.actorId, admin.actorId);
});

test('确认拒绝已过时的变更或来源，撤销遇到后来编辑时整体回滚', { skip }, async t => {
  const { repo, knowledge, tidy, group } = await fixture(t);
  const first = await knowledge.createMemory(admin, group.id, { title: '第一条', content: '原文甲' });
  const second = await knowledge.createMemory(admin, group.id, { title: '第二条', content: '原文乙' });
  async function preview() {
    const attempt = await tidy.create(admin, group.id, { requestId: randomUUID() }, validate);
    const job = await repo.claimJob('tidy-worker', 35, 1);
    assert.ok(job);
    const source = await tidy.begin(job);
    const propose = source.map((item, index) => item.id === first.id ? { ref: index + 1, content: '整理甲' } : { ref: index + 1 });
    const ref = source.findIndex(item => item.id === second.id) + 1;
    await tidy.record(job, { keep: propose, remove: [], add: [{ title: '引用条目', content: '整理乙', sourceRefs: [ref] }] });
    await repo.completeJob(job, { ok: true }, { taskStatus: 'done' });
    return attempt.id;
  }
  const stale = await preview();
  await knowledge.updateMemory(admin, group.id, second.id, { content: '整理期间编辑乙' });
  await assert.rejects(tidy.decide(admin, group.id, stale, 'apply'), { code: 'memory_tidy_stale' });
  assert.equal((await knowledge.getMemory(admin, group.id, first.id)).content, first.content);
  const fresh = await preview();
  await tidy.decide(admin, group.id, fresh, 'apply');
  await knowledge.updateMemory(admin, group.id, first.id, { content: '整理之后编辑甲' });
  await assert.rejects(tidy.decide(admin, group.id, fresh, 'undo'), { code: 'memory_tidy_stale' });
  assert.equal((await knowledge.listMemories(admin, group.id)).length, 3);
  assert.equal((await tidy.get(admin, group.id, fresh)).status, 'applied');
});

test('模型派发标记跨租约保护原调用，过期清除正文但保留请求记录', { skip }, async t => {
  const { pool, repo, knowledge, tidy, group } = await fixture(t);
  const item = await knowledge.createMemory(admin, group.id, { title: '精炼', content: '不可重复派发。' });
  const input = { requestId: randomUUID(), itemIds: [item.id] };
  const attempt = await tidy.create(admin, group.id, input, validate);
  const job = await repo.claimJob('original', 35, 1);
  assert.ok(job);
  await tidy.begin(job);
  await pool.query('UPDATE cloud_tasks SET lease_until=clock_timestamp() WHERE id=$1', [attempt.id]);
  const recovered = await repo.claimJob('replacement', 35, 1);
  assert.ok(recovered?.recovered);
  assert.equal((await tidy.readForWorker(recovered)).started, true);
  await assert.rejects(tidy.begin(recovered), { code: 'memory_tidy_unconfirmed' });
  await assert.rejects(tidy.record(job, { keep: [{ ref: 1 }], remove: [], add: [] }), { code: 'lease_lost' });
  await repo.completeJob(recovered, { code: 'memory_tidy_unconfirmed' }, { failed: true, taskStatus: 'unknown' });
  const pending = await tidy.create(admin, group.id, { ...input, requestId: randomUUID() }, validate);
  await pool.query('UPDATE cloud_memory_tidy_plans SET expires_at=clock_timestamp() WHERE task_id=$1', [pending.id]);
  await tidy.maintain();
  assert.equal((await pool.query('SELECT 1 FROM cloud_memory_tidy_plans WHERE source IS NOT NULL')).rowCount, 0);
  assert.equal((await tidy.get(admin, group.id, attempt.id)).status, 'unknown');
  assert.equal((await tidy.get(admin, group.id, pending.id)).status, 'expired');
  await assert.rejects(tidy.decide(admin, group.id, pending.id, 'apply'), { code: 'memory_tidy_expired' });
});
