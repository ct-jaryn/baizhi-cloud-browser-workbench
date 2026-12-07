import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import { nextCronFire, normalizeCadence, normalizeTimezone } from '../automation/clock.ts';
import { dedupeFieldNames, hash, normalizeSources, text, validateFields } from '../collection/data.ts';
import type { Field } from '../collection/data.ts';
import { insertCollectionData, prepareCollectionData } from './collection-data.ts';
import type { CollectionDataImport, CollectionTask, ImportMapping as Mapping, PreparedCollectionData } from './collection-data.ts';
import { parseBackup, stableHash } from './manifest.ts';
import type { BusinessBackup } from './manifest.ts';

export type ConfigImportSection = 'schedules' | 'collectionConfig' | 'collectionData';
export interface ConfigImportOptions {
  confirm: true; expectedDigest: string; requestId: string; sections: ConfigImportSection[];
}
export interface ConfigImportCounts {
  schedules: number; collectionDatasets: number; collectionSchemas: number; collectionTasks: number;
  collectionRuns?: number; collectionRecords?: number; collectionHistoryTasks?: number;
}
type ImportMappings = { schedules: Mapping[]; collectionDatasets: Mapping[]; collectionTasks: Mapping[] } & Partial<CollectionDataImport>;
export interface ConfigImportPreview {
  digest: string; sections: ConfigImportSection[]; counts: ConfigImportCounts; eligible: boolean; blockers: string[]; skipped: string[];
}
export interface ConfigImportResult {
  applied: true; digest: string; requestId: string; sections: ConfigImportSection[];
  counts: ConfigImportCounts; mappings: ImportMappings; alreadyApplied: boolean; createdAt: string; skipped: string[];
}

type Schedule = BusinessBackup['sections']['schedules'][number];
type Dataset = BusinessBackup['sections']['collectionDatasets'][number];
type CollectionSchema = BusinessBackup['sections']['collectionSchemas'][number];
type CollectionImport = { collectionDatasets: Mapping[]; collectionTasks: Mapping[]; collectionSchemas: number };
type SectionMapping = { section: ConfigImportSection; mapping: Mapping[] | CollectionImport | CollectionDataImport };

const allowed = new Set<ConfigImportSection>(['schedules', 'collectionConfig', 'collectionData']);
const requestPattern = /^[!-~]{8,128}$/;
const redaction = /\[已隐藏(?:连接地址|无效地址|凭据)\]/;
const paperWork = (message: string, code = 'backup_import_invalid') => new AppError(code, message, 400);

function admin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '只有工作区管理员可以导入配置。', 403);
}

function selected(sections: ConfigImportSection[]): ConfigImportSection[] {
  if (!Array.isArray(sections) || !sections.length || sections.length > allowed.size || new Set(sections).size !== sections.length ||
      sections.some(section => !allowed.has(section))) throw paperWork('请选定要导入的业务配置。');
  return [...sections].sort();
}

function checkOptions(options: ConfigImportOptions) {
  if (!options || options.confirm !== true || typeof options.requestId !== 'string' || !requestPattern.test(options.requestId) ||
      typeof options.expectedDigest !== 'string' || !/^[a-f\d]{64}$/.test(options.expectedDigest)) {
    throw paperWork('导入须明确确认，并提供预检校验值及唯一请求编号。');
  }
  return selected(options.sections);
}

const importableSchedules = (backup: BusinessBackup) => backup.sections.schedules.filter(schedule => !schedule.deletedAt && schedule.requiresRebind === false);
const importableCollectionTasks = (input: BusinessBackup['sections']) => input.collectionTasks.filter(task => task.requiresRebind === false);

function scheduleConfiguration(schedule: Schedule) {
  const { rotation } = schedule;
  const variants = schedule.variants?.map(variant => ({ title: text(variant.title, '方案名称', 180), goal: text(variant.goal, '方案目标', 16_000),
    ...(variant.taskModeId === undefined ? {} : { taskModeId: variant.taskModeId }) }));
  return { title: text(schedule.title, '计划名称', 180), goal: text(schedule.goal, '任务目标', 16_000),
    timezone: normalizeTimezone(schedule.timezone), cadence: normalizeCadence(schedule.cadence), enabled: false,
    ...(variants ? { variants, rotation } : {}), ...(schedule.taskModeId ? { taskModeId: schedule.taskModeId } : {}) };
}

function inspectConfig(backup: BusinessBackup, sections: ConfigImportSection[]): { preview: ConfigImportPreview; collectionData?: PreparedCollectionData } {
  const schedules = sections.includes('schedules') ? importableSchedules(backup) : [];
  const includeCollection = sections.includes('collectionConfig');
  const includeData = sections.includes('collectionData');
  const { collectionDatasets, collectionSchemas } = includeCollection ? backup.sections : { collectionDatasets: [], collectionSchemas: [] };
  const collectionTasks = includeCollection ? importableCollectionTasks(backup.sections) : [];
  const counts: ConfigImportCounts = { schedules: schedules.length, collectionDatasets: collectionDatasets.length,
    collectionSchemas: collectionSchemas.length, collectionTasks: collectionTasks.length };
  const blockers: string[] = [];
  const skipped: string[] = [];
  let collectionData: PreparedCollectionData | undefined;
  if (includeData) {
    const { collectionRuns, collectionRecords, collectionTasks: allTasks } = backup.sections;
    const taskIds = new Set(collectionRuns.map(run => run.taskId));
    counts.collectionRuns = collectionRuns.length;
    counts.collectionRecords = collectionRecords.length;
    counts.collectionHistoryTasks = allTasks.filter(task => taskIds.has(task.id) && task.requiresRebind !== false).length;
    if (!includeCollection) blockers.push('backup_collection_config_required');
    if (counts.collectionHistoryTasks) skipped.push('collection_history_tasks_inactive');
    if (collectionRuns.some(run => run.status === 'recoverable')) skipped.push('collection_recoverable_runs_stopped');
  }
  if (sections.includes('schedules')) {
    if (backup.sections.schedules.some(row => row.deletedAt)) skipped.push('deleted_schedules_excluded');
    if (backup.sections.schedules.some(row => !row.deletedAt && row.requiresRebind !== false)) skipped.push('schedules_require_browser_rebind');
  }
  if (includeCollection && backup.sections.collectionTasks.some(row => row.requiresRebind !== false)) skipped.push('collection_tasks_require_browser_rebind');
  if (backup.redactions || redaction.test(JSON.stringify([schedules, collectionDatasets, collectionSchemas, collectionTasks])) ||
      includeData && redaction.test(JSON.stringify([backup.sections.collectionRecords, backup.sections.collectionTasks]))) blockers.push('backup_has_redactions');
  if (!Object.values(counts).some(Boolean)) blockers.push('backup_no_selected_configuration');
  try {
    const versions = new Map<string, CollectionSchema[]>();
    for (const schema of collectionSchemas) {
      const group = versions.get(schema.datasetId) ?? [];
      group.push(schema);
      versions.set(schema.datasetId, group);
    }
    for (const dataset of collectionDatasets) {
      const schemas = (versions.get(dataset.id) ?? []).sort((a, b) => a.version - b.version);
      if (schemas.length !== dataset.currentSchemaVersion || schemas.some((schema, index) => schema.version !== index + 1)) {
        throw paperWork('数据集字段版本不完整。');
      }
      text(dataset.name, '数据集名称', 180);
      text(dataset.description, '数据集说明', 2000, true);
      const dedupe = dedupeFieldNames(dataset.dedupeFields);
      const first = schemas[0]?.fields ?? [];
      const uniqueKeys = (fields: Field[]) => fields.filter(field => field.unique).map(field => `${field.name}:${field.type}`).sort().join(',');
      for (const schema of schemas) {
        const fields = validateFields(schema.fields, dedupe);
        if (hash(fields) !== schema.schemaHash || uniqueKeys(first) !== uniqueKeys(fields) ||
            dedupe.some(name => first.find(field => field.name === name)?.type !== fields.find(field => field.name === name)?.type)) {
          throw paperWork('数据集字段摘要或唯一性规则不一致。');
        }
      }
    }
    for (const task of collectionTasks) collectionTaskConfiguration(task);
    for (const schedule of schedules) {
      const { cadence, timezone } = scheduleConfiguration(schedule);
      if (cadence.kind === 'cron') nextCronFire(cadence.expression, timezone, Date.now());
    }
  } catch { blockers.push('backup_configuration_incomplete'); }
  if (includeData && includeCollection && !blockers.length) {
    try {
      collectionData = prepareCollectionData(backup.sections);
      for (const task of collectionData.historyTasks) collectionTaskConfiguration(task);
    } catch { blockers.push('backup_collection_data_invalid'); }
  }
  return { preview: { digest: backup.integrity.digest, sections, counts, eligible: blockers.length === 0, blockers, skipped }, collectionData };
}

async function transact<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function insertSchedule(db: PoolClient, principal: Principal, schedule: Schedule): Promise<Mapping> {
  const importedId = randomUUID();
  const input = scheduleConfiguration(schedule);
  await db.query(`INSERT INTO cloud_schedules (id,org_id,actor_id,creation_digest,title,goal,timezone,cadence,enabled,variants,rotation,task_mode_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false,$9,$10,$11)`, [importedId, principal.orgId, principal.actorId, stableHash(input),
    input.title, input.goal, input.timezone, JSON.stringify(input.cadence), input.variants ? JSON.stringify(input.variants) : null, input.rotation, input.taskModeId]);
  return { sourceId: schedule.id, importedId };
}

async function insertDataset(db: PoolClient, orgId: string, dataset: Dataset): Promise<Mapping> {
  const importedId = randomUUID();
  await db.query(`INSERT INTO cloud_collection_datasets (id,org_id,name,description,dedupe_fields,current_schema_version)
    VALUES ($1,$2,$3,$4,$5,$6)`, [importedId, orgId, dataset.name, dataset.description, JSON.stringify(dataset.dedupeFields), dataset.currentSchemaVersion]);
  return { sourceId: dataset.id, importedId };
}

function collectionTaskConfiguration(task: CollectionTask) {
  text(task.name, '采集名称', 180);
  text(task.instructions, '采集指令', 12_000, true);
  if (task.entryUrls.some(url => url === null || redaction.test(url))) throw paperWork('有采集地址需要重新配对。');
  const source = normalizeSources(task.entryUrls as string[], task.allowedHosts);
  return { name: task.name, instructions: task.instructions, ...source, writePolicy: task.writePolicy,
    maxRecordsPerRun: task.maxRecordsPerRun, enabled: false };
}

async function insertCollectionTask(db: PoolClient, orgId: string, dataset: string, task: CollectionTask, historyOnly = false): Promise<Mapping> {
  const importedId = randomUUID();
  const config = collectionTaskConfiguration(task);
  await db.query(`INSERT INTO cloud_collection_tasks (id,org_id,dataset_id,schema_version,config,history_only) VALUES ($1,$2,$3,$4,$5,$6)`,
    [importedId, orgId, dataset, task.schemaVersion, JSON.stringify(config), historyOnly]);
  return { sourceId: task.id, importedId };
}

async function insertCollection(db: PoolClient, principal: Principal, input: BusinessBackup['sections']): Promise<CollectionImport> {
  const map = new Map<string, string>();
  const collectionDatasets: Mapping[] = [], collectionTasks: Mapping[] = [];
  for (const dataset of input.collectionDatasets) {
    const entry = await insertDataset(db, principal.orgId, dataset);
    map.set(entry.sourceId, entry.importedId);
    collectionDatasets.push(entry);
  }
  for (const schema of input.collectionSchemas) {
    await db.query(`INSERT INTO cloud_collection_schemas (org_id,dataset_id,version,fields,schema_hash) VALUES ($1,$2,$3,$4,$5)`,
      [principal.orgId, map.get(schema.datasetId), schema.version, JSON.stringify(schema.fields), schema.schemaHash]);
  }
  for (const task of importableCollectionTasks(input)) collectionTasks.push(await insertCollectionTask(db, principal.orgId, map.get(task.datasetId)!, task));
  return { collectionDatasets, collectionTasks, collectionSchemas: input.collectionSchemas.length };
}

async function assertPristineCollection(db: PoolClient, orgId: string, input: BusinessBackup['sections'], mapping: CollectionImport) {
  const datasetIds = new Map(mapping.collectionDatasets.map(row => [row.sourceId, row.importedId]));
  const taskIds = new Map(mapping.collectionTasks.map(row => [row.sourceId, row.importedId]));
  const args = [orgId, [...datasetIds.values()]];
  const changed = () => new AppError('backup_collection_config_not_pristine', '同一备份导入的数据集已修改或使用，历史数据不能合并至其中。', 409);
  if (datasetIds.size !== input.collectionDatasets.length || taskIds.size !== importableCollectionTasks(input).length) throw changed();
  // Start and update operations first lock the task then reference its schema.
  // Take the same lock order before locking FK parents against new work.
  await db.query(`SELECT id FROM cloud_collection_tasks WHERE org_id=$1 AND dataset_id=ANY($2::uuid[]) ORDER BY id FOR UPDATE`, args);
  const { rows: datasets } = await db.query<{ id: string; name: string; description: string; dedupe_fields: string[];
    current_schema_version: number; revision: number }>(`SELECT id,name,description,dedupe_fields,current_schema_version,revision
    FROM cloud_collection_datasets WHERE org_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE`, args);
  const currentDatasets = new Map(datasets.map(row => [row.id, row]));
  for (const source of input.collectionDatasets) {
    const row = currentDatasets.get(datasetIds.get(source.id)!);
    if (!row || row.revision !== 1 || row.name !== source.name || row.description !== source.description ||
        row.current_schema_version !== source.currentSchemaVersion || stableHash(row.dedupe_fields) !== stableHash(source.dedupeFields)) throw changed();
  }
  const { rows: schemas } = await db.query<{ dataset_id: string; version: number; schema_hash: string; fields: Field[] }>(`SELECT dataset_id,version,schema_hash,fields
    FROM cloud_collection_schemas WHERE org_id=$1 AND dataset_id=ANY($2::uuid[]) ORDER BY dataset_id,version FOR UPDATE`, args);
  const currentSchemas = new Map(schemas.map(row => [`${row.dataset_id}/${row.version}`, row]));
  if (schemas.length !== input.collectionSchemas.length) throw changed();
  for (const source of input.collectionSchemas) {
    const row = currentSchemas.get(`${datasetIds.get(source.datasetId)}/${source.version}`);
    if (!row || row.schema_hash !== source.schemaHash || stableHash(row.fields) !== stableHash(source.fields)) throw changed();
  }
  const { rows: tasks } = await db.query<{ id: string; dataset_id: string; schema_version: number; config: unknown; revision: number; history_only: boolean }>(`SELECT
    id,dataset_id,schema_version,config,revision,history_only FROM cloud_collection_tasks
    WHERE org_id=$1 AND dataset_id=ANY($2::uuid[]) ORDER BY id`, args);
  const currentTasks = new Map(tasks.map(row => [row.id, row]));
  if (tasks.length !== taskIds.size) throw changed();
  for (const source of importableCollectionTasks(input)) {
    const row = currentTasks.get(taskIds.get(source.id)!);
    if (!row || row.history_only || row.revision !== 1 || row.dataset_id !== datasetIds.get(source.datasetId) || row.schema_version !== source.schemaVersion ||
        stableHash(row.config) !== stableHash(collectionTaskConfiguration(source))) throw changed();
  }
  const { rows: [activity] } = await db.query<{ active: boolean }>(`SELECT (
    EXISTS(SELECT 1 FROM cloud_collection_runs WHERE org_id=$1 AND dataset_id=ANY($2::uuid[])) OR
    EXISTS(SELECT 1 FROM cloud_collection_records WHERE org_id=$1 AND dataset_id=ANY($2::uuid[]))) AS active`, args);
  if (activity.active) throw changed();
}

export class OperationsImportStore {
  private pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  preview(principal: Principal, input: unknown, sections: ConfigImportSection[]): ConfigImportPreview {
    admin(principal);
    return inspectConfig(parseBackup(input), selected(sections)).preview;
  }

  async apply(principal: Principal, input: unknown, options: ConfigImportOptions): Promise<ConfigImportResult> {
    admin(principal);
    const sections = checkOptions(options);
    const backup = parseBackup(input);
    const digest = backup.integrity.digest;
    if (options.expectedDigest !== digest) throw new AppError('backup_digest_changed', '备份内容与已确认的预检校验值不一致。', 409);
    const { preview, collectionData } = inspectConfig(backup, sections);
    if (!preview.eligible) throw new AppError('backup_import_blocked', `配置不符合导入条件（${preview.blockers.join('、')}）。`, 409);
    return transact(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 303019))', ['business-import:' + principal.orgId]);
      const { rows: [previous] } = await client.query<{ digest: string; sections: string[]; result: ConfigImportResult }>(`SELECT digest,sections,result
        FROM cloud_config_import_requests WHERE org_id=$1 AND actor_id=$2 AND request_id=$3`, [principal.orgId, principal.actorId, options.requestId]);
      if (previous) {
        if (previous.digest !== digest || previous.sections.join(',') !== sections.join(',')) {
          throw new AppError('idempotency_conflict', '同一请求编号已用于不同的备份或导入范围。', 409);
        }
        return { ...previous.result, alreadyApplied: true };
      }
      const dryRun = await client.query(`SELECT 1 FROM cloud_operations_audit WHERE org_id=$1 AND actor_id=$2 AND action='backup.dry_run'
        AND detail->>'digest'=$3 AND ($4::jsonb IS NULL OR detail->'sections'=$4::jsonb)
        AND created_at>clock_timestamp()-interval '30 minutes' ORDER BY created_at DESC LIMIT 1`,
      [principal.orgId, principal.actorId, digest, collectionData ? JSON.stringify(sections) : null]);
      if (!dryRun.rowCount) throw new AppError('backup_preflight_required', '请在当前工作区预检同一份备份及所选范围，再确认导入。', 409);
      const old = await client.query<SectionMapping>(`SELECT section,mapping FROM cloud_config_import_sections
        WHERE org_id=$1 AND digest=$2 AND section=ANY($3::text[])`, [principal.orgId, digest, sections]);
      const existing = new Map(old.rows.map(row => [row.section, row]));
      const mappings: ImportMappings = { schedules: [], collectionDatasets: [], collectionTasks: [] };
      for (const section of sections) {
        let carried = existing.get(section)?.mapping;
        if (!carried) {
          if (section === 'schedules') {
            carried = [];
            for (const schedule of importableSchedules(backup)) carried.push(await insertSchedule(client, principal, schedule));
          } else if (section === 'collectionConfig') carried = await insertCollection(client, principal, backup.sections);
          else {
            if (existing.has('collectionConfig')) await assertPristineCollection(client, principal.orgId, backup.sections, {
              collectionDatasets: mappings.collectionDatasets, collectionTasks: mappings.collectionTasks, collectionSchemas: preview.counts.collectionSchemas,
            });
            carried = await insertCollectionData(client, principal, backup.sections, collectionData!, mappings.collectionDatasets, mappings.collectionTasks,
              (task, datasetId) => insertCollectionTask(client, principal.orgId, datasetId, task, true));
          }
          await client.query(`INSERT INTO cloud_config_import_sections (org_id,digest,section,actor_id,mapping) VALUES ($1,$2,$3,$4,$5)`,
            [principal.orgId, digest, section, principal.actorId, JSON.stringify(carried)]);
        }
        if (section === 'schedules') mappings.schedules = carried as Mapping[];
        else if (section === 'collectionConfig') {
          const collection = carried as CollectionImport;
          mappings.collectionDatasets = collection.collectionDatasets;
          mappings.collectionTasks = collection.collectionTasks;
        } else Object.assign(mappings, carried as CollectionDataImport);
      }
      const createdAt = (await client.query<{ now: Date }>('SELECT transaction_timestamp() AS now')).rows[0].now.toISOString();
      const result: ConfigImportResult = { applied: true, digest, requestId: options.requestId, sections, counts: preview.counts, mappings,
        alreadyApplied: existing.size === sections.length, createdAt, skipped: preview.skipped };
      await client.query(`INSERT INTO cloud_config_import_requests (org_id,actor_id,request_id,digest,sections,result)
        VALUES ($1,$2,$3,$4,$5,$6)`, [principal.orgId, principal.actorId, options.requestId, digest, sections, JSON.stringify(result)]);
      if (!result.alreadyApplied) await client.query(`INSERT INTO cloud_operations_audit (org_id,actor_id,action,detail)
        VALUES ($1,$2,'backup.applied',$3)`, [principal.orgId, principal.actorId, JSON.stringify({ digest, sections, counts: preview.counts })]);
      return result;
    });
  }
}
