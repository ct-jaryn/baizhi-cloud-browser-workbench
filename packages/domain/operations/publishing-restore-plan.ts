import type { PoolClient } from 'pg';
import type { Principal } from '../../contracts/index.ts';
import type { DayuCover } from '../../contracts/publishing-settings.ts';
import type { AssetRepository } from '../assets/index.ts';
import { publicationBodyFingerprint } from '../publishing/index.ts';
import { publicationDraftAssetRefs } from '../publishing/submission.ts';
import type { PublishingBackup } from './publishing-manifest.ts';

type Draft = PublishingBackup['drafts'][number];
type Asset = PublishingBackup['assets'][number];
type NativeLink = { source_id: string; target_id: string; state: string; revision: number };
type DraftLink = NativeLink & { cover_ref: string | null; dayu_cover: DayuCover | null; baijiahao_additional_cover_refs: [string, string] | null; image_refs: string[] | null };
type DraftBlock = { id: string; code: 'historical_draft' | 'media_unavailable' | 'media_batch_limit' | 'body_already_dispatched'; assetIds?: string[] };
type PlanBlock = { id: string; code: 'archived_plan' | 'draft_unavailable' };
const maxMediaBytes = 128 * 1024 * 1024;
const mediaId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const historicalDraft = (draft: Draft) => draft.state !== 'draft' || draft.potentiallyDispatched;
function references(content: Parameters<typeof publicationDraftAssetRefs>[0]) {
  return [...new Set(publicationDraftAssetRefs(content).map(id => id.toLowerCase()))];
}
export const assetReferences = (draft: Draft) => references(draft.content);
const linkedAssets = (row: DraftLink) => references({ coverRef: row.cover_ref ?? undefined, dayuCover: row.dayu_cover ?? undefined,
  baijiahaoAdditionalCoverRefs: row.baijiahao_additional_cover_refs ?? undefined,
  imageRefs: row.image_refs ?? undefined });

export async function nativeLinks(db: PoolClient, orgId: string, accountId: string | undefined, backup: PublishingBackup) {
  if (!accountId) return { draftLinks: [], planLinks: [] };
  const { rows: draftLinks } = await db.query<DraftLink>(`SELECT src.id AS source_id,d.id AS target_id,d.state,d.revision,
    d.content->>'coverRef' AS cover_ref,d.content->'dayuCover' AS dayu_cover,
    d.content->'baijiahaoAdditionalCoverRefs' AS baijiahao_additional_cover_refs,d.content->'imageRefs' AS image_refs
    FROM unnest($3::uuid[]) AS src(id) LEFT JOIN publishing_backup_mappings m
      ON m.org_id=$1 AND m.account_id=$2 AND m.kind='draft' AND m.source_id=src.id
    JOIN publishing_drafts d ON d.id=coalesce(m.target_id,src.id) AND d.org_id=$1 AND d.account_id=$2 ORDER BY src.id`,
  [orgId, accountId, backup.drafts.map(draft => draft.id)]);
  const { rows: planLinks } = await db.query<NativeLink>(`SELECT src.id AS source_id,p.id AS target_id,p.status AS state,p.revision
    FROM unnest($3::uuid[]) AS src(id) LEFT JOIN publishing_backup_mappings m
      ON m.org_id=$1 AND m.account_id=$2 AND m.kind='plan' AND m.source_id=src.id
    JOIN publishing_plans p ON p.id=coalesce(m.target_id,src.id) AND p.org_id=$1 AND p.account_id=$2 ORDER BY src.id`,
  [orgId, accountId, backup.plans.map(plan => plan.id)]);
  const originalIds = new Map([...backup.drafts, ...backup.plans].map(row => [row.id.toLowerCase(), row.id]));
  return { draftLinks: draftLinks.map(row => ({ ...row, source_id: originalIds.get(row.source_id)! })),
    planLinks: planLinks.map(row => ({ ...row, source_id: originalIds.get(row.source_id)! })) };
}

async function targetMedia(db: PoolClient, orgId: string, descriptors: Asset[]) {
  if (!descriptors.length) return new Map<string, Asset>();
  const { rows } = await db.query<Asset & { source_id: string }>(`SELECT s.id AS source_id,coalesce(direct.id,restored.id) AS id,
    s.mime,s.size,s.sha256
    FROM jsonb_to_recordset($2::jsonb) AS s(id uuid, mime text, size integer, sha256 text)
    LEFT JOIN LATERAL (SELECT i.id FROM cloud_asset_items i JOIN cloud_asset_libraries l ON l.id=i.library_id AND l.org_id=$1
      WHERE i.id=s.id AND i.mime=s.mime AND i.size=s.size AND i.sha256=s.sha256) direct ON true
    LEFT JOIN LATERAL (SELECT i.id FROM cloud_asset_restore_requests r
      JOIN cloud_asset_items i ON i.id=r.asset_id AND i.library_id=r.library_id AND i.mime=s.mime AND i.size=s.size AND i.sha256=s.sha256
      JOIN cloud_asset_libraries l ON l.id=i.library_id AND l.org_id=$1
      WHERE r.org_id=$1 AND r.source_asset_id=s.id AND r.sha256=s.sha256 ORDER BY r.generation DESC LIMIT 1) restored ON direct.id IS NULL
    WHERE coalesce(direct.id,restored.id) IS NOT NULL`, [orgId, JSON.stringify(descriptors)]);
  return new Map(rows.map(({ source_id, ...item }) => [source_id, item]));
}

async function currentPlanMedia(db: PoolClient, orgId: string, links: DraftLink[]) {
  const ids = [...new Set(links.flatMap(linkedAssets).filter(id => mediaId.test(id)))];
  if (!ids.length) return [];
  const { rows } = await db.query<Asset>(`SELECT i.id,i.mime,i.size,i.sha256 FROM cloud_asset_items i
    JOIN cloud_asset_libraries l ON l.id=i.library_id AND l.org_id=$1 WHERE i.id=ANY($2::uuid[]) ORDER BY i.id`, [orgId, ids]);
  return rows;
}

export async function restorePublishingPlan(db: PoolClient, principal: Principal, accountId: string, backup: PublishingBackup, assets?: AssetRepository) {
  const { draftLinks, planLinks } = await nativeLinks(db, principal.orgId, accountId, backup);
  const existingDrafts = new Set(draftLinks.map(item => item.source_id));
  const existingPlans = new Set(planLinks.map(item => item.source_id));
  const historicalIds = new Set(backup.drafts.filter(historicalDraft).map(draft => draft.id));
  const blockedDrafts: DraftBlock[] = [], blockedPlans: PlanBlock[] = [];
  const eligible = backup.drafts.filter(draft => {
    if (existingDrafts.has(draft.id)) return false;
    if (!historicalIds.has(draft.id)) return true;
    blockedDrafts.push({ id: draft.id, code: 'historical_draft' });
    return false;
  });
  const bodyHashes = new Map(eligible.map(draft => [draft.id, publicationBodyFingerprint(draft.content.body)]));
  const { rows: dispatched } = await db.query<{ body_fingerprint: string }>(`SELECT DISTINCT body_fingerprint FROM publishing_submissions
    WHERE org_id=$1 AND account_id=$2 AND dispatched_at IS NOT NULL AND body_fingerprint=ANY($3::text[])`,
  [principal.orgId, accountId, [...bodyHashes.values()]]);
  const unavailableBodies = new Set([
    ...dispatched.map(row => row.body_fingerprint),
    ...backup.drafts.filter(draft => draft.potentiallyDispatched || !['draft','archived'].includes(draft.state))
      .map(draft => publicationBodyFingerprint(draft.content.body)),
  ]);
  const refs = new Set(eligible.flatMap(assetReferences));
  const candidates = assets ? await targetMedia(db, principal.orgId, backup.assets.filter(item => refs.has(item.id.toLowerCase()))) : new Map<string, Asset>();
  const selected = new Map<string, Asset>();
  let remaining = maxMediaBytes;
  const pending = eligible.filter(draft => {
    if (unavailableBodies.has(bodyHashes.get(draft.id)!)) {
      blockedDrafts.push({ id: draft.id, code: 'body_already_dispatched' }); return false;
    }
    const referenceIds = assetReferences(draft);
    const missing = referenceIds.filter(id => !candidates.has(id));
    if (missing.length) { blockedDrafts.push({ id: draft.id, code: 'media_unavailable', assetIds: missing }); return false; }
    const more = referenceIds.filter(id => !selected.has(id));
    const bytes = more.reduce((total, id) => total + candidates.get(id)!.size, 0);
    if (bytes > remaining) { blockedDrafts.push({ id: draft.id, code: 'media_batch_limit', assetIds: more }); return false; }
    remaining -= bytes;
    for (const id of more) selected.set(id, candidates.get(id)!);
    return true;
  });
  const planMembers = new Set(backup.plans.filter(plan => !existingPlans.has(plan.id) && plan.status !== 'archived')
    .flatMap(plan => plan.draftIds.map(id => id.toLowerCase())));
  const liveLinks = draftLinks.filter(row => row.state === 'draft' && !historicalIds.has(row.source_id) && planMembers.has(row.source_id.toLowerCase()));
  const currentMedia = assets ? await currentPlanMedia(db, principal.orgId, liveLinks) : [];
  const valid = await assets?.verifyRestoredReferences(db, principal, [...selected.values(), ...currentMedia]);
  const media = new Map<string, string>();
  const drafts = pending.filter(draft => {
    const entries = assetReferences(draft);
    const missing = entries.filter(id => !valid?.has(selected.get(id)!.id));
    if (missing.length) { blockedDrafts.push({ id: draft.id, code: 'media_unavailable', assetIds: missing }); return false; }
    for (const id of entries) media.set(id, selected.get(id)!.id);
    return true;
  });
  const liveDraftIds = liveLinks.filter(row => linkedAssets(row).every(id => valid?.has(id))).map(row => row.source_id);
  const draftIds = new Set([...drafts.map(draft => draft.id), ...liveDraftIds].map(id => id.toLowerCase()));
  const plans = backup.plans.filter(plan => {
    if (existingPlans.has(plan.id)) return false;
    if (plan.status === 'archived') { blockedPlans.push({ id: plan.id, code: 'archived_plan' }); return false; }
    if (plan.draftIds.every(id => draftIds.has(id.toLowerCase()))) return true;
    blockedPlans.push({ id: plan.id, code: 'draft_unavailable' }); return false;
  });
  return { drafts, plans, draftLinks, planLinks, media, blockedDrafts, blockedPlans };
}
