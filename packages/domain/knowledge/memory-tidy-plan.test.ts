import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryTidyChanges } from './memory-tidy-plan.ts';
import type { MemoryTidyProposal, MemoryTidySource } from './memory-tidy-plan.ts';

const source: MemoryTidySource[] = [
  { id: 'fixture-first', revision: 4, title: '流程', content: '先排查日志。' },
  { id: 'fixture-second', revision: 2, title: '确认', content: '从日志确认故障。' },
  { id: 'fixture-third', revision: 1, title: '重复', content: '先排查日志。' },
];

test('memory tidy resolves scoped references into preview changes and creates additions with server IDs', () => {
  const proposal: MemoryTidyProposal = {
    keep: [{ ref: 1, merge: [2], title: ' 排查流程 ', content: '  先排查日志，再确认故障。\n' }],
    remove: [3],
    add: [{ sourceRefs: [1, 2], title: '故障诊断', content: '日志可用于排查和确认故障。' }],
  };
  const changes = memoryTidyChanges(source, proposal);
  assert.deepEqual(changes.slice(0, 3), [
    { id: source[0].id, kind: 'update', before: { title: '流程', content: '先排查日志。' },
      after: { title: '排查流程', content: '  先排查日志，再确认故障。\n' } },
    { id: source[1].id, kind: 'merge', before: { title: '确认', content: '从日志确认故障。' }, mergeInto: source[0].id },
    { id: source[2].id, kind: 'remove', before: { title: '重复', content: '先排查日志。' } },
  ]);
  assert.match(changes[3].id, /^[0-9a-f-]{36}$/);
  assert.notEqual(changes[3].id, memoryTidyChanges(source, proposal)[3].id);
  assert.deepEqual(changes[3], {
    id: changes[3].id, kind: 'add', after: { title: '故障诊断', content: '日志可用于排查和确认故障。' },
    derivedFrom: [source[0].id, source[1].id],
  });
});

test('memory tidy requires complete, disjoint coverage and strict in-scope evidence for additions', () => {
  const add = { sourceRefs: [1, 2], title: '故障诊断', content: '通过日志辅助确认故障。' };
  for (const proposal of [
    { keep: [{ ref: 1 }], remove: [], add: [] },
    { keep: [{ ref: 1 }, { ref: 1 }], remove: [2, 3], add: [] },
    { keep: [{ ref: 1, merge: [1] }], remove: [2, 3], add: [] },
    { keep: [{ ref: 1, merge: [2] }], remove: [2, 3], add: [] },
    { keep: [{ ref: 1 }], remove: [2, 2, 3], add: [] },
    { keep: [{ ref: 1 }], remove: [2, 3, 4], add: [] },
    { keep: [{ ref: '1' }], remove: [2, 3], add: [] },
    { keep: [{ ref: 1, groupId: 'other' }], remove: [2, 3], add: [] },
    { keep: [{ ref: 1 }], remove: [2, 3], add: [{ ...add, id: 'external-id' }] },
    { keep: [{ ref: 1 }], remove: [2, 3], add: [{ ...add, groupId: 'other' }] },
    { keep: [{ ref: 1 }], remove: [2, 3], add: [{ ...add, sourceRefs: [] }] },
    { keep: [{ ref: 1 }], remove: [2, 3], add: [{ ...add, sourceRefs: [2, 2] }] },
    { keep: [{ ref: 1 }], remove: [2, 3], add: [{ ...add, sourceRefs: [1, 4] }] },
    { keep: [], remove: [1, 2, 3], add: [] },
  ]) assert.throws(() => memoryTidyChanges(source, proposal), { code: 'memory_tidy_output_invalid' });
});

test('single memory can remain unchanged or be refined; output bounds count well-formed Unicode scalars', () => {
  const single = [source[0]];
  assert.deepEqual(memoryTidyChanges(single, { keep: [{ ref: 1 }], remove: [], add: [] }), []);
  const title = '🧾'.repeat(160), content = '🧪'.repeat(12_000);
  const [updated] = memoryTidyChanges(single, { keep: [{ ref: 1, title, content }], remove: [], add: [] });
  assert.deepEqual(updated.after, { title, content });
  for (const proposal of [
    { keep: [], remove: [1], add: [] },
    { keep: [{ ref: 1 }], remove: [], add: [{ sourceRefs: [1], title: '补充', content: '再排查日志。' }] },
    { keep: [{ ref: 1, merge: [1] }], remove: [], add: [] },
    { keep: [{ ref: 1, title: title + 'a' }], remove: [], add: [] },
    { keep: [{ ref: 1, content: content + 'a' }], remove: [], add: [] },
    { keep: [{ ref: 1, content: ' ' }], remove: [], add: [] },
    { keep: [{ ref: 1, content: '文\0本' }], remove: [], add: [] },
    { keep: [{ ref: 1, content: '\ud800' }], remove: [], add: [] },
  ]) assert.throws(() => memoryTidyChanges(single, proposal), { code: 'memory_tidy_output_invalid' });
});

test('memory tidy validates source identities and supports coverage across all 100 selected entries', () => {
  const entries = Array.from({ length: 100 }, (_, index) => ({ ...source[0], id: 'entry-' + index }));
  const proposal = { keep: entries.map((_, index) => ({ ref: index + 1 })), remove: [], add: [] };
  assert.deepEqual(memoryTidyChanges(entries, proposal), []);
  for (const invalid of [[], [source[0], source[0]], [{ ...source[0], revision: 0 }], [...entries, source[0]]]) {
    assert.throws(() => memoryTidyChanges(invalid, proposal), { code: 'memory_tidy_input_invalid' });
  }
});
