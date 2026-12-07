import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { KnowledgeRepository } from './index.ts';
import type { Principal } from '../../contracts/index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const admin: Principal = { orgId: 'org-a', actorId: 'admin', role: 'admin' };
const reader: Principal = { ...admin, actorId: 'reader', role: 'external' };
const other: Principal = { ...admin, orgId: 'org-b' };

test('organization scope, Markdown, literal search, portable data and bounded explicit task context', { skip: !connectionString }, async t => {
  const schema = 'jaryn_knowledge_' + randomUUID().replaceAll('-', '');
  const control = new pg.Pool({ connectionString });
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await control.end(); }
  });
  await control.query(`CREATE SCHEMA ${schema}`);
  const sql = await readFile(new URL('./008-knowledge.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  await pool.query(sql);
  const kb = new KnowledgeRepository(pool);
  const project = await kb.createProject(admin, { name: ' Launch Plan ', description: ' Notes ' });
  const group = await kb.createMemoryGroup(admin, { name: ' Editorial rules ' });
  const markdown = '  # Title\n\nUse APPROVED facts. %literal_  \n';
  const doc = await kb.createDocument(admin, project.id, { title: 'Launch doc', content: markdown });
  const memory = await kb.createMemory(admin, group.id, { title: 'Tone', content: 'Use neutral language.' });
  const hiddenProject = await kb.importProject(other, { name: 'Foreign', documents: [{ title: 'Secret', content: 'foreign-organization-only' }] });
  const hidden = await kb.importProject(admin, { name: 'Unselected', documents: [{ title: 'Other', content: 'not-selected-for-task' }] });

  assert.equal((await kb.listProjects(reader)).find(row => row.id === project.id)?.itemCount, 1);
  assert.equal((await kb.listProjects(other)).length, 1);
  assert.deepEqual(await kb.listDocuments(reader, project.id, 'approved'), [doc]);
  assert.deepEqual(await kb.listDocuments(reader, project.id, '%literal_'), [doc]);
  assert.deepEqual(await kb.listDocuments(reader, project.id, '%missing%'), []);
  await assert.rejects(kb.getDocument(other, project.id, doc.id), { code: 'knowledge_not_found' });
  await assert.rejects(kb.createDocument(reader, project.id, { title: 'Unauthorized', content: 'text' }), { code: 'permission_denied' });
  await assert.rejects(kb.getMemory(admin, project.id, memory.id), { code: 'knowledge_not_found' });
  assert.equal((await kb.updateDocument(admin, project.id, doc.id, { title: 'Updated doc' })).content, markdown);
  assert.equal((await kb.updateMemoryGroup(admin, group.id, { description: 'Rules' })).itemCount, 1);
  assert.deepEqual(await kb.listMemories(reader, group.id, 'NEUTRAL'), [memory]);

  const exported = await kb.exportProject(reader, project.id);
  assert.deepEqual(exported, { name: 'Launch Plan', description: 'Notes', documents: [{ title: 'Updated doc', content: markdown }] });
  assert.equal((await kb.importProject(admin, exported)).itemCount, 1);
  await assert.rejects(async () => kb.importProject(admin, { name: 'Invalid', documents: [{ title: 'x', content: '' }] }), { code: 'invalid_knowledge' });
  assert.equal((await kb.listProjects(admin)).some(row => row.name === 'Invalid'), false);
  assert.equal(await kb.taskContext(reader, {}), '');
  await assert.rejects(kb.taskContext(reader, { projectIds: [project.id, hiddenProject.id] }), { code: 'knowledge_not_found' });
  const context = await kb.taskContext(reader, { projectIds: [project.id], memoryGroupIds: [group.id] });
  assert.match(context, /APPROVED facts/);
  assert.match(context, /neutral language/);
  assert.doesNotMatch(context, /not-selected|foreign-organization/);
  assert.deepEqual(JSON.parse(context.split('\n').at(-1)!).map((row: { kind: string }) => row.kind), ['project','memory']);

  const big = '😃"\\\n'.repeat(1800);
  const many = await Promise.all(Array.from({ length: 9 }, () => kb.importProject(admin, {
    name: '资料'.repeat(40), documents: [{ title: '😃'.repeat(160), content: big }],
  })));
  const compact = await kb.taskContext(admin, { projectIds: [project.id, ...many.map(row => row.id)], memoryGroupIds: [group.id] });
  assert.ok(Buffer.byteLength(compact) <= 12_000);
  assert.ok(JSON.parse(compact.split('\n').at(-1)!).length === 11);
  await kb.deleteMemory(admin, group.id, memory.id);
  await kb.deleteMemoryGroup(admin, group.id);
  await kb.deleteDocument(admin, project.id, doc.id);
  await kb.deleteProject(admin, project.id);
  await kb.deleteProject(admin, hidden.id);
  await assert.rejects(kb.listDocuments(reader, project.id), { code: 'knowledge_not_found' });
});
