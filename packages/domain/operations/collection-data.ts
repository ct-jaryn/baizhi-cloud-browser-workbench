import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import { hash, normalizeRecord, validateCollectionUrl } from '../collection/data.ts';
import type { Field, RecordData } from '../collection/data.ts';
import type { BusinessBackup } from './manifest.ts';

type Sections = BusinessBackup['sections'];
type CollectionRun = Sections['collectionRuns'][number];
type CollectionRecord = Sections['collectionRecords'][number];
export type CollectionTask = Sections['collectionTasks'][number];
export type ImportMapping = { sourceId: string; importedId: string };
export type CollectionDataImport = {
  collectionRuns: ImportMapping[];
  collectionRecords: ImportMapping[];
  collectionHistoryTasks: ImportMapping[];
};
type PreparedRecord = CollectionRecord & { normalized: RecordData; uniqueValues: { field: string; value: string }[] };
export type PreparedCollectionData = { runs: CollectionRun[]; records: PreparedRecord[]; historyTasks: CollectionTask[] };
const invalidData = () => new AppError('backup_collection_data_invalid', '采集历史的字段值、去重摘要或唯一性有冲突。', 409);
const schemaKey = (datasetId: string, version: number) => `${datasetId}/${version}`;

// Match CollectionStore's upsert and independent uniqueness semantics. The
// destination must hash its new dataset ID, while the source hash verifies the
// original identity. NULL identifies appended records and stays NULL on import.
function identity(dataset: string, dedupe: string[], data: RecordData) {
  return `sha256:${hash([dataset, Object.fromEntries(dedupe.map(name => [name, data[name]]))])}`;
}

function unclaimed(seen: Set<string>, key: string) {
  if (seen.has(key)) throw invalidData();
  seen.add(key);
}

export function prepareCollectionData(input: Sections): PreparedCollectionData {
  const datasets = new Map(input.collectionDatasets.map(dataset => [dataset.id, dataset]));
  const schemas = new Map(input.collectionSchemas.map(schema => [schemaKey(schema.datasetId, schema.version), schema.fields]));
  const taskIds = new Set(input.collectionRuns.map(run => run.taskId));
  const identities = new Set<string>();
  const uniqueValues = new Set<string>();
  const records = input.collectionRecords.map(row => {
    const dedupe = datasets.get(row.datasetId)!.dedupeFields;
    const fields: Field[] = schemas.get(schemaKey(row.datasetId, row.schemaVersion))!;
    const normalized = normalizeRecord(row.data, fields, dedupe);
    if (!normalized) throw invalidData();
    const contentHash = hash(normalized);
    if (row.contentHash !== `sha256:${contentHash}` || hash(row.data) !== contentHash) throw invalidData();
    if (row.identityKey !== null) {
      if (row.identityKey !== identity(row.datasetId, dedupe, normalized)) throw invalidData();
      // A tombstone retains its composite identity just like a live row.
      unclaimed(identities, `${row.datasetId}/${row.identityKey}`);
    }
    if (row.sourceUrl !== null) validateCollectionUrl(row.sourceUrl);
    // A deleted record has released its independent unique reservations.
    const keys = row.deletedAt ? [] : fields.filter(field => field.unique && normalized[field.name] !== null && normalized[field.name] !== '')
      .map(field => ({ field: field.name, value: hash(normalized[field.name]) }));
    for (const key of keys) unclaimed(uniqueValues, `${row.datasetId}/${key.field}/${key.value}`);
    return { ...row, normalized, uniqueValues: keys };
  });
  const historyTasks = input.collectionTasks.filter(task => taskIds.has(task.id) && task.requiresRebind !== false);
  return { runs: input.collectionRuns, records, historyTasks };
}

export async function insertCollectionData(db: PoolClient, principal: Principal, input: Sections, prepared: PreparedCollectionData,
  datasets: ImportMapping[], tasks: ImportMapping[], insertHistoryTask: (task: CollectionTask, datasetId: string) => Promise<ImportMapping>,
): Promise<CollectionDataImport> {
  const datasetIds = new Map(datasets.map(mapping => [mapping.sourceId, mapping.importedId]));
  const historyTasks: ImportMapping[] = [];
  for (const task of prepared.historyTasks) historyTasks.push(await insertHistoryTask(task, datasetIds.get(task.datasetId)!));
  const taskIds = new Map([...tasks, ...historyTasks].map(mapping => [mapping.sourceId, mapping.importedId]));
  const runIds = new Map(prepared.runs.map(run => [run.id, randomUUID()]));
  const records: ImportMapping[] = [];
  for (let index = 0; index < prepared.runs.length; index += 250) {
    const rows = prepared.runs.slice(index, index + 250).map(run => ({
      id: runIds.get(run.id), task_id: taskIds.get(run.taskId), dataset_id: datasetIds.get(run.datasetId), schema_version: run.schemaVersion,
      status: run.status === 'recoverable' ? 'stopped' : run.status, created_at: run.createdAt, updated_at: run.updatedAt,
      ended_at: run.endedAt ?? run.updatedAt,
    }));
    const result = await db.query(`INSERT INTO cloud_collection_runs (id,org_id,actor_id,task_id,dataset_id,schema_version,idempotency_key,task_snapshot,
      schema_snapshot,dedupe_fields,status,created_at,updated_at,ended_at,history_only)
      SELECT r.id,$1,$2,r.task_id,r.dataset_id,r.schema_version,'restored:'||r.id::text,t.config,s.fields,d.dedupe_fields,
        r.status,r.created_at,r.updated_at,r.ended_at,true
      FROM jsonb_to_recordset($3::jsonb) AS r(id uuid,task_id uuid,dataset_id uuid,schema_version int,status text,
        created_at timestamptz,updated_at timestamptz,ended_at timestamptz)
      JOIN cloud_collection_tasks t ON t.org_id=$1 AND t.id=r.task_id AND t.dataset_id=r.dataset_id
      JOIN cloud_collection_datasets d ON d.org_id=$1 AND d.id=r.dataset_id
      JOIN cloud_collection_schemas s ON s.org_id=$1 AND s.dataset_id=r.dataset_id AND s.version=r.schema_version`,
    [principal.orgId, principal.actorId, JSON.stringify(rows)]);
    if (result.rowCount !== rows.length) throw invalidData();
  }

  const dedupes = new Map(input.collectionDatasets.map(dataset => [dataset.id, dataset.dedupeFields]));
  for (let index = 0; index < prepared.records.length; index += 250) {
    const unique: { record_id: string; dataset_id: string; field_name: string; value_hash: string }[] = [];
    const rows = prepared.records.slice(index, index + 250).map(record => {
      const id = randomUUID(), datasetId = datasetIds.get(record.datasetId)!;
      records.push({ sourceId: record.id, importedId: id });
      for (const key of record.uniqueValues) unique.push({ record_id: id, dataset_id: datasetId, field_name: key.field, value_hash: key.value });
      return { id, dataset_id: datasetId, schema_version: record.schemaVersion,
        identity_key: record.identityKey === null ? null : identity(datasetId, dedupes.get(record.datasetId)!, record.normalized),
        content_hash: record.contentHash, data: record.normalized, source_url: record.sourceUrl,
        first_seen_run_id: runIds.get(record.firstSeenRunId), last_seen_run_id: runIds.get(record.lastSeenRunId),
        created_at: record.createdAt, updated_at: record.updatedAt, deleted_at: record.deletedAt };
    });
    await db.query(`INSERT INTO cloud_collection_records (id,org_id,dataset_id,schema_version,identity_key,content_hash,data,source_url,
      first_seen_run_id,last_seen_run_id,created_at,updated_at,deleted_at)
      SELECT r.id,$1,r.dataset_id,r.schema_version,r.identity_key,r.content_hash,r.data,r.source_url,
        r.first_seen_run_id,r.last_seen_run_id,r.created_at,r.updated_at,r.deleted_at
      FROM jsonb_to_recordset($2::jsonb) AS r(id uuid,dataset_id uuid,schema_version int,identity_key text,content_hash text,data jsonb,source_url text,
        first_seen_run_id uuid,last_seen_run_id uuid,created_at timestamptz,updated_at timestamptz,deleted_at timestamptz)`, [principal.orgId, JSON.stringify(rows)]);
    if (unique.length) await db.query(`INSERT INTO cloud_collection_unique_values (org_id,dataset_id,field_name,value_hash,record_id)
      SELECT $1,v.dataset_id,v.field_name,v.value_hash,v.record_id
      FROM jsonb_to_recordset($2::jsonb) AS v(dataset_id uuid,field_name text,value_hash text,record_id uuid)`, [principal.orgId, JSON.stringify(unique)]);
  }
  return { collectionRuns: [...runIds].map(([sourceId, importedId]) => ({ sourceId, importedId })),
    collectionRecords: records, collectionHistoryTasks: historyTasks };
}
