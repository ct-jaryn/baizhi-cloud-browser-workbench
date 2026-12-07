import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { DAYU_EDITOR_URL } from '../../contracts/publishing-settings.ts';
import { migrate } from '../../storage/index.ts';
import { AssetRepository, DiskAssetObjects } from '../assets/index.ts';
import { publicationBodyFingerprint } from '../publishing/index.ts';
import { PublishingStore } from '../publishing/store/store.ts';
import { AssetRestoreStore } from './asset-restore.ts';
import { PublishingBackupStore } from './publishing-backup.ts';
import { createPublishingBackup } from './publishing-manifest.ts';

const source: Principal = { orgId: 'source', actorId: 'owner', role: 'admin' };
const target: Principal = { orgId: 'target', actorId: 'admin', role: 'admin' };
const stableId = 'test_publication_author';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zg1sAAAAASUVORK5CYII=', 'base64');
const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';

async function fixture(t: TestContext) {
  const schema = 'publishing_backup_' + randomUUID().replaceAll('-', '');
  const directory = await mkdtemp(join(tmpdir(), 'jaryn-publishing-backup-'));
  const control = new Pool({ connectionString, connectionTimeoutMillis: 4000 });
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema, max: 1, connectionTimeoutMillis: 4000 });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); await rm(directory, { recursive: true, force: true }); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const assets = new AssetRepository(pool, new DiskAssetObjects(directory));
  const publishing = new PublishingStore(pool);
  return { pool, directory, assets, publishing, backups: new PublishingBackupStore(pool, publishing, assets), media: new AssetRestoreStore(pool, assets) };
}

const confirm = (preview: { previewId: string }) => ({ previewId: preview.previewId, requestId: randomUUID() });
const accountRef = (account: { id: string; revision: number }) => ({ accountId: account.id, expectedAccountRevision: account.revision });

async function task(pool: Pool, principal: Principal, profileId: string) {
  const id = randomUUID();
  await pool.query(`INSERT INTO cloud_tasks(id,org_id,actor_id,idempotency_key,title,goal,mode,status,profile_id)
    VALUES($1,$2,$3,$1::uuid::text,'fixture','fixture','external','done',$4)`, [id, principal.orgId, principal.actorId, profileId]);
  return id;
}

async function bind(pool: Pool, publishing: PublishingStore, principal: Principal, userId = stableId, platformId = 'csdn') {
  const taskId = await task(pool, principal, 'prof_' + principal.orgId + '_' + userId), jobId = randomUUID();
  await pool.query(`INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload,result,status)
    VALUES($1,$2,'tool',$1::uuid::text,$3::jsonb,$4::jsonb,'done')`, [jobId, taskId,
    JSON.stringify({ name: 'account_identity', args: { platformId } }), JSON.stringify({ ok: true, data: { platformId,
      name: '相同显示名', userId, url: platformId === 'dayu' ? DAYU_EDITOR_URL : platformId === 'baijiahao' ?
        'https://baijiahao.baidu.com/builder/rc/edit?type=news' : 'https://editor.csdn.net/md/', tabId: 1,
      source: 'browser_tool', observedAt: Date.now() - 100, stable: true, identityGrade: 'stable_id' } })]);
  return publishing.bindAccount(principal, { identityJobId: jobId });
}

async function workState(pool: Pool) {
  const { rows: [row] } = await pool.query(`SELECT (SELECT count(*) FROM cloud_tasks) tasks,(SELECT count(*) FROM cloud_jobs) jobs,
    (SELECT count(*) FROM cloud_browser_runs) sessions,(SELECT count(*) FROM publishing_submissions) submissions,
    (SELECT count(*) FROM publishing_receipts) receipts`);
  return row;
}

test('complete publication export imports inert history, restores exact editor content, and creates only paused plans', { skip }, async t => {
  const { pool, assets, publishing, backups, media } = await fixture(t);
  const sourceAccount = await bind(pool, publishing, source), account = await bind(pool, publishing, target);
  const sourceLibrary = await assets.createLibrary(source, { name: '原素材' });
  const item = await assets.addItem(source, sourceLibrary.id, { filename: '新配图.png', bytes: png });
  const picture = await media.export(source, item.id);
  const body = '  # 完整正文与 emoji 🐱\r\n[永久链接](https://example.test?q=1#fragment)\r\n  ';
  const draft = await publishing.createDraft(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(),
    content: { title: '完整标题', body, bodyFormat: 'markdown', coverRef: item.id, imageRefs: [item.id], wordMin: 10, wordMax: 500 } });
  const second = await publishing.createDraft(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(),
    content: { title: '稿件二', body: '另一篇正文', bodyFormat: 'markdown' } });
  const spent = await publishing.createDraft(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(),
    content: { title: '此稿已进入原平台', body: '已经提交', bodyFormat: 'markdown' } });
  const submittedTaskId = await task(pool, source, sourceAccount.profileId), spentJobId = randomUUID();
  await pool.query("INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload,status) VALUES($1,$2,'tool',$1::uuid::text,'{}','done')",
    [spentJobId, submittedTaskId]);
  // Even a legacy row marked draft keeps its ledger's dispatch history.
  await pool.query(`INSERT INTO publishing_submissions
    (id,org_id,draft_id,account_id,task_id,content_revision,authorizing_actor_id,authorize_key,content_snapshot,body_fingerprint,
     state,dispatched_at,dispatch_job_id,dispatch_fence,expires_at)
    VALUES($1,$2,$3,$4,$5,1,$6,$1::uuid::text,$7,$8,'unknown',clock_timestamp(),$9,1,clock_timestamp())`,
  [randomUUID(), source.orgId, spent.id, sourceAccount.id, submittedTaskId, source.actorId, JSON.stringify(spent.content),
    publicationBodyFingerprint(spent.content.body), spentJobId]);
  const sameBody = await publishing.createDraft(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(),
    content: { ...spent.content, title: '复制稿' } });
  const prepared = await publishing.createDraft(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(),
    content: { title: '曾打开编辑器', body: '稿件准备中', bodyFormat: 'plain' } });
  await pool.query(`INSERT INTO publishing_preparations(task_id,org_id,draft_id,content_revision,state,editor_target_id)
    VALUES($1,$2,$3,1,'ready','native-editor')`, [await task(pool, source, sourceAccount.profileId), source.orgId, prepared.id]);
  const plan = await publishing.createPlan(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(), label: '应该暂停',
    draftIds: [second.id, draft.id] });
  const mixed = await publishing.createPlan(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(), label: '含历史稿',
    draftIds: [second.id, spent.id] });

  const backup = await backups.export(source, sourceAccount.id), before = await workState(pool);
  assert.equal(backup.drafts.find(row => row.id === draft.id)?.content.body, body);
  assert.equal(backup.drafts.find(row => row.id === spent.id)?.potentiallyDispatched, true);
  assert.equal(backup.drafts.find(row => row.id === prepared.id)?.potentiallyDispatched, true);
  assert.doesNotMatch(JSON.stringify(backup), /identity_job|fixture proof|native-editor|profileId|dispatch_job_id/);
  assert.deepEqual(backup.assets, [{ id: item.id, mime: item.mime, size: item.size, sha256: item.sha256 }]);

  const external = { ...target, role: 'external' as const };
  await assert.rejects(backups.preview(external, backup), { code: 'permission_denied' });
  await assert.rejects(backups.export(target, sourceAccount.id), { code: 'publishing_not_found' });
  const preview = await backups.preview(target, backup), options = confirm(preview);
  assert.deepEqual(preview.counts, { drafts: 5, historical: 2, plans: 2, media: 1 });
  await assert.rejects(backups.import({ ...target, actorId: 'other' }, backup, options), { code: 'publishing_restore_preview_expired' });
  const [receipt, retry] = await Promise.all([backups.import(target, backup, options), backups.import(target, backup, options)]);
  assert.deepEqual(receipt, retry);
  await assert.rejects(backups.get(source, receipt.archiveId), { code: 'publishing_backup_not_found' });
  const archived = await backups.get(target, receipt.archiveId);
  assert.deepEqual(archived.drafts, backup.drafts);
  assert.deepEqual(archived.plans, backup.plans);
  assert.deepEqual(await publishing.listDrafts(target), []);
  assert.deepEqual(await workState(pool), before);

  const ref = accountRef(account);
  const first = await backups.restorePreview(target, receipt.archiveId, ref);
  assert.deepEqual(first.draftIds, [second.id]);
  for (const [id, code] of [[draft.id, 'media_unavailable'], [spent.id, 'historical_draft'], [sameBody.id, 'body_already_dispatched'], [prepared.id, 'historical_draft']]) {
    assert.equal(first.blockedDrafts.find(row => row.id === id)?.code, code);
  }
  assert.deepEqual(first.planIds, []);
  const library = await assets.createLibrary(target, { name: '目标素材' });
  const asset = await media.apply(target, library.id, picture, confirm(await media.preview(target, library.id, picture)));
  await assert.rejects(backups.restore(target, receipt.archiveId, { ...ref, ...confirm(first) }), { code: 'publishing_restore_target_changed' });
  const refreshed = await backups.restorePreview(target, receipt.archiveId, ref);
  assert.deepEqual(new Set(refreshed.draftIds), new Set([draft.id, second.id]));
  assert.deepEqual(refreshed.planIds, [plan.id]);
  assert.deepEqual(refreshed.blockedPlans, [{ id: mixed.id, code: 'draft_unavailable' }]);
  const restoreOptions = { ...ref, ...confirm(refreshed) };
  const [applied, replayed] = await Promise.all([
    backups.restore(target, receipt.archiveId, restoreOptions), backups.restore(target, receipt.archiveId, restoreOptions),
  ]);
  assert.deepEqual(applied, replayed);
  const result = await publishing.getDraft(target, applied.drafts[draft.id]);
  assert.deepEqual(result.content, { ...draft.content, coverRef: asset.assetId, imageRefs: [asset.assetId] });
  assert.equal(result.state, 'draft');
  const [paused] = await publishing.listPlans(target);
  assert.equal(paused.id, applied.plans[plan.id]);
  assert.equal(paused.status, 'paused');
  assert.deepEqual(paused.draftIds, [applied.drafts[second.id], applied.drafts[draft.id]]);
  assert.deepEqual((await backups.get(target, receipt.archiveId)).materialized, applied);
  assert.deepEqual(await workState(pool), before);

  await publishing.updateDraft(target, result.id, result.revision, { content: { ...result.content, body: '目标编辑应保留' } });
  await publishing.updateDraft(source, draft.id, draft.revision, { content: { ...draft.content, body: '稍后的源修订' } });
  const later = await backups.export(source, sourceAccount.id);
  const secondArchive = await backups.import(target, later, confirm(await backups.preview(target, later)));
  assert.notEqual(secondArchive.archiveId, receipt.archiveId);
  const laterPreview = await backups.restorePreview(target, secondArchive.archiveId, ref);
  assert.deepEqual(laterPreview.draftIds, []);
  assert.deepEqual(laterPreview.planIds, []);
  assert.equal((await publishing.getDraft(target, result.id)).content.body, '目标编辑应保留');

  const newPlan = await publishing.createPlan(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(),
    label: '依赖已转入稿的素材', draftIds: [draft.id] });
  const withNewPlan = await backups.export(source, sourceAccount.id);
  const newPlanArchive = await backups.import(target, withNewPlan, confirm(await backups.preview(target, withNewPlan)));
  const beforeDelete = await backups.restorePreview(target, newPlanArchive.archiveId, ref);
  assert.deepEqual(beforeDelete.planIds, [newPlan.id]);
  await assets.deleteItem(target, asset.assetId);
  await assert.rejects(backups.restore(target, newPlanArchive.archiveId, { ...ref, ...confirm(beforeDelete) }),
    { code: 'publishing_restore_target_changed' });
  assert.deepEqual((await backups.restorePreview(target, newPlanArchive.archiveId, ref)).planIds, []);

  await pool.query("UPDATE publishing_drafts SET state='published' WHERE id=$1", [draft.id]);
  const afterPublication = await publishing.createPlan(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(),
    label: '已发布稿的新计划', draftIds: [draft.id] });
  const updated = await backups.export(source, sourceAccount.id);
  const updatedArchive = await backups.import(target, updated, confirm(await backups.preview(target, updated)));
  const updatedPreview = await backups.restorePreview(target, updatedArchive.archiveId, ref);
  assert.deepEqual(updatedPreview.planIds, []);
  assert.ok(updatedPreview.blockedPlans.some(row => row.id === afterPublication.id && row.code === 'draft_unavailable'));
  assert.equal((await publishing.getDraft(target, result.id)).content.body, '目标编辑应保留');
});

test('restoration checks the target account, current proof, image integrity, and preview expiry', { skip }, async t => {
  const { pool, directory, assets, publishing, backups } = await fixture(t);
  const account = await bind(pool, publishing, target);
  const other = await bind(pool, publishing, target, 'other-author-same-display-name');
  const otherPlatform = await bind(pool, publishing, target, stableId, 'toutiao');
  const library = await assets.createLibrary(target, { name: '目标素材' });
  const item = await assets.addItem(target, library.id, { filename: 'direct.png', bytes: png });
  const date = new Date().toISOString(), sourceId = randomUUID();
  const manifest = createPublishingBackup({
    account: { id: randomUUID(), platformId: 'csdn', platformAccountId: stableId, displayName: '相同显示名' },
    drafts: [{ id: sourceId.toUpperCase(), content: { title: '保留原文', body: '原文', bodyFormat: 'markdown', imageRefs: [item.id.toUpperCase()] },
      revision: 1, state: 'draft', potentiallyDispatched: false, createdAt: date, updatedAt: date }],
    plans: [{ id: randomUUID(), label: '大小写引用', draftIds: [sourceId], status: 'draft', revision: 1, createdAt: date, updatedAt: date }],
    assets: [{ id: item.id.toUpperCase(), mime: item.mime, size: item.size, sha256: item.sha256 }],
  });
  const { archiveId } = await backups.import(target, manifest, confirm(await backups.preview(target, manifest)));
  await assert.rejects(backups.restorePreview(target, archiveId, accountRef(other)), { code: 'publishing_binding_conflict' });
  await assert.rejects(backups.restorePreview(target, archiveId, accountRef(otherPlatform)), { code: 'publishing_binding_conflict' });
  await assert.rejects(backups.restorePreview({ ...target, actorId: 'different-actor' }, archiveId, accountRef(account)), { code: 'identity_evidence_required' });
  const ref = accountRef(account);
  const preview = await backups.restorePreview(target, archiveId, ref);
  assert.deepEqual(preview.draftIds, [sourceId.toUpperCase()]);
  assert.deepEqual(preview.planIds, [manifest.plans[0].id]);
  assert.deepEqual(preview.media, { [item.id]: item.id });
  await writeFile(join(directory, item.id), Buffer.alloc(png.length, 1));
  await assert.rejects(backups.restore(target, archiveId, { ...ref, ...confirm(preview) }), { code: 'publishing_restore_target_changed' });
  assert.deepEqual(await publishing.listDrafts(target), []);
  const missing = await backups.restorePreview(target, archiveId, ref);
  assert.deepEqual(missing.blockedDrafts, [{ id: sourceId.toUpperCase(), code: 'media_unavailable', assetIds: [item.id] }]);
  await writeFile(join(directory, item.id), png);
  const stale = await backups.restorePreview(target, archiveId, ref);
  await pool.query('UPDATE publishing_backup_previews SET expires_at=clock_timestamp() WHERE id=$1', [stale.previewId]);
  await backups.pruneExpired();
  await assert.rejects(backups.restore(target, archiveId, { ...ref, ...confirm(stale) }), { code: 'publishing_restore_preview_expired' });
  const accountChange = await backups.restorePreview(target, archiveId, ref);
  await publishing.updateAccount(target, account.id, account.revision, { displayName: '新账号展示名' });
  await assert.rejects(backups.restore(target, archiveId, { ...ref, ...confirm(accountChange) }), { code: 'publishing_revision_changed' });
  assert.deepEqual(await publishing.listDrafts(target), []);
});

test('publishing archive reads beyond the normal draft list and preserves plan order', { skip }, async t => {
  const { pool, publishing, backups } = await fixture(t);
  const account = await bind(pool, publishing, source);
  const ids = Array.from({ length: 112 }, () => randomUUID());
  await pool.query(`INSERT INTO publishing_drafts (id,org_id,account_id,created_by,create_key,create_hash,content)
    SELECT row.id,$1,$2,$3,row.id::text,'fixture',jsonb_build_object('title','批量','body',row.id::text,'bodyFormat','plain')
    FROM unnest($4::uuid[]) row(id)`, [source.orgId, account.id, source.actorId, ids]);
  const order = [ids[111], ids[4], ids[102]];
  await publishing.createPlan(source, { accountId: account.id, idempotencyKey: randomUUID(), label: '平台计划', draftIds: order });
  assert.equal((await publishing.listDrafts(source)).length, 100);
  const full = await backups.export(source, account.id);
  assert.deepEqual(new Set(full.drafts.map(row => row.id)), new Set(ids));
  assert.deepEqual(full.plans[0].draftIds, order);
  const targetAccount = await bind(pool, publishing, target), ref = accountRef(targetAccount);
  const { archiveId } = await backups.import(target, full, confirm(await backups.preview(target, full)));
  const preview = await backups.restorePreview(target, archiveId, ref);
  const result = await backups.restore(target, archiveId, { ...ref, ...confirm(preview) });
  assert.equal(Object.keys(result.drafts).length, ids.length);
  assert.deepEqual((await publishing.listPlans(target))[0].draftIds, order.map(id => result.drafts[id]));
});

test('Dayu archive remaps all ordered horizontal and portrait covers and waits for missing target media', { skip }, async t => {
  const { pool, assets, publishing, backups, media } = await fixture(t);
  const stableDayuId = '123456789012';
  const sourceAccount = await bind(pool, publishing, source, stableDayuId, 'dayu');
  const targetAccount = await bind(pool, publishing, target, stableDayuId, 'dayu');
  const sourceLibrary = await assets.createLibrary(source, { name: '原图' });
  const targetLibrary = await assets.createLibrary(target, { name: '目标图' });
  const pictures: Array<Awaited<ReturnType<typeof assets.addItem>>> = [];
  for (const filename of ['横1.png', '横2.png', '横3.png', '竖.png', '正文.png']) {
    pictures.push(await assets.addItem(source, sourceLibrary.id, { filename, bytes: png }));
  }
  const [coverRef, second, third, verticalRef, bodyImage] = pictures.map(picture => picture.id);
  const content = { title: '三横一竖封面原稿', body: '保持原稿正文。', bodyFormat: 'plain' as const, coverRef,
    dayuCover: { additionalHorizontalRefs: [second, third] as const, verticalRef }, imageRefs: [bodyImage] };
  const draft = await publishing.createDraft(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(), content });
  const plan = await publishing.createPlan(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(),
    label: '大鱼恢复为暂停', draftIds: [draft.id] });
  const backup = await backups.export(source, sourceAccount.id);
  assert.deepEqual(new Set(backup.assets.map(item => item.id)), new Set(pictures.map(item => item.id)));
  assert.deepEqual(backup.drafts[0].content.dayuCover, content.dayuCover);
  const { archiveId } = await backups.import(target, backup, confirm(await backups.preview(target, backup)));
  const restoredIds = new Map<string, string>();
  const restorePicture = async (id: string) => {
    const archive = await media.export(source, id);
    const restored = await media.apply(target, targetLibrary.id, archive, confirm(await media.preview(target, targetLibrary.id, archive)));
    restoredIds.set(id, restored.assetId);
  };
  for (const picture of pictures) if (picture.id !== verticalRef) await restorePicture(picture.id);
  const ref = accountRef(targetAccount), before = await workState(pool);
  const missing = await backups.restorePreview(target, archiveId, ref);
  assert.deepEqual(missing.blockedDrafts, [{ id: draft.id, code: 'media_unavailable', assetIds: [verticalRef] }]);
  assert.deepEqual(missing.blockedPlans, [{ id: plan.id, code: 'draft_unavailable' }]);
  await restorePicture(verticalRef);
  const result = await backups.restore(target, archiveId, { ...ref, ...confirm(await backups.restorePreview(target, archiveId, ref)) });
  const restored = await publishing.getDraft(target, result.drafts[draft.id]);
  assert.deepEqual(restored.content, { ...content, coverRef: restoredIds.get(coverRef),
    dayuCover: { additionalHorizontalRefs: [restoredIds.get(second), restoredIds.get(third)], verticalRef: restoredIds.get(verticalRef) },
    imageRefs: [restoredIds.get(bodyImage)] });
  assert.equal((await publishing.listPlans(target))[0].status, 'paused');
  assert.deepEqual(await workState(pool), before);
});

test('archive listing uses a scoped cursor with stable ties and does not hide earlier pages', { skip }, async t => {
  const { pool, publishing, backups } = await fixture(t);
  const account = await bind(pool, publishing, source);
  const full = await backups.export(source, account.id);
  const ids = Array.from({ length: 52 }, () => randomUUID()).sort().reverse();
  await pool.query(`INSERT INTO publishing_backup_archives(org_id,id,digest,payload,counts,created_at)
    SELECT $1,id,md5(id::text)||md5(id::text),$3::jsonb,$4::jsonb,'2026-01-01'
    FROM unnest($2::uuid[]) AS row(id)`, [source.orgId, ids, JSON.stringify(full), '{"drafts":0,"plans":0,"historical":0,"media":0}']);
  const page = await backups.list(source);
  assert.deepEqual(page.archives.map(row => row.id), ids.slice(0, 50));
  assert.equal(page.nextBefore, ids[49]);
  const tail = await backups.list(source, page.nextBefore);
  assert.deepEqual(tail.archives.map(row => row.id), ids.slice(50));
  assert.equal(tail.nextBefore, undefined);
  assert.deepEqual((await backups.list(target, page.nextBefore)).archives, []);
});


test('Baijiahao archive remaps the ordered three-cover layout and separate body images without restoring work', { skip }, async t => {
  const { pool, assets, publishing, backups, media } = await fixture(t);
  const userId = '123456789012';
  const sourceAccount = await bind(pool, publishing, source, userId, 'baijiahao');
  const targetAccount = await bind(pool, publishing, target, userId, 'baijiahao');
  const sourceLibrary = await assets.createLibrary(source, { name: '百家号原素材' });
  const targetLibrary = await assets.createLibrary(target, { name: '百家号恢复素材' });
  const pictures: string[] = [];
  for (const filename of ['cover1.png', 'cover2.png', 'cover3.png', 'body1.png', 'body2.png']) {
    pictures.push((await assets.addItem(source, sourceLibrary.id, { filename, bytes: png })).id);
  }
  const [coverRef, second, third, body1, body2] = pictures;
  const content = { title: '三图封面和独立正文', body: '保留完整原始正文。', bodyFormat: 'plain' as const, coverRef,
    baijiahaoAdditionalCoverRefs: [second, third] as const, imageRefs: [body2, body1], imageRequirement: 'required' as const };
  const draft = await publishing.createDraft(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(), content });
  const plan = await publishing.createPlan(source, { accountId: sourceAccount.id, idempotencyKey: randomUUID(),
    label: '百家号恢复为暂停', draftIds: [draft.id] });
  const backup = await backups.export(source, sourceAccount.id);
  assert.deepEqual(new Set(backup.assets.map(item => item.id)), new Set(pictures));
  assert.deepEqual(backup.drafts[0].content, content);
  const { archiveId } = await backups.import(target, backup, confirm(await backups.preview(target, backup)));
  const restoredIds = new Map<string, string>();
  const restorePicture = async (id: string) => {
    const picture = await media.export(source, id);
    const restored = await media.apply(target, targetLibrary.id, picture, confirm(await media.preview(target, targetLibrary.id, picture)));
    restoredIds.set(id, restored.assetId);
  };
  for (const id of pictures) if (id !== third) await restorePicture(id);
  const ref = accountRef(targetAccount), before = await workState(pool);
  const missing = await backups.restorePreview(target, archiveId, ref);
  assert.deepEqual(missing.blockedDrafts, [{ id: draft.id, code: 'media_unavailable', assetIds: [third] }]);
  assert.deepEqual(missing.blockedPlans, [{ id: plan.id, code: 'draft_unavailable' }]);
  await restorePicture(third);
  const result = await backups.restore(target, archiveId, { ...ref, ...confirm(await backups.restorePreview(target, archiveId, ref)) });
  assert.deepEqual((await publishing.getDraft(target, result.drafts[draft.id])).content, { ...content,
    coverRef: restoredIds.get(coverRef), baijiahaoAdditionalCoverRefs: [restoredIds.get(second), restoredIds.get(third)],
    imageRefs: [restoredIds.get(body2), restoredIds.get(body1)] });
  assert.equal((await publishing.listPlans(target))[0].status, 'paused');
  assert.deepEqual(await workState(pool), before);
  const replay = await backups.restorePreview(target, archiveId, ref);
  assert.deepEqual(replay.blockedDrafts, []);
  assert.equal(replay.draftIds.length, 0);
});
