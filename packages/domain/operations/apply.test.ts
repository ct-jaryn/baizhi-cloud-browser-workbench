import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import type { Principal } from '../../contracts/index.ts';
import { AutomationStore } from '../automation/index.ts';
import { CollectionStore } from '../collection/index.ts';
import { OperationsImportStore } from './apply.ts';
import type { ConfigImportOptions } from './apply.ts';
import { OperationsStore } from './index.ts';
import { parseBackup, stableHash } from './manifest.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const source: Principal = { orgId: 'original', actorId: 'operator', role: 'admin' };
const target: Principal = { orgId: 'destination', actorId: 'operator', role: 'admin' };

test('safe operations config apply remaps completed dry-run sections and leaves every resource inactive', { skip }, async t => {
  const schema = `jaryn_apply_${randomUUID().replaceAll('-', '')}`;
  const control = new pg.Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  for (const migration of ['../../storage/001-foundation.sql', '../../storage/002-external-access.sql', '../automation/003-automation.sql',
    '../collection/004-collection.sql', '../publishing/store/005-publishing.sql', '../assets/006-assets.sql', './009-operations.sql', './011-operations-import.sql',
    '../automation/012-automation-variants.sql', '../automation/023-schedule-execution.sql', '../automation/045-schedule-loop.sql', './027-collection-data-restore.sql']) {
    await pool.query(await readFile(new URL(migration, import.meta.url), 'utf8'));
  }
  const ops = new OperationsStore(pool);
  const importer = new OperationsImportStore(pool);
  const model = { id: randomUUID(), revision: 8 };
  const automation = new AutomationStore(pool, { async validateModel(_principal, binding) { assert.deepEqual(binding, model); } });
  const collection = new CollectionStore(pool);
  const plan = { title: 'Inspect', goal: 'Read public website', timezone: 'Asia/Shanghai', cadence: { kind: 'interval', minutes: 10 } } as const;
  const originalPlan = await automation.create(source, { ...plan, taskModeId: 'toutiao' });
  const linkedPlan = await automation.create(source, { ...plan, title: 'Profile-bound', profileId: 'private-profile-id' });
  const variants = [{ title: 'First', goal: 'Read the first article', taskModeId: 'weibo' },
    { title: 'Second', goal: 'Read the second article', taskModeId: null }];
  const groupedPlan = await automation.create(source, { ...plan, title: 'Group', rotation: 'fanout', variants });
  const linkedGroup = await automation.create(source, { ...plan, title: 'Group with browser bindings', rotation: 'ordered',
    variants: [{ ...variants[0], profileId: 'private-variant-profile' }, { ...variants[1], egressLineId: 'private-variant-egress' }] });
  const modelPlan = await automation.create(source, { ...plan, title: 'Plan with model binding', model });
  const modelGroup = await automation.create(source, { ...plan, title: 'Group with model binding',
    variants: [{ ...variants[0], model }, { ...variants[1], model: null }] });
  const batch = await automation.runNow(source, groupedPlan.id, 'snapshot-batch');
  const secondRun = (await automation.listRuns(source, groupedPlan.id)).find(run => run.variant?.index === 1);
  assert.ok(secondRun);
  await pool.query("UPDATE cloud_schedule_runs SET status='cancelled' WHERE id=$1", [secondRun.id]);
  const deletedPlan = await automation.create(source, { ...plan, title: 'Deleted' });
  await automation.remove(source, deletedPlan.id);
  const dataset = await collection.createDataset(source, { name: 'Colors', dedupeFields: ['label'] });
  const definition = [{ name: 'label', type: 'string' as const, required: true }, { name: 'count', type: 'number' as const }];
  await collection.createSchema(source, dataset.datasetId, { fields: definition });
  await collection.createSchema(source, dataset.datasetId, { fields: [...definition, { name: 'flag', type: 'boolean' }] });
  const configured = { name: 'Gather', datasetId: dataset.datasetId, entryUrls: ['https://example.com/x'], instructions: 'List visible colors' };
  const originalTask = await collection.createTask(source, configured);
  const linkedTask = await collection.createTask(source, { ...configured, name: 'Profile-bound collection', egressLineId: 'private-egress-id' });
  const existingPlan = await automation.create(target, { ...plan, title: 'Existing target' });
  const backup = await ops.exportBackup(source);
  assert.equal(backup.sections.schedules.find(schedule => schedule.id === linkedPlan.id)?.requiresRebind, true);
  assert.equal(backup.sections.schedules.find(schedule => schedule.id === originalPlan.id)?.taskModeId, 'toutiao');
  assert.equal(backup.sections.schedules.find(schedule => schedule.id === modelPlan.id)?.requiresRebind, true);
  const exportedModelGroup = backup.sections.schedules.find(schedule => schedule.id === modelGroup.id);
  assert.equal(exportedModelGroup?.requiresRebind, true);
  assert.deepEqual(exportedModelGroup?.variants?.map(variant => variant.requiresRebind), [true, false]);
  assert.equal(JSON.stringify(backup).includes(model.id), false);
  assert.equal(backup.sections.collectionTasks.find(task => task.id === linkedTask.taskId)?.requiresRebind, true);
  const group = backup.sections.schedules.find(schedule => schedule.id === groupedPlan.id);
  assert.equal(group?.rotation, 'fanout');
  assert.deepEqual(group?.variants, variants.map(variant => ({ ...variant, requiresRebind: false })));
  const boundGroup = backup.sections.schedules.find(schedule => schedule.id === linkedGroup.id);
  assert.equal(boundGroup?.requiresRebind, true);
  assert.deepEqual(boundGroup?.variants, variants.map(variant => ({ ...variant, requiresRebind: true })));
  assert.doesNotMatch(JSON.stringify(backup), /private-profile-id|private-egress-id|private-variant-profile|private-variant-egress|profileId|egressLineId/);
  const history = backup.sections.scheduleRuns.map(run => ({ id: run.id, variant: run.variant, batch: run.batch }));
  assert.deepEqual(history, [{ id: secondRun.id, variant: { index: 1, title: variants[1].title }, batch: { id: batch.id, size: 2 } }]);
  const { integrity: _integrity, ...tampered } = structuredClone(backup);
  const mismatched = tampered.sections.schedules.find(schedule => schedule.id === linkedGroup.id)!;
  mismatched.requiresRebind = false;
  assert.throws(() => parseBackup({ ...tampered, integrity: { algorithm: 'sha256', digest: stableHash(tampered) } }), { code: 'backup_invalid' });
  const options: ConfigImportOptions = { confirm: true, expectedDigest: backup.integrity.digest, requestId: 'fixture-apply-1', sections: ['schedules','collectionConfig'] };
  assert.deepEqual(importer.preview(target, backup, options.sections), { digest: backup.integrity.digest, sections: ['collectionConfig','schedules'],
    eligible: true, blockers: [], counts: { schedules: 2, collectionDatasets: 1, collectionSchemas: 2, collectionTasks: 1 },
    skipped: ['deleted_schedules_excluded','schedules_require_browser_rebind','collection_tasks_require_browser_rebind'] });
  await assert.rejects(importer.apply({ ...target, role: 'external' }, backup, options), { code: 'permission_denied' });
  await assert.rejects(importer.apply(target, backup, options), { code: 'backup_preflight_required' });
  await ops.dryRunImport(source, backup);
  await assert.rejects(importer.apply(target, backup, options), { code: 'backup_preflight_required' });
  const dryRun = await ops.dryRunImport(target, backup);
  assert.equal(dryRun.digest, options.expectedDigest);
  await assert.rejects(importer.apply({ ...target, actorId: 'other-operator' }, backup, options), { code: 'backup_preflight_required' });
  await assert.rejects(importer.apply(target, backup, { ...options, expectedDigest: '0'.repeat(64) }), { code: 'backup_digest_changed' });

  await pool.query(`CREATE FUNCTION deny_fixture_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced rollback'; END $$;
    CREATE TRIGGER deny_fixture_insert BEFORE INSERT ON cloud_schedules FOR EACH ROW EXECUTE FUNCTION deny_fixture_insert();`);
  await assert.rejects(importer.apply(target, backup, options), /forced rollback/);
  assert.equal((await collection.listDatasets(target)).length, 0);
  await pool.query('DROP TRIGGER deny_fixture_insert ON cloud_schedules');

  const [result, replay] = await Promise.all([importer.apply(target, backup, options), importer.apply(target, backup, options)]);
  assert.equal([result, replay].filter(receipt => !receipt.alreadyApplied).length, 1);
  assert.deepEqual(replay.mappings, result.mappings);
  assert.equal(result.mappings.collectionTasks[0].sourceId, originalTask.taskId);
  const importedPlanMapping = result.mappings.schedules.find(mapping => mapping.sourceId === originalPlan.id);
  assert.ok(importedPlanMapping);
  const importedPlan = await automation.get(target, importedPlanMapping.importedId);
  assert.equal(importedPlan?.enabled, false);
  assert.equal(importedPlan?.nextRunAt, undefined);
  assert.equal(importedPlan?.taskModeId, 'toutiao');
  assert.equal(await automation.get(source, importedPlan!.id), null);
  assert.equal((await automation.get(target, existingPlan.id))?.enabled, true);
  const importedGroupMapping = result.mappings.schedules.find(mapping => mapping.sourceId === groupedPlan.id);
  assert.ok(importedGroupMapping);
  const importedGroup = await automation.get(target, importedGroupMapping.importedId);
  assert.equal(importedGroup?.enabled, false);
  assert.equal(importedGroup?.nextRunAt, undefined);
  assert.equal(importedGroup?.rotation, 'fanout');
  assert.deepEqual(importedGroup?.variants, variants);
  assert.deepEqual(await automation.listRuns(target, importedGroupMapping.importedId), []);
  assert.equal(result.mappings.schedules.some(mapping => mapping.sourceId === linkedGroup.id), false);
  assert.equal(result.mappings.schedules.some(mapping => mapping.sourceId === modelPlan.id || mapping.sourceId === modelGroup.id), false);
  const importedTask = await collection.getTask(target, result.mappings.collectionTasks[0].importedId);
  assert.equal(importedTask.enabled, false);
  assert.equal(importedTask.datasetId, result.mappings.collectionDatasets[0].importedId);
  assert.deepEqual((await collection.listSchemas(target, importedTask.datasetId)).map(row => row.version), [2,1]);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM cloud_tasks')).rows[0].count, 0);

  const partial = await importer.apply(target, backup, { ...options, requestId: 'fixture-apply-2', sections: ['collectionConfig'] });
  assert.equal(partial.alreadyApplied, true);
  assert.deepEqual(partial.mappings.collectionTasks, result.mappings.collectionTasks);
  await assert.rejects(importer.apply(target, backup, { ...options, sections: ['schedules'] }), { code: 'idempotency_conflict' });
  await pool.query("UPDATE cloud_operations_audit SET created_at=clock_timestamp()-interval '31 minutes' WHERE org_id=$1 AND action='backup.dry_run'", [target.orgId]);
  assert.equal((await importer.apply(target, backup, options)).alreadyApplied, true);
  await assert.rejects(importer.apply(target, backup, { ...options, requestId: 'fixture-apply-3' }), { code: 'backup_preflight_required' });
  assert.equal((await ops.listAudit(target, { source: 'operations' })).items.filter(item => item.action === 'backup.applied').length, 1);

  await automation.create(source, { ...plan, title: 'Sensitive plan', goal: 'API key=hidden-secret' });
  const redacted = await ops.exportBackup(source);
  assert.ok(redacted.redactions > 0);
  assert.ok(importer.preview(target, redacted, options.sections).blockers.includes('backup_has_redactions'));
  await assert.rejects(importer.apply(target, redacted, { ...options, expectedDigest: redacted.integrity.digest }), { code: 'backup_import_blocked' });
});
