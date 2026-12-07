import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import { lockKnowledgeGroupCapacity, MAX_GROUPS, MAX_GROUP_BYTES, MAX_ITEMS } from '../knowledge/index.ts';
import type { KnowledgeGroupKind } from '../knowledge/index.ts';
import { createLibraryBackup, libraryBackupFormat, libraryImportSections, maxLibraryBackupBytes, parseLibraryBackup } from './library-manifest.ts';
import type { LibraryBackup, LibraryGroup, LibraryImportSection } from './library-manifest.ts';
import { stableHash } from './manifest.ts';

type LibraryItem = LibraryGroup['items'][number];
type Scope = { section?: LibraryImportSection; groupId?: string };
type GroupMapping = { groupId: string; itemIds: Record<string, string> };
type SectionMapping = Record<string, GroupMapping>;
type LiveGroup = { id: string; item_count: number; content_bytes: number };
type RestoreGroup = { section: LibraryImportSection; source: LibraryGroup; prior?: GroupMapping; target?: GroupMapping; missing: LibraryItem[] };
type Counts = { projects: number; documents: number; memoryGroups: number; memoryItems: number };
type Existing = Pick<Counts, 'projects' | 'memoryGroups'>;
type Preview = { eligible: boolean; digest: string; sections: LibraryImportSection[]; previewId: string;
  counts: Counts; existing: Existing; blockers: string[]; alreadyApplied: boolean };
type ApplyOptions = { confirm: true; expectedDigest: string; previewId: string; requestId: string; sections: LibraryImportSection[] };
type Applied = Pick<Preview, 'digest' | 'sections' | 'counts' | 'alreadyApplied'> & { applied: true; requestId: string; createdAt: string };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const digestPattern = /^[0-9a-f]{64}$/;
const stableKey = /^[!-~]{8,128}$/;
const kindFor: Record<LibraryImportSection, KnowledgeGroupKind> = { projects: 'project', memoryGroups: 'memory' };
const zeroes = (): Counts => ({ projects: 0, documents: 0, memoryGroups: 0, memoryItems: 0 });
const badInput = () => new AppError('backup_import_invalid', '请选择有效的资料库快照范围和确认参数。', 400);
const tooLarge = () => new AppError('backup_too_large', '资料库快照超过 16 MiB，请按项目或记忆分组分别导出。', 413);

function assertAdmin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '资料库备份与恢复由工作区管理员操作。', 403);
}

function selection(sections: LibraryImportSection[]) {
  if (!Array.isArray(sections) || !sections.length || sections.length > libraryImportSections.length ||
      new Set(sections).size !== sections.length || sections.some(section => !libraryImportSections.includes(section))) throw badInput();
  return libraryImportSections.filter(section => sections.includes(section));
}

async function transaction<T>(pool: Pool, callback: (db: PoolClient) => Promise<T>, repeatableRead = false): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query(repeatableRead ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
    const result = await callback(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { db.release(); }
}

async function audit(db: PoolClient, principal: Principal, action: 'backup.exported' | 'backup.dry_run' | 'backup.applied', detail: Record<string, unknown>) {
  await db.query(`INSERT INTO cloud_operations_audit(org_id,actor_id,action,detail) VALUES($1,$2,$3,$4::jsonb)`,
    [principal.orgId, principal.actorId, action, JSON.stringify({ ...detail, format: libraryBackupFormat })]);
}

async function readSnapshot(db: PoolClient, orgId: string, scope: Scope) {
  type Dated<Fields> = Omit<Fields, 'createdAt' | 'updatedAt'> & { createdAt: Date; updatedAt: Date };
  const dates = <Fields extends { createdAt: Date; updatedAt: Date }>(row: Fields) => ({ ...row,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() });
  const sections: LibraryBackup['sections'] = { projects: [], memoryGroups: [] };
  let estimatedBytes = 512;
  for (const section of scope.section ? [scope.section] : libraryImportSections) {
    const kind = kindFor[section];
    const { rows } = await db.query<Dated<Omit<LibraryGroup, 'items'>>>(`SELECT id,name,description,created_at AS "createdAt",updated_at AS "updatedAt"
      FROM cloud_knowledge_groups WHERE org_id=$1 AND kind=$2 AND ($3::uuid IS NULL OR id=$3) ORDER BY id LIMIT $4`,
    [orgId, kind, scope.groupId ?? null, MAX_GROUPS + 1]);
    if (scope.groupId && !rows.length) throw new AppError('knowledge_not_found', '未找到要导出的资料分组。', 404);
    if (rows.length > MAX_GROUPS) throw tooLarge();
    for (const row of rows) {
      const items = await db.query<Dated<LibraryItem>>(`SELECT id,title,content,created_at AS "createdAt",updated_at AS "updatedAt"
        FROM cloud_knowledge_items WHERE org_id=$1 AND group_id=$2 AND kind=$3 ORDER BY id LIMIT $4`, [orgId, row.id, kind, MAX_ITEMS + 1]);
      if (items.rows.length > MAX_ITEMS) throw tooLarge();
      const group = { ...dates(row), items: items.rows.map(dates) };
      estimatedBytes += Buffer.byteLength(JSON.stringify(group)) + 1;
      if (estimatedBytes > maxLibraryBackupBytes) throw tooLarge();
      sections[section].push(group);
    }
  }
  return sections;
}

async function restorePlan(db: PoolClient, orgId: string, backup: LibraryBackup, sections: LibraryImportSection[], lock = false) {
  const { rows } = await db.query<{ section: LibraryImportSection; mapping: SectionMapping }>(`SELECT section,mapping
    FROM cloud_library_restore_sections WHERE org_id=$1 AND digest=$2 AND section=ANY($3::text[])`, [orgId, backup.integrity.digest, sections]);
  const mappings = new Map(rows.map(row => [row.section, row.mapping]));
  const mappedIds = rows.flatMap(row => Object.values(row.mapping).map(entry => entry.groupId));
  if (lock) await db.query(`SELECT id FROM cloud_knowledge_groups WHERE org_id=$1 AND id=ANY($2::uuid[])
    ORDER BY id FOR UPDATE`, [orgId, mappedIds]);
  const { rows: current } = await db.query<LiveGroup>(`SELECT g.id,
    (SELECT count(*)::int FROM cloud_knowledge_items i WHERE i.group_id=g.id) AS item_count,
    (SELECT coalesce(sum(octet_length(i.content)),0)::int FROM cloud_knowledge_items i WHERE i.group_id=g.id) AS content_bytes
    FROM cloud_knowledge_groups g WHERE g.org_id=$1 AND g.id=ANY($2::uuid[]) ORDER BY g.id`, [orgId, mappedIds]);
  const liveGroups = new Map(current.map(row => [row.id, row]));
  const { rows: items } = await db.query<{ id: string; group_id: string }>(`SELECT id,group_id FROM cloud_knowledge_items
    WHERE org_id=$1 AND group_id=ANY($2::uuid[])`, [orgId, current.map(row => row.id)]);
  const liveItems = new Map(items.map(row => [row.id, row.group_id]));
  const { rows: totals } = await db.query<{ kind: KnowledgeGroupKind; count: number }>(`SELECT kind,count(*)::int AS count
    FROM cloud_knowledge_groups WHERE org_id=$1 GROUP BY kind`, [orgId]);
  const byKind = new Map(totals.map(row => [row.kind, row.count]));
  const existing: Existing = { projects: byKind.get('project') ?? 0, memoryGroups: byKind.get('memory') ?? 0 };
  const counts = zeroes(), pending: RestoreGroup[] = [];
  const blockers = new Set<string>();
  let sourceGroups = 0;
  for (const section of sections) {
    for (const group of backup.sections[section]) {
      sourceGroups++;
      const prior = mappings.get(section)?.[group.id.toLowerCase()];
      const currentGroup = prior && liveGroups.get(prior.groupId);
      const target = currentGroup ? prior : undefined;
      const missing = target ? group.items.filter(item => liveItems.get(target.itemIds[item.id.toLowerCase()]) !== target.groupId) : group.items;
      if (target && !missing.length) continue;
      if (!target) counts[section]++;
      counts[section === 'projects' ? 'documents' : 'memoryItems'] += missing.length;
      if (currentGroup && (currentGroup.item_count + missing.length > MAX_ITEMS ||
        currentGroup.content_bytes + missing.reduce((bytes, item) => bytes + Buffer.byteLength(item.content), 0) > MAX_GROUP_BYTES)) {
        blockers.add('library_restore_item_limit');
      }
      pending.push({ section, source: group, prior, target, missing });
    }
    if (existing[section] + counts[section] > MAX_GROUPS) blockers.add('library_restore_group_limit');
  }
  if (!sourceGroups) blockers.add('backup_no_selected_library');
  const targetHash = stableHash(pending.map(({ section, source, prior, target, missing }) =>
    [section, source.id, prior?.groupId ?? null, target?.groupId ?? null,
      missing.map(item => [item.id, prior?.itemIds[item.id.toLowerCase()] ?? null])]));
  return { existing, counts, blockers: [...blockers], pending, mappings, targetHash, alreadyApplied: Boolean(sourceGroups && !pending.length) };
}

async function restoreGroup(db: PoolClient, principal: Principal, entry: RestoreGroup): Promise<GroupMapping> {
  const { source, section, target, missing } = entry;
  const groupId = target?.groupId ?? randomUUID(), kind = kindFor[section];
  if (target) {
    await db.query('UPDATE cloud_knowledge_groups SET updated_at=greatest(updated_at,clock_timestamp()) WHERE org_id=$1 AND id=$2', [principal.orgId, groupId]);
  } else {
    await db.query(`INSERT INTO cloud_knowledge_groups(id,org_id,actor_id,kind,name,description,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [groupId, principal.orgId, principal.actorId, kind, source.name, source.description,
      new Date(source.createdAt).toISOString(), new Date(source.updatedAt).toISOString()]);
  }
  const itemIds = { ...target?.itemIds };
  const items = missing.map(item => ({ ...item, id: (itemIds[item.id.toLowerCase()] = randomUUID()),
    createdAt: new Date(item.createdAt).toISOString(), updatedAt: new Date(item.updatedAt).toISOString() }));
  if (items.length) await db.query(`INSERT INTO cloud_knowledge_items(id,group_id,org_id,kind,title,content,created_at,updated_at)
    SELECT item.id,$1,$2,$3,item.title,item.content,item."createdAt",item."updatedAt"
    FROM jsonb_to_recordset($4::jsonb) AS item(id uuid,title text,content text,"createdAt" timestamptz,"updatedAt" timestamptz)`,
  [groupId, principal.orgId, kind, JSON.stringify(items)]);
  return { groupId, itemIds };
}

export class LibraryBackupStore {
  private readonly pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  async export(principal: Principal, scope: Scope = {}) {
    assertAdmin(principal);
    if (scope.section !== undefined && !libraryImportSections.includes(scope.section) ||
      scope.groupId !== undefined && (!scope.section || !UUID.test(scope.groupId))) throw badInput();
    return transaction(this.pool, async db => {
      const createdAt = (await db.query<{ now: Date }>('SELECT transaction_timestamp() AS now')).rows[0].now.toISOString();
      const sections = await readSnapshot(db, principal.orgId, scope);
      const backup = createLibraryBackup(sections, createdAt);
      await audit(db, principal, 'backup.exported', { digest: backup.integrity.digest,
        sections: scope.section ? [scope.section] : [...libraryImportSections],
        count: Object.values(sections).reduce((count, groups) => count + groups.reduce((sum, group) => sum + 1 + group.items.length, 0), 0) });
      return backup;
    }, true);
  }

  async preview(principal: Principal, input: unknown, selected: LibraryImportSection[]): Promise<Preview> {
    assertAdmin(principal);
    const sections = selection(selected), backup = parseLibraryBackup(input), digest = backup.integrity.digest;
    return transaction(this.pool, async db => {
      const { existing, counts, blockers, targetHash, alreadyApplied } = await restorePlan(db, principal.orgId, backup, sections);
      const previewId = randomUUID(), eligible = !blockers.length;
      if (eligible) await audit(db, principal, 'backup.dry_run', { digest, sections, previewId, targetHash, counts });
      return { eligible, digest, sections, previewId, counts, existing, blockers, alreadyApplied };
    }, true);
  }

  async apply(principal: Principal, input: unknown, options: ApplyOptions): Promise<Applied> {
    assertAdmin(principal);
    if (!options || options.confirm !== true || !UUID.test(options.previewId) || !digestPattern.test(options.expectedDigest) ||
        typeof options.requestId !== 'string' || !stableKey.test(options.requestId) || options.requestId.startsWith('internal:')) throw badInput();
    const sections = selection(options.sections), backup = parseLibraryBackup(input), digest = backup.integrity.digest;
    if (digest !== options.expectedDigest) throw new AppError('backup_digest_changed', '备份内容与已确认的预检校验值不一致。', 409);
    return transaction(this.pool, async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 303019))', ['library-restore:' + principal.orgId]);
      const { rows: [prior] } = await db.query<{ digest: string; sections: string[]; result: Applied }>(`SELECT digest,sections,result
        FROM cloud_library_restore_requests WHERE org_id=$1 AND actor_id=$2 AND request_id=$3`, [principal.orgId, principal.actorId, options.requestId]);
      if (prior) {
        if (prior.digest !== digest || prior.sections.join(',') !== sections.join(',')) {
          throw new AppError('idempotency_conflict', '同一请求编号已用于另一份快照或范围。', 409);
        }
        return { ...prior.result, alreadyApplied: true };
      }
      const { rows: [receipt] } = await db.query<{ target_hash: string }>(`SELECT detail->>'targetHash' AS target_hash FROM cloud_operations_audit
        WHERE org_id=$1 AND actor_id=$2 AND action='backup.dry_run' AND detail->>'format'=$3 AND detail->>'digest'=$4
          AND detail->>'previewId'=$5 AND detail->'sections'=$6::jsonb AND created_at>clock_timestamp()-interval '30 minutes'
        ORDER BY created_at DESC LIMIT 1`, [principal.orgId, principal.actorId, libraryBackupFormat, digest, options.previewId, JSON.stringify(sections)]);
      if (!receipt) throw new AppError('backup_preflight_required', '请先在当前工作区预检这份快照和恢复范围。', 409);
      for (const section of sections) await lockKnowledgeGroupCapacity(db, principal.orgId, kindFor[section]);
      const plan = await restorePlan(db, principal.orgId, backup, sections, true);
      if (plan.blockers.length) throw new AppError(plan.blockers[0], '目标工作区的资料数量或正文容量已达上限。', 409);
      if (!plan.alreadyApplied && plan.targetHash !== receipt.target_hash) {
        throw new AppError('library_restore_target_changed', '当前待恢复的资料已变化，请重新预检。', 409);
      }
      for (const entry of plan.pending) {
        let mapping = plan.mappings.get(entry.section);
        if (!mapping) { mapping = {}; plan.mappings.set(entry.section, mapping); }
        mapping[entry.source.id.toLowerCase()] = await restoreGroup(db, principal, entry);
      }
      for (const section of new Set(plan.pending.map(entry => entry.section))) {
        await db.query(`INSERT INTO cloud_library_restore_sections(org_id,digest,section,mapping) VALUES($1,$2,$3,$4::jsonb)
          ON CONFLICT(org_id,digest,section) DO UPDATE SET mapping=excluded.mapping`, [principal.orgId, digest, section, JSON.stringify(plan.mappings.get(section))]);
      }
      const createdAt = (await db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now.toISOString();
      const result: Applied = { applied: true, digest, sections, requestId: options.requestId, counts: plan.counts, alreadyApplied: plan.alreadyApplied, createdAt };
      await db.query(`INSERT INTO cloud_library_restore_requests(org_id,actor_id,request_id,digest,sections,result) VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
        [principal.orgId, principal.actorId, options.requestId, digest, sections, JSON.stringify(result)]);
      if (!result.alreadyApplied) await audit(db, principal, 'backup.applied', { digest, sections, counts: plan.counts });
      return result;
    });
  }
}
