import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ASSET_MAX_BYTES } from '../assets/file.ts';
import { stableHash } from './manifest.ts';
import { createPublishingBackup, maxPublishingBackupBytes, parsePublishingBackup, publishingBackupFormat } from './publishing-manifest.ts';
import type { PublishingBackupInput } from './publishing-manifest.ts';

const createdAt = '2026-11-18T14:10:54.192+08:00';
const updatedAt = '2026-11-18T06:10:54.192Z';
const first = 'a1234567-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const latest = 'b1234567-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const item = 'c1234567-cccc-4ccc-8ccc-cccccccccccc';
const markdown = '  ## 标题，🙂\r\n\r\n- 正文\napiKey=示例文字\n![引用](https://example.test/image?example=yes)\n  ';

function fixture(): PublishingBackupInput {
  return {
    account: { id: 'd1234567-dddd-4ddd-8ddd-dddddddddddd', platformId: 'csdn', platformAccountId: 'Exact.Author-ID', displayName: '账号昵称' },
    drafts: [
      { id: first, revision: 7, state: 'draft', potentiallyDispatched: false, createdAt, updatedAt,
        content: { title: ' 保留标题空白 ', body: markdown, bodyFormat: 'markdown', coverRef: item.toUpperCase(),
          imageRefs: ['legacy-cdn-reference', item], imageRequirement: 'required', wordMin: 10, wordMax: 500 } },
      { id: latest, revision: 18, state: 'unknown', potentiallyDispatched: true, createdAt, updatedAt,
        content: { title: '未核验稿件', body: '原文', bodyFormat: 'plain' } },
    ],
    plans: [{ id: 'e1234567-eeee-4eee-8eee-eeeeeeeeeeee', label: '保序计划', draftIds: [latest, first.toUpperCase()],
      status: 'paused', revision: 3, createdAt, updatedAt }],
    assets: [{ id: item, sha256: 'a'.repeat(64), mime: 'image/png', size: 30 }],
  };
}

function signed(input: object) {
  const content = { format: publishingBackupFormat, version: 1, ...input };
  return { ...content, integrity: { algorithm: 'sha256', digest: stableHash(content) } };
}

test('publishing archive preserves exact text, source revisions, ordered plans and unresolved references', () => {
  const input = fixture();
  const backup = createPublishingBackup(input);
  assert.equal(backup.format, publishingBackupFormat);
  assert.equal(backup.version, 1);
  assert.deepEqual(parsePublishingBackup(JSON.stringify(backup, null, 2)), backup);
  assert.deepEqual(parsePublishingBackup(backup).drafts, input.drafts);
  assert.equal(backup.drafts[0].content.body, markdown);
  assert.deepEqual(backup.plans[0].draftIds, [latest, first.toUpperCase()]);
  assert.deepEqual(createPublishingBackup({ ...input, assets: [] }).drafts, input.drafts);
  assert.equal(backup.integrity.digest, createPublishingBackup({ assets: input.assets, drafts: input.drafts, plans: input.plans, account: input.account }).integrity.digest);

  const bodyChanged = structuredClone(backup);
  bodyChanged.drafts[0].content.body = markdown.trim();
  assert.throws(() => parsePublishingBackup(bodyChanged), { code: 'backup_checksum_mismatch' });
  const orderChanged = structuredClone(backup);
  orderChanged.plans[0].draftIds.reverse();
  assert.throws(() => parsePublishingBackup(orderChanged), { code: 'backup_checksum_mismatch' });
});

test('strict publishing backup rejects sensitive extra properties, unsafe keys and inherited fields', () => {
  const input = fixture();
  const extra = [
    { ...input, jobs: [{ id: randomUUID() }] },
    { ...input, account: { ...input.account, profileId: 'secret profile' } },
    { ...input, drafts: [{ ...input.drafts[0], authorization: true }] },
    { ...input, drafts: [{ ...input.drafts[0], content: { ...input.drafts[0].content, browserSessionId: 'private' } }] },
    { ...input, assets: [{ ...input.assets[0], downloadUrl: 'https://example.test/signed' }] },
  ];
  for (const row of extra) assert.throws(() => parsePublishingBackup(signed(row)), { code: 'backup_invalid' });
  assert.throws(() => createPublishingBackup({ ...input, account: { ...input.account, profileId: 'private' } } as PublishingBackupInput), { code: 'backup_invalid' });
  const untrusted = JSON.stringify(createPublishingBackup(input)).replace('"content":{', '"content":{"__proto__":{"authorized":true},');
  assert.throws(() => parsePublishingBackup(untrusted), { code: 'backup_invalid' });
  const inherited = Object.assign(Object.create({ profileId: 'private' }), input.account);
  assert.throws(() => parsePublishingBackup(signed({ ...input, account: inherited })), { code: 'backup_invalid' });
});

test('publishing backup checks archive relationships and stored value bounds', () => {
  const cases: ((input: PublishingBackupInput) => void)[] = [
    input => { input.account.platformId = 'unknown-provider'; },
    input => { input.account.platformAccountId = '  '; },
    input => { input.drafts[0].content.body = '\0'; },
    input => { input.drafts[0].content.title = '\ud800'; },
    input => { input.drafts[0].updatedAt = '2026-11-18T06:10:54.191Z'; },
    input => { input.drafts[0].createdAt = '0000-01-01T00:00:00Z'; },
    input => { input.drafts[0].revision = 2_147_483_648; },
    input => { input.drafts[1].id = first.toUpperCase(); },
    input => { input.plans[0].draftIds.push(first); },
    input => { input.plans[0].draftIds[0] = randomUUID(); },
    input => { input.plans[0].id = item; },
    input => { input.assets[0].id = randomUUID(); },
    input => { input.assets[0].size = ASSET_MAX_BYTES + 1; },
  ];
  for (const modify of cases) {
    const input = fixture();
    modify(input);
    assert.throws(() => createPublishingBackup(input), { code: 'backup_invalid' });
    assert.throws(() => parsePublishingBackup(signed(input)), { code: 'backup_invalid' });
  }
});

test('publishing limits both encoded envelopes and raw inputs by actual UTF-8 bytes', () => {
  const input = fixture();
  const template = input.drafts[1];
  const body = '正'.repeat(50_000);
  const rows = Array.from({ length: 112 }, () => ({ ...template, id: randomUUID(), content: { ...template.content, body } }));
  const moderate = createPublishingBackup({ ...input, drafts: rows.slice(0, 1), plans: [], assets: [] });
  assert.equal(moderate.drafts[0].content.body, body);
  const large = { ...input, drafts: rows, plans: [], assets: [] };
  assert.ok(JSON.stringify(large).length < maxPublishingBackupBytes);
  assert.throws(() => createPublishingBackup(large), { code: 'backup_too_large', status: 413 });
  assert.throws(() => parsePublishingBackup('正'.repeat(Math.floor(maxPublishingBackupBytes / 3) + 1)), { code: 'backup_too_large', status: 413 });
});


test('Baijiahao archive preserves ordered media roles and rejects their use on another platform', () => {
  const input = fixture();
  input.account.platformId = 'baijiahao';
  const refs = Array.from({ length: 5 }, () => randomUUID());
  input.drafts[0].content = { title: '三图原稿', body: '完整正文。', bodyFormat: 'plain', coverRef: refs[0],
    baijiahaoAdditionalCoverRefs: [refs[1], refs[2]], imageRefs: [refs[4], refs[3]], imageRequirement: 'required' };
  input.assets = refs.map(id => ({ id, sha256: 'a'.repeat(64), mime: 'image/png', size: 30 }));
  const backup = createPublishingBackup(input);
  assert.deepEqual(parsePublishingBackup(JSON.stringify(backup)).drafts[0].content, input.drafts[0].content);
  assert.equal(backup.version, 1);
  assert.throws(() => createPublishingBackup({ ...input, account: { ...input.account, platformId: 'dayu' } }), { code: 'backup_invalid' });
  const changed = structuredClone(backup);
  changed.drafts[0].content.baijiahaoAdditionalCoverRefs = [refs[2], refs[1]];
  assert.throws(() => parsePublishingBackup(changed), { code: 'backup_checksum_mismatch' });
});
