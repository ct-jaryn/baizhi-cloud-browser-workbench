import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import type { AssetRepository } from '../assets/index.ts';
import type { PublishingStore } from '../publishing/store/store.ts';
import { assetReferences, historicalDraft, nativeLinks, restorePublishingPlan } from './publishing-restore-plan.ts';
import { createPublishingBackup, maxPublishingBackupBytes, parsePublishingBackup, publishingBackupFormat } from './publishing-manifest.ts';
import type { PublishingBackup } from './publishing-manifest.ts';
import { stableHash } from './manifest.ts';

type Operation = 'import' | 'restore';
type Confirmation = { previewId: string; requestId: string };
type TargetAccount = { accountId: string; expectedAccountRevision: number };
type ImportReceipt = { archiveId: string; digest: string };
type Materialization = { drafts: Record<string, string>; plans: Record<string, string> };
type Counts = ReturnType<typeof counts>;
type ArchiveRow = { id: string; digest: string; payload: PublishingBackup; counts: Counts; created_at: Date };
type Draft = PublishingBackup['drafts'][number];
type Plan = PublishingBackup['plans'][number];
type Dated<Row> = Omit<Row, 'createdAt' | 'updatedAt'> & { createdAt: Date; updatedAt: Date };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const notFound = () => new AppError('publishing_backup_not_found', '未找到此工作区的发文档案。', 404);
const previewExpired = () => new AppError('publishing_restore_preview_expired', '恢复预检已失效，请按当前范围重新预检。', 409);
const tooLarge = () => new AppError('publishing_backup_too_large', '此账号的发文备份超过单个文件的容量上限。', 413);

function assertAdmin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '发文备份与恢复由工作区管理员操作。', 403);
}

function identifier(value: string) {
  if (typeof value !== 'string' || !uuid.test(value)) throw new AppError('invalid_args', '请求参数有误。', 400);
  return value.toLowerCase();
}

function counts(backup: PublishingBackup) {
  return { drafts: backup.drafts.length, plans: backup.plans.length, historical: backup.drafts.filter(historicalDraft).length, media: backup.assets.length };
}

function normalizedTarget(target: TargetAccount): TargetAccount {
  const accountId = identifier(target.accountId);
  if (!Number.isSafeInteger(target.expectedAccountRevision) || target.expectedAccountRevision < 1 ||
      target.expectedAccountRevision > 2147483646) throw new AppError('invalid_args', '请提供当前发布账号的版本。', 400);
  return { accountId, expectedAccountRevision: target.expectedAccountRevision };
}

async function audit(db: PoolClient, principal: Principal, action: 'backup.exported' | 'backup.applied', detail: object) {
  await db.query(`INSERT INTO cloud_operations_audit(org_id,actor_id,action,detail) VALUES($1,$2,$3,$4::jsonb)`,
    [principal.orgId, principal.actorId, action, JSON.stringify({ format: publishingBackupFormat, ...detail })]);
}

async function createPreview(db: PoolClient, principal: Principal, operation: Operation, scope: string, target: string | null) {
  await db.query(`DELETE FROM publishing_backup_previews WHERE id IN (
    SELECT id FROM publishing_backup_previews WHERE org_id=$1 AND actor_id=$2 ORDER BY expires_at DESC,id OFFSET 49
  )`, [principal.orgId, principal.actorId]);
  const previewId = randomUUID();
  const { rows: [{ expires_at }] } = await db.query<{ expires_at: Date }>(`INSERT INTO publishing_backup_previews
    (id,org_id,actor_id,operation,scope_digest,target_digest,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '30 minutes') RETURNING expires_at`,
  [previewId, principal.orgId, principal.actorId, operation, scope, target]);
  return { previewId, expiresAt: expires_at.toISOString() };
}

async function assertPreview(db: PoolClient, principal: Principal, operation: Operation, previewId: string, scope: string) {
  const { rows: [row] } = await db.query<{ target_digest: string | null }>(`SELECT target_digest FROM publishing_backup_previews
    WHERE id=$1 AND org_id=$2 AND actor_id=$3 AND operation=$4 AND scope_digest=$5 AND expires_at>clock_timestamp()`,
  [previewId, principal.orgId, principal.actorId, operation, scope]);
  if (!row) throw previewExpired();
  return row.target_digest;
}

async function confirmed<T extends ImportReceipt | Materialization>(db: PoolClient, principal: Principal, operation: Operation,
  options: Confirmation, scope: string, apply: (expectedTarget: string | null) => Promise<T>) {
  const previewId = identifier(options.previewId), requestId = identifier(options.requestId);
  const { rows: [prior] } = await db.query<{ preview_id: string; scope_digest: string; receipt: T }>(`SELECT preview_id,scope_digest,receipt
    FROM publishing_backup_requests WHERE org_id=$1 AND actor_id=$2 AND operation=$3 AND request_id=$4`,
  [principal.orgId, principal.actorId, operation, requestId]);
  if (prior) {
    if (prior.preview_id !== previewId || prior.scope_digest !== scope) {
      throw new AppError('publishing_restore_request_conflict', '此请求编号已关联另一份备份或恢复范围。', 409);
    }
    return prior.receipt;
  }
  const result = await apply(await assertPreview(db, principal, operation, previewId, scope));
  await db.query(`INSERT INTO publishing_backup_requests(org_id,actor_id,operation,request_id,preview_id,scope_digest,receipt)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`, [principal.orgId, principal.actorId, operation, requestId, previewId, scope, JSON.stringify(result)]);
  await db.query('DELETE FROM publishing_backup_previews WHERE id=$1', [previewId]);
  return result;
}

async function downloadSnapshot(db: PoolClient, orgId: string, accountId: string) {
  const { rows: [account] } = await db.query<PublishingBackup['account']>(`SELECT id,platform_id AS "platformId",
    platform_account_id AS "platformAccountId",display_name AS "displayName" FROM publishing_accounts WHERE org_id=$1 AND id=$2`, [orgId, accountId]);
  if (!account) throw new AppError('publishing_not_found', '未找到此工作区的发布账号。', 404);
  // A conservative byte estimate avoids loading arbitrarily large accounts.
  const { rows: [limits] } = await db.query<{ bytes: number }>(`SELECT
    ((SELECT coalesce(sum(octet_length(content::text)+100),0) FROM publishing_drafts WHERE org_id=$1 AND account_id=$2)
      + (SELECT coalesce(sum(octet_length(label)+38*cardinality(draft_ids)+100),0) FROM publishing_plans WHERE org_id=$1 AND account_id=$2))::float8 AS bytes`,
  [orgId, accountId]);
  if (limits.bytes > maxPublishingBackupBytes) throw tooLarge();
  const { rows: draftRows } = await db.query<Dated<Draft>>(`SELECT d.id,d.content,d.revision,d.state,d.created_at AS "createdAt",d.updated_at AS "updatedAt",
    (EXISTS(SELECT 1 FROM publishing_submissions s WHERE s.org_id=$1 AND s.draft_id=d.id
        AND (s.dispatched_at IS NOT NULL OR s.dispatch_job_id IS NOT NULL OR s.state<>'revoked'))
      OR EXISTS(SELECT 1 FROM publishing_preparations p WHERE p.org_id=$1 AND p.draft_id=d.id AND p.state<>'opening')
    ) AS "potentiallyDispatched"
    FROM publishing_drafts d WHERE d.org_id=$1 AND d.account_id=$2 ORDER BY d.id`, [orgId, accountId]);
  const { rows: planRows } = await db.query<Dated<Plan>>(`SELECT id,label,draft_ids AS "draftIds",status,revision,created_at AS "createdAt",updated_at AS "updatedAt"
    FROM publishing_plans WHERE org_id=$1 AND account_id=$2 ORDER BY id`, [orgId, accountId]);
  const dates = <Row extends { createdAt: Date; updatedAt: Date }>(row: Row) => ({ ...row, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() });
  const drafts = draftRows.map(dates);
  const ids = [...new Set(drafts.flatMap(assetReferences).filter(id => uuid.test(id)))];
  const { rows: assets } = await db.query<PublishingBackup['assets'][number]>(`SELECT i.id,i.mime,i.size,i.sha256 FROM cloud_asset_items i
    JOIN cloud_asset_libraries l ON l.id=i.library_id AND l.org_id=$1 WHERE i.id=ANY($2::uuid[]) ORDER BY i.id`, [orgId, ids]);
  return createPublishingBackup({ account, drafts, plans: planRows.map(dates), assets });
}

async function loadArchive(db: PoolClient, orgId: string, archiveId: string) {
  const { rows: [row] } = await db.query<ArchiveRow>('SELECT * FROM publishing_backup_archives WHERE org_id=$1 AND id=$2', [orgId, archiveId]);
  if (!row) throw notFound();
  return row;
}

type RestorePlan = Awaited<ReturnType<typeof restorePublishingPlan>>;
function planView(plan: RestorePlan) {
  return { draftIds: plan.drafts.map(row => row.id), planIds: plan.plans.map(row => row.id),
    media: Object.fromEntries(plan.media), blockedDrafts: plan.blockedDrafts, blockedPlans: plan.blockedPlans };
}
function planIntegrity(plan: RestorePlan) {
  return stableHash({ ...planView(plan), draftLinks: plan.draftLinks, planLinks: plan.planLinks });
}

export class PublishingBackupStore {
  private readonly pool: Pool;
  private readonly publishing: PublishingStore;
  private readonly assets?: AssetRepository;

  constructor(pool: Pool, publishing: PublishingStore, assets?: AssetRepository) {
    this.pool = pool;
    this.publishing = publishing;
    this.assets = assets;
  }

  private async transact<T>(principal: Principal, work: (db: PoolClient) => Promise<T>, snapshot = false) {
    assertAdmin(principal);
    const db = await this.pool.connect();
    try {
      await db.query(snapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
      if (!snapshot) await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['publishing-backup:' + principal.orgId]);
      const result = await work(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
  }

  async export(principal: Principal, accountId: string) {
    return this.transact(principal, async db => {
      const backup = await downloadSnapshot(db, principal.orgId, identifier(accountId));
      await audit(db, principal, 'backup.exported', { accountId, digest: backup.integrity.digest, counts: counts(backup) });
      return backup;
    }, true);
  }

  async preview(principal: Principal, input: unknown) {
    assertAdmin(principal);
    const backup = parsePublishingBackup(input);
    return this.transact(principal, async db => {
      const digest = backup.integrity.digest;
      const preview = await createPreview(db, principal, 'import', digest, null);
      return { ...preview, digest, account: { displayName: backup.account.displayName, platformId: backup.account.platformId }, counts: counts(backup) };
    });
  }

  async import(principal: Principal, input: unknown, options: Confirmation) {
    assertAdmin(principal);
    const backup = parsePublishingBackup(input), digest = backup.integrity.digest;
    return this.transact(principal, db => confirmed(db, principal, 'import', options, digest, async () => {
      const { rows: [existing] } = await db.query<{ id: string }>('SELECT id FROM publishing_backup_archives WHERE org_id=$1 AND digest=$2',
        [principal.orgId, digest]);
      if (existing) return { archiveId: existing.id, digest };
      const archiveId = randomUUID(), summary = counts(backup);
      await db.query(`INSERT INTO publishing_backup_archives(org_id,id,digest,payload,counts) VALUES($1,$2,$3,$4::jsonb,$5::jsonb)`,
        [principal.orgId, archiveId, digest, JSON.stringify(backup), JSON.stringify(summary)]);
      await audit(db, principal, 'backup.applied', { archiveId, digest, operation: 'archive', counts: summary });
      return { archiveId, digest };
    }));
  }

  async list(principal: Principal, rawBefore?: string) {
    assertAdmin(principal);
    const { rows } = await this.pool.query<{ id: string; digest: string; account: PublishingBackup['account']; counts: Counts; created_at: Date }>(
      `SELECT id,digest,payload->'account' AS account,counts,created_at FROM publishing_backup_archives
      WHERE org_id=$1 AND ($2::uuid IS NULL OR (created_at,id)<(
        SELECT created_at,id FROM publishing_backup_archives WHERE org_id=$1 AND id=$2
      )) ORDER BY created_at DESC,id DESC LIMIT 51`, [principal.orgId, rawBefore === undefined ? null : identifier(rawBefore)]);
    const archives = rows.slice(0, 50).map(row => ({ id: row.id, digest: row.digest, account: row.account, counts: row.counts,
      createdAt: row.created_at.toISOString() }));
    return { archives, nextBefore: rows.length > 50 ? archives.at(-1)?.id : undefined };
  }

  async get(principal: Principal, rawId: string) {
    return this.transact(principal, async db => {
      const archive = await loadArchive(db, principal.orgId, identifier(rawId)), { account, drafts, plans, assets } = archive.payload;
      const { rows: [existing] } = await db.query<{ id: string }>(`SELECT id FROM publishing_accounts WHERE org_id=$1 AND platform_id=$2 AND platform_account_id=$3`,
        [principal.orgId, account.platformId, account.platformAccountId]);
      const { draftLinks, planLinks } = await nativeLinks(db, principal.orgId, existing?.id, archive.payload);
      return { id: archive.id, digest: archive.digest, account, drafts, plans, assets, counts: archive.counts, createdAt: archive.created_at.toISOString(),
        materialized: { drafts: Object.fromEntries(draftLinks.map(row => [row.source_id, row.target_id])),
          plans: Object.fromEntries(planLinks.map(row => [row.source_id, row.target_id])) } };
    }, true);
  }

  async restorePreview(principal: Principal, rawId: string, input: TargetAccount) {
    return this.transact(principal, async db => {
      const archive = await loadArchive(db, principal.orgId, identifier(rawId)), target = normalizedTarget(input);
      await this.publishing.assertRestoreAccount(db, principal, { ...target, sourceAccount: archive.payload.account });
      const plan = await restorePublishingPlan(db, principal, target.accountId, archive.payload, this.assets);
      const scope = stableHash({ archiveId: archive.id, ...target });
      const preview = await createPreview(db, principal, 'restore', scope, planIntegrity(plan));
      return { ...preview, ...planView(plan) };
    });
  }

  async restore(principal: Principal, rawId: string, input: TargetAccount & Confirmation) {
    return this.transact(principal, async db => {
      const archiveId = identifier(rawId), target = normalizedTarget(input), scope = stableHash({ archiveId, ...target });
      return confirmed<Materialization>(db, principal, 'restore', input, scope, async expectedTarget => {
        const archive = await loadArchive(db, principal.orgId, archiveId);
        const account = { ...target, sourceAccount: archive.payload.account };
        await this.publishing.assertRestoreAccount(db, principal, account);
        const plan = await restorePublishingPlan(db, principal, target.accountId, archive.payload, this.assets);
        if (planIntegrity(plan) !== expectedTarget) {
          throw new AppError('publishing_restore_target_changed', '目标稿件、计划或素材发生变化，请重新预检。', 409);
        }
        await assertPreview(db, principal, 'restore', identifier(input.previewId), scope);
        const draftIds = new Map(plan.draftLinks.map(row => [row.source_id.toLowerCase(), row.target_id]));
        const drafts = plan.drafts.map(({ id: sourceId, content: original }) => {
          const id = randomUUID();
          const content = { ...original };
          const remap = (ref: string) => plan.media.get(ref.toLowerCase())!;
          if (content.coverRef) content.coverRef = remap(content.coverRef);
          if (content.dayuCover) {
            const { additionalHorizontalRefs: horizontal, verticalRef } = content.dayuCover;
            content.dayuCover = { ...(horizontal ? { additionalHorizontalRefs: [remap(horizontal[0]), remap(horizontal[1])] } : {}),
              ...(verticalRef ? { verticalRef: remap(verticalRef) } : {}) };
          }
          if (content.baijiahaoAdditionalCoverRefs) {
            content.baijiahaoAdditionalCoverRefs = [remap(content.baijiahaoAdditionalCoverRefs[0]), remap(content.baijiahaoAdditionalCoverRefs[1])];
          }
          if (content.imageRefs) content.imageRefs = content.imageRefs.map(remap);
          draftIds.set(sourceId.toLowerCase(), id);
          return { id, sourceId, content };
        });
        const plans = plan.plans.map(plan => ({ id: randomUUID(), sourceId: plan.id, label: plan.label,
          draftIds: plan.draftIds.map(id => draftIds.get(id.toLowerCase())!) }));
        const result = { drafts: Object.fromEntries(drafts.map(row => [row.sourceId, row.id])), plans: Object.fromEntries(plans.map(row => [row.sourceId, row.id])) };
        if (!drafts.length && !plans.length) return result;
        await this.publishing.restoreDraftsAndPlans(db, principal, { ...account, drafts, plans });
        for (const [kind, rows] of [['draft', drafts], ['plan', plans]] as const) {
          await db.query(`INSERT INTO publishing_backup_mappings(org_id,account_id,kind,source_id,target_id)
            SELECT $1,$2,$3,* FROM unnest($4::uuid[],$5::uuid[])`,
          [principal.orgId, target.accountId, kind, rows.map(row => row.sourceId), rows.map(row => row.id)]);
        }
        await audit(db, principal, 'backup.applied', { archiveId, accountId: target.accountId, operation: 'restore',
          counts: { drafts: drafts.length, plans: plans.length } });
        return result;
      });
    });
  }

  async pruneExpired() {
    await this.pool.query(`DELETE FROM publishing_backup_previews WHERE id IN
      (SELECT id FROM publishing_backup_previews WHERE expires_at<=clock_timestamp() ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED)`);
  }
}
