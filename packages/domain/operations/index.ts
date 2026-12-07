import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import { backupFormat, countsOf, maxBackupBytes, maxSectionRows, parseBackup, safeSource, safeText, scrub, sectionNames, stableHash } from './manifest.ts';
import type { ConfigImportSection } from './apply.ts';
import type { BackupCounts, BusinessBackup, Section } from './manifest.ts';

export type { BusinessBackup } from './manifest.ts';
export { OperationsImportStore } from './apply.ts';
export type { ConfigImportOptions, ConfigImportPreview, ConfigImportResult, ConfigImportSection } from './apply.ts';
export type AuditSource = 'access' | 'publishing' | 'task' | 'automation' | 'collection' | 'operations';
export interface AuditRecord {
  id: string; source: AuditSource; action: string; actorId: string; entityId: string;
  createdAt: string; detail: Record<string, unknown>;
}
export interface BackupDryRun {
  valid: true; format: typeof backupFormat; version: 1; createdAt: string; counts: BackupCounts;
  redactions: number; canApply: false; requiresRebind: string[]; digest: string;
}

const excluded = ['activeSessions', 'credentials', 'accountIdentityProof', 'browserProfiles', 'assetBytes', 'draftBodies', 'providerSettings', 'liveQueues', 'knowledgeAndMemory'];
const sourceNames = new Set<AuditSource>(['access', 'publishing', 'task', 'automation', 'collection', 'operations']);
const windows: Record<AuditSource, string> = {
  access: `SELECT created_at audit_at,'access'::text source,id::text row_id,actor_id,action,coalesce(request_id,key_id)::text entity_id,
    jsonb_build_object('keyId',key_id,'requestId',request_id) detail FROM cloud_access_audit WHERE org_id=$1`,
  publishing: `SELECT created_at audit_at,'publishing'::text source,id::text row_id,actor_id,action,entity_id::text,
    jsonb_build_object('status',detail->>'status','revision',detail->'revision','platformId',detail->>'platformId',
      'taskId',detail->>'taskId','jobId',detail->>'jobId','draftId',detail->>'draftId',
      'code',CASE WHEN detail->>'code' IN ('medium_rate_limited','medium_save_failed') THEN detail->>'code' END) detail
    FROM publishing_audit WHERE org_id=$1`,
  task: `SELECT e.created_at audit_at,'task'::text source,e.id::text row_id,
    CASE WHEN e.type IN ('task.verification.recorded','task.memory_tidy.applied','task.memory_tidy.undone')
      THEN coalesce(e.data->>'actorId',t.actor_id) ELSE t.actor_id END AS actor_id,
    e.type action,t.id::text entity_id,
    jsonb_build_object('status',e.data->>'status','taskStatus',e.data->>'taskStatus','jobId',e.data->>'jobId',
      'kind',e.data->>'kind','code',e.data->>'code','failed',e.data->'failed','step',e.data->'step','tokens',e.data->'tokens') ||
      CASE WHEN e.type='task.verification.recorded' THEN jsonb_build_object('decision',e.data->>'action',
        'outcome',e.data->>'outcome','tool',e.data->>'name','callId',e.data->>'callId')
        WHEN e.type IN ('task.memory_tidy.preview','task.memory_tidy.applied','task.memory_tidy.undone')
        THEN jsonb_build_object('changeCount',e.data->'changeCount') ELSE '{}'::jsonb END AS detail
    FROM cloud_task_events e JOIN cloud_tasks t ON t.id=e.task_id WHERE t.org_id=$1 AND e.type<>'browser.create_dispatched'`,
  automation: `SELECT r.created_at audit_at,'automation'::text source,r.id::text row_id,s.actor_id,'schedule.triggered'::text action,
    s.id::text entity_id,jsonb_build_object('runId',r.id,'taskId',r.task_id,'trigger',r.trigger,'status',r.status,'code',r.failure_code,
    'variantIndex',r.variant_index,'batchId',r.batch_id,'batchSize',r.batch_size) detail
    FROM cloud_schedule_runs r JOIN cloud_schedules s ON s.id=r.schedule_id WHERE s.org_id=$1`,
  collection: `SELECT created_at audit_at,'collection'::text source,id::text row_id,actor_id,'collection.started'::text action,id::text entity_id,
    jsonb_build_object('status',status,'datasetId',dataset_id,'taskId',task_id,'schemaVersion',schema_version) detail
    FROM cloud_collection_runs WHERE org_id=$1`,
  operations: `SELECT created_at audit_at,'operations'::text source,id::text row_id,actor_id,action,id::text entity_id,detail
    FROM cloud_operations_audit WHERE org_id=$1`,
};

// Explicit projections deliberately omit access digests, provider run IDs,
// source checkpoints, job payloads/results and all execution-enabling fields.
const snapshotQueries: Record<Section, string> = {
  tasks: `SELECT id,mode,status,created_at AS "createdAt",updated_at AS "updatedAt" FROM cloud_tasks
    WHERE org_id=$1 AND status IN ('done','failed','cancelled','unknown') ORDER BY id`,
  schedules: `SELECT s.id,s.title,s.goal,s.timezone,s.cadence,s.enabled AS "wasEnabled",
    (s.profile_id IS NOT NULL OR s.egress_line_id IS NOT NULL OR s.model_id IS NOT NULL OR coalesce(members.requires_rebind,false)) AS "requiresRebind",
    s.deleted_at AS "deletedAt",s.revision,s.created_at AS "createdAt",s.updated_at AS "updatedAt",members.variants,s.rotation,s.task_mode_id AS "taskModeId"
    FROM cloud_schedules s LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('title',member->>'title','goal',member->>'goal','requiresRebind',requires_rebind)
          || CASE WHEN member ? 'taskModeId' THEN jsonb_build_object('taskModeId',member->'taskModeId') ELSE '{}'::jsonb END ORDER BY ordinal) variants,
        bool_or(requires_rebind) requires_rebind
      FROM (
        SELECT member,ordinal,(member->>'profileId' IS NOT NULL OR member->>'egressLineId' IS NOT NULL OR member->>'model' IS NOT NULL) requires_rebind
        FROM jsonb_array_elements(s.variants) WITH ORDINALITY AS v(member,ordinal)
      ) variants
    ) members ON true WHERE s.org_id=$1 ORDER BY s.id`,
  scheduleRuns: `SELECT r.id,r.schedule_id AS "scheduleId",t.id AS "taskId",r.trigger,r.scheduled_at AS "scheduledAt",r.status,
    CASE WHEN r.variant_index IS NOT NULL THEN jsonb_build_object('index',r.variant_index,'title',r.variant_title) END AS variant,
    CASE WHEN r.batch_id IS NOT NULL THEN jsonb_build_object('id',r.batch_id,'size',r.batch_size) END AS batch,
    r.created_at AS "createdAt",r.updated_at AS "updatedAt" FROM cloud_schedule_runs r JOIN cloud_schedules s ON s.id=r.schedule_id
    LEFT JOIN cloud_tasks t ON t.id=r.task_id AND t.org_id=s.org_id AND t.status IN ('done','failed','cancelled','unknown')
    WHERE s.org_id=$1 AND r.status IN ('dispatched','cancelled','failed','skipped') ORDER BY r.id`,
  collectionDatasets: `SELECT id,name,description,dedupe_fields AS "dedupeFields",current_schema_version AS "currentSchemaVersion",revision,
    created_at AS "createdAt",updated_at AS "updatedAt" FROM cloud_collection_datasets WHERE org_id=$1 ORDER BY id`,
  collectionSchemas: `SELECT dataset_id AS "datasetId",version,fields,schema_hash AS "schemaHash",created_at AS "createdAt"
    FROM cloud_collection_schemas WHERE org_id=$1 ORDER BY dataset_id,version`,
  collectionTasks: `SELECT id,dataset_id AS "datasetId",schema_version AS "schemaVersion",config->>'name' AS name,
    config->>'instructions' AS instructions,config->'entryUrls' AS "entryUrls",config->'allowedHosts' AS "allowedHosts",
    config->>'writePolicy' AS "writePolicy",(config->>'enabled')::boolean AS "wasEnabled",(config->>'maxRecordsPerRun')::integer AS "maxRecordsPerRun",
    (history_only OR (config->>'profileId') IS NOT NULL OR (config->>'egressLineId') IS NOT NULL) AS "requiresRebind",
    revision,created_at AS "createdAt",updated_at AS "updatedAt" FROM cloud_collection_tasks WHERE org_id=$1 ORDER BY id`,
  collectionRuns: `SELECT id,task_id AS "taskId",dataset_id AS "datasetId",schema_version AS "schemaVersion",status,
    created_at AS "createdAt",updated_at AS "updatedAt",ended_at AS "endedAt" FROM cloud_collection_runs
    WHERE org_id=$1 AND status IN ('completed','partial','failed','recoverable','stopped') ORDER BY id`,
  collectionRecords: `SELECT r.id,r.dataset_id AS "datasetId",r.schema_version AS "schemaVersion",r.identity_key AS "identityKey",r.content_hash AS "contentHash",
    r.data,r.source_url AS "sourceUrl",r.first_seen_run_id AS "firstSeenRunId",r.last_seen_run_id AS "lastSeenRunId",r.deleted_at AS "deletedAt",
    r.created_at AS "createdAt",r.updated_at AS "updatedAt" FROM cloud_collection_records r
    JOIN cloud_collection_runs first ON first.id=r.first_seen_run_id AND first.org_id=r.org_id
    JOIN cloud_collection_runs latest ON latest.id=r.last_seen_run_id AND latest.org_id=r.org_id
    WHERE r.org_id=$1 AND first.status IN ('completed','partial','failed','recoverable','stopped')
      AND latest.status IN ('completed','partial','failed','recoverable','stopped') ORDER BY r.id`,
  publishingAccounts: `SELECT id,platform_id AS "platformId",platform_account_id AS "platformAccountId",display_name AS "displayName",
    verified_at AS "verifiedAt",archived,revision,created_at AS "createdAt",updated_at AS "updatedAt"
    FROM publishing_accounts WHERE org_id=$1 ORDER BY id`,
  publishingDrafts: `SELECT d.id,d.account_id AS "accountId",d.content->>'title' AS title,d.content->>'bodyFormat' AS "bodyFormat",
    char_length(d.content->>'body') AS "bodyCharacters",d.revision,d.state,d.created_at AS "createdAt",d.updated_at AS "updatedAt"
    FROM publishing_drafts d JOIN publishing_accounts a ON a.id=d.account_id AND a.org_id=d.org_id WHERE d.org_id=$1 ORDER BY d.id`,
  publishingPlans: `SELECT p.id,p.account_id AS "accountId",p.label,p.draft_ids AS "draftIds",p.status,p.revision,
    p.created_at AS "createdAt",p.updated_at AS "updatedAt" FROM publishing_plans p JOIN publishing_accounts a ON a.id=p.account_id AND a.org_id=p.org_id
    WHERE p.org_id=$1 ORDER BY p.id`,
  assetLibraries: `SELECT id,name,description,created_at AS "createdAt",updated_at AS "updatedAt"
    FROM cloud_asset_libraries WHERE org_id=$1 ORDER BY id`,
  assetItems: `SELECT i.id,i.library_id AS "libraryId",i.filename,i.mime,i.size,i.sha256,i.created_at AS "createdAt"
    FROM cloud_asset_items i JOIN cloud_asset_libraries l ON l.id=i.library_id WHERE l.org_id=$1 ORDER BY i.id`,
};

type AuditRow = { audit_at: Date; timestamp_key: string; source: AuditSource; row_id: string; actor_id: string; action: string; entity_id: string; detail: Record<string, unknown> };
type AuditCursor = [timestamp: string, source: AuditSource | '', id: string];

function admin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '只有工作区管理员可以查看审计和备份。', 403);
}

function cursorFor(value?: string): AuditCursor {
  if (!value) return ['9999-12-31T00:00:00.000Z', '', ''];
  if (typeof value === 'string' && value.length < 250) {
    if (/^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value))) return [new Date(value).toISOString(), '', ''];
    try {
      const decoded = JSON.parse(Buffer.from(value, 'base64url').toString()) as AuditCursor;
      if (Array.isArray(decoded) && decoded.length === 3 && typeof decoded[0] === 'string' && Number.isFinite(Date.parse(decoded[0])) &&
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(decoded[0]) && sourceNames.has(decoded[1] as AuditSource) &&
          typeof decoded[2] === 'string' && /^[a-f\d-]{1,40}$/.test(decoded[2])) return decoded;
    } catch { /* Uniform error below. */ }
  }
  throw new AppError('invalid_audit_cursor', '审计分页游标无效。', 400);
}

const asJSON = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const DEFAULT_AUDIT_LIMIT = 50;
const MAX_AUDIT_LIMIT = 200;

async function recordAudit(db: PoolClient | Pool, principal: Principal, action: 'backup.exported' | 'backup.dry_run' | 'backup.rejected', detail: Record<string, unknown>) {
  await db.query('INSERT INTO cloud_operations_audit (org_id,actor_id,action,detail) VALUES ($1,$2,$3,$4)',
    [principal.orgId, principal.actorId, action, JSON.stringify(detail)]);
}

export class OperationsStore {
  private pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  async listAudit(principal: Principal, { source, before, limit = DEFAULT_AUDIT_LIMIT }: { source?: AuditSource; before?: string; limit?: number } = {}) {
    admin(principal);
    if (source !== undefined && !sourceNames.has(source) || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_AUDIT_LIMIT) {
      throw new AppError('invalid_audit_filter', '审计来源或分页参数无效。');
    }
    const cursor = cursorFor(before);
    // Bound each source before unioning the workbench's full event history.
    // Preserve full timestamp precision in the cursor without converting via JS Date.
    const sql = (source ? [source] : [...sourceNames]).map(name => `(SELECT * FROM (${windows[name]}) feed
      WHERE (audit_at,source,row_id) < ($2::timestamptz,$3::text,$4::text)
      ORDER BY audit_at DESC,source DESC,row_id DESC LIMIT $5)`).join(' UNION ALL ');
    const data = await this.pool.query<AuditRow>(`SELECT *,to_char(audit_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS timestamp_key
      FROM (${sql}) combined ORDER BY audit_at DESC,source DESC,row_id DESC LIMIT $5`, [principal.orgId, ...cursor, limit + 1]);
    const page = data.rows.slice(0, limit);
    const last = page.at(-1);
    const items: AuditRecord[] = page.map(row => ({ id: `${row.source}:${row.row_id}`, source: row.source, action: safeText(row.action),
      actorId: safeText(row.actor_id), entityId: row.entity_id, createdAt: row.audit_at.toISOString(),
      detail: scrub(Object.fromEntries(Object.entries(row.detail || {}).filter(([, value]) => value !== null)), () => {}) as Record<string, unknown> }));
    return { items, nextCursor: last && data.rows.length > limit ? Buffer.from(JSON.stringify([last.timestamp_key, last.source, last.row_id])).toString('base64url') : null };
  }

  async exportBackup(principal: Principal): Promise<BusinessBackup> {
    admin(principal);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const createdAt = (await client.query<{ timestamp: Date }>('SELECT transaction_timestamp() AS timestamp')).rows[0].timestamp.toISOString();
      const raw: Partial<Record<Section, unknown>> = {};
      let bytes = 0, redactions = 0;
      for (const section of sectionNames) {
        const { rows } = await client.query(`${snapshotQueries[section]} LIMIT $2`, [principal.orgId, maxSectionRows + 1]);
        if (rows.length > maxSectionRows) throw new AppError('backup_too_large', '备份栏目超出 5000 条上限。', 413);
        const change = () => { redactions++; };
        if (section === 'schedules') for (const row of rows) {
          if (row.variants === null) { delete row.variants; delete row.rotation; }
          if (row.taskModeId === null) delete row.taskModeId;
        }
        if (section === 'scheduleRuns') for (const row of rows) {
          if (row.variant === null) delete row.variant;
          if (row.batch === null) delete row.batch;
        }
        if (section === 'collectionTasks') for (const row of rows) row.entryUrls = row.entryUrls.map((url: string) => safeSource(url, change));
        if (section === 'collectionRecords') for (const row of rows) if (row.sourceUrl !== null) row.sourceUrl = safeSource(row.sourceUrl, change);
        const safe = scrub(asJSON(rows), change);
        bytes += Buffer.byteLength(JSON.stringify(safe));
        if (bytes > maxBackupBytes) throw new AppError('backup_too_large', '备份大于 16 MiB 上限。', 413);
        raw[section] = safe;
      }
      const payload = { format: backupFormat, version: 1 as const, createdAt, sections: raw, redactions };
      const backup = parseBackup({ ...payload, integrity: { algorithm: 'sha256', digest: stableHash(payload) } });
      await recordAudit(client, principal, 'backup.exported', { count: Object.values(countsOf(backup)).reduce((a, b) => a + b, 0), redactions });
      await client.query('COMMIT');
      return backup;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  async dryRunImport(principal: Principal, input: unknown, sections?: ConfigImportSection[]): Promise<BackupDryRun> {
    admin(principal);
    let backup;
    try { backup = parseBackup(input); }
    catch (error) {
      await recordAudit(this.pool, principal, 'backup.rejected', { code: error instanceof AppError ? error.code : 'backup_invalid' });
      throw error;
    }
    const counts = countsOf(backup);
    await recordAudit(this.pool, principal, 'backup.dry_run', { count: Object.values(counts).reduce((a, b) => a + b, 0),
      redactions: backup.redactions, digest: backup.integrity.digest, ...(sections ? { sections: [...sections].sort() } : {}) });
    return { valid: true, format: backupFormat, version: 1, createdAt: backup.createdAt,
      counts, redactions: backup.redactions, canApply: false, requiresRebind: [...excluded], digest: backup.integrity.digest };
  }
}
