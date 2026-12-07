import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { migrate } from '../../storage/index.ts';
import { KnowledgeRepository, MAX_GROUPS, MAX_ITEMS } from '../knowledge/index.ts';
import { LibraryBackupStore } from './library.ts';
import { createLibraryBackup } from './library-manifest.ts';
import { OperationsStore } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const source: Principal = { orgId: 'archive-source', actorId: 'owner', role: 'admin' };
const target: Principal = { orgId: 'archive-target', actorId: 'operator', role: 'admin' };

async function fixture(t: TestContext) {
  const schema = 'library_restore_' + randomUUID().replaceAll('-', '');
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
  const library = new LibraryBackupStore(pool);
  const knowledge = new KnowledgeRepository(pool);
  return { pool, library, knowledge };
}

const opts = (preview: Awaited<ReturnType<LibraryBackupStore['preview']>>, requestId = randomUUID()) => ({
  confirm: true as const, previewId: preview.previewId, expectedDigest: preview.digest, sections: preview.sections, requestId,
});

test('workspace archive exports exact materials by scope, binds confirmation to actor and section, and restores in one transaction', { skip }, async t => {
  const { pool, library, knowledge } = await fixture(t);
  const project = await knowledge.createProject(source, { name: '研发项目', description: '项目资料' });
  const text = ' 前言\r\n\r\n  [链接](https://example.test/path?keep=1#head)\r\nBearer fixture-body-only  ';
  const doc = await knowledge.createDocument(source, project.id, { title: '说明', content: text });
  const other = await knowledge.createProject(source, { name: '空项目也保留' });
  const group = await knowledge.createMemoryGroup(source, { name: '办事经验' });
  const memory = await knowledge.createMemory(source, group.id, { title: '记忆', content: '只属于这个工作区。' });
  const external = { ...source, role: 'external' as const };
  await assert.rejects(library.export(external), { code: 'permission_denied' });
  await assert.rejects(library.export(target, { section: 'projects', groupId: project.id }), { code: 'knowledge_not_found' });
  const isolated = await library.export(source, { section: 'projects', groupId: project.id });
  assert.deepEqual(isolated.sections.projects.map(row => row.id), [project.id]);
  assert.equal(isolated.sections.memoryGroups.length, 0);
  assert.equal(isolated.sections.projects[0].items[0].content, text);
  const backup = await library.export(source);
  assert.equal(backup.sections.projects.length, 2);
  assert.equal(backup.sections.memoryGroups[0].items[0].id, memory.id);
  assert.doesNotMatch(JSON.stringify(await new OperationsStore(pool).exportBackup(source)), /fixture-body-only|只属于这个工作区/);
  const preview = await library.preview(target, backup, ['memoryGroups', 'projects']);
  assert.equal(preview.eligible, true);
  assert.deepEqual(preview.counts, { projects: 2, documents: 1, memoryGroups: 1, memoryItems: 1 });
  assert.equal((await knowledge.listProjects(target)).length, 0);
  const original = opts(preview);
  await assert.rejects(library.apply({ ...target, actorId: 'sibling' }, backup, original), { code: 'backup_preflight_required' });
  await assert.rejects(library.apply({ ...target, orgId: 'other' }, backup, original), { code: 'backup_preflight_required' });
  await assert.rejects(library.apply(target, backup, { ...original, sections: ['projects'] }), { code: 'backup_preflight_required' });
  const [first, retry] = await Promise.all([library.apply(target, backup, original), library.apply(target, backup, original)]);
  assert.equal(first.alreadyApplied || retry.alreadyApplied, true);
  assert.equal(first.alreadyApplied && retry.alreadyApplied, false);
  assert.deepEqual(first.counts, retry.counts);
  assert.equal(first.createdAt, retry.createdAt);
  const restoredProjects = await knowledge.listProjects(target);
  assert.equal(restoredProjects.length, 2);
  assert.ok(!restoredProjects.some(row => row.id === other.id || row.id === project.id));
  const restored = await knowledge.listDocuments(target, restoredProjects.find(row => row.name === project.name)!.id);
  assert.equal(restored[0].content, doc.content);
  assert.equal(restored[0].createdAt, doc.createdAt);
  assert.notEqual(restored[0].id, doc.id);
  const memories = await knowledge.listMemoryGroups(target);
  assert.equal((await knowledge.listMemories(target, memories[0].id))[0].content, memory.content);
  const repeat = await library.preview(target, backup, ['projects']);
  assert.equal(repeat.alreadyApplied, true);
  assert.equal(repeat.counts.documents, 0);
  await assert.rejects(library.apply(target, backup, { ...opts(repeat), requestId: original.requestId }), { code: 'idempotency_conflict' });
  const audit = await pool.query("SELECT detail FROM cloud_operations_audit WHERE detail->>'format'='jaryn-web-library-backup'");
  assert.doesNotMatch(JSON.stringify(audit.rows), /fixture-body-only|研发项目/);
});

test('fresh previews restore missing items or groups while keeping current edits and detecting target changes', { skip }, async t => {
  const { library, knowledge, pool } = await fixture(t);
  const project = await knowledge.createProject(source, { name: 'Original' });
  for (const title of ['first', 'second', 'third']) await knowledge.createDocument(source, project.id, { title, content: 'original ' + title });
  const backup = await library.export(source);
  const initial = opts(await library.preview(target, backup, ['projects']));
  await library.apply(target, backup, initial);
  const [copy] = await knowledge.listProjects(target);
  const docs = await knowledge.listDocuments(target, copy.id);
  await knowledge.updateProject(target, copy.id, { name: 'Current edits' });
  await knowledge.updateDocument(target, copy.id, docs.find(doc => doc.title === 'third')!.id, { content: 'saved later' });
  await knowledge.deleteDocument(target, copy.id, docs.find(doc => doc.title === 'first')!.id);
  assert.equal((await library.apply(target, backup, initial)).alreadyApplied, true);
  assert.equal((await knowledge.listDocuments(target, copy.id)).length, 2);
  const stale = opts(await library.preview(target, backup, ['projects']));
  await knowledge.deleteDocument(target, copy.id, docs.find(doc => doc.title === 'second')!.id);
  await assert.rejects(library.apply(target, backup, stale), { code: 'library_restore_target_changed' });
  const fresh = await library.preview(target, backup, ['projects']);
  assert.equal(fresh.counts.projects, 0);
  assert.equal(fresh.counts.documents, 2);
  await library.apply(target, backup, opts(fresh));
  const now = await knowledge.listDocuments(target, copy.id);
  assert.equal(now.find(doc => doc.title === 'first')?.content, 'original first');
  assert.equal(now.find(doc => doc.title === 'third')?.content, 'saved later');
  assert.equal((await knowledge.listProjects(target))[0].name, 'Current edits');
  await knowledge.deleteProject(target, copy.id);
  await assert.rejects(library.apply(target, backup, { ...initial, requestId: randomUUID() }), { code: 'library_restore_target_changed' });
  const missing = await library.preview(target, backup, ['projects']);
  assert.equal(missing.counts.projects, 1);
  await pool.query(`UPDATE cloud_operations_audit SET created_at=clock_timestamp()-interval '31 minutes' WHERE detail->>'previewId'=$1`, [missing.previewId]);
  await assert.rejects(library.apply(target, backup, opts(missing)), { code: 'backup_preflight_required' });
  await library.apply(target, backup, opts(await library.preview(target, backup, ['projects'])));
  const [recovered] = await knowledge.listProjects(target);
  assert.notEqual(recovered.id, copy.id);
  assert.equal((await knowledge.listDocuments(target, recovered.id)).length, 3);
});

test('a valid source timestamp ahead of the target clock survives local edits and another export', { skip }, async t => {
  const { library, knowledge } = await fixture(t);
  const date = new Date(Date.now() + 48 * 3_600_000).toISOString();
  const backup = createLibraryBackup({ projects: [{ id: randomUUID(), name: 'Future source', description: '',
    createdAt: date, updatedAt: date, items: [{ id: randomUUID(), title: 'Before', content: 'Draft', createdAt: date, updatedAt: date }] }],
    memoryGroups: [] }, date);
  await library.apply(target, backup, opts(await library.preview(target, backup, ['projects'])));
  const [project] = await knowledge.listProjects(target);
  const [item] = await knowledge.listDocuments(target, project.id);
  await knowledge.updateProject(target, project.id, { name: 'Local title' });
  await knowledge.updateDocument(target, project.id, item.id, { content: 'Local edit' });
  const next = await library.export(target);
  assert.equal(next.sections.projects[0].updatedAt, date);
  assert.equal(next.sections.projects[0].items[0].content, 'Local edit');
  assert.equal(next.sections.projects[0].items[0].updatedAt, date);
});

test('workspace and document capacity are checked again during confirmed restore', { skip }, async t => {
  const { library, knowledge, pool } = await fixture(t);
  const project = await knowledge.createProject(source, { name: 'Fixture' });
  await knowledge.createDocument(source, project.id, { title: 'File', content: 'Saved' });
  const backup = await library.export(source);
  const ready = await library.preview(target, backup, ['projects']);
  const crowd = Array.from({ length: MAX_GROUPS }, () => randomUUID());
  await pool.query(`INSERT INTO cloud_knowledge_groups(id,org_id,actor_id,kind,name) SELECT unnest($1::uuid[]),$2,$3,'project','Current group'`,
    [crowd, target.orgId, target.actorId]);
  await assert.rejects(library.apply(target, backup, opts(ready)), { code: 'library_restore_group_limit' });
  assert.equal((await knowledge.listProjects(target)).length, MAX_GROUPS);
  await knowledge.deleteProject(target, crowd[0]);
  await library.apply(target, backup, opts(await library.preview(target, backup, ['projects'])));
  const group = (await knowledge.listProjects(target)).find(item => item.name === project.name)!;
  const [doc] = await knowledge.listDocuments(target, group.id);
  await knowledge.deleteDocument(target, group.id, doc.id);
  const pending = await library.preview(target, backup, ['projects']);
  await pool.query(`INSERT INTO cloud_knowledge_items(id,group_id,org_id,kind,title,content)
    SELECT unnest($1::uuid[]),$2,$3,'project','Current item','Body'`, [Array.from({ length: MAX_ITEMS }, () => randomUUID()), group.id, target.orgId]);
  await assert.rejects(library.apply(target, backup, opts(pending)), { code: 'library_restore_item_limit' });
  assert.equal((await knowledge.listDocuments(target, group.id)).length, MAX_ITEMS);
});
