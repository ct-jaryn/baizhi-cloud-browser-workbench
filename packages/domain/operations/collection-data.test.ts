import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { operationsRoutes } from '../../../apps/api/operations.ts';
import type { Principal, TaskInput } from '../../contracts/index.ts';
import { migrate, Repository } from '../../storage/index.ts';
import { CollectionStore } from '../collection/index.ts';
import type { Field, RecordData } from '../collection/index.ts';
import { hash } from '../collection/data.ts';
import { OperationsImportStore } from './apply.ts';
import type { ConfigImportOptions } from './apply.ts';
import { OperationsStore } from './index.ts';
import { stableHash } from './manifest.ts';
import type { BusinessBackup } from './manifest.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const principal = (orgId: string): Principal => ({ orgId, actorId: 'fixture-admin', role: 'admin' });
const source = principal('restore-source');
const target = principal('restore-destination');
const changed = principal('restore-used-destination');
const fresh = principal('restore-fresh-destination');
const fields: Field[] = [
  { name: 'source', type: 'string', required: true }, { name: 'code', type: 'string', required: true },
  { name: 'serial', type: 'string', unique: true }, { name: 'note', type: 'string' },
];
const entry = 'https://collection.example.com/records';
const config = (name: string, datasetId: string) => ({ name, datasetId, entryUrls: [entry], writePolicy: 'upsert' as const });
const signed = (backup: BusinessBackup) => {
  const { integrity: _integrity, ...content } = backup;
  return { ...content, integrity: { algorithm: 'sha256' as const, digest: stableHash(content) } };
};

test('v1 collection restoration keeps remapped records usable and old runs inert', { skip }, async t => {
  const schema = `collection_restore_${randomUUID().replaceAll('-', '')}`;
  const control = new Pool({ connectionString, connectionTimeoutMillis: 4000 });
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}`, connectionTimeoutMillis: 4000 });
  let created = false;
  t.after(async () => {
    try { await pool.end(); if (created) await control.query(`DROP SCHEMA ${schema} CASCADE`); }
    finally { await control.end(); }
  });
  await control.query(`CREATE SCHEMA ${schema}`);
  created = true;
  await migrate(pool);
  const repo = new Repository(pool);
  const collection = new CollectionStore(pool);
  const operations = new OperationsStore(pool);
  const importer = new OperationsImportStore(pool);
  const dispatch = (input: TaskInput, actor: Principal) => repo.createTask(actor, input);
  async function finishRows(rows: RecordData[], taskStatus: 'done' | 'unknown' = 'done') {
    const job = await repo.claimJob('collection-fixture', 25, 10);
    assert.ok(job);
    await repo.completeJob(job, {}, { taskStatus, summary: JSON.stringify(rows) });
    await collection.dispatchPending(dispatch);
  }
  async function collect(actor: Principal, taskId: string, key: string, rows: RecordData[]) {
    const run = await collection.startRun(actor, taskId, { idempotencyKey: key });
    assert.equal((await collection.dispatchPending(dispatch)).dispatched, 1);
    await finishRows(rows);
    return collection.getRun(actor, run.runId);
  }
  const dataset = await collection.createDataset(source, { name: 'Restore fixture', dedupeFields: ['source', 'code'] });
  await collection.createSchema(source, dataset.datasetId, { fields });
  const normal = await collection.createTask(source, config('Portable task', dataset.datasetId));
  await collection.createSchema(source, dataset.datasetId, { fields: [...fields, { name: 'seen', type: 'boolean' }] });
  const bound = await collection.createTask(source, { ...config('Bound collection', dataset.datasetId), writePolicy: 'append',
    entryUrls: [entry, 'https://collection.example.com/other'], profileId: 'private-profile-fixture' });
  await collection.createTask(source, { ...config('Bound without history', dataset.datasetId), egressLineId: 'private-egress-fixture' });
  const keep = { source: 'A', code: 'keep', serial: 'serial-A', note: null };
  const deleted = { source: 'B', code: 'deleted', serial: 'free-serial', note: null };
  const first = await collect(source, normal.taskId, 'first-run', [keep, deleted]);
  const tombstone = (await collection.listRecords(source, dataset.datasetId, { fields: { code: 'deleted' } })).items[0];
  await collection.deleteRecords(source, dataset.datasetId, { recordId: tombstone.recordId });
  const next = await collect(source, normal.taskId, 'last-run', [{ ...keep, note: 'updated' }]);
  const recoverable = await collection.startRun(source, bound.taskId, { idempotencyKey: 'recoverable-run' });
  assert.equal((await collection.dispatchPending(dispatch)).dispatched, 1);
  await finishRows([{ source: 'C', code: 'append', serial: 'free-serial', seen: null },
    { source: 'C', code: 'append', serial: null }, { source: 'C', code: 'append', serial: null }]);
  await finishRows([], 'unknown');
  assert.equal((await collection.getRun(source, recoverable.runId)).status, 'recoverable');
  await pool.query(`UPDATE cloud_collection_records SET source_url=NULL WHERE org_id=$1 AND data->>'serial'='free-serial' AND deleted_at IS NULL`, [source.orgId]);
  const backup = await operations.exportBackup(source);
  assert.doesNotMatch(JSON.stringify(backup), /private-profile-fixture|private-egress-fixture/);
  assert.equal(backup.sections.collectionRecords.length, 5);
  const options: ConfigImportOptions = { sections: ['collectionConfig','collectionData'], confirm: true,
    expectedDigest: backup.integrity.digest, requestId: 'restore-fixture-data' };
  const preflightUrl = new URL('http://fixture.test/api/operations/backup/config-preview');
  const preview = await operationsRoutes(operations, importer, target, 'POST', preflightUrl, async () => ({ backup, sections: options.sections }));
  assert.equal(preview?.status, 200);
  assert.deepEqual(preview?.data, {
    digest: options.expectedDigest, sections: options.sections, eligible: true, blockers: [],
    counts: { schedules: 0, collectionDatasets: 1, collectionSchemas: 2, collectionTasks: 1, collectionRuns: 3, collectionRecords: 5, collectionHistoryTasks: 1 },
    skipped: ['collection_history_tasks_inactive','collection_recoverable_runs_stopped','collection_tasks_require_browser_rebind'],
  });
  assert.ok(importer.preview(target, backup, ['collectionData']).blockers.includes('backup_collection_config_required'));
  const corrupted = structuredClone(backup);
  const identified = corrupted.sections.collectionRecords.find(record => record.identityKey)!;
  identified.identityKey = `sha256:${'0'.repeat(64)}`;
  assert.deepEqual(importer.preview(target, signed(corrupted), options.sections).blockers, ['backup_collection_data_invalid']);
  const colliding = structuredClone(backup);
  const duplicate = colliding.sections.collectionRecords.find(record => record.data.serial === 'serial-A')!;
  colliding.sections.collectionRecords.push({ ...duplicate, id: randomUUID(), identityKey: null });
  assert.deepEqual(importer.preview(target, signed(colliding), options.sections).blockers, ['backup_collection_data_invalid']);

  const configOnly = { ...options, requestId: 'restore-fixture-config', sections: ['collectionConfig'] as const };
  await assert.rejects(importer.apply(changed, backup, options), { code: 'backup_preflight_required' });
  await operations.dryRunImport(changed, backup, ['collectionConfig']);
  await assert.rejects(importer.apply(changed, backup, options), { code: 'backup_preflight_required' });
  const preliminary = await importer.apply(target, backup, { ...configOnly, sections: [...configOnly.sections] });
  const restored = await importer.apply(target, backup, options);
  assert.equal(restored.alreadyApplied, false);
  assert.deepEqual(restored.mappings.collectionDatasets, preliminary.mappings.collectionDatasets);
  assert.deepEqual(restored.mappings.collectionTasks, preliminary.mappings.collectionTasks);
  assert.deepEqual((await importer.apply(target, backup, options)).mappings, restored.mappings);
  assert.equal((await importer.apply(target, backup, { ...options, requestId: 'restore-fixture-replay' })).alreadyApplied, true);

  const importedDataset = restored.mappings.collectionDatasets[0].importedId;
  const importedTask = restored.mappings.collectionTasks[0].importedId;
  const history = restored.mappings.collectionHistoryTasks![0];
  assert.equal(history.sourceId, bound.taskId);
  assert.equal((await collection.getTask(target, importedTask)).enabled, false);
  const historyTask = await collection.getTask(target, history.importedId);
  assert.equal(historyTask.enabled, false);
  assert.equal(historyTask.historyOnly, true);
  await assert.rejects(collection.updateTask(target, history.importedId, { enabled: true }), { code: 'collection_restore_history_only' });
  await assert.rejects(collection.startRun(target, history.importedId, { idempotencyKey: 'start-old' }), { code: 'collection_restore_history_only' });
  const runs = new Map(restored.mappings.collectionRuns!.map(run => [run.sourceId, run.importedId]));
  const historyRunId = runs.get(recoverable.runId)!;
  const historyRun = await collection.getRun(target, historyRunId);
  assert.equal(historyRun.status, 'stopped');
  assert.equal(historyRun.historyOnly, true);
  assert.deepEqual(historyRun.sourceRuns, []);
  await assert.rejects(collection.resumeRun(target, historyRunId), { code: 'collection_restore_history_only' });
  assert.deepEqual(await collection.dispatchPending(async () => assert.fail('Restored history must create no work')), { reconciled: 0, dispatched: 0 });
  assert.equal((await repo.listTasks(target)).length, 0);

  const storedRecords = (await collection.listRecords(target, importedDataset, { includeDeleted: true })).items;
  const restoredKeep = storedRecords.find(row => row.data.code === 'keep')!;
  assert.equal(restoredKeep.identityKey, `sha256:${hash([importedDataset, { source: 'A', code: 'keep' }])}`);
  assert.equal(restoredKeep.data.note, 'updated');
  assert.equal(restoredKeep.firstSeenRunId, runs.get(first.runId));
  assert.equal(restoredKeep.lastSeenRunId, runs.get(next.runId));
  assert.equal((await collection.listRecords(target, importedDataset, { runId: runs.get(first.runId) })).items[0].recordId, restoredKeep.recordId);
  assert.equal((await collection.listRecords(target, importedDataset, { runId: runs.get(next.runId) })).items[0].recordId, restoredKeep.recordId);
  assert.ok(storedRecords.find(row => row.data.code === 'deleted')?.deletedAt);
  assert.equal(storedRecords.filter(row => row.data.code === 'append' && !row.identityKey).length, 3);
  assert.equal(storedRecords.find(row => row.data.serial === 'free-serial' && !row.deletedAt)?.sourceUrl, null);
  assert.equal((await collection.exportCsv(target, importedDataset, { runId: historyRunId })).rows, 3);
  const exported = await operations.exportBackup(target);
  assert.equal(exported.sections.collectionTasks.find(row => row.id === history.importedId)?.requiresRebind, true);
  assert.equal(exported.sections.collectionRecords.filter(row => row.sourceUrl === null).length, 1);

  const duplicateAttempt = await collection.updateTask(target, importedTask, { enabled: true });
  const normalWrite = await collect(target, duplicateAttempt.taskId, 'fresh-run', [{ ...keep, note: 'updated' },
    { source: 'new', code: 'new', serial: 'serial-A' }, { ...deleted, serial: 'new-serial' }]);
  assert.equal(normalWrite.counts.duplicates, 2);
  assert.equal(normalWrite.counts.inserted, 1);
  assert.equal((await collection.listRecords(target, importedDataset)).items.length, 5);

  await operations.dryRunImport(changed, backup, options.sections);
  const changedConfig = await importer.apply(changed, backup, { ...configOnly, sections: [...configOnly.sections] });
  await collection.updateTask(changed, changedConfig.mappings.collectionTasks[0].importedId, { name: 'Edited later' });
  await assert.rejects(importer.apply(changed, backup, options), { code: 'backup_collection_config_not_pristine' });
  assert.equal((await collection.listRuns(changed)).total, 0);
  assert.equal((await collection.listRecords(changed, changedConfig.mappings.collectionDatasets[0].importedId)).items.length, 0);

  await operations.dryRunImport(fresh, backup, options.sections);
  const concurrent = await Promise.all([importer.apply(fresh, backup, options),
    importer.apply(fresh, backup, { ...options, requestId: 'restore-fixture-concurrent' })]);
  assert.deepEqual(concurrent.map(result => result.alreadyApplied).sort(), [false, true]);
  assert.deepEqual(concurrent[0].mappings, concurrent[1].mappings);
  assert.equal((await collection.listDatasets(fresh)).length, 1);
  assert.equal((await collection.listRuns(fresh)).total, 3);
  assert.equal((await repo.listTasks(fresh)).length, 0);
});
