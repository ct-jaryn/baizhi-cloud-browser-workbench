import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal, Task, TaskInput, TaskStatus } from '../../contracts/index.ts';
import { dedupeFieldNames, hash, invalid, normalizeRecord, normalizeSources, parseRecords, recordsToCsv, text, validateFields } from './data.ts';
import type { Field, RecordData } from './data.ts';

export { collectionToolAllowed, validateCollectionUrl } from './data.ts';
export type { Field, FieldType, RecordData } from './data.ts';

export type WritePolicy = 'insert_only' | 'upsert' | 'append';
export type RunStatus = 'pending' | 'running' | 'stopping' | 'completed' | 'partial' | 'failed' | 'recoverable' | 'stopped';
export interface DatasetInput { name: string; description?: string; dedupeFields: string[] }
export interface Dataset extends DatasetInput { datasetId: string; description: string; currentSchemaVersion: number; revision: number; createdAt: string; updatedAt: string }
export interface Schema { datasetId: string; version: number; fields: Field[]; schemaHash: string; createdAt: string }
export interface CollectionTaskInput {
  datasetId: string; name: string; schemaVersion?: number; entryUrls: string[]; allowedHosts?: string[]; instructions?: string;
  writePolicy?: WritePolicy; enabled?: boolean; maxRecordsPerRun?: number; profileId?: string; egressLineId?: string;
}
type TaskConfig = {
  name: string; entryUrls: string[]; allowedHosts: string[]; instructions: string; writePolicy: WritePolicy;
  enabled: boolean; maxRecordsPerRun: number; profileId?: string; egressLineId?: string;
};
export interface CollectionTask extends TaskConfig {
  taskId: string; datasetId: string; schemaVersion: number; revision: number; createdAt: string; updatedAt: string; historyOnly?: true;
}
export type Counts = { processedSources: number; discovered: number; inserted: number; updated: number; duplicates: number; invalid: number; errors: number };
type SourceStatus = 'pending' | 'dispatching' | 'running' | 'completed' | 'failed' | 'stopped';
export interface CollectionSource {
  sourceIndex: number; sourceUrl: string; status: SourceStatus; attempt: number; agentRunId?: string; counts: Counts;
  failureCode?: string; startedAt?: string; endedAt?: string;
}
export interface CollectionRun {
  runId: string; taskId: string; datasetId: string; schemaVersion: number; status: RunStatus; createdAt: string; updatedAt: string; endedAt?: string;
  checkpoint: { nextSourceIndex: number }; sourceRuns: CollectionSource[]; counts: Counts; historyOnly?: true;
}
export interface CollectionRecord {
  recordId: string; datasetId: string; schemaVersion: number; identityKey?: string; contentHash: string; data: RecordData;
  sourceUrl: string | null; firstSeenRunId: string; lastSeenRunId: string; createdAt: string; updatedAt: string; deletedAt?: string;
}
export interface RecordOptions {
  limit?: number; offset?: number; runId?: string; sourceUrl?: string; includeDeleted?: boolean;
  identityKey?: string; from?: string; to?: string; fields?: Record<string, unknown>;
}
export interface CollectionExecution {
  runId: string; sourceUrl: string; allowedHosts: string[]; fields: Field[];
  maxRecords: number; stopRequested: boolean;
}
export type CollectionDispatch = (input: TaskInput, principal: Principal) => Promise<{ task: Task }>;
export type StopTask = (principal: Principal, taskId: string, requestId: string) => Promise<unknown>;

type DatasetRow = { id: string; name: string; description: string; dedupe_fields: string[]; current_schema_version: number; revision: number; created_at: Date; updated_at: Date };
type SchemaRow = { dataset_id: string; version: number; fields: Field[]; schema_hash: string; created_at: Date };
type TaskRow = { id: string; dataset_id: string; schema_version: number; config: TaskConfig; revision: number; created_at: Date; updated_at: Date; history_only: boolean };
type RunRow = { id: string; org_id: string; actor_id: string; task_id: string; dataset_id: string; schema_version: number;
  task_snapshot: TaskConfig; schema_snapshot: Field[]; dedupe_fields: string[]; status: RunStatus; created_at: Date; updated_at: Date; ended_at: Date | null; history_only: boolean };
type SourceRow = { id: string; org_id: string; run_id: string; source_index: number; source_url: string; status: SourceStatus; attempt: number;
  task_key: string; workbench_task_id: string | null; dispatch_lease: string | null; counts: Partial<Counts>;
  failure_code: string | null; started_at: Date | null; ended_at: Date | null };
type DispatchRow = SourceRow & { actor_id: string; task_snapshot: TaskConfig; schema_snapshot: Field[]; record_limit: number; stopping: boolean };
type RecordRow = { id: string; dataset_id: string; schema_version: number; identity_key: string | null; content_hash: string; data: RecordData; source_url: string | null;
  first_seen_run_id: string; last_seen_run_id: string; created_at: Date; updated_at: Date; deleted_at: Date | null };

const ID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const ACTIVE = new Set<RunStatus>(['pending', 'running', 'stopping']);
const POLICIES = new Set<WritePolicy>(['insert_only', 'upsert', 'append']);
const emptyCounts = (): Counts => ({ processedSources: 0, discovered: 0, inserted: 0, updated: 0, duplicates: 0, invalid: 0, errors: 0 });
const notFound = () => new AppError('collection_not_found', '采集资源不存在或无权访问。', 404);
const historyOnly = () => new AppError('collection_restore_history_only', '这是导入的只读采集历史。如需重新采集，请新建采集配置。', 409);

function authorize(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '当前身份未获得工作区采集权限。', 403);
}

function checkedId(value: string): string {
  if (typeof value !== 'string' || !ID.test(value)) throw notFound();
  return value;
}

function current(expected: number | undefined, actual: number, code = 'collection_changed') {
  if (expected !== undefined && expected !== actual) throw new AppError(code, '采集配置已变化，请刷新后重试。', 409);
}

function page(length = 100, offset = 0, max = 500) {
  if (!Number.isInteger(length) || length < 1 || !Number.isInteger(offset) || offset < 0 || offset > 1_000_000) return invalid('采集分页参数无效。');
  return { length: Math.min(length, max), offset };
}

function datasetView(row: DatasetRow): Dataset {
  return { datasetId: row.id, name: row.name, description: row.description, dedupeFields: row.dedupe_fields, currentSchemaVersion: row.current_schema_version,
    revision: row.revision, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() };
}

function schemaView(row: SchemaRow): Schema {
  return { datasetId: row.dataset_id, version: row.version, fields: row.fields, schemaHash: row.schema_hash, createdAt: row.created_at.toISOString() };
}

function taskView(row: TaskRow): CollectionTask {
  return { ...row.config, taskId: row.id, datasetId: row.dataset_id, schemaVersion: row.schema_version, revision: row.revision,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), ...(row.history_only ? { historyOnly: true } : {}) };
}

function sourceView(row: SourceRow): CollectionSource {
  return { sourceIndex: row.source_index, sourceUrl: row.source_url, status: row.status, attempt: row.attempt,
    counts: { ...emptyCounts(), ...row.counts }, ...(row.workbench_task_id ? { agentRunId: row.workbench_task_id } : {}),
    ...(row.failure_code ? { failureCode: row.failure_code } : {}), ...(row.started_at ? { startedAt: row.started_at.toISOString() } : {}),
    ...(row.ended_at ? { endedAt: row.ended_at.toISOString() } : {}) };
}

function runView(row: RunRow, sources: SourceRow[]): CollectionRun {
  const children = sources.filter(source => source.run_id === row.id).map(sourceView);
  const counts = emptyCounts();
  for (const source of children) for (const key of Object.keys(counts) as (keyof Counts)[]) counts[key] += source.counts[key];
  return { runId: row.id, taskId: row.task_id, datasetId: row.dataset_id, schemaVersion: row.schema_version, status: row.status,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), ...(row.ended_at ? { endedAt: row.ended_at.toISOString() } : {}),
    checkpoint: { nextSourceIndex: children.find(source => source.status !== 'completed' && source.status !== 'failed')?.sourceIndex ?? children.length },
    sourceRuns: children, counts, ...(row.history_only ? { historyOnly: true } : {}) };
}

function recordView(row: RecordRow): CollectionRecord {
  return { recordId: row.id, datasetId: row.dataset_id, schemaVersion: row.schema_version, contentHash: row.content_hash, data: row.data,
    sourceUrl: row.source_url, firstSeenRunId: row.first_seen_run_id, lastSeenRunId: row.last_seen_run_id,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    ...(row.identity_key ? { identityKey: row.identity_key } : {}), ...(row.deleted_at ? { deletedAt: row.deleted_at.toISOString() } : {}) };
}

function parseConfig(input: CollectionTaskInput): TaskConfig {
  const writePolicy = input.writePolicy ?? 'upsert', maxRecordsPerRun = input.maxRecordsPerRun ?? 1000;
  if (!POLICIES.has(writePolicy) || !Number.isSafeInteger(maxRecordsPerRun) || maxRecordsPerRun < 1 || maxRecordsPerRun > 10_000 ||
      input.enabled !== undefined && typeof input.enabled !== 'boolean') return invalid('采集写入策略、记录数或启用状态无效。');
  return { name: text(input.name, '任务名称', 180), instructions: text(input.instructions, '采集指令', 12_000, true),
    ...normalizeSources(input.entryUrls, input.allowedHosts), writePolicy, enabled: input.enabled ?? true, maxRecordsPerRun,
    ...(input.profileId ? { profileId: text(input.profileId, '浏览器空间', 128) } : {}),
    ...(input.egressLineId ? { egressLineId: text(input.egressLineId, '出口线路', 128) } : {}) };
}

async function transact<T>(pool: Pool, callback: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const value = await callback(client); await client.query('COMMIT'); return value; }
  catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
}

async function datasetRow(db: Pool | PoolClient, orgId: string, id: string, lock = false): Promise<DatasetRow> {
  const result = await db.query<DatasetRow>(`SELECT * FROM cloud_collection_datasets WHERE org_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`, [orgId, checkedId(id)]);
  if (!result.rows[0]) throw notFound();
  return result.rows[0];
}

async function schemaRow(db: Pool | PoolClient, orgId: string, id: string, version: number): Promise<SchemaRow> {
  if (!Number.isSafeInteger(version) || version < 1) return invalid('请先配置采集字段版本。', 'schema_not_found');
  const result = await db.query<SchemaRow>('SELECT * FROM cloud_collection_schemas WHERE org_id=$1 AND dataset_id=$2 AND version=$3', [orgId, id, version]);
  if (!result.rows[0]) throw notFound();
  return result.rows[0];
}

async function taskRow(db: Pool | PoolClient, orgId: string, id: string, lock = false): Promise<TaskRow> {
  const result = await db.query<TaskRow>(`SELECT * FROM cloud_collection_tasks WHERE org_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`, [orgId, checkedId(id)]);
  if (!result.rows[0]) throw notFound();
  return result.rows[0];
}

async function runRow(db: Pool | PoolClient, orgId: string, id: string, lock = false): Promise<RunRow> {
  const result = await db.query<RunRow>(`SELECT * FROM cloud_collection_runs WHERE org_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`, [orgId, checkedId(id)]);
  if (!result.rows[0]) throw notFound();
  return result.rows[0];
}

async function sources(db: Pool | PoolClient, orgId: string, ids: string[]): Promise<SourceRow[]> {
  return (await db.query<SourceRow>('SELECT * FROM cloud_collection_sources WHERE org_id=$1 AND run_id=ANY($2::uuid[]) ORDER BY run_id,source_index', [orgId, ids])).rows;
}

async function updateRun(db: PoolClient, run: RunRow, status: RunStatus): Promise<RunRow> {
  const result = await db.query<RunRow>(`UPDATE cloud_collection_runs SET status=$3,updated_at=clock_timestamp(),
    ended_at=CASE WHEN $4::boolean THEN NULL WHEN status=$3 THEN ended_at ELSE clock_timestamp() END
    WHERE org_id=$1 AND id=$2 RETURNING *`, [run.org_id, run.id, status, ACTIVE.has(status)]);
  return result.rows[0];
}

function sourceKey(id: string, attempt: number) { return `collection-source:${id}:${attempt}`; }

function uniqueFields(fields: Field[]) { return fields.filter(field => field.unique).map(field => field.name).sort(); }

function collectionGoal(row: DispatchRow): string {
  return [
    '你执行的是只读网页采集任务。使用被授权的浏览器工具读取本条来源，不提交表单或修改网页。',
    `唯一来源入口：${row.source_url}`,
    row.task_snapshot.instructions,
    `仅返回合法 JSON 数组，不加代码围栏、解释或标题。每条记录只使用这些字段及类型：${JSON.stringify(row.schema_snapshot)}`,
    `提取不超过 ${row.record_limit} 条。只报告页面实际可见的数据；没有记录时返回 []。`,
  ].filter(Boolean).join('\n');
}

function addRecordFilter(orgId: string, datasetId: string, options: RecordOptions) {
  function time(value: string | undefined) {
    if (value === undefined) return null;
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return invalid('采集记录筛选时间无效。');
    return new Date(value);
  }
  const from = time(options.from), to = time(options.to);
  if (from && to && from > to) return invalid('采集记录筛选开始须早于结束时间。');
  const fields = options.fields;
  if (fields !== undefined && (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length > 50 || JSON.stringify(fields).length > 20_000)) {
    return invalid('字段筛选无效。');
  }
  const filter = `WHERE r.org_id=$1 AND r.dataset_id=$2 AND ($3::boolean OR r.deleted_at IS NULL)
    AND ($4::uuid IS NULL OR $4 IN (r.first_seen_run_id,r.last_seen_run_id)
      OR EXISTS (SELECT 1 FROM cloud_collection_sightings si WHERE si.record_id=r.id AND si.run_id=$4))
    AND ($5::text IS NULL OR r.source_url=$5) AND ($6::text IS NULL OR r.identity_key=$6)
    AND ($7::timestamptz IS NULL OR r.updated_at >= $7) AND ($8::timestamptz IS NULL OR r.updated_at <= $8)
    AND ($9::jsonb IS NULL OR NOT EXISTS (
      SELECT 1 FROM jsonb_each($9::jsonb) selected WHERE (r.data->selected.key) IS DISTINCT FROM selected.value
    ))`;
  return { filter, args: [orgId, datasetId, options.includeDeleted === true, options.runId ? checkedId(options.runId) : null,
    options.sourceUrl ?? null, options.identityKey ?? null, from, to, fields ? JSON.stringify(fields) : null] };
}

export class CollectionStore {
  private pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  async listDatasets(principal: Principal): Promise<Dataset[]> {
    authorize(principal);
    const result = await this.pool.query<DatasetRow>('SELECT * FROM cloud_collection_datasets WHERE org_id=$1 ORDER BY updated_at DESC,id', [principal.orgId]);
    return result.rows.map(datasetView);
  }

  async getDataset(principal: Principal, id: string): Promise<Dataset> {
    authorize(principal); return datasetView(await datasetRow(this.pool, principal.orgId, id));
  }

  async createDataset(principal: Principal, input: DatasetInput): Promise<Dataset> {
    authorize(principal);
    const result = await this.pool.query<DatasetRow>(`INSERT INTO cloud_collection_datasets (id,org_id,name,description,dedupe_fields)
      VALUES ($1,$2,$3,$4,$5) RETURNING *`, [randomUUID(), principal.orgId, text(input.name, '数据集名称', 180),
      text(input.description, '数据集说明', 2000, true), JSON.stringify(dedupeFieldNames(input.dedupeFields))]);
    return datasetView(result.rows[0]);
  }

  async updateDataset(principal: Principal, id: string, patch: Partial<Pick<DatasetInput, 'name' | 'description'>>, expectedRevision?: number): Promise<Dataset> {
    authorize(principal);
    return transact(this.pool, async client => {
      const row = await datasetRow(client, principal.orgId, id, true);
      current(expectedRevision, row.revision);
      const result = await client.query<DatasetRow>(`UPDATE cloud_collection_datasets SET name=$3,description=$4,revision=revision+1,updated_at=clock_timestamp()
        WHERE org_id=$1 AND id=$2 RETURNING *`, [principal.orgId, id, patch.name === undefined ? row.name : text(patch.name, '数据集名称', 180),
        patch.description === undefined ? row.description : text(patch.description, '数据集说明', 2000, true)]);
      return datasetView(result.rows[0]);
    });
  }

  async listSchemas(principal: Principal, id: string): Promise<Schema[]> {
    authorize(principal); await datasetRow(this.pool, principal.orgId, id);
    return (await this.pool.query<SchemaRow>('SELECT * FROM cloud_collection_schemas WHERE org_id=$1 AND dataset_id=$2 ORDER BY version DESC', [principal.orgId, id])).rows.map(schemaView);
  }

  async createSchema(principal: Principal, id: string, input: { fields: Field[] }, expectedVersion?: number): Promise<Schema> {
    authorize(principal);
    return transact(this.pool, async client => {
      const dataset = await datasetRow(client, principal.orgId, id, true);
      current(expectedVersion, dataset.current_schema_version, 'schema_version_conflict');
      const fields = validateFields(input.fields, dataset.dedupe_fields);
      // Changing the dedupe value's type would silently change record identity.
      if (dataset.current_schema_version) {
        const initial = await schemaRow(client, principal.orgId, id, 1);
        if (dataset.dedupe_fields.some(name => initial.fields.find(field => field.name === name)?.type !== fields.find(field => field.name === name)?.type)) {
          return invalid('去重字段类型须与数据集初始版本一致。', 'dedupe_field_type_changed');
        }
        if (JSON.stringify(uniqueFields(initial.fields)) !== JSON.stringify(uniqueFields(fields)) ||
            uniqueFields(fields).some(name => initial.fields.find(field => field.name === name)?.type !== fields.find(field => field.name === name)?.type)) {
          return invalid('独立唯一约束须与数据集初始字段版本一致。', 'unique_field_changed');
        }
      }
      const version = dataset.current_schema_version + 1;
      const result = await client.query<SchemaRow>(`INSERT INTO cloud_collection_schemas (org_id,dataset_id,version,fields,schema_hash)
        VALUES ($1,$2,$3,$4,$5) RETURNING *`, [principal.orgId, id, version, JSON.stringify(fields), hash(fields)]);
      await client.query(`UPDATE cloud_collection_datasets SET current_schema_version=$3,revision=revision+1,updated_at=clock_timestamp()
        WHERE org_id=$1 AND id=$2`, [principal.orgId, id, version]);
      return schemaView(result.rows[0]);
    });
  }

  async listTasks(principal: Principal): Promise<CollectionTask[]> {
    authorize(principal);
    return (await this.pool.query<TaskRow>('SELECT * FROM cloud_collection_tasks WHERE org_id=$1 ORDER BY updated_at DESC,id', [principal.orgId])).rows.map(taskView);
  }

  async getTask(principal: Principal, id: string): Promise<CollectionTask> {
    authorize(principal); return taskView(await taskRow(this.pool, principal.orgId, id));
  }

  async createTask(principal: Principal, input: CollectionTaskInput): Promise<CollectionTask> {
    authorize(principal);
    const dataset = await datasetRow(this.pool, principal.orgId, input.datasetId);
    const schema = await schemaRow(this.pool, principal.orgId, dataset.id, input.schemaVersion ?? dataset.current_schema_version);
    const result = await this.pool.query<TaskRow>(`INSERT INTO cloud_collection_tasks (id,org_id,dataset_id,schema_version,config)
      VALUES ($1,$2,$3,$4,$5) RETURNING *`, [randomUUID(), principal.orgId, dataset.id, schema.version, JSON.stringify(parseConfig(input))]);
    return taskView(result.rows[0]);
  }

  async updateTask(principal: Principal, id: string, patch: Partial<Omit<CollectionTaskInput, 'datasetId'>>, expectedRevision?: number): Promise<CollectionTask> {
    authorize(principal);
    return transact(this.pool, async client => {
      const row = await taskRow(client, principal.orgId, id, true);
      if (row.history_only) throw historyOnly();
      current(expectedRevision, row.revision);
      const schema = await schemaRow(client, principal.orgId, row.dataset_id, patch.schemaVersion ?? row.schema_version);
      const config = parseConfig({ ...row.config, ...patch, datasetId: row.dataset_id,
        ...(patch.entryUrls && patch.allowedHosts === undefined ? { allowedHosts: undefined } : {}) });
      const result = await client.query<TaskRow>(`UPDATE cloud_collection_tasks SET schema_version=$3,config=$4,revision=revision+1,updated_at=clock_timestamp()
        WHERE org_id=$1 AND id=$2 RETURNING *`, [principal.orgId, id, schema.version, JSON.stringify(config)]);
      return taskView(result.rows[0]);
    });
  }

  async startRun(principal: Principal, taskId: string, { idempotencyKey }: { idempotencyKey: string }): Promise<CollectionRun> {
    authorize(principal);
    const key = text(idempotencyKey, '请求编号', 128);
    return transact(this.pool, async client => {
      const task = await taskRow(client, principal.orgId, taskId, true);
      if (task.history_only) throw historyOnly();
      const replay = (await client.query<RunRow>('SELECT * FROM cloud_collection_runs WHERE org_id=$1 AND task_id=$2 AND idempotency_key=$3', [principal.orgId, taskId, key])).rows[0];
      if (replay) return runView(replay, await sources(client, principal.orgId, [replay.id]));
      if (!task.config.enabled) throw new AppError('task_disabled', '采集配置已停用。', 409);
      await this.assertInactive(client, principal.orgId, taskId);
      const dataset = await datasetRow(client, principal.orgId, task.dataset_id);
      const schema = await schemaRow(client, principal.orgId, task.dataset_id, task.schema_version);
      const id = randomUUID();
      const result = await client.query<RunRow>(`INSERT INTO cloud_collection_runs (id,org_id,actor_id,task_id,dataset_id,schema_version,idempotency_key,task_snapshot,schema_snapshot,dedupe_fields)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [id, principal.orgId, principal.actorId, task.id, dataset.id, schema.version, key,
        JSON.stringify(task.config), JSON.stringify(schema.fields), JSON.stringify(dataset.dedupe_fields)]);
      for (const [index, url] of task.config.entryUrls.entries()) {
        const sourceId = randomUUID();
        await client.query(`INSERT INTO cloud_collection_sources (id,org_id,run_id,source_index,source_url,task_key) VALUES ($1,$2,$3,$4,$5,$6)`,
        [sourceId, principal.orgId, id, index, url, sourceKey(sourceId, 1)]);
      }
      return runView(result.rows[0], await sources(client, principal.orgId, [id]));
    });
  }

  private async assertInactive(client: PoolClient, orgId: string, taskId: string) {
    const active = await client.query("SELECT 1 FROM cloud_collection_runs WHERE org_id=$1 AND task_id=$2 AND status IN ('pending','running','stopping') LIMIT 1", [orgId, taskId]);
    if (active.rowCount) throw new AppError('run_in_progress', '同一采集配置已有执行批次。', 409);
  }

  async getRun(principal: Principal, id: string): Promise<CollectionRun> {
    authorize(principal);
    const run = await runRow(this.pool, principal.orgId, id);
    return runView(run, await sources(this.pool, principal.orgId, [id]));
  }

  async listRuns(principal: Principal, options: { taskId?: string; datasetId?: string; limit?: number; offset?: number } = {}) {
    authorize(principal);
    const { length, offset } = page(options.limit, options.offset, 200);
    const filter = 'WHERE org_id=$1 AND ($2::uuid IS NULL OR task_id=$2) AND ($3::uuid IS NULL OR dataset_id=$3)';
    const args = [principal.orgId, options.taskId ? checkedId(options.taskId) : null, options.datasetId ? checkedId(options.datasetId) : null];
    const result = await this.pool.query<RunRow>(`SELECT * FROM cloud_collection_runs ${filter} ORDER BY updated_at DESC,id LIMIT $4 OFFSET $5`, [...args, length, offset]);
    const count = await this.pool.query<{ total: number }>(`SELECT count(*)::integer AS total FROM cloud_collection_runs ${filter}`, args);
    const children = await sources(this.pool, principal.orgId, result.rows.map(run => run.id));
    const data = result.rows.map(row => runView(row, children));
    return { data, total: count.rows[0].total, hasMore: offset + data.length < count.rows[0].total, nextOffset: offset + data.length };
  }

  async stopRun(principal: Principal, id: string): Promise<CollectionRun> {
    authorize(principal);
    return transact(this.pool, async client => {
      let run = await runRow(client, principal.orgId, id, true);
      if (!ACTIVE.has(run.status)) return runView(run, await sources(client, principal.orgId, [id]));
      await client.query(`UPDATE cloud_collection_sources SET status='stopped',ended_at=clock_timestamp()
        WHERE org_id=$1 AND run_id=$2 AND status='pending'`, [principal.orgId, id]);
      const children = await sources(client, principal.orgId, [id]);
      run = await updateRun(client, run, children.some(source => source.status === 'dispatching' || source.status === 'running') ? 'stopping' : 'stopped');
      return runView(run, children);
    });
  }

  async resumeRun(principal: Principal, id: string): Promise<CollectionRun> {
    authorize(principal);
    return transact(this.pool, async client => {
      const seen = await runRow(client, principal.orgId, id);
      const task = await taskRow(client, principal.orgId, seen.task_id, true);
      const run = await runRow(client, principal.orgId, id, true);
      if (run.history_only) throw historyOnly();
      if (ACTIVE.has(run.status) || run.status === 'completed') return runView(run, await sources(client, principal.orgId, [id]));
      if (!task.config.enabled) throw new AppError('task_disabled', '采集配置已停用。', 409);
      await this.assertInactive(client, principal.orgId, task.id);
      const remaining = await client.query(`UPDATE cloud_collection_sources SET status='pending',attempt=attempt+1,
        task_key='collection-source:'||id::text||':'||(attempt+1)::text, workbench_task_id=NULL, started_at=NULL,ended_at=NULL,
        failure_code=NULL,counts='{}'::jsonb,available_at=clock_timestamp(),dispatch_lease=NULL,dispatch_until=NULL
        WHERE org_id=$1 AND run_id=$2 AND status IN ('stopped','failed') AND failure_code IS DISTINCT FROM 'record_limit'`, [principal.orgId, id]);
      const updated = remaining.rowCount ? await updateRun(client, run, 'pending') : run;
      return runView(updated, await sources(client, principal.orgId, [id]));
    });
  }

  async listRecords(principal: Principal, datasetId: string, options: RecordOptions = {}) {
    authorize(principal); await datasetRow(this.pool, principal.orgId, datasetId);
    const { length, offset } = page(options.limit, options.offset);
    const { filter, args } = addRecordFilter(principal.orgId, datasetId, options);
    const result = await this.pool.query<RecordRow>(`SELECT r.* FROM cloud_collection_records r ${filter}
      ORDER BY r.created_at DESC,r.id DESC LIMIT $10 OFFSET $11`, [...args, length + 1, offset]);
    const items = result.rows.slice(0, length).map(recordView);
    return { items, hasMore: result.rows.length > length, nextOffset: offset + items.length };
  }

  async deleteRecords(principal: Principal, datasetId: string, filters: { recordId?: string; identityKey?: string }): Promise<{ deletedCount: number }> {
    authorize(principal);
    if (!filters.recordId && !filters.identityKey) return invalid('请明确指定要删除的记录。', 'collection_record_filter_required');
    return transact(this.pool, async client => {
      await datasetRow(client, principal.orgId, datasetId, true);
      const deleted = await client.query<{ id: string }>(`UPDATE cloud_collection_records SET deleted_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE org_id=$1 AND dataset_id=$2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR id=$3) AND ($4::text IS NULL OR identity_key=$4)
        RETURNING id`, [principal.orgId, datasetId, filters.recordId ? checkedId(filters.recordId) : null, filters.identityKey ?? null]);
      if (deleted.rows.length) await client.query('DELETE FROM cloud_collection_unique_values WHERE record_id=ANY($1::uuid[])', [deleted.rows.map(row => row.id)]);
      return { deletedCount: deleted.rows.length };
    });
  }

  async exportCsv(principal: Principal, datasetId: string, options: RecordOptions & { schemaVersion?: number; bom?: boolean } = {}) {
    authorize(principal);
    const { length, offset } = page(options.limit ?? 10_000, options.offset, 10_000);
    return transact(this.pool, async client => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const dataset = await datasetRow(client, principal.orgId, datasetId);
      const schema = await schemaRow(client, principal.orgId, datasetId, options.schemaVersion ?? dataset.current_schema_version);
      const { filter, args } = addRecordFilter(principal.orgId, datasetId, options);
      const result = await client.query<{ data: RecordData }>(`SELECT r.data FROM cloud_collection_records r ${filter}
        ORDER BY r.created_at DESC,r.id DESC LIMIT $10 OFFSET $11`, [...args, length + 1, offset]);
      const rows = result.rows.slice(0, length).map(row => row.data);
      return { csv: recordsToCsv(rows, schema.fields, options.bom !== false), schemaVersion: schema.version, rows: rows.length, hasMore: result.rows.length > length };
    });
  }

  async executionFor(job: { orgId: string; actorId: string; taskId: string }): Promise<CollectionExecution | null> {
    if (!ID.test(job.taskId)) return null;
    const match = await this.pool.query<{ run_id: string; source_url: string; task_snapshot: TaskConfig; schema_snapshot: Field[];
      stopped: boolean; remaining: number }>(`SELECT s.run_id,s.source_url,r.task_snapshot,r.schema_snapshot,r.status='stopping' AS stopped,
      (r.task_snapshot->>'maxRecordsPerRun')::integer - coalesce((SELECT sum((done.counts->>'discovered')::integer)
        FROM cloud_collection_sources done WHERE done.run_id=r.id),0)::integer AS remaining
      FROM cloud_tasks t JOIN cloud_collection_sources s ON s.task_key=t.idempotency_key AND t.org_id=s.org_id
      JOIN cloud_collection_runs r ON r.org_id=s.org_id AND r.id=s.run_id AND r.actor_id=t.actor_id
      WHERE t.org_id=$1 AND t.actor_id=$2 AND t.id=$3 AND s.status IN ('dispatching','running')`, [job.orgId, job.actorId, job.taskId]);
    const row = match.rows[0];
    return row ? { runId: row.run_id, sourceUrl: row.source_url, allowedHosts: row.task_snapshot.allowedHosts, fields: row.schema_snapshot,
      maxRecords: Math.max(0, row.remaining), stopRequested: row.stopped } : null;
  }

  private async claimSource(): Promise<DispatchRow | undefined> {
    return transact(this.pool, async client => {
      const claim = await client.query<DispatchRow>(`SELECT s.*,r.actor_id,r.task_snapshot,r.schema_snapshot,r.status='stopping' AS stopping,
        (r.task_snapshot->>'maxRecordsPerRun')::integer - coalesce((SELECT sum((done.counts->>'discovered')::integer)
          FROM cloud_collection_sources done WHERE done.run_id=r.id),0)::integer AS record_limit
        FROM cloud_collection_runs r JOIN LATERAL (
          SELECT * FROM cloud_collection_sources item WHERE item.run_id=r.id AND item.status IN ('pending','dispatching','running')
          ORDER BY source_index LIMIT 1
        ) s ON (r.status IN ('pending','running') AND s.status='pending' AND s.available_at<=clock_timestamp())
          OR (s.status='dispatching' AND s.dispatch_until<=clock_timestamp())
        WHERE r.status IN ('pending','running','stopping') ORDER BY s.available_at,r.created_at,r.id FOR UPDATE OF r SKIP LOCKED LIMIT 1`);
      const row = claim.rows[0];
      if (!row) return undefined;
      const lease = randomUUID();
      await client.query(`UPDATE cloud_collection_sources SET status='dispatching',dispatch_lease=$2,
        dispatch_until=clock_timestamp()+interval '45 seconds',started_at=coalesce(started_at,clock_timestamp()) WHERE id=$1`, [row.id, lease]);
      await client.query(`UPDATE cloud_collection_runs SET status=CASE WHEN status='pending' THEN 'running' ELSE status END,
        updated_at=clock_timestamp() WHERE id=$1`, [row.run_id]);
      return { ...row, dispatch_lease: lease };
    });
  }

  private async linkSource(row: DispatchRow, taskId: string): Promise<boolean> {
    if (!ID.test(taskId)) return false;
    return transact(this.pool, async client => {
      await runRow(client, row.org_id, row.run_id, true);
      const linked = await client.query(`UPDATE cloud_collection_sources s SET workbench_task_id=t.id,status='running',dispatch_lease=NULL,dispatch_until=NULL
        FROM cloud_tasks t WHERE s.id=$1 AND s.dispatch_lease=$2 AND t.id=$3 AND t.org_id=s.org_id AND t.actor_id=$4 AND t.idempotency_key=s.task_key`,
      [row.id, row.dispatch_lease, taskId, row.actor_id]);
      return Boolean(linked.rowCount);
    });
  }

  private async installRecord(client: PoolClient, run: RunRow, source: SourceRow, index: number, data: RecordData): Promise<'inserted' | 'updated' | 'duplicate'> {
    const policy = run.task_snapshot.writePolicy;
    const identity = policy === 'append' ? null : `sha256:${hash([run.dataset_id, Object.fromEntries(run.dedupe_fields.map(name => [name, data[name]]))])}`;
    const existing = identity ? (await client.query<{ id: string; deleted_at: Date | null; content_hash: string }>(`SELECT id,deleted_at,content_hash
      FROM cloud_collection_records WHERE org_id=$1 AND dataset_id=$2 AND identity_key=$3`, [run.org_id, run.dataset_id, identity])).rows[0] : undefined;
    const id = existing?.id ?? randomUUID();
    const values = uniqueFields(run.schema_snapshot).filter(field => data[field] !== null && data[field] !== '').map(field => ({ field, value: hash(data[field]) }));
    const contentHash = `sha256:${hash(data)}`;
    const duplicate = existing ? policy === 'insert_only' || !existing.deleted_at && existing.content_hash === contentHash : false;
    const uniqueMatch = values.length ? await client.query<{ record_id: string }>(`SELECT record_id FROM cloud_collection_unique_values v
      JOIN jsonb_to_recordset($3::jsonb) AS value(field text,value text) ON value.field=v.field_name AND value.value=v.value_hash
      WHERE v.org_id=$1 AND v.dataset_id=$2 AND v.record_id<>$4 LIMIT 1`, [run.org_id, run.dataset_id, JSON.stringify(values), id]) : undefined;
    if (uniqueMatch?.rows[0] || duplicate) {
      if (duplicate && existing && !existing.deleted_at) {
        await client.query('UPDATE cloud_collection_records SET last_seen_run_id=$2 WHERE id=$1', [id, run.id]);
      }
      await this.sighting(client, run, source, index, duplicate ? id : uniqueMatch!.rows[0].record_id, 'duplicate');
      return 'duplicate';
    }
    if (existing) {
      await client.query(`UPDATE cloud_collection_records SET schema_version=$2,content_hash=$3,data=$4,source_url=$5,last_seen_run_id=$6,
        deleted_at=NULL,updated_at=clock_timestamp() WHERE id=$1`, [id, run.schema_version, contentHash, JSON.stringify(data), source.source_url, run.id]);
      await client.query('DELETE FROM cloud_collection_unique_values WHERE record_id=$1', [id]);
    } else {
      await client.query(`INSERT INTO cloud_collection_records (id,org_id,dataset_id,schema_version,identity_key,content_hash,data,source_url,first_seen_run_id,last_seen_run_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)`, [id, run.org_id, run.dataset_id, run.schema_version, identity, contentHash, JSON.stringify(data), source.source_url, run.id]);
    }
    for (const value of values) await client.query(`INSERT INTO cloud_collection_unique_values (org_id,dataset_id,field_name,value_hash,record_id)
      VALUES ($1,$2,$3,$4,$5)`, [run.org_id, run.dataset_id, value.field, value.value, id]);
    const status = existing && !existing.deleted_at ? 'updated' : 'inserted';
    await this.sighting(client, run, source, index, id, status);
    return status;
  }

  private async sighting(client: PoolClient, run: RunRow, source: SourceRow, index: number, recordId: string, status: 'inserted' | 'updated' | 'duplicate') {
    await client.query(`INSERT INTO cloud_collection_sightings (run_id,source_index,row_index,record_id,outcome) VALUES ($1,$2,$3,$4,$5)`,
      [run.id, source.source_index, index, recordId, status]);
  }

  private async settleRun(client: PoolClient, run: RunRow) {
    const children = await sources(client, run.org_id, [run.id]);
    if (children.some(source => source.status === 'dispatching' || source.status === 'running')) return;
    let next: RunStatus;
    if (run.status === 'stopping') next = 'stopped';
    else if (children.some(source => source.failure_code === 'source_unconfirmed')) next = 'recoverable';
    else if (children.some(source => source.status === 'pending')) next = 'running';
    else if (children.some(source => source.failure_code === 'record_limit')) next = 'partial';
    else if (children.every(source => source.status === 'completed')) next = 'completed';
    else if (children.some(source => source.status === 'completed')) next = 'partial';
    else next = 'failed';
    await updateRun(client, run, next);
  }

  private async reconcileSource(item: { org_id: string; run_id: string; id: string }) {
    return transact(this.pool, async client => {
      const run = await runRow(client, item.org_id, item.run_id, true);
      const current = await client.query<SourceRow & { task_status: TaskStatus; summary: string | null }>(`SELECT s.*,t.status AS task_status,t.summary
        FROM cloud_collection_sources s JOIN cloud_tasks t ON t.id=s.workbench_task_id AND t.org_id=s.org_id AND t.actor_id=$3
        WHERE s.org_id=$1 AND s.id=$2 AND s.status='running' AND t.status IN ('done','failed','cancelled','unknown')`, [item.org_id, item.id, run.actor_id]);
      const source = current.rows[0];
      if (!source) return false;
      const counts = emptyCounts();
      const halted = run.status === 'stopping' || source.task_status === 'cancelled';
      let status: SourceStatus = halted ? 'stopped' : 'failed';
      let failureCode = halted ? 'collection_stopped' : source.task_status === 'unknown' ? 'source_unconfirmed' : 'source_failed';
      if (source.task_status === 'done' && !halted) {
        const raw = parseRecords(source.summary);
        if (!raw) failureCode = 'collection_invalid_output';
        else {
          const found = await client.query<{ discovered: number }>(`SELECT coalesce(sum((counts->>'discovered')::integer),0)::integer AS discovered
            FROM cloud_collection_sources WHERE run_id=$1`, [run.id]);
          const limit = Math.max(0, run.task_snapshot.maxRecordsPerRun - found.rows[0].discovered);
          // All writers to a dataset use this lock, serializing composite and
          // individual uniqueness across concurrent batches without race gaps.
          await datasetRow(client, run.org_id, run.dataset_id, true);
          status = 'completed';
          failureCode = '';
          const rows = raw.slice(0, limit);
          counts.discovered = rows.length;
          for (const [index, value] of rows.entries()) {
            const normalized = normalizeRecord(value, run.schema_snapshot, run.dedupe_fields);
            if (!normalized) { counts.invalid++; continue; }
            const outcome = await this.installRecord(client, run, source, index, normalized);
            counts[outcome === 'duplicate' ? 'duplicates' : outcome]++;
          }
          if (counts.discovered >= limit) {
            await client.query(`UPDATE cloud_collection_sources SET status='stopped',failure_code='record_limit',ended_at=clock_timestamp()
              WHERE run_id=$1 AND status='pending'`, [run.id]);
          }
        }
      }
      counts.processedSources = status === 'stopped' ? 0 : 1;
      counts.errors = status === 'failed' ? 1 : 0;
      await client.query(`UPDATE cloud_collection_sources SET status=$2,failure_code=$3,counts=$4,ended_at=clock_timestamp() WHERE id=$1`,
        [source.id, status, failureCode || null, JSON.stringify(counts)]);
      await this.settleRun(client, run);
      return true;
    });
  }

  async dispatchPending(dispatch: CollectionDispatch, { stopTask, batchSize = 10 }: { stopTask?: StopTask; batchSize?: number } = {}) {
    const { length } = page(batchSize, 0, 50);
    if (stopTask) {
      const stopping = await this.pool.query<{ org_id: string; actor_id: string; workbench_task_id: string; task_key: string }>(`SELECT r.org_id,r.actor_id,s.workbench_task_id,s.task_key
        FROM cloud_collection_runs r JOIN cloud_collection_sources s ON s.run_id=r.id AND s.org_id=r.org_id
        JOIN cloud_tasks t ON t.id=s.workbench_task_id AND t.org_id=r.org_id AND t.actor_id=r.actor_id
        WHERE r.status='stopping' AND s.status='running' AND t.status IN ('queued','running') ORDER BY r.updated_at LIMIT $1`, [length]);
      for (const source of stopping.rows) await stopTask({ orgId: source.org_id, actorId: source.actor_id, role: 'admin' }, source.workbench_task_id,
        `collection-stop:${source.task_key}`).catch(() => {});
    }
    const completed = await this.pool.query<{ org_id: string; run_id: string; id: string }>(`SELECT s.org_id,s.run_id,s.id
      FROM cloud_collection_sources s JOIN cloud_tasks t ON t.id=s.workbench_task_id AND t.org_id=s.org_id
      WHERE s.status='running' AND t.status IN ('done','failed','cancelled','unknown') ORDER BY s.started_at,s.id LIMIT $1`, [length]);
    let reconciled = 0, dispatched = 0;
    for (const result of completed.rows) if (await this.reconcileSource(result)) reconciled++;
    for (let i = 0; i < length; i++) {
      const row = await this.claimSource();
      if (!row) break;
      try {
        const existing = await this.pool.query<{ id: string }>(`SELECT id FROM cloud_tasks WHERE org_id=$1 AND actor_id=$2 AND idempotency_key=$3`,
          [row.org_id, row.actor_id, row.task_key]);
        if (!existing.rows[0] && row.stopping) {
          await transact(this.pool, async client => {
            const run = await runRow(client, row.org_id, row.run_id, true);
            await client.query(`UPDATE cloud_collection_sources SET status='stopped',failure_code='collection_stopped',ended_at=clock_timestamp(),
              dispatch_lease=NULL,dispatch_until=NULL WHERE id=$1 AND dispatch_lease=$2`, [row.id, row.dispatch_lease]);
            await this.settleRun(client, run);
          });
          continue;
        }
        const config = row.task_snapshot;
        const taskId = existing.rows[0]?.id ?? (await dispatch({ title: config.name, goal: collectionGoal(row),
          mode: 'agent', idempotencyKey: row.task_key, profileId: config.profileId, egressLineId: config.egressLineId },
        { orgId: row.org_id, actorId: row.actor_id, role: 'admin' })).task.id;
        if (await this.linkSource(row, taskId)) dispatched++;
      } catch (error) {
        // A missing workbench receipt is not proof of non-dispatch. Reusing
        // the original row/key preserves one shared job after restart.
        if (error instanceof AppError && [400,403,404,409,422].includes(error.status)) {
          await transact(this.pool, async client => {
            const run = await runRow(client, row.org_id, row.run_id, true);
            await client.query(`UPDATE cloud_collection_sources SET status='failed',failure_code='source_dispatch_rejected',
              counts='{"processedSources":1,"errors":1}'::jsonb,ended_at=clock_timestamp(),dispatch_lease=NULL,dispatch_until=NULL
              WHERE id=$1 AND dispatch_lease=$2`, [row.id, row.dispatch_lease]);
            await this.settleRun(client, run);
          });
          continue;
        }
        await this.pool.query(`UPDATE cloud_collection_sources SET failure_code='dispatch_unconfirmed',dispatch_until=clock_timestamp()+interval '5 seconds'
          WHERE id=$1 AND dispatch_lease=$2`, [row.id, row.dispatch_lease]);
      }
    }
    return { dispatched, reconciled };
  }
}
