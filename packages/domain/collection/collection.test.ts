import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import pg from 'pg';
import type { Principal, TaskInput } from '../../contracts/index.ts';
import { migrate, Repository } from '../../storage/index.ts';
import { normalizeRecord, normalizeSources, parseRecords, recordsToCsv } from './data.ts';
import { CollectionStore, collectionToolAllowed, validateCollectionUrl } from './index.ts';
import type { Field } from './index.ts';

const fields: Field[] = [
  { name: 'source', type: 'string', required: true }, { name: 'code', type: 'string', required: true },
  { name: 'label', type: 'string' }, { name: 'link', type: 'string', unique: true },
  { name: 'count', type: 'number', minimum: 0 }, { name: 'when', type: 'datetime' },
];
const tenant: Principal = { orgId: 'collection-fixture', actorId: 'admin', role: 'admin' };

test('collection validates source scope, model rows and formula-safe CSV', () => {
  assert.deepEqual(normalizeSources(['https://EXAMPLE.com/a', 'https://example.com/a']), { entryUrls: ['https://example.com/a'], allowedHosts: ['example.com'] });
  for (const url of ['http://127.0.0.1/', 'http://[fd00::1]/', 'http://[::ffff:127.0.0.1]/', 'https://admin@exam.ple/', 'https://cache.local/']) {
    assert.throws(() => validateCollectionUrl(url), { code: 'invalid_collection_url' });
  }
  assert.throws(() => validateCollectionUrl('https://example.com:8080/', ['example.com']), { code: 'collection_host_denied' });
  assert.equal(collectionToolAllowed('evaluate_js'), false);
  assert.equal(collectionToolAllowed('click'), false);
  assert.equal(collectionToolAllowed('read_page'), true);
  assert.equal(normalizeRecord({ source: 'x', code: '1', count: -1 }, fields, ['source', 'code']), null);
  assert.equal(normalizeRecord({ source: 'x', code: '1', other: false }, fields, ['source', 'code']), null);
  assert.equal(normalizeRecord({ source: 'x', code: ' ' }, fields, ['source', 'code']), null);
  const data = normalizeRecord({ source: 'Ａ', code: ' 1 ', count: 0, when: '2026-01-16T08:00:00+08:00', label: ' =1,2' }, fields, ['source', 'code']);
  assert.equal(data?.source, 'A');
  assert.equal(data?.when, '2026-01-16T00:00:00.000Z');
  assert.match(recordsToCsv([data!], fields), /"'=1,2"/);
  assert.equal(parseRecords('```json\n[]\n```'), null);
  assert.deepEqual(parseRecords('[]'), []);
});

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';

async function fixture(t: TestContext) {
  const schema = `jaryn_collection_${randomUUID().replaceAll('-', '')}`;
  const control = new pg.Pool({ connectionString });
  await control.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await control.end(); }
  });
  await migrate(pool);
  const repo = new Repository(pool);
  const store = new CollectionStore(pool);
  const createWorkbench = (input: TaskInput, actor: Principal) => repo.createTask(actor, input);
  const finish = async (contents: unknown[], status: 'done' | 'unknown' = 'done') => {
    const job = await repo.claimJob('fixture-worker', 25, 10);
    assert.ok(job);
    assert.ok(await store.executionFor({ orgId: job.orgId, actorId: tenant.actorId, taskId: job.taskId }));
    await repo.completeJob(job, {}, { taskStatus: status, summary: JSON.stringify(contents) });
    return job.taskId;
  };
  return { pool, repo, store, createWorkbench, finish };
}

test('collection freezes schema, sequentially dispatches one job per source and records quality', { skip }, async t => {
  const { store, repo, finish, createWorkbench } = await fixture(t);
  const dataset = await store.createDataset(tenant, { name: 'Sources', dedupeFields: ['source', 'code'] });
  await assert.rejects(store.getDataset({ ...tenant, orgId: 'other' }, dataset.datasetId), { code: 'collection_not_found' });
  await assert.rejects(store.listDatasets({ ...tenant, role: 'external' }), { code: 'permission_denied' });
  const schema = await store.createSchema(tenant, dataset.datasetId, { fields }, 0);
  await assert.rejects(store.createSchema(tenant, dataset.datasetId, { fields }, 0), { code: 'schema_version_conflict' });
  await assert.rejects(store.createSchema(tenant, dataset.datasetId, { fields: [...fields.slice(0, 3), { name: 'link', type: 'string' }, ...fields.slice(4)] }, 1), { code: 'unique_field_changed' });
  const config = await store.createTask(tenant, { datasetId: dataset.datasetId, name: 'Collection', schemaVersion: schema.version,
    entryUrls: ['https://example.com/a', 'https://example.com/b'], maxRecordsPerRun: 20 });
  await assert.rejects(store.updateTask(tenant, config.taskId, { name: 'Other' }, 100), { code: 'collection_changed' });
  const run = await store.startRun(tenant, config.taskId, { idempotencyKey: 'fixed' });
  assert.equal((await store.startRun(tenant, config.taskId, { idempotencyKey: 'fixed' })).runId, run.runId);
  await assert.rejects(store.startRun(tenant, config.taskId, { idempotencyKey: 'parallel' }), { code: 'run_in_progress' });
  await store.createSchema(tenant, dataset.datasetId, { fields: [...fields, { name: 'added', type: 'boolean' }] }, 1);
  const firstDispatch = await Promise.all([store.dispatchPending(createWorkbench), store.dispatchPending(createWorkbench)]);
  assert.equal(firstDispatch.reduce((sum, item) => sum + item.dispatched, 0), 1);
  assert.equal((await repo.listTasks(tenant)).length, 1);
  const first = await finish([{ source: 'Ａ', code: '1', link: 'https://example.com/1', label: '=SUM(1,2)' },
    { source: 'B', code: '2', link: 'https://example.com/1' }, { source: 'missing code' }]);
  assert.deepEqual(await store.dispatchPending(createWorkbench), { dispatched: 1, reconciled: 1 });
  await finish([{ source: 'A', code: '1', link: 'https://example.com/1', label: '=SUM(1,2)' },
    { source: 'A', code: '1', link: 'https://example.com/1', label: '+changed' }, { source: 'A', code: '2', label: 'second record' }]);
  assert.deepEqual(await store.dispatchPending(createWorkbench), { dispatched: 0, reconciled: 1 });
  const settled = await store.getRun(tenant, run.runId);
  assert.equal(settled.status, 'completed');
  assert.equal(settled.sourceRuns[0].agentRunId, first);
  assert.deepEqual(settled.counts, { processedSources: 2, discovered: 6, inserted: 2, updated: 1, duplicates: 2, invalid: 1, errors: 0 });
  const filtered = await store.listRecords(tenant, dataset.datasetId, { runId: run.runId, fields: { source: 'A' }, limit: 1 });
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.hasMore, true);
  const csv = await store.exportCsv(tenant, dataset.datasetId);
  assert.equal(csv.schemaVersion, 2);
  assert.equal(csv.rows, 2);
  assert.match(csv.csv, /'\+changed/);
  assert.match(csv.csv.split('\r\n')[0], /added$/);
  await assert.rejects(store.deleteRecords(tenant, dataset.datasetId, {}), { code: 'collection_record_filter_required' });
  await store.deleteRecords(tenant, dataset.datasetId, { recordId: filtered.items[0].recordId });
  assert.equal((await store.listRecords(tenant, dataset.datasetId)).items.length, 1);
  assert.equal((await store.listRecords(tenant, dataset.datasetId, { includeDeleted: true })).items.length, 2);
});

test('collection finds the original workbench job after a lost receipt and resumes an interrupted source', { skip }, async t => {
  const { pool, store, repo, finish, createWorkbench } = await fixture(t);
  const dataset = await store.createDataset(tenant, { name: 'Sources', dedupeFields: ['source'] });
  await store.createSchema(tenant, dataset.datasetId, { fields });
  const config = await store.createTask(tenant, { datasetId: dataset.datasetId, name: 'Recovery', entryUrls: ['https://example.com/a', 'https://example.com/b'] });
  const run = await store.startRun(tenant, config.taskId, { idempotencyKey: 'fixed' });
  await store.dispatchPending(async (input, principal) => {
    const { task } = await createWorkbench(input, principal);
    assert.ok(await store.executionFor({ orgId: tenant.orgId, actorId: tenant.actorId, taskId: task.id }));
    throw new Error('Lost receipt');
  });
  await pool.query("UPDATE cloud_collection_sources SET dispatch_until=clock_timestamp()-interval '1 second' WHERE status='dispatching'");
  assert.equal((await store.dispatchPending(createWorkbench)).dispatched, 1);
  assert.equal((await repo.listTasks(tenant)).length, 1);
  await finish([], 'unknown');
  await store.dispatchPending(createWorkbench);
  assert.equal((await store.getRun(tenant, run.runId)).status, 'recoverable');
  const resumed = await store.resumeRun(tenant, run.runId);
  assert.equal(resumed.runId, run.runId);
  assert.equal(resumed.sourceRuns[0].attempt, 2);
  assert.equal(resumed.sourceRuns[1].attempt, 1);
  assert.equal((await store.stopRun(tenant, run.runId)).status, 'stopped');
  assert.equal((await store.dispatchPending(createWorkbench)).dispatched, 0);
});
