import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_GROUP_BYTES, MAX_ITEMS } from '../knowledge/index.ts';
import {
  createLibraryBackup, libraryBackupFormat, libraryImportSections, maxLibraryBackupBytes, parseLibraryBackup,
} from './library-manifest.ts';
import type { LibraryBackup, LibraryGroup } from './library-manifest.ts';
import { backupFormat, parseBackup, stableHash } from './manifest.ts';

const time = '2026-11-18T00:00:00.000Z';
const dates = { createdAt: time, updatedAt: time };
const id = (index: number) => 'a0000000-0000-4000-8000-' + index.toString(16).padStart(12, '0');
const item = (index: number, content = 'Found the fixture.') => ({ id: id(index), title: '标题', content, ...dates });
const group = (index: number, items: LibraryGroup['items'] = []): LibraryGroup =>
  ({ id: id(index), name: '资料库', description: '说明', ...dates, items });
const withProject = (items: LibraryGroup['items']): LibraryBackup['sections'] => ({ projects: [group(1, items)], memoryGroups: [] });
const signed = (content: Record<string, unknown>) => ({ ...content, integrity: { algorithm: 'sha256', digest: stableHash(content) } });
const envelope = (sections: unknown) => ({ format: libraryBackupFormat, version: 1, createdAt: time, sections });

test('library backups preserve exact Markdown and remain separate from scrubbed business metadata backups', () => {
  const markdown = '  # 原文 🧪\r\n\r\n    保留缩进\n[链接](https://fixture.invalid/read?q=sample&next=doc#chapter)\n测试值 apiKey=fixture-preserve\n  ';
  const memory = '  偏好：保留空格\n';
  const sections = { projects: [group(1, [item(2, markdown)])], memoryGroups: [group(3, [item(4, memory)])] };
  const backup = createLibraryBackup(sections, time);
  assert.equal(backup.format, libraryBackupFormat);
  assert.deepEqual(libraryImportSections, ['projects', 'memoryGroups']);
  assert.deepEqual(backup.sections, sections);
  assert.notEqual(backup.sections, sections);
  assert.deepEqual(parseLibraryBackup(JSON.stringify(backup, null, 2)), backup);
  assert.equal(parseLibraryBackup(backup).sections.projects[0].items[0].content, markdown);
  assert.equal(parseLibraryBackup(backup).sections.memoryGroups[0].items[0].content, memory);
  assert.throws(() => parseBackup(backup), { code: 'backup_invalid' });
  assert.throws(() => parseLibraryBackup(signed({ ...envelope(sections), format: backupFormat })), { code: 'backup_invalid' });
});

test('library checksum covers content and order while ignoring JSON object key order', () => {
  const groups = [group(1, [item(2), item(3)]), group(4)];
  const backup = createLibraryBackup({ projects: groups, memoryGroups: [] }, time);
  const reordered = { integrity: backup.integrity, version: backup.version, sections: { memoryGroups: [], projects: groups },
    createdAt: backup.createdAt, format: backup.format };
  assert.deepEqual(parseLibraryBackup(reordered), backup);

  const changed = structuredClone(backup);
  changed.sections.projects[0].items[0].content += ' Added later.';
  assert.throws(() => parseLibraryBackup(changed), { code: 'backup_checksum_mismatch' });
  const reorderedItems = structuredClone(backup);
  reorderedItems.sections.projects[0].items.reverse();
  assert.throws(() => parseLibraryBackup(reorderedItems), { code: 'backup_checksum_mismatch' });
});

test('archive envelope is strict and rejects credentials, account data, and unfamiliar metadata fields', () => {
  const sections = withProject([item(2)]);
  const valid = envelope(sections);
  for (const row of [
    { ...valid, actorId: 'private-actor' },
    { ...valid, version: 2 },
    { ...valid, createdAt: '2026-02-30T00:00:00Z' },
    { ...valid, sections: { ...sections, identity: [] } },
    { ...valid, sections: { projects: sections.projects } },
    { ...valid, sections: { ...sections, projects: [{ ...group(1), orgId: 'not-allowed' }] } },
    { ...valid, sections: withProject([{ ...item(2), credential: 'not-allowed' } as ReturnType<typeof item>]) },
    { ...valid, sections: withProject([{ ...item(2), revision: 2 } as ReturnType<typeof item>]) },
  ]) assert.throws(() => parseLibraryBackup(signed(row)), { code: 'backup_invalid' });
  assert.throws(() => parseLibraryBackup({ ...signed(valid), integrity: { algorithm: 'sha1', digest: 'a'.repeat(64) } }),
    { code: 'backup_invalid' });
  assert.throws(() => parseLibraryBackup({ ...signed(valid), integrity: { algorithm: 'sha256', digest: 'no-digest' } }),
    { code: 'backup_invalid' });
  assert.throws(() => parseLibraryBackup('{"malformed":'), { code: 'backup_invalid' });
});

test('timestamps and UUIDs are valid and duplicate IDs are rejected case-insensitively', () => {
  const offset = '2026-11-18T08:00:00+08:00';
  assert.equal(createLibraryBackup(withProject([{ ...item(2), updatedAt: offset }]), time).sections.projects[0].items[0].updatedAt, offset);
  const idUpper = id(2).toUpperCase();
  assert.equal(createLibraryBackup(withProject([{ ...item(2), id: idUpper }]), time).sections.projects[0].items[0].id, idUpper);
  for (const sections of [
    withProject([item(2), { ...item(3), id: idUpper }]),
    { projects: [group(1)], memoryGroups: [{ ...group(2), id: id(1).toUpperCase() }] },
    { projects: [group(1, [item(2)])], memoryGroups: [group(3, [{ ...item(4), id: idUpper }])] },
    withProject([{ ...item(2), id: id(1) }]),
    withProject([{ ...item(2), createdAt: '2026-11-18' }]),
    withProject([{ ...item(2), updatedAt: '2026-11-18T07:59:00+08:00' }]),
    withProject([{ ...item(2), id: 'invalid-uuid' }]),
  ]) {
    assert.throws(() => createLibraryBackup(sections, time), { code: 'backup_invalid' });
    assert.throws(() => parseLibraryBackup(signed(envelope(sections))), { code: 'backup_invalid' });
  }
});

test('library archive limits count Unicode scalars, group rows and actual UTF-8 content bytes', () => {
  const astral = '🧪';
  const largeTitle = astral.repeat(160);
  const descriptions = astral.repeat(500);
  const source = { projects: [{ ...group(1, [{ ...item(2, astral.repeat(100_000)), title: largeTitle }]),
    name: astral.repeat(80), description: descriptions }], memoryGroups: [group(3, [item(4, astral.repeat(12_000))])] };
  assert.deepEqual(parseLibraryBackup(createLibraryBackup(source, time)).sections, source);
  for (const row of [
    withProject([item(2, astral.repeat(100_001))]),
    withProject([item(2, '\ud800')]),
    withProject([item(2, 'raw\0nul')]),
    withProject([item(2, '  \n  ')]),
    withProject([{ ...item(2), title: largeTitle + astral }]),
    { projects: [{ ...group(1), name: astral.repeat(81) }], memoryGroups: [] },
    { projects: [{ ...group(1), description: descriptions + astral }], memoryGroups: [] },
    { projects: [], memoryGroups: [group(1, [item(2, astral.repeat(12_001))])] },
    withProject(Array.from({ length: MAX_ITEMS + 1 }, (_, index) => item(index + 2))),
    { projects: Array.from({ length: 101 }, (_, index) => group(index + 1)), memoryGroups: [] },
  ]) assert.throws(() => createLibraryBackup(row, time), { code: 'backup_invalid' });

  const perItem = astral.repeat(100_000);
  const nearLimit = Array.from({ length: 5 }, (_, index) => item(index + 2, perItem));
  const exactRemainder = 'x'.repeat(MAX_GROUP_BYTES - 5 * Buffer.byteLength(perItem));
  assert.doesNotThrow(() => createLibraryBackup(withProject([...nearLimit, item(7, exactRemainder)]), time));
  const overflow = withProject([...nearLimit, item(7, exactRemainder + 'x')]);
  assert.throws(() => createLibraryBackup(overflow, time), { code: 'backup_invalid' });
  assert.throws(() => parseLibraryBackup(signed(envelope(overflow))), { code: 'backup_invalid' });
});

test('raw archive bytes and serialized object bytes are both capped at 16 MiB', () => {
  const small = createLibraryBackup({ projects: [], memoryGroups: [] }, time);
  const json = JSON.stringify(small);
  const padding = ' '.repeat(maxLibraryBackupBytes - Buffer.byteLength(json));
  assert.deepEqual(parseLibraryBackup(json + padding), small);
  assert.throws(() => parseLibraryBackup(json + padding + ' '), { code: 'backup_too_large', status: 413 });

  const content = 'x'.repeat(100_000);
  const oversized = {
    projects: Array.from({ length: 9 }, (_, index) =>
      group(index + 1, Array.from({ length: 20 }, (_, offset) => item(1000 + index * 20 + offset, content)))),
    memoryGroups: [],
  };
  assert.throws(() => createLibraryBackup(oversized, time), { code: 'backup_too_large', status: 413 });
  assert.throws(() => parseLibraryBackup({ ...envelope(oversized), integrity: small.integrity }), { code: 'backup_too_large', status: 413 });
});
