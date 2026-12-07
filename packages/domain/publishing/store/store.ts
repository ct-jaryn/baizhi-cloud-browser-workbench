import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob, Principal, Task } from '../../../contracts/index.ts';
import { JUEJIN_AUTHOR_ID, JUEJIN_EDITOR_DRAFT_ID, JUEJIN_PUBLIC_ARTICLE_ID, JUEJIN_PUBLISHING_CATEGORIES,
  BAIJIAHAO_AUTHOR_ID, BAIJIAHAO_POST_ID, BILIBILI_AUTHOR_ID, BILIBILI_OPUS_ID, CNBLOGS_AUTHOR_ID, DAYU_AUTHOR_ID, DAYU_INFORMATION_SOURCES, DAYU_POST_ID,
  MEDIUM_AUTHOR_ID, MEDIUM_POST_ID, WEIBO_AUTHOR_ID, X_MAX_BODY_LENGTH, xWeightedLength, baijiahaoDispatchArticleId,
  CNBLOGS_MAX_BODY_IMAGES, cnblogsNewEditorPostId, containsMarkdownMedia, dayuCoverRefs,
  isBaijiahaoEditorUrl, isBaijiahaoImageSelection, isBaijiahaoMediaFile, isBilibiliBodyImageFile, isBilibiliBodyImageSelection, isBilibiliEditorUrl,
  isCnblogsImageFile, isCnblogsImageSelection, isMediumImageFile, isMediumImageSelection, isMediumSiteIssue, MEDIUM_MAX_BODY_IMAGES,
  isDayuCoverFile, isDayuCoverSelection, isDayuEditorUrl, isDayuListUrl,
  juejinSavedEditorId, mediumSavedEditorId,
  sameDayuCover, sameJuejinTags, sameMediumTopics } from '../../../contracts/publishing-settings.ts';
import type { DayuCover, DayuInformationSource, MediumSiteIssue } from '../../../contracts/publishing-settings.ts';
import type { AssetRepository } from '../../assets/index.ts';
import { ASSET_MAX_BATCH_BYTES, ASSET_MAX_BATCH_COUNT } from '../../assets/file.ts';
import { assetIdPattern } from '../../assets/objects.ts';
import { assertHandoffNotPending } from '../../task-execution/handoff.ts';
import { assertAutoPublicationAuthority, assertPlanFirstWriteWindow, assertPlanWrite, attachPlanSubmission, isPlanStopping,
  linkedAutomaticSubmission } from './plan-lane.ts';
import { assertMediumCooldownElapsed, recordMediumCooldown } from './medium-cooldown.ts';
import { publicationDraftSchema } from '../draft-schema.ts';
import { publicationDraftAssetRefs } from '../submission.ts';
import { withinPublicationWindow } from '../evidence.ts';
import type { PublicationBaseline } from '../evidence.ts';
import { classifyPublicationReceipt, getPublishingAdapter, publicationBodyFingerprint, sameSubmissionScope,
  validatePublicationDraft, validateSubmissionPreparation, weiboReceiptBodyFingerprint } from '../index.ts';
import type { PreparedEditorObservation, PublicationDraft, PublicationObservation, PublicationReceipt, SubmissionBinding } from '../index.ts';

const uid = z.string().uuid();
const stableKey = z.string().min(8).max(128).regex(/^[!-~]+$/);
const label = z.string().trim().min(1).max(200);
const revision = z.number().int().min(1).max(2147483646);
const nativeTargetId = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
export const preparationInput = z.strictObject({ expectedRevision: revision, idempotencyKey: stableKey });
export const managedSubmissionInput = z.strictObject({
  expectedRevision: revision, idempotencyKey: stableKey, publishAuthorized: z.literal(true),
  tags: z.array(z.string().trim().min(1).max(32).regex(/^[^\x00-\x1f\x7f]+$/)).max(5)
    .refine(tags => new Set(tags).size === tags.length, '标签不能重复').optional(),
  preparationTaskId: uid.optional(),
  category: z.enum(JUEJIN_PUBLISHING_CATEGORIES).optional(),
  informationSource: z.enum(DAYU_INFORMATION_SOURCES).optional(),
  mediumPublication: z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f\x7f]+$/, '发布目标包含无效字符').optional(),
  mediumPaywall: z.boolean().optional(),
});
const identitySchema = z.object({ platformId: z.string(), name: label, userId: z.string().min(1).max(1024),
  handle: z.string().min(1).max(100).regex(/^@?[A-Za-z0-9_]{1,15}$/).optional(),
  url: z.string().url(), tabId: z.number().int().positive(), source: z.literal('browser_tool'), observedAt: z.number().int().positive(),
  stable: z.literal(true), identityGrade: z.literal('stable_id') });
const ttlMs = 15 * 60_000;
const readbackTtlMs = 90_000;

export type DraftState = 'draft' | 'archived' | 'authorized' | 'submitting' | 'unknown' | 'submitted' | 'published' | 'rejected';
export type PlanStatus = 'draft' | 'paused' | 'archived';
export type SubmissionState = 'authorized' | 'revoked' | 'dispatching' | 'unknown' | 'submitted' | 'published' | 'rejected';
export type TrustedPreparation = PreparedEditorObservation & { observedAt: number; tabId: number;
  cnblogsDraftId?: string;
  juejin?: { draftId: string; category: string; tags: readonly string[]; targetId: string };
  medium?: { draftId: string; targetId: string; topics: readonly string[];
    publication: string | null; paywalled: boolean };
  baijiahao?: { targetId: string; bodyRegistered: true };
  dayu?: { targetId: string; bodyRegistered: true; informationSource: DayuInformationSource;
    bodyCoverCount: number; bodyCoverRefs?: readonly string[]; previewOpen: true };
  bilibili?: { targetId: string; settingsOpen: true; publicNow: true; customCover: boolean; acceptanceAbsent: true } };
export type PreSubmitBaseline = PublicationBaseline & { dayu?: { title: string; matchingTitle: boolean } };
export type ClaimOptions = { baseline: PreSubmitBaseline; platformArticleId?: string };
export type PreparationControl = { sessionId: string; handoffSeq: string | null };
export type RestorePublishingAccountInput = { accountId: string; expectedAccountRevision: number;
  sourceAccount: { platformId: string; platformAccountId: string } };
export type RestorePublishingInput = RestorePublishingAccountInput & {
  drafts: ReadonlyArray<{ sourceId: string; id: string; content: PublicationDraft }>;
  plans: ReadonlyArray<{ sourceId: string; id: string; label: string; draftIds: readonly string[] }>;
};

const restoreId = uid.transform(id => id.toLowerCase());
const restoreIds = { sourceId: z.guid().transform(id => id.toLowerCase()), id: restoreId };
const restoreRows = z.strictObject({
  drafts: z.array(z.strictObject({ ...restoreIds, content: publicationDraftSchema })),
  plans: z.array(z.strictObject({ ...restoreIds, label, draftIds: z.array(restoreId).min(1).max(100) })),
});

type Account = { id: string; org_id: string; platform_id: string; platform_account_id: string; platform_handle: string | null;
  profile_id: string; display_name: string;
  identity_job_id: string; verified_at: Date; archived: boolean; medium_cooldown_until: Date | null; revision: number; created_at: Date; updated_at: Date };
type Draft = { id: string; org_id: string; account_id: string; create_hash: string; content: PublicationDraft;
  revision: number; state: DraftState; created_at: Date; updated_at: Date };
type Plan = { id: string; org_id: string; account_id: string; label: string; draft_ids: string[]; create_hash: string;
  status: PlanStatus; revision: number; created_at: Date; updated_at: Date };
type Submission = { id: string; org_id: string; draft_id: string; account_id: string; task_id: string; content_revision: number;
  content_snapshot: PublicationDraft; state: SubmissionState; authorized_at: Date; expires_at: Date; dispatched_at: Date | null;
  dispatch_fence: number | null; dispatch_job_id: string | null;
  verification_task_id: string | null;
  baseline: PreSubmitBaseline | null; expected_platform_article_id: string | null; receipt: PublicationReceipt | null;
  last_observed_at: Date | null; manual_reviewed_at?: Date | null; manual_review_note?: string | null; manual_review_supported?: boolean };
type ReceiptRow = { id: string; submission_id: string; draft_id: string; status: PublicationReceipt['status']; projection: PublicationReceipt; observed_at: Date };
type WorkerContext = { profile_id: string | null; status: string };
type Preparation = { task_id: string; draft_id: string; content_revision: number; state: 'opening' | 'ready' | 'submitted'; created_at: Date;
  platform_draft_id: string | null;
  task_status: string; purpose: string | null; profile_id: string | null; worker_id: string | null; ready: boolean; paused: boolean | null;
  session_id: string | null; handoff_seq: string | null; handoff_issued: boolean | null; pending: boolean };

const readyBrowser = `coalesce(b.status='ready' AND b.session_id IS NOT NULL AND b.slot IS NOT NULL
  AND NOT b.stop_requested AND b.cleanup_managed_by IS NULL AND b.expires_at>clock_timestamp(),false)`;
const preparationsQuery = `SELECT p.*,t.status AS task_status,t.purpose,t.profile_id,t.worker_id,
  ${readyBrowser} AS ready,e.phase='paused' AS paused,b.session_id,h.seq::text AS handoff_seq,
  h.status='applied' AND h.result_status='waiting' AND h.session_id=b.session_id AS handoff_issued,
  EXISTS(SELECT 1 FROM cloud_jobs j WHERE j.task_id=t.id AND j.status IN ('queued','running')) AS pending
  FROM publishing_preparations p JOIN cloud_tasks t ON t.id=p.task_id AND t.org_id=p.org_id
  LEFT JOIN cloud_browser_runs b ON b.task_id=t.id LEFT JOIN cloud_task_execution e ON e.task_id=t.id
  LEFT JOIN LATERAL (SELECT seq,status,result_status,session_id FROM cloud_task_handoff_requests
    WHERE task_id=t.id ORDER BY seq DESC LIMIT 1) h ON true`;

const accountView = (row: Account) => ({ id: row.id, platformId: row.platform_id, platformAccountId: row.platform_account_id,
  ...(row.platform_handle ? { platformHandle: row.platform_handle } : {}),
  profileId: row.profile_id, displayName: row.display_name, verifiedAt: row.verified_at.toISOString(), archived: row.archived,
  revision: row.revision, updatedAt: row.updated_at.toISOString(),
  ...(row.medium_cooldown_until ? { mediumCooldownUntil: row.medium_cooldown_until.toISOString() } : {}) });
const draftView = (row: Draft) => ({ id: row.id, accountId: row.account_id, content: row.content, revision: row.revision, state: row.state,
  createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() });
const planView = (row: Plan) => ({ id: row.id, accountId: row.account_id, label: row.label, draftIds: row.draft_ids,
  status: row.status, revision: row.revision, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() });
const submissionView = (row: Submission) => ({ id: row.id, draftId: row.draft_id, accountId: row.account_id, taskId: row.task_id,
  contentRevision: row.content_revision, state: row.state, authorizedAt: row.authorized_at.toISOString(), expiresAt: row.expires_at.toISOString(),
  dispatchedAt: row.dispatched_at?.toISOString() ?? null, receipt: row.receipt, verificationTaskId: row.verification_task_id,
  manualReview: row.manual_reviewed_at && row.manual_review_note ? { reviewedAt: row.manual_reviewed_at.toISOString(), note: row.manual_review_note } : null,
  ...(row.manual_review_supported ? { manualReviewSupported: true } : {}),
  recovery: ['dispatching', 'unknown', 'submitted'].includes(row.state) ? { action: 'verify_original' as const, canResubmit: false,
    hasOriginalBaseline: Boolean(row.baseline && row.dispatched_at),
    ...(row.dispatched_at && row.expected_platform_article_id ? { expectedPlatformArticleId: row.expected_platform_article_id } : {}),
    originalSubmissionId: row.id, originalTaskId: row.task_id, verificationTaskId: row.verification_task_id } : null });

const notFound = () => new AppError('publishing_not_found', '发布记录不存在或当前组织无权访问', 404);
const blocked = (code: string, message: string) => new AppError(code, message, 409);
const stale = () => blocked('publishing_revision_changed', '记录版本已经变化，请读回后再操作');
const preparationUnavailable = () => blocked('publishing_preparation_unavailable', '原准备会话、稿件版本或人工交还状态已经变化');
const taskActive = (status: string) => status === 'queued' || status === 'running';
const preparationReady = (row: Preparation) => row.state === 'ready' && row.purpose === 'publication_prepare' &&
  row.task_status === 'running' && row.ready && row.paused && row.worker_id === null && !row.pending;
const preparationView = (row: Preparation) => ({ taskId: row.task_id, contentRevision: row.content_revision,
  status: row.state === 'submitted' ? 'submitted' as const : preparationReady(row) ? 'ready' as const :
    row.state === 'opening' && taskActive(row.task_status) ? 'opening' as const : 'closed' as const,
  createdAt: row.created_at.toISOString() });

async function assertPublicationNotClosing(client: PoolClient, orgId: string, taskId: string) {
  if (await isPlanStopping(client, orgId, taskId)) throw blocked('task_cancelled', '稿件计划已请求停止。');
  const closing = await client.query("SELECT 1 FROM cloud_jobs WHERE task_id=$1 AND kind='close' AND status IN ('queued','running')", [taskId]);
  if (closing.rowCount) throw blocked('task_cancelled', '原任务已请求停止。');
}

function plainMarkdownDraft(content: PublicationDraft) {
  return content.bodyFormat === 'markdown' && !content.coverRef && !content.dayuCover && !content.baijiahaoAdditionalCoverRefs && !content.imageRefs?.length &&
    content.imageRequirement !== 'required' && !containsMarkdownMedia(content.body);
}

function assertPlatformCoverScope(platformId: string, content: PublicationDraft) {
  if (content.baijiahaoAdditionalCoverRefs !== undefined && platformId !== 'baijiahao') {
    throw new AppError('publishing_settings_invalid', '百家号三图封面设置仅适用于百家号。', 400);
  }
  if (content.dayuCover !== undefined && platformId !== 'dayu') {
    throw new AppError('publishing_settings_invalid', '横版三图和竖版封面设置仅适用于大鱼号。', 400);
  }
}

function validDayuBodyCovers(content: PublicationDraft, count: number, refs?: readonly string[]) {
  const allowed = content.coverRef ? dayuCoverRefs(content.coverRef, content.dayuCover) : [];
  if (!Number.isSafeInteger(count) || count < 0 || count > allowed.length) return false;
  if (refs === undefined) return content.dayuCover === undefined;
  return Array.isArray(refs) && refs.length === count && new Set(refs).size === refs.length && refs.every(ref => allowed.includes(ref));
}

export function preparedPlatform(id: string): id is 'toutiao' | 'juejin' | 'medium' | 'baijiahao' | 'dayu' | 'bilibili' {
  return id === 'toutiao' || id === 'juejin' || id === 'medium' || id === 'baijiahao' || id === 'dayu' || id === 'bilibili';
}

const supportedBodyText = (body: string) => body.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(body);

function preparedDraftIdPattern(platformId: string) {
  return platformId === 'juejin' ? JUEJIN_EDITOR_DRAFT_ID : platformId === 'medium' ? MEDIUM_POST_ID : null;
}

function ensureCnblogsDraft(authorId: string, content: PublicationDraft) {
  if (!CNBLOGS_AUTHOR_ID.test(authorId) || !validatePublicationDraft('cnblogs', content).ok ||
      content.coverRef || !isCnblogsImageSelection(content.imageRefs) ||
      content.imageRequirement === 'absent' && containsMarkdownMedia(content.body) || !supportedBodyText(content.body) ||
      content.title !== content.title.trim() || !content.title.isWellFormed() ||
      /[\x00-\x1f\x7f\u2028\u2029]/.test(content.title) || Array.from(content.title).length > 100) {
    throw blocked('publishing_driver_unsupported', '博客园受控发布需要已绑定的博客账号、1 至 100 字的标题和 Markdown 正文；封面不可单独设置，正文图片须从工作区素材中选择。');
  }
}

function ensureWeiboDraft(authorId: string, content: PublicationDraft) {
  if (!WEIBO_AUTHOR_ID.test(authorId) || !validatePublicationDraft('weibo', content).ok || content.coverRef || !supportedBodyText(content.body)) {
    throw blocked('publishing_driver_unsupported', '微博受控发布需要已识别的微博账号和普通纯文本短帖。');
  }
  const images = content.imageRefs ?? [];
  if (images.some(id => !assetIdPattern.test(id)) ||
      new Set(images.map(id => id.toLowerCase())).size !== images.length) {
    throw new AppError('invalid_asset_selection', '请选择有效且互不重复的工作区图片。', 400);
  }
}

function ensureXDraft(handle: string | null, content: PublicationDraft) {
  if (!handle || !/^[A-Za-z0-9_]{1,15}$/.test(handle) || !validatePublicationDraft('x', content).ok || content.coverRef ||
      content.imageRefs?.length || content.imageRequirement === 'required' || !supportedBodyText(content.body)) {
    throw blocked('publishing_driver_unsupported', 'X 受控发布需要已识别的稳定账号、可见 @handle 和纯文本短帖。');
  }
  if (xWeightedLength(content.body) > X_MAX_BODY_LENGTH) {
    throw blocked('publishing_driver_unsupported', `X 短帖正文不能超过 ${X_MAX_BODY_LENGTH} 个字符。`);
  }
}

export function managedDraftTitle(platformId: string, content: PublicationDraft) {
  return content.title || (platformId === 'weibo' || platformId === 'x'
    ? Array.from(content.body.trim()).slice(0, 80).join('') : '');
}

/** Reuse single-draft admission when freezing an ordered plan. */
export function assertManagedPlanDraft(platformId: string, userId: string, content: PublicationDraft) {
  if (platformId === 'weibo') return ensureWeiboDraft(userId, content);
  if (platformId === 'cnblogs') return ensureCnblogsDraft(userId, content);
  if (platformId === 'csdn') {
    if (!plainMarkdownDraft(content) || !validatePublicationDraft(platformId, content).ok) {
      throw blocked('publishing_driver_unsupported', '此稿件不满足 CSDN 无附件 Markdown 提交条件。');
    }
    return;
  }
  ensurePreparedDraft({ content }, { platform_id: platformId, platform_account_id: userId });
}

function ensurePreparedDraft(draft: Pick<Draft,'content'>, account: Pick<Account,'platform_id'|'platform_account_id'>) {
  if (account.platform_id === 'juejin') {
    if (!JUEJIN_AUTHOR_ID.test(account.platform_account_id) || !plainMarkdownDraft(draft.content) ||
        !validatePublicationDraft('juejin', draft.content).ok) {
      throw blocked('publishing_driver_unsupported', '掘金受控发布支持无配图或封面的 Markdown 稿件。');
    }
    return;
  }
  if (account.platform_id === 'baijiahao' || account.platform_id === 'dayu') {
    const dayu = account.platform_id === 'dayu';
    const { title, body, coverRef, dayuCover, baijiahaoAdditionalCoverRefs, imageRefs } = draft.content;
    const imagesAllowed = dayu ? isDayuCoverSelection(coverRef, dayuCover, imageRefs) &&
      publicationDraftAssetRefs(draft.content).every(ref => assetIdPattern.test(ref))
      : isBaijiahaoImageSelection(coverRef, baijiahaoAdditionalCoverRefs, imageRefs) &&
        publicationDraftAssetRefs(draft.content).every(ref => assetIdPattern.test(ref));
    if (!(dayu ? DAYU_AUTHOR_ID : BAIJIAHAO_AUTHOR_ID).test(account.platform_account_id) || !validatePublicationDraft(account.platform_id, draft.content).ok ||
        !coverRef || !assetIdPattern.test(coverRef) || !imagesAllowed || containsMarkdownMedia(body) || !supportedBodyText(body) ||
        !title.isWellFormed() || title !== title.trim() || /[\x00-\x1f\x7f\u2028\u2029]/.test(title) ||
        Array.from(title).length > (dayu ? 50 : 64) || /[\t\u2028\u2029]/.test(body)) {
      throw blocked('publishing_driver_unsupported', dayu ?
        '大鱼号图文需要已绑定账号、5 至 50 字的标题、纯文本正文以及一张或三张工作区横版封面。竖版封面和正文配图须各自独立。' :
        '百家号图文需要已绑定账号、2 至 64 字的标题、纯文本正文和一张或三张工作区封面。正文配图须独立选择。');
    }
    return;
  }
  if (account.platform_id === 'bilibili') {
    const { title, body, coverRef, imageRefs } = draft.content;
    if (!BILIBILI_AUTHOR_ID.test(account.platform_account_id) || !validatePublicationDraft('bilibili', draft.content).ok ||
        (coverRef && !assetIdPattern.test(coverRef)) || imageRefs?.some(ref => !assetIdPattern.test(ref)) ||
        containsMarkdownMedia(body) || !supportedBodyText(body) ||
        !title.isWellFormed() || title !== title.trim() || /[\x00-\x1f\x7f\u2028\u2029]/.test(title) ||
        Array.from(title).length > 100 || /[\t\u2028\u2029]/.test(body)) {
      throw blocked('publishing_driver_unsupported', 'B 站专栏需要已绑定账号、1 至 100 字的标题和纯文本正文。封面及正文配图须各自独立。');
    }
    return;
  }
  if (account.platform_id === 'medium') {
    const { title, body, coverRef, imageRefs, imageRequirement } = draft.content;
    if (!MEDIUM_AUTHOR_ID.test(account.platform_account_id) || !validatePublicationDraft('medium', draft.content).ok ||
        coverRef || !isMediumImageSelection(imageRefs) || containsMarkdownMedia(body) || !supportedBodyText(body) ||
        !title.isWellFormed() || title !== title.trim() || /[\x00-\x1f\x7f\u2028\u2029]/.test(title) ||
        Array.from(title).length > 200 || /[\t\u2028\u2029]/.test(body)) {
      throw blocked('publishing_driver_unsupported', 'Medium 受控发布需要已绑定的个人账号、1 至 200 字符的标题、纯文本正文和最多九张工作区正文图片。');
    }
    return;
  }
  const { bodyFormat, coverRef, imageRefs, imageRequirement } = draft.content;
  if (account.platform_id !== 'toutiao' || bodyFormat !== 'plain' || coverRef || imageRefs?.length ||
      imageRequirement === 'required' || !validatePublicationDraft('toutiao', draft.content).ok) {
    throw blocked('publishing_driver_unsupported', '头条号准备支持符合发布要求的无附件纯文本稿件');
  }
}
function admin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '当前身份不能管理受控发布', 403);
}

const contentHash = (value: object) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sameRevision = (row: { revision: number }, expected: number) => { if (row.revision !== revision.parse(expected)) throw stale(); };
const rowId = (id: string) => { if (!uid.safeParse(id).success) throw notFound(); return id; };

async function audit(client: PoolClient, org: string, actor: string, action: string, entity: string, details: object = {}) {
  await client.query('INSERT INTO publishing_audit (org_id,actor_id,action,entity_id,detail) VALUES ($1,$2,$3,$4,$5::jsonb)',
    [org, actor, action, entity, JSON.stringify(details)]);
}

export async function authorizeManagerWrite(client: PoolClient, principal: Principal) {
  admin(principal);
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, $2))', [`publishing:${principal.orgId}`, 230517]);
}

const stableIdentityRequired = () => blocked('stable_identity_required', '需要新的浏览器稳定账号 ID 核验证据');

async function verifiedIdentity(client: PoolClient, principal: Principal, identityJobId: string) {
  const proof = (await client.query<{ profile_id: string; result: unknown; platform_id: string | null }>(`SELECT t.profile_id,j.result,
    j.payload->'args'->>'platformId' AS platform_id FROM cloud_jobs j JOIN cloud_tasks t ON t.id=j.task_id
    WHERE j.id=$1 AND j.kind='tool' AND j.status='done' AND j.payload->>'name'='account_identity'
      AND t.org_id=$2 AND t.actor_id=$3 AND t.profile_id IS NOT NULL`,
  [rowId(identityJobId), principal.orgId, principal.actorId])).rows[0];
  if (!proof) throw blocked('identity_evidence_required', '需要当前组织管理员的已完成浏览器账号核验');
  const envelope = z.object({ ok: z.literal(true), data: identitySchema }).safeParse(proof.result);
  const identity = envelope.success ? envelope.data.data : null;
  const now = Date.now();
  if (!identity || identity.platformId !== (proof.platform_id || 'toutiao') || !getPublishingAdapter(identity.platformId) ||
      identity.observedAt > now || now - identity.observedAt > ttlMs) throw stableIdentityRequired();
  return { profileId: proof.profile_id, identity };
}

async function auditCreated(client: PoolClient, principal: Principal, kind: 'draft' | 'plan', ids: string[], restored: boolean) {
  await client.query(`INSERT INTO publishing_audit(org_id,actor_id,action,entity_id,detail)
    SELECT $1,$2,$3,id,$5::jsonb FROM unnest($4::uuid[]) AS ids(id)`,
  [principal.orgId, principal.actorId, kind + '.created', ids, JSON.stringify(restored ? { restored: true } : {})]);
}

async function insertDrafts(client: PoolClient, principal: Principal, accountId: string,
  inputs: { id: string; key: string; hash: string; content: PublicationDraft }[], restored = false) {
  if (!inputs.length) return [];
  const { rows } = await client.query<Draft>(`INSERT INTO publishing_drafts (id,org_id,account_id,created_by,create_key,create_hash,content)
    SELECT entry.id,$1,$2,$3,entry.key,entry.hash,entry.content
    FROM jsonb_to_recordset($4::jsonb) AS entry(id uuid,key text,hash text,content jsonb) RETURNING *`,
  [principal.orgId, accountId, principal.actorId, JSON.stringify(inputs)]);
  const byId = new Map(rows.map(row => [row.id, draftView(row)]));
  await auditCreated(client, principal, 'draft', inputs.map(row => row.id), restored);
  return inputs.map(row => byId.get(row.id)!);
}

async function insertPlans(client: PoolClient, principal: Principal, accountId: string, status: 'draft' | 'paused',
  inputs: { id: string; key: string; hash: string; name: string; draftIds: readonly string[] }[]) {
  if (!inputs.length) return [];
  const { rows } = await client.query<Plan>(`INSERT INTO publishing_plans (id,org_id,account_id,created_by,create_key,create_hash,label,draft_ids,status)
    SELECT entry.id,$1,$2,$3,entry.key,entry.hash,entry.name,entry."draftIds",$4
    FROM jsonb_to_recordset($5::jsonb) AS entry(id uuid,key text,hash text,name text,"draftIds" uuid[]) RETURNING *`,
  [principal.orgId, accountId, principal.actorId, status, JSON.stringify(inputs)]);
  const byId = new Map(rows.map(row => [row.id, planView(row)]));
  await auditCreated(client, principal, 'plan', inputs.map(row => row.id), status === 'paused');
  return inputs.map(row => byId.get(row.id)!);
}

async function requireDraftMembership(client: PoolClient, orgId: string, accountId: string, draftIds: string[]) {
  if (!draftIds.length) return;
  const matched = await client.query('SELECT id FROM publishing_drafts WHERE org_id=$1 AND account_id=$2 AND id=ANY($3::uuid[])',
    [orgId, accountId, draftIds]);
  if (matched.rowCount !== draftIds.length) throw notFound();
}

function distinctRestoreIds(rows: ReadonlyArray<{ sourceId: string; id: string }>) {
  const ids = new Set<string>(), sourceIds = new Set(rows.map(row => row.sourceId));
  for (const row of rows) {
    if (sourceIds.has(row.id) || ids.has(row.id) || sourceIds.size !== rows.length) {
      throw new AppError('invalid_args', '还原记录必须使用新的唯一编号');
    }
    ids.add(row.id);
  }
  return ids;
}

async function workingLease(client: PoolClient, job: ClaimedJob): Promise<WorkerContext> {
  const row = (await client.query<WorkerContext>(`SELECT t.profile_id,t.status FROM cloud_tasks t
    JOIN cloud_jobs j ON j.task_id=t.id WHERE t.id=$1 AND t.org_id=$2 AND t.actor_id=$3 AND t.worker_id=$4 AND t.fence=$5
      AND t.lease_until>clock_timestamp() AND j.id=$6 AND j.status='running' FOR UPDATE OF t`,
  [job.taskId, job.orgId, job.actorId, job.workerId, job.fence, job.id])).rows[0];
  if (!row) throw blocked('lease_lost', '发布执行租约已经变化');
  return row;
}

const managedJobs = {
  publication: { purpose: 'publication', goal: '核对当前账号和原稿后，使用一次性许可发布。', requestId: 'internal:publishing' },
  publication_verify: { purpose: 'publication_receipt', goal: '在原账号作品列表中只读核对原提交回执。', requestId: 'internal:publishing' },
  publication_prepare: { purpose: 'publication_prepare', goal: '准备原稿并暂停，等待管理员在原会话核对发布选项。', requestId: 'internal:publication-prepare' },
} as const;
type ManagedJob = keyof typeof managedJobs;

async function queueManagedJob(client: PoolClient, taskId: string, kind: ManagedJob, payload: object) {
  const jobId = randomUUID();
  await client.query(`INSERT INTO cloud_jobs (id,task_id,kind,request_id,payload) VALUES ($1,$2,$3,$4,$5::jsonb)`,
    [jobId, taskId, kind, managedJobs[kind].requestId, JSON.stringify(payload)]);
  await client.query(`INSERT INTO cloud_task_events (task_id,type,data) VALUES
    ($1,'job.queued',jsonb_build_object('jobId',$2::uuid,'kind',$3::text))`, [taskId, jobId, kind]);
}

async function createManagedTask(client: PoolClient, principal: Principal, id: string, profileId: string, title: string,
  kind: ManagedJob, key: string, payload: object) {
  const { purpose, goal } = managedJobs[kind];
  await client.query(`INSERT INTO cloud_tasks (id,org_id,actor_id,idempotency_key,title,goal,mode,purpose,status,profile_id)
    VALUES ($1,$2,$3,$4,$5,$6,'external',$7,'queued',$8)`, [id, principal.orgId, principal.actorId, key, title.slice(0, 180), goal, purpose, profileId]);
  await client.query(`INSERT INTO cloud_task_events (task_id,type,data) VALUES
    ($1,'task.created',jsonb_build_object('status','queued','mode','external','purpose',$2::text))`, [id, purpose]);
  await queueManagedJob(client, id, kind, payload);
}

export class PublishingStore {
  #pool: Pool;
  #assets?: Pick<AssetRepository, 'assertBrowserSelection'>;
  constructor(pool: Pool, assets?: Pick<AssetRepository, 'assertBrowserSelection'>) {
    this.#pool = pool;
    this.#assets = assets;
  }

  async assertManagedDraftAssets(client: PoolClient, principal: Principal, platformId: string, content: PublicationDraft) {
    const cover = content.coverRef;
    const inlineImages = platformId === 'dayu' || platformId === 'bilibili' || platformId === 'baijiahao' || platformId === 'cnblogs' || platformId === 'medium';
    assertPlatformCoverScope(platformId, content);
    if (platformId === 'cnblogs' && (!isCnblogsImageSelection(content.imageRefs) || content.coverRef)) {
      throw new AppError('invalid_asset_selection', `博客园正文图片须从工作区选择 0 到 ${CNBLOGS_MAX_BODY_IMAGES} 张不重复图片。`, 400);
    }
    if (platformId === 'dayu' && !isDayuCoverSelection(cover, content.dayuCover, content.imageRefs)) {
      throw new AppError('invalid_asset_selection', '请选择有效且互不重复的大鱼号封面和正文配图。', 400);
    }
    if (platformId === 'baijiahao' && !isBaijiahaoImageSelection(cover, content.baijiahaoAdditionalCoverRefs, content.imageRefs)) {
      throw new AppError('invalid_asset_selection', '请选择有效且互不重复的百家号封面和正文配图。', 400);
    }
    if (platformId === 'bilibili' && !isBilibiliBodyImageSelection(cover, content.imageRefs)) {
      throw new AppError('invalid_asset_selection', '请选择有效且互不重复的 B 站专栏封面和正文配图。', 400);
    }
    if (platformId === 'medium' && (cover || !isMediumImageSelection(content.imageRefs))) {
      throw new AppError('invalid_asset_selection', `Medium 正文图片须从工作区选择 0 到 ${MEDIUM_MAX_BODY_IMAGES} 张不重复图片，且不能单独设置封面。`, 400);
    }
    const refs = platformId === 'weibo' ? content.imageRefs : inlineImages ? publicationDraftAssetRefs(content) : undefined;
    if (!refs?.length) return;
    const store = this.#assets;
    if (!store) throw new AppError('asset_storage_unavailable', '请先配置私有素材目录。', 503);
    // Keep cover slots and body images within the existing per-lookup limit.
    const coverCount = refs.length - (content.imageRefs?.length ?? 0);
    const assets = inlineImages && refs.length > ASSET_MAX_BATCH_COUNT ?
      [...await store.assertBrowserSelection(client, principal, refs.slice(0, coverCount)),
        ...await store.assertBrowserSelection(client, principal, refs.slice(coverCount))] :
      await store.assertBrowserSelection(client, principal, refs);
    if (platformId === 'dayu') {
      if (assets.some(asset => !isDayuCoverFile(asset.mime, asset.size))) {
        throw new AppError('invalid_asset_selection', '大鱼号封面和正文配图使用 5 MiB 内的 JPEG 或静态 PNG。', 400);
      }
      if (assets.reduce((total, asset) => total + asset.size, 0) > ASSET_MAX_BATCH_BYTES) {
        throw new AppError('asset_batch_too_large', '大鱼号封面和正文配图总量不得超过 32 MiB。', 413);
      }
    }
    if (platformId === 'baijiahao' && (content.baijiahaoAdditionalCoverRefs !== undefined || content.imageRefs?.length)) {
      if (assets.some(asset => !isBaijiahaoMediaFile(asset.mime, asset.size))) {
        throw new AppError('invalid_asset_selection', '百家号三图封面和正文配图使用 8 MiB 内的 JPEG 或静态 PNG。', 400);
      }
      if (assets.reduce((total, asset) => total + asset.size, 0) > ASSET_MAX_BATCH_BYTES) {
        throw new AppError('asset_batch_too_large', '百家号封面和正文配图总量不得超过 32 MiB。', 413);
      }
    }
    if (platformId === 'bilibili') {
      if (assets.some(asset => !isBilibiliBodyImageFile(asset.mime, asset.size))) {
        throw new AppError('invalid_asset_selection', 'B 站专栏封面及正文配图使用 8 MiB 内的 JPEG 或静态 PNG。', 400);
      }
      if (assets.reduce((total, asset) => total + asset.size, 0) > ASSET_MAX_BATCH_BYTES) {
        throw new AppError('asset_batch_too_large', 'B 站专栏封面及正文配图总量不得超过 32 MiB。', 413);
      }
    }
    if (platformId === 'cnblogs') {
      if (assets.some(asset => !isCnblogsImageFile(asset.mime, asset.size))) {
        throw new AppError('invalid_asset_selection', '博客园正文配图使用 8 MiB 内的 JPEG 或静态 PNG。', 400);
      }
      if (assets.reduce((total, asset) => total + asset.size, 0) > ASSET_MAX_BATCH_BYTES) {
        throw new AppError('asset_batch_too_large', '博客园正文配图总量不得超过 32 MiB。', 413);
      }
    }
    if (platformId === 'medium') {
      if (assets.some(asset => !isMediumImageFile(asset.mime, asset.size))) {
        throw new AppError('invalid_asset_selection', 'Medium 正文配图使用 8 MiB 内的 JPEG 或静态 PNG。', 400);
      }
      if (assets.reduce((total, asset) => total + asset.size, 0) > ASSET_MAX_BATCH_BYTES) {
        throw new AppError('asset_batch_too_large', 'Medium 正文配图总量不得超过 32 MiB。', 413);
      }
    }
  }

  async #tx<T>(fn: (client: PoolClient) => Promise<T>, existingClient?: PoolClient) {
    if (existingClient) return fn(existingClient);
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  async #account(client: Pool | PoolClient, org: string, id: string, lock = false) {
    const row = (await client.query<Account>(`SELECT * FROM publishing_accounts WHERE org_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`,
      [org, rowId(id)])).rows[0];
    if (!row) throw notFound();
    return row;
  }

  async #draft(client: Pool | PoolClient, org: string, id: string, lock = false) {
    const row = (await client.query<Draft>(`SELECT * FROM publishing_drafts WHERE org_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`,
      [org, rowId(id)])).rows[0];
    if (!row) throw notFound();
    return row;
  }

  async #submission(client: Pool | PoolClient, org: string, id: string, lock = false) {
    const row = (await client.query<Submission>(`SELECT * FROM publishing_submissions WHERE org_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`,
      [org, rowId(id)])).rows[0];
    if (!row) throw notFound();
    return row;
  }

  /** Bind only an identity from a completed browser worker job on the administrator's saved Profile. */
  async bindAccount(principal: Principal, input: { identityJobId: string }) {
    admin(principal);
    return this.#tx(async client => {
      await authorizeManagerWrite(client, principal);
      const { profileId, identity } = await verifiedIdentity(client, principal, input.identityJobId);
      const reused = (await client.query<Account>('SELECT * FROM publishing_accounts WHERE org_id=$1 AND identity_job_id=$2',
        [principal.orgId, input.identityJobId])).rows[0];
      if (reused) return accountView(reused);
      const existing = (await client.query<Account>(`SELECT * FROM publishing_accounts WHERE org_id=$1 AND platform_id=$2
        AND (profile_id=$3 OR platform_account_id=$4) FOR UPDATE`,
      [principal.orgId, identity.platformId, profileId, identity.userId])).rows;
      if (existing.some(row => row.profile_id !== profileId || row.platform_account_id !== identity.userId)) {
        throw blocked('publishing_binding_conflict', '账号与浏览器空间已有不同绑定，原绑定需保留');
      }
      const next = identity.observedAt;
      if (existing[0] && next <= existing[0].verified_at.getTime()) return accountView(existing[0]);
      const row = (await client.query<Account>(`INSERT INTO publishing_accounts (id,org_id,platform_id,platform_account_id,platform_handle,profile_id,display_name,identity_job_id,verified_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (org_id,platform_id,platform_account_id) DO UPDATE
        SET display_name=EXCLUDED.display_name,platform_handle=EXCLUDED.platform_handle,identity_job_id=EXCLUDED.identity_job_id,verified_at=EXCLUDED.verified_at,
          revision=publishing_accounts.revision+1,updated_at=clock_timestamp() RETURNING *`,
      [randomUUID(), principal.orgId, identity.platformId, identity.userId, identity.handle?.replace(/^@/, '') ?? null, profileId,
        identity.name, input.identityJobId, new Date(next)])).rows[0];
      await audit(client, principal.orgId, principal.actorId, 'account.bound', row.id, { platformId: row.platform_id });
      return accountView(row);
    });
  }

  /** Use the caller transaction before taking any material locks. */
  async assertRestoreAccount(client: PoolClient, principal: Principal, input: RestorePublishingAccountInput, lock = true) {
    admin(principal);
    if (lock) await authorizeManagerWrite(client, principal);
    const account = await this.#account(client, principal.orgId, input.accountId, lock);
    sameRevision(account, input.expectedAccountRevision);
    if (account.archived) throw blocked('publishing_account_archived', '此账号绑定已停用');
    if (account.platform_id !== input.sourceAccount.platformId || account.platform_account_id !== input.sourceAccount.platformAccountId) {
      throw blocked('publishing_binding_conflict', '请选择与发文档案一致的稳定账号');
    }
    const { profileId, identity } = await verifiedIdentity(client, principal, account.identity_job_id);
    if (profileId !== account.profile_id || identity.platformId !== account.platform_id ||
        identity.userId !== account.platform_account_id || identity.observedAt !== account.verified_at.getTime()) throw stableIdentityRequired();
    return accountView(account);
  }

  /** Only native draft and paused plan rows are created in the caller transaction. */
  async restoreDraftsAndPlans(client: PoolClient, principal: Principal, input: RestorePublishingInput) {
    admin(principal);
    const { drafts, plans } = restoreRows.parse({ drafts: input.drafts, plans: input.plans });
    const staged = distinctRestoreIds(drafts);
    distinctRestoreIds(plans);
    const account = await this.assertRestoreAccount(client, principal, input);
    for (const { content } of drafts) assertPlatformCoverScope(account.platformId, content);
    for (const plan of plans) {
      if (new Set(plan.draftIds).size !== plan.draftIds.length) throw new AppError('invalid_args', '计划中的稿件不可重复');
    }
    const existing = [...new Set(plans.flatMap(plan => plan.draftIds.filter(id => !staged.has(id))))];
    await requireDraftMembership(client, principal.orgId, account.id, existing);
    const restoredDrafts = await insertDrafts(client, principal, account.id, drafts.map(({ id, content }) => ({
      id, content, key: `restore:${id}`, hash: contentHash({ accountId: account.id, content }),
    })), true);
    const restoredPlans = await insertPlans(client, principal, account.id, 'paused', plans.map(({ id, label: name, draftIds }) => ({
      id, name, draftIds, key: `restore:${id}`, hash: contentHash({ accountId: account.id, name, draftIds }),
    })));
    return { drafts: restoredDrafts, plans: restoredPlans };
  }

  async listAccounts(principal: Principal) {
    admin(principal);
    return (await this.#pool.query<Account>('SELECT * FROM publishing_accounts WHERE org_id=$1 ORDER BY updated_at DESC,id LIMIT 100', [principal.orgId])).rows.map(accountView);
  }

  async updateAccount(principal: Principal, id: string, expectedRevision: number, patch: { displayName?: string; archived?: boolean }) {
    admin(principal);
    const clean = z.object({ displayName: label.optional(), archived: z.boolean().optional() }).strict().parse(patch);
    return this.#tx(async client => {
      await authorizeManagerWrite(client, principal);
      const row = await this.#account(client, principal.orgId, id, true);
      sameRevision(row, expectedRevision);
      const updated = (await client.query<Account>(`UPDATE publishing_accounts SET display_name=$3,archived=$4,
        revision=revision+1,updated_at=clock_timestamp() WHERE org_id=$1 AND id=$2 RETURNING *`,
      [principal.orgId, id, clean.displayName ?? row.display_name, clean.archived ?? row.archived])).rows[0];
      await audit(client, principal.orgId, principal.actorId, 'account.updated', id, { revision: updated.revision, archived: updated.archived });
      return accountView(updated);
    });
  }

  async listDrafts(principal: Principal) {
    admin(principal);
    return (await this.#pool.query<Draft>('SELECT * FROM publishing_drafts WHERE org_id=$1 ORDER BY updated_at DESC,id LIMIT 100', [principal.orgId])).rows.map(draftView);
  }

  async getDraft(principal: Principal, id: string) {
    admin(principal);
    return draftView(await this.#draft(this.#pool, principal.orgId, id));
  }

  async publicationPreparationAssets(principal: Principal, taskId: string): Promise<Task['publicationAssets']> {
    admin(principal);
    const { rows: [row] } = await this.#pool.query<{ content_revision: number; content: PublicationDraft;
      platform_id: 'dayu' | 'bilibili' | 'baijiahao' | 'medium' }>(
      `SELECT p.content_revision,d.content,a.platform_id
      FROM publishing_preparations p
      JOIN publishing_drafts d ON d.id=p.draft_id AND d.org_id=p.org_id AND d.revision=p.content_revision
      JOIN publishing_accounts a ON a.id=d.account_id AND a.org_id=d.org_id
      JOIN cloud_tasks t ON t.id=p.task_id AND t.org_id=p.org_id
      WHERE p.org_id=$1 AND p.task_id=$2 AND t.purpose='publication_prepare' AND a.platform_id IN ('dayu','bilibili','baijiahao','medium')`,
      [principal.orgId, taskId]);
    if (!row) return undefined;
    const { coverRef, dayuCover, baijiahaoAdditionalCoverRefs, imageRefs = [] } = row.content;
    const valid = row.platform_id === 'medium' ? !coverRef && dayuCover === undefined && baijiahaoAdditionalCoverRefs === undefined &&
      isMediumImageSelection(imageRefs) : row.platform_id === 'dayu' ? baijiahaoAdditionalCoverRefs === undefined && isDayuCoverSelection(coverRef, dayuCover, imageRefs) :
      row.platform_id === 'baijiahao' ? dayuCover === undefined && isBaijiahaoImageSelection(coverRef, baijiahaoAdditionalCoverRefs, imageRefs) :
      dayuCover === undefined && baijiahaoAdditionalCoverRefs === undefined && isBilibiliBodyImageSelection(coverRef, imageRefs);
    if (!valid) return undefined;
    return { platformId: row.platform_id, contentRevision: row.content_revision, ...(coverRef ? { coverRef } : {}),
      ...(dayuCover ? { dayuCover } : {}), ...(baijiahaoAdditionalCoverRefs ? { baijiahaoAdditionalCoverRefs } : {}), imageRefs };
  }

  async createDraft(principal: Principal, input: { accountId: string; idempotencyKey: string; content: PublicationDraft }, existingClient?: PoolClient) {
    admin(principal);
    const content = publicationDraftSchema.parse(input.content), key = stableKey.parse(input.idempotencyKey);
    return this.#tx(async client => {
      await authorizeManagerWrite(client, principal);
      const account = await this.#account(client, principal.orgId, input.accountId, true);
      assertPlatformCoverScope(account.platform_id, content);
      const hash = contentHash({ accountId: account.id, content });
      const prior = (await client.query<Draft>('SELECT * FROM publishing_drafts WHERE org_id=$1 AND created_by=$2 AND create_key=$3',
        [principal.orgId, principal.actorId, key])).rows[0];
      if (prior) {
        if (prior.create_hash !== hash) throw blocked('idempotency_conflict', '原请求键已关联不同稿件');
        return draftView(prior);
      }
      if (account.archived) throw blocked('publishing_account_archived', '此账号绑定已停用');
      if (account.platform_id === 'cnblogs' || account.platform_id === 'medium') {
        await this.assertManagedDraftAssets(client, principal, account.platform_id, content);
      }
      return (await insertDrafts(client, principal, account.id, [{ id: randomUUID(), key, hash, content }]))[0];
    }, existingClient);
  }

  async updateDraft(principal: Principal, id: string, expectedRevision: number, patch: { content?: PublicationDraft; archived?: boolean }) {
    admin(principal);
    const clean = z.object({ content: publicationDraftSchema.optional(), archived: z.boolean().optional() }).strict().parse(patch);
    return this.#tx(async client => {
      await authorizeManagerWrite(client, principal);
      const row = await this.#draft(client, principal.orgId, id, true);
      sameRevision(row, expectedRevision);
      if (clean.content) {
        const account = await this.#account(client, principal.orgId, row.account_id);
        assertPlatformCoverScope(account.platform_id, clean.content);
        if (account.platform_id === 'cnblogs' || account.platform_id === 'medium') {
          await this.assertManagedDraftAssets(client, principal, account.platform_id, clean.content);
        }
      }
      if (!['draft', 'archived', 'authorized'].includes(row.state)) throw blocked('publication_already_dispatched', '稿件已派发或结果待核验，沿原记录处理');
      if (row.state === 'authorized') await client.query(`UPDATE publishing_submissions SET state='revoked',updated_at=clock_timestamp()
        WHERE org_id=$1 AND draft_id=$2 AND state='authorized'`, [principal.orgId, row.id]);
      const state = (clean.archived ?? (row.state === 'archived')) ? 'archived' : 'draft';
      const updated = (await client.query<Draft>(`UPDATE publishing_drafts SET content=$3::jsonb,revision=revision+1,state=$4,updated_at=clock_timestamp()
        WHERE org_id=$1 AND id=$2 RETURNING *`, [principal.orgId, row.id, JSON.stringify(clean.content ?? row.content), state])).rows[0];
      await audit(client, principal.orgId, principal.actorId, 'draft.updated', row.id, { revision: updated.revision, state });
      return draftView(updated);
    });
  }

  async #planDrafts(client: PoolClient, org: string, accountId: string, ids: readonly string[]) {
    const draftIds = z.array(uid).min(1).max(100).parse(ids);
    if (new Set(draftIds).size !== draftIds.length) throw new AppError('invalid_args', '计划中的稿件不可重复');
    await requireDraftMembership(client, org, accountId, draftIds);
    return draftIds;
  }

  async createPlan(principal: Principal, input: { accountId: string; idempotencyKey: string; label: string; draftIds: readonly string[] }) {
    admin(principal);
    const name = label.parse(input.label), key = stableKey.parse(input.idempotencyKey);
    return this.#tx(async client => {
      await authorizeManagerWrite(client, principal);
      const account = await this.#account(client, principal.orgId, input.accountId, true);
      const draftIds = await this.#planDrafts(client, principal.orgId, account.id, input.draftIds);
      const hash = contentHash({ accountId: account.id, name, draftIds });
      const prior = (await client.query<Plan>('SELECT * FROM publishing_plans WHERE org_id=$1 AND created_by=$2 AND create_key=$3',
        [principal.orgId, principal.actorId, key])).rows[0];
      if (prior) {
        if (prior.create_hash !== hash) throw blocked('idempotency_conflict', '原请求键已关联不同计划');
        return planView(prior);
      }
      if (account.archived) throw blocked('publishing_account_archived', '此账号绑定已停用');
      return (await insertPlans(client, principal, account.id, 'draft', [{ id: randomUUID(), key, hash, name, draftIds }]))[0];
    });
  }

  async listPlans(principal: Principal) {
    admin(principal);
    return (await this.#pool.query<Plan>('SELECT * FROM publishing_plans WHERE org_id=$1 ORDER BY updated_at DESC,id LIMIT 100', [principal.orgId])).rows.map(planView);
  }

  async updatePlan(principal: Principal, id: string, expectedRevision: number, patch: { label?: string; draftIds?: readonly string[]; status?: PlanStatus }) {
    admin(principal);
    const input = z.object({ label: label.optional(), draftIds: z.array(uid).min(1).max(100).optional(),
      status: z.enum(['draft', 'paused', 'archived']).optional() }).strict().parse(patch);
    return this.#tx(async client => {
      await authorizeManagerWrite(client, principal);
      const row = (await client.query<Plan>('SELECT * FROM publishing_plans WHERE org_id=$1 AND id=$2 FOR UPDATE', [principal.orgId, rowId(id)])).rows[0];
      if (!row) throw notFound();
      sameRevision(row, expectedRevision);
      const draftIds = input.draftIds ? await this.#planDrafts(client, principal.orgId, row.account_id, input.draftIds) : row.draft_ids;
      const updated = (await client.query<Plan>(`UPDATE publishing_plans SET label=$3,draft_ids=$4,status=$5,revision=revision+1,updated_at=clock_timestamp()
        WHERE org_id=$1 AND id=$2 RETURNING *`, [principal.orgId, id, input.label ?? row.label, draftIds, input.status ?? row.status])).rows[0];
      await audit(client, principal.orgId, principal.actorId, 'plan.updated', id, { revision: updated.revision, status: updated.status });
      return planView(updated);
    });
  }

  async authorizeSubmission(principal: Principal, draftId: string, input: {
    expectedRevision: number; taskId: string; idempotencyKey: string; publishAuthorized: true;
  }) {
    admin(principal);
    const key = stableKey.parse(input.idempotencyKey);
    if (input.publishAuthorized !== true) throw blocked('publish_authorization_required', '需要明确授权发布此稿件版本');
    return this.#tx(async client => {
      await authorizeManagerWrite(client, principal);
      const task = (await client.query<WorkerContext>(`SELECT t.profile_id,t.status FROM cloud_tasks t
        WHERE t.id=$1 AND t.org_id=$2 AND t.actor_id=$3 AND t.mode='external' AND t.purpose IS NULL FOR UPDATE`,
      [rowId(input.taskId), principal.orgId, principal.actorId])).rows[0];
      if (!task) throw notFound();
      const draft = await this.#draft(client, principal.orgId, draftId, true);
      const account = await this.#account(client, principal.orgId, draft.account_id, true);
      const prior = (await client.query<Submission>(`SELECT * FROM publishing_submissions WHERE org_id=$1 AND authorizing_actor_id=$2 AND authorize_key=$3`,
        [principal.orgId, principal.actorId, key])).rows[0];
      if (prior) {
        if (prior.draft_id !== draft.id || prior.task_id !== input.taskId || prior.content_revision !== input.expectedRevision) {
          throw blocked('idempotency_conflict', '原请求键已关联不同稿件、任务或版本');
        }
        return submissionView(prior);
      }
      sameRevision(draft, input.expectedRevision);
      await assertMediumCooldownElapsed(client, account);
      await assertPlanWrite(client, principal.orgId, account.id, { draftId: draft.id, revision: draft.revision });
      if (account.archived || task.profile_id !== account.profile_id || !['queued', 'running'].includes(task.status)) {
        throw blocked('publishing_target_unbound', '授权须关联当前账号空间中的活动任务');
      }
      const previousTask = await client.query(`SELECT 1 FROM publishing_submissions WHERE task_id=$1 AND state<>'revoked' LIMIT 1`, [input.taskId]);
      if (previousTask.rowCount) throw blocked('publishing_task_bound', '当前任务已关联原稿件授权');
      const verification = await client.query(`SELECT 1 FROM publishing_submissions WHERE verification_task_id=$1 LIMIT 1`, [input.taskId]);
      if (verification.rowCount) throw blocked('publishing_task_bound', '只读核验任务不能获得提交授权');
      return this.#authorizeDraft(client, principal, draft, account, input.taskId, key, randomUUID());
    });
  }

  async #ensureAuthorizable(client: PoolClient, draft: Draft) {
    if (draft.state === 'authorized') {
      const revoked = await client.query(`UPDATE publishing_submissions s SET state='revoked',updated_at=clock_timestamp()
        FROM cloud_tasks t WHERE s.draft_id=$1 AND s.task_id=t.id AND s.state='authorized'
          AND (s.expires_at<=clock_timestamp() OR t.status IN ('done','failed','cancelled','unknown'))`, [draft.id]);
      if (!revoked.rowCount) throw blocked('publication_already_authorized', '此稿件已有待使用的提交授权');
      await client.query("UPDATE publishing_drafts SET state='draft',updated_at=clock_timestamp() WHERE id=$1", [draft.id]);
    } else if (draft.state !== 'draft') {
      throw blocked('publication_already_dispatched', '此稿件不可重新提交，请核对原记录');
    }
  }

  async #authorizeDraft(client: PoolClient, principal: Principal, draft: Draft, account: Account, taskId: string, key: string, submissionId: string) {
    await this.#ensureAuthorizable(client, draft);
    if (!validatePublicationDraft(account.platform_id, draft.content).ok) {
      throw blocked('publication_draft_invalid', '稿件内容或配图要求尚未通过提交预检');
    }
    const row = (await client.query<Submission>(`INSERT INTO publishing_submissions
      (id,org_id,draft_id,account_id,task_id,content_revision,authorizing_actor_id,authorize_key,content_snapshot,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,clock_timestamp()+interval '15 minutes') RETURNING *`,
    [submissionId, principal.orgId, draft.id, account.id, taskId, draft.revision, principal.actorId, key, JSON.stringify(draft.content)])).rows[0];
    await client.query("UPDATE publishing_drafts SET state='authorized',updated_at=clock_timestamp() WHERE id=$1", [draft.id]);
    await audit(client, principal.orgId, principal.actorId, 'submission.authorized', row.id, { draftId: draft.id, revision: draft.revision, taskId });
    return submissionView(row);
  }

  async listPreparations(principal: Principal, draftId: string) {
    admin(principal);
    await this.#draft(this.#pool, principal.orgId, draftId);
    const result = await this.#pool.query<Preparation>(`${preparationsQuery}
      WHERE p.org_id=$1 AND t.actor_id=$2 AND p.draft_id=$3 ORDER BY p.created_at DESC,p.task_id LIMIT 30`,
    [principal.orgId, principal.actorId, draftId]);
    return result.rows.map(preparationView);
  }

  /** A supplied client belongs to the caller's active transaction. The caller owns rollback on failure. */
  async startPreparation(principal: Principal, draftId: string, input: z.infer<typeof preparationInput>, existingClient?: PoolClient, planItemId?: string) {
    admin(principal);
    const { expectedRevision, idempotencyKey } = preparationInput.parse(input);
    const key = `internal:publication-prepare:${idempotencyKey}`;
    return this.#tx(async client => {
      await authorizeManagerWrite(client, principal);
      const scope = [principal.orgId, principal.actorId, key];
      const prior = (await client.query<Preparation>(`${preparationsQuery}
        WHERE p.org_id=$1 AND t.actor_id=$2 AND t.idempotency_key=$3`, scope)).rows[0];
      if (prior) {
        if (prior.draft_id !== rowId(draftId) || prior.content_revision !== expectedRevision) {
          throw blocked('idempotency_conflict', '原请求键已关联其他稿件或版本');
        }
        return { preparation: preparationView(prior), created: false };
      }
      const draft = await this.#draft(client, principal.orgId, draftId, true);
      const account = await this.#account(client, principal.orgId, draft.account_id, true);
      sameRevision(draft, expectedRevision);
      await assertMediumCooldownElapsed(client, account);
      await assertPlanWrite(client, principal.orgId, account.id, { draftId: draft.id, revision: draft.revision, itemId: planItemId });
      if (account.archived) throw blocked('publishing_target_unbound', '请先恢复原发布账号');
      ensurePreparedDraft(draft, account);
      await this.assertManagedDraftAssets(client, principal, account.platform_id, draft.content);
      await this.#ensureAuthorizable(client, draft);
      const occupied = await client.query(`SELECT 1 FROM publishing_preparations p JOIN cloud_tasks t ON t.id=p.task_id
        WHERE p.org_id=$1 AND t.profile_id=$2 AND p.state IN ('opening','ready') AND t.status IN ('queued','running') LIMIT 1`,
      [principal.orgId, account.profile_id]);
      if (occupied.rowCount) throw blocked('publishing_preparation_busy', '同一账号空间已有活动的稿件准备，请先结束原任务');
      const taskId = randomUUID();
      await createManagedTask(client, principal, taskId, account.profile_id, `准备 ${draft.content.title}`, 'publication_prepare', key, { draftId });
      const created = (await client.query<{ created_at: Date }>(`INSERT INTO publishing_preparations(task_id,org_id,draft_id,content_revision)
        VALUES($1,$2,$3,$4) RETURNING created_at`, [taskId, principal.orgId, draftId, expectedRevision])).rows[0];
      await audit(client, principal.orgId, principal.actorId, 'preparation.created', draftId, { taskId, revision: expectedRevision });
      return { preparation: { taskId, contentRevision: expectedRevision, status: 'opening' as const, createdAt: created.created_at.toISOString() }, created: true };
    }, existingClient);
  }

  async #getPreparation(client: Pool | PoolClient, principal: Principal, taskId: string) {
    return (await client.query<Preparation>(`${preparationsQuery} WHERE p.org_id=$1 AND t.actor_id=$2 AND p.task_id=$3`,
      [principal.orgId, principal.actorId, rowId(taskId)])).rows[0];
  }

  async preparationControl(principal: Principal, taskId: string): Promise<PreparationControl | null> {
    admin(principal);
    const row = await this.#getPreparation(this.#pool, principal, taskId);
    if (!row || !preparationReady(row) || !row.session_id || !row.handoff_issued) return null;
    return { sessionId: row.session_id, handoffSeq: row.handoff_seq };
  }

  async #openingPreparation(client: PoolClient, job: ClaimedJob, draftId: string) {
    if (job.kind !== 'publication_prepare' || job.task.purpose !== 'publication_prepare' || job.recovered) throw preparationUnavailable();
    const principal = { orgId: job.orgId, actorId: job.actorId, role: 'admin' as const };
    await authorizeManagerWrite(client, principal);
    const scope = await workingLease(client, job);
    const preparation = await this.#getPreparation(client, principal, job.taskId);
    if (!preparation || preparation.purpose !== 'publication_prepare' || preparation.state !== 'opening' ||
        preparation.draft_id !== rowId(draftId) || scope.status !== 'running') throw preparationUnavailable();
    const draft = await this.#draft(client, job.orgId, draftId);
    const account = await this.#account(client, job.orgId, draft.account_id);
    if (draft.revision !== preparation.content_revision || draft.state !== 'draft' || account.archived ||
        scope.profile_id !== account.profile_id) throw preparationUnavailable();
    if (await isPlanStopping(client, job.orgId, job.taskId)) throw blocked('task_cancelled', '稿件批次已请求停止。');
    await assertMediumCooldownElapsed(client, account);
    const writeWindowMs = await assertPlanFirstWriteWindow(client, job.orgId, job.taskId);
    const closing = await client.query("SELECT 1 FROM cloud_jobs WHERE task_id=$1 AND kind='close' AND status IN ('queued','running')", [job.taskId]);
    if (closing.rowCount) throw preparationUnavailable();
    ensurePreparedDraft(draft, account);
    return { preparation, boundDraft: { draftId, contentRevision: draft.revision, authorId: account.platform_account_id,
      content: draft.content, accountArchived: account.archived, platformId: account.platform_id,
      ...(writeWindowMs === undefined ? {} : { writeWindowMs }) } };
  }

  async readPreparationForWorker(job: ClaimedJob, draftId: string) {
    return this.#tx(async client => (await this.#openingPreparation(client, job, draftId)).boundDraft);
  }

  async parkPreparation(job: ClaimedJob, draftId: string, editorTargetId: string, platformDraftId?: string) {
    const target = nativeTargetId.parse(editorTargetId);
    await this.#tx(async client => {
      const { preparation, boundDraft } = await this.#openingPreparation(client, job, draftId);
      const idPattern = preparedDraftIdPattern(boundDraft.platformId);
      if (!preparation.ready || (idPattern ? !platformDraftId || !idPattern.test(platformDraftId) : platformDraftId !== undefined)) {
        throw preparationUnavailable();
      }
      await client.query(`INSERT INTO cloud_task_execution(task_id,phase,reason,revision) VALUES($1,'paused','user',1)`, [job.taskId]);
      await client.query("UPDATE publishing_preparations SET state='ready',editor_target_id=$2,platform_draft_id=$3 WHERE task_id=$1",
        [job.taskId, target, platformDraftId ?? null]);
      await client.query("UPDATE cloud_jobs SET status='done',result='{\"ok\":true,\"status\":\"ready\"}'::jsonb WHERE id=$1", [job.id]);
      await client.query(`UPDATE cloud_tasks SET worker_id=NULL,lease_until=NULL,fence=fence+1,updated_at=clock_timestamp() WHERE id=$1`, [job.taskId]);
      await client.query(`INSERT INTO cloud_task_events(task_id,type,data) VALUES
        ($1,'task.execution.paused','{"phase":"paused","revision":1,"reason":"user"}'::jsonb),
        ($1,'job.completed',jsonb_build_object('jobId',$2::uuid,'ok',true))`, [job.taskId, job.id]);
      await audit(client, job.orgId, job.actorId, 'preparation.ready', draftId, { taskId: job.taskId, revision: preparation.content_revision });
    });
  }

  async #adoptPreparation(client: PoolClient, principal: Principal, draft: Draft, account: Account, taskId: string, proof?: PreparationControl) {
    if (!proof?.handoffSeq) throw preparationUnavailable();
    const locked = await client.query(`SELECT 1 FROM cloud_tasks WHERE id=$1 AND org_id=$2 AND actor_id=$3 FOR UPDATE`,
      [taskId, principal.orgId, principal.actorId]);
    if (!locked.rowCount) throw preparationUnavailable();
    const row = await this.#getPreparation(client, principal, taskId);
    if (!row || !preparationReady(row) || row.draft_id !== draft.id || row.content_revision !== draft.revision ||
        row.profile_id !== account.profile_id || !row.handoff_issued || row.session_id !== proof.sessionId || row.handoff_seq !== proof.handoffSeq ||
        (preparedDraftIdPattern(account.platform_id)?.test(row.platform_draft_id ?? '') === false)) {
      throw preparationUnavailable();
    }
    await assertHandoffNotPending(client, taskId);
    await client.query("UPDATE publishing_preparations SET state='submitted' WHERE task_id=$1", [taskId]);
    await client.query(`UPDATE cloud_tasks SET purpose='publication',title=$2,goal=$3,updated_at=clock_timestamp() WHERE id=$1`,
      [taskId, `发布 ${draft.content.title}`.slice(0, 180), managedJobs.publication.goal]);
    await client.query(`UPDATE cloud_task_execution SET phase='active',reason=NULL,revision=revision+1,updated_at=clock_timestamp()
      WHERE task_id=$1`, [taskId]);
  }

  /** A supplied client keeps native admission and its caller's record in the same transaction. */
  async startManagedSubmission(principal: Principal, draftId: string, input: z.infer<typeof managedSubmissionInput>, proof?: PreparationControl,
    existingClient?: PoolClient, planItemId?: string) {
    admin(principal);
    const options = managedSubmissionInput.parse(input);
    return this.#tx(async client => {
      await authorizeManagerWrite(client, principal);
      const prior = (await client.query<Submission & { tags: string[] | null; category: string | null; information_source: string | null;
        medium_publication: string | null; medium_paywall: boolean; preparation_id: string | null; job_id: string | null; platform_id: string }>(
        `SELECT s.*,a.platform_id,j.payload->'tags' AS tags,j.payload->>'category' AS category,
          j.payload->>'informationSource' AS information_source,j.payload->>'mediumPublication' AS medium_publication,
          coalesce((j.payload->>'mediumPaywall')::boolean,false) AS medium_paywall,
          p.task_id AS preparation_id,j.id AS job_id
        FROM publishing_submissions s
        JOIN publishing_accounts a ON a.org_id=s.org_id AND a.id=s.account_id
        LEFT JOIN publishing_preparations p ON p.task_id=s.task_id
        LEFT JOIN cloud_jobs j ON j.task_id=s.task_id AND j.kind='publication' AND j.payload->>'submissionId'=s.id::text
        WHERE s.org_id=$1 AND s.authorizing_actor_id=$2 AND s.authorize_key=$3`, [principal.orgId, principal.actorId, options.idempotencyKey])).rows[0];
      if (prior) {
        if (!prior.job_id || prior.draft_id !== rowId(draftId) || prior.content_revision !== options.expectedRevision ||
            prior.preparation_id !== (options.preparationTaskId ?? null) ||
            prior.category !== (options.category ?? null) || prior.information_source !== (options.informationSource ?? null) ||
            prior.medium_publication !== (options.mediumPublication ?? null) || prior.medium_paywall !== (options.mediumPaywall === true) ||
            JSON.stringify(prior.tags) !== JSON.stringify(options.tags ?? (prior.platform_id === 'medium' ? [] : null))) {
          throw blocked('idempotency_conflict', '原请求键已关联其他稿件、版本、准备任务或发布设置。');
        }
        return { submission: submissionView(prior), created: false };
      }
      const draft = await this.#draft(client, principal.orgId, draftId, true);
      const account = await this.#account(client, principal.orgId, draft.account_id, true);
      sameRevision(draft, options.expectedRevision);
      await assertMediumCooldownElapsed(client, account);
      await assertPlanWrite(client, principal.orgId, account.id, { draftId: draft.id, revision: draft.revision,
        itemId: planItemId, preparationTaskId: options.preparationTaskId });
      if (account.archived) throw blocked('publishing_target_unbound', '请先恢复原发布账号');
      if ((account.platform_id === 'dayu') !== (options.informationSource !== undefined)) {
        throw blocked('publishing_settings_invalid', '信息来源必须与大鱼号原编辑页的选项一致。');
      }
      if (account.platform_id !== 'medium' && (options.mediumPublication !== undefined || options.mediumPaywall !== undefined)) {
        throw blocked('publishing_settings_invalid', '发布目标与付费设置仅适用于 Medium。');
      }
      const submissionId = randomUUID();
      if (preparedPlatform(account.platform_id)) {
        ensurePreparedDraft(draft, account);
        if (!options.preparationTaskId) throw preparationUnavailable();
        const juejin = account.platform_id === 'juejin';
        const medium = account.platform_id === 'medium';
        const topics = options.tags ?? [];
        if (juejin ? !options.category || !options.tags || options.tags.length > 3 :
          options.category !== undefined || (medium ? !sameMediumTopics(topics, topics) : options.tags !== undefined)) {
          throw blocked('publishing_settings_invalid', '发布设置与当前平台要求不匹配。');
        }
        const taskId = options.preparationTaskId;
        await this.assertManagedDraftAssets(client, principal, account.platform_id, draft.content);
        await this.#adoptPreparation(client, principal, draft, account, taskId, proof);
        await queueManagedJob(client, taskId, 'publication', juejin ? { submissionId, category: options.category, tags: options.tags } :
          medium ? { submissionId, tags: topics, ...(options.mediumPublication ? { mediumPublication: options.mediumPublication } : {}),
            ...(options.mediumPaywall === true ? { mediumPaywall: true } : {}) } :
          options.informationSource ? { submissionId, informationSource: options.informationSource } : { submissionId });
        const submission = await this.#authorizeDraft(client, principal, draft, account, taskId, options.idempotencyKey, submissionId);
        await attachPlanSubmission(client, taskId, submissionId);
        return { submission, created: true };
      }
      if (account.platform_id === 'x') {
        ensureXDraft(account.platform_handle, draft.content);
        if (options.tags !== undefined || options.preparationTaskId || options.category || options.informationSource !== undefined) {
          throw blocked('publishing_settings_invalid', 'X 短帖仅使用已授权的正文。');
        }
        await this.assertManagedDraftAssets(client, principal, account.platform_id, draft.content);
      } else if (account.platform_id === 'weibo') {
        ensureWeiboDraft(account.platform_account_id, draft.content);
        if (options.tags !== undefined || options.preparationTaskId || options.category) {
          throw blocked('publishing_settings_invalid', '微博普通短帖仅使用已授权的正文和配图。');
        }
        await this.assertManagedDraftAssets(client, principal, account.platform_id, draft.content);
      } else if (account.platform_id === 'cnblogs') {
        ensureCnblogsDraft(account.platform_account_id, draft.content);
        await this.assertManagedDraftAssets(client, principal, account.platform_id, draft.content);
        if (options.tags !== undefined || options.preparationTaskId || options.category) {
          throw blocked('publishing_settings_invalid', '博客园随笔仅使用原稿中的标题和 Markdown 正文。');
        }
      } else {
        if (account.platform_id !== 'csdn' || !plainMarkdownDraft(draft.content)) {
          throw blocked('publishing_driver_unsupported', '当前平台没有可用的受控提交流程。');
        }
        if (!options.tags?.length || options.preparationTaskId || options.category) {
          throw blocked('publishing_driver_unsupported', 'CSDN 提交须填写原稿对应的标签');
        }
      }
      const taskId = randomUUID();
      const title = managedDraftTitle(account.platform_id, draft.content);
      await createManagedTask(client, principal, taskId, account.profile_id, `发布 ${title}`, 'publication',
        `internal:publication:${submissionId}`, options.tags ? { submissionId, tags: options.tags } : { submissionId });
      const submission = await this.#authorizeDraft(client, principal, draft, account, taskId, options.idempotencyKey, submissionId);
      return { submission, created: true };
    }, existingClient);
  }

  async getSubmission(principal: Principal, id: string) {
    admin(principal);
    return submissionView(await this.#submission(this.#pool, principal.orgId, id));
  }

  async listSubmissions(principal: Principal, draftId?: string) {
    admin(principal);
    const rows = await this.#pool.query<Submission>(`SELECT s.*,
      (a.platform_id IN ('juejin','medium','baijiahao','dayu','bilibili') OR a.platform_id='csdn' AND ${linkedAutomaticSubmission}) AS manual_review_supported
      FROM publishing_submissions s JOIN publishing_accounts a ON a.org_id=s.org_id AND a.id=s.account_id
      WHERE s.org_id=$1 AND ($2::uuid IS NULL OR s.draft_id=$2) ORDER BY s.updated_at DESC,s.id LIMIT 100`,
    [principal.orgId, draftId ? rowId(draftId) : null]);
    return rows.rows.map(submissionView);
  }

  async acknowledgeJuejinUnknown(principal: Principal, submissionId: string, input: { confirmed: true; note: string }) {
    admin(principal);
    const { note } = z.strictObject({ confirmed: z.literal(true), note: z.string().trim().min(1).max(500)
      .refine(value => value.isWellFormed() && !value.includes('\0')) }).parse(input);
    return this.#tx(async client => {
      await authorizeManagerWrite(client, principal);
      const row = await this.#submission(client, principal.orgId, submissionId, true);
      const account = await this.#account(client, principal.orgId, row.account_id);
      const unavailable = () => blocked('publishing_review_unavailable', '人工核对需要受支持的原提交结果待定，且原浏览器已确认释放。');
      if (row.state !== 'unknown' || !row.dispatched_at) throw unavailable();
      const supported = ['juejin', 'medium', 'baijiahao', 'dayu', 'bilibili'].includes(account.platform_id) || account.platform_id === 'csdn' &&
        (await client.query<{ linked: boolean }>(`SELECT ${linkedAutomaticSubmission} AS linked
          FROM publishing_submissions s WHERE s.id=$1`, [row.id])).rows[0]?.linked;
      if (!supported) throw unavailable();
      if (row.manual_reviewed_at) {
        if (row.manual_review_note !== note) throw unavailable();
        return submissionView({ ...row, manual_review_supported: true });
      }
      const { rowCount } = await client.query(`SELECT 1 FROM cloud_tasks t JOIN cloud_browser_runs b ON b.task_id=t.id
        WHERE t.id=$1 AND t.org_id=$2 AND t.status IN ('done','failed','cancelled','unknown')
          AND b.session_id IS NOT NULL AND b.status='released' AND b.slot IS NULL
          AND NOT EXISTS (SELECT 1 FROM cloud_jobs j WHERE j.task_id=t.id AND j.status IN ('queued','running'))
        FOR SHARE OF t,b`, [row.task_id, principal.orgId]);
      if (!rowCount) throw unavailable();
      const { rows: [updated] } = await client.query<Submission>(`UPDATE publishing_submissions SET manual_reviewed_at=clock_timestamp(),
        manual_review_note=$2,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [row.id, note]);
      await audit(client, principal.orgId, principal.actorId, 'submission.manual_reviewed', row.id, { taskId: row.task_id, draftId: row.draft_id });
      return submissionView({ ...updated, manual_review_supported: true });
    });
  }

  async startManagedVerification(principal: Principal, submissionId: string, requestId: string) {
    admin(principal);
    const key = `internal:publication-verify:${stableKey.parse(requestId)}`;
    return this.#tx(async client => {
      await authorizeManagerWrite(client, principal);
      const row = await this.#submission(client, principal.orgId, submissionId, true);
      const prior = (await client.query<{ id: string; submission_id: string }>(`SELECT t.id,j.payload->>'submissionId' AS submission_id
        FROM cloud_tasks t JOIN cloud_jobs j ON j.task_id=t.id AND j.kind='publication_verify'
        WHERE t.org_id=$1 AND t.actor_id=$2 AND t.idempotency_key=$3`, [principal.orgId, principal.actorId, key])).rows[0];
      if (prior) {
        if (prior.submission_id !== row.id) throw blocked('idempotency_conflict', '原请求键已用于其他提交回执');
        return { submission: submissionView({ ...row, verification_task_id: prior.id }), created: false };
      }
      const account = await this.#account(client, principal.orgId, row.account_id);
      const evidence = account.platform_id === 'bilibili' ? Boolean(row.baseline?.bilibili && row.dispatched_at &&
        BILIBILI_OPUS_ID.test(row.receipt?.platformArticleId ?? '')) :
        account.platform_id === 'csdn' ? Boolean(row.receipt?.platformArticleId) :
        account.platform_id === 'juejin' ? JUEJIN_PUBLIC_ARTICLE_ID.test(row.receipt?.platformArticleId ?? '') :
          account.platform_id === 'medium' ? Boolean(row.baseline && row.dispatched_at && MEDIUM_POST_ID.test(row.expected_platform_article_id ?? '')) :
            account.platform_id === 'baijiahao' ? Boolean(row.baseline && row.dispatched_at && BAIJIAHAO_POST_ID.test(row.expected_platform_article_id ?? '')) :
              account.platform_id === 'dayu' ? Boolean(row.baseline && row.dispatched_at && DAYU_POST_ID.test(row.expected_platform_article_id ?? '')) :
                ['toutiao', 'weibo', 'cnblogs', 'x'].includes(account.platform_id) && Boolean(row.baseline && row.dispatched_at);
      if (!['unknown', 'submitted'].includes(row.state) || !evidence) {
        throw blocked('submission_verification_unavailable', '只读核验需要原提交保存的文章编号或作品基线');
      }
      if (row.verification_task_id) {
        const active = await client.query("SELECT 1 FROM cloud_tasks WHERE id=$1 AND status IN ('queued','running')", [row.verification_task_id]);
        if (active.rowCount) throw blocked('submission_verification_busy', '原只读核验任务仍在处理');
      }
      const taskId = randomUUID();
      const title = managedDraftTitle(account.platform_id, row.content_snapshot);
      await createManagedTask(client, principal, taskId, account.profile_id, `核对 ${title}`, 'publication_verify', key, { submissionId: row.id });
      const updated = (await client.query<Submission>(`UPDATE publishing_submissions SET verification_task_id=$2,updated_at=clock_timestamp()
        WHERE id=$1 RETURNING *`, [row.id, taskId])).rows[0];
      await audit(client, principal.orgId, principal.actorId, 'submission.verification_bound', row.id, { taskId });
      return { submission: submissionView(updated), created: true };
    });
  }

  /** Attach a new read-only task to the original receipt when its first task ended. */
  async bindVerificationTask(principal: Principal, id: string, taskId: string) {
    admin(principal);
    return this.#tx(async client => {
      await authorizeManagerWrite(client, principal);
      const task = (await client.query<WorkerContext>(`SELECT profile_id,status FROM cloud_tasks WHERE id=$1 AND org_id=$2 AND actor_id=$3
        AND mode='external' AND purpose IS NULL FOR UPDATE`,
        [rowId(taskId), principal.orgId, principal.actorId])).rows[0];
      if (!task) throw notFound();
      const row = await this.#submission(client, principal.orgId, id, true);
      const account = await this.#account(client, principal.orgId, row.account_id);
      if (row.verification_task_id === taskId) return submissionView(row);
      if (!['unknown', 'submitted'].includes(row.state) || task.profile_id !== account.profile_id ||
          taskId === row.task_id || !['queued', 'running'].includes(task.status)) {
        throw blocked('submission_verification_unavailable', '只读核验须关联原账号空间和待核对的原提交');
      }
      if (row.verification_task_id) {
        const previous = await client.query("SELECT 1 FROM cloud_tasks WHERE id=$1 AND status IN ('queued','running')", [row.verification_task_id]);
        if (previous.rowCount) throw blocked('submission_verification_busy', '原只读核验任务仍在处理');
      }
      const inUse = await client.query(`SELECT 1 FROM publishing_submissions WHERE (task_id=$1 AND state<>'revoked') OR verification_task_id=$1`, [taskId]);
      if (inUse.rowCount) throw blocked('publishing_task_bound', '当前任务已关联其他发布操作');
      const updated = (await client.query<Submission>(`UPDATE publishing_submissions SET verification_task_id=$2,updated_at=clock_timestamp()
        WHERE id=$1 RETURNING *`, [row.id, taskId])).rows[0];
      await audit(client, principal.orgId, principal.actorId, 'submission.verification_bound', row.id, { taskId });
      return submissionView(updated);
    });
  }

  async readForWorker(job: ClaimedJob, id: string, { beforeWrite = false } = {}) {
    return this.#tx(async client => {
      await authorizeManagerWrite(client, { orgId: job.orgId, actorId: job.actorId, role: 'admin' });
      const scope = await workingLease(client, job);
      const row = await this.#submission(client, job.orgId, id);
      const account = await this.#account(client, job.orgId, row.account_id);
      if ((row.task_id !== job.taskId && row.verification_task_id !== job.taskId) || account.profile_id !== scope.profile_id) throw notFound();
      const checksWrite = job.kind === 'publication' && (row.state === 'authorized' || beforeWrite);
      if (checksWrite) {
        await assertMediumCooldownElapsed(client, account);
        await assertPublicationNotClosing(client, job.orgId, job.taskId);
        await assertAutoPublicationAuthority(client, { orgId: job.orgId, taskId: job.taskId, submissionId: row.id,
          draftId: row.draft_id, draftRevision: row.content_revision, tags: job.payload.tags, account });
        if (row.state === 'dispatching' && (row.dispatch_job_id !== job.id || row.dispatch_fence !== job.fence)) {
          throw blocked('submission_permit_unavailable', '只有原执行任务可以派发这次提交。');
        }
      }
      const writeWindowMs = checksWrite && !preparedPlatform(account.platform_id)
        ? await assertPlanFirstWriteWindow(client, job.orgId, job.taskId, account.platform_id) : undefined;
      const preparation = preparedPlatform(account.platform_id) && (job.kind === 'publication' || preparedDraftIdPattern(account.platform_id))
        ? (await client.query<{ editor_target_id: string; platform_draft_id: string | null }>(`SELECT editor_target_id,platform_draft_id FROM publishing_preparations WHERE task_id=$1
          AND org_id=$2 AND draft_id=$3 AND content_revision=$4 AND state='submitted'`,
        [row.task_id, job.orgId, row.draft_id, row.content_revision])).rows[0] : null;
      if (checksWrite) {
        const stillCurrent = await client.query('SELECT 1 FROM cloud_tasks WHERE id=$1 AND lease_until>clock_timestamp()', [job.taskId]);
        if (!stillCurrent.rowCount) throw blocked('lease_lost', '发布执行租约已经变化');
      }
      return { ...submissionView(row), content: row.content_snapshot, platformId: account.platform_id, authorId: account.platform_account_id,
        accountHandle: account.platform_handle, accountArchived: account.archived, baseline: row.baseline,
        expectedPlatformArticleId: row.expected_platform_article_id,
        preparationTargetId: preparation?.editor_target_id ?? null, platformDraftId: preparation?.platform_draft_id ?? null,
        ...(writeWindowMs === undefined ? {} : { writeWindowMs }) };
    });
  }

  /** This transaction spends the permit. A caller must dispatch only after a successful fresh claim. */
  async claimSubmission(job: ClaimedJob, id: string, observation: TrustedPreparation, options: ClaimOptions) {
    const baseline = z.object({ authorId: z.string().min(1).max(1024), capturedAt: z.number().int().positive(),
      articleIds: z.array(z.string().min(1).max(100)).max(1000),
      dayu: z.strictObject({ title: z.string().min(1).max(100), matchingTitle: z.boolean() }).optional(),
      bilibili: z.strictObject({ editorTargetId: nativeTargetId, acceptanceAbsent: z.literal(true) }).optional(),
    }).strict().parse(options.baseline);
    return this.#tx(async client => {
      const principal = { orgId: job.orgId, actorId: job.actorId, role: 'admin' as const };
      await authorizeManagerWrite(client, principal);
      const scope = await workingLease(client, job);
      const row = await this.#submission(client, job.orgId, id, true);
      const draft = await this.#draft(client, job.orgId, row.draft_id, true);
      const account = await this.#account(client, job.orgId, row.account_id, true);
      const adapter = getPublishingAdapter(account.platform_id);
      if (row.task_id !== job.taskId || account.profile_id !== scope.profile_id) throw notFound();
      if (row.state !== 'authorized') throw blocked('submission_permit_spent', '原提交授权已使用或撤销，请核对原稿件');
      await assertMediumCooldownElapsed(client, account);
      await assertPublicationNotClosing(client, job.orgId, job.taskId);
      await assertAutoPublicationAuthority(client, { orgId: job.orgId, taskId: job.taskId, submissionId: row.id,
        draftId: row.draft_id, draftRevision: row.content_revision, tags: job.payload.tags, account });
      if (!preparedPlatform(account.platform_id)) await assertPlanFirstWriteWindow(client, job.orgId, job.taskId, account.platform_id);
      const now = Date.now();
      if (job.recovered || scope.status !== 'running' || account.archived || draft.state !== 'authorized' ||
          draft.revision !== row.content_revision || row.expires_at.getTime() <= now || !adapter) {
        throw blocked('submission_permit_unavailable', '提交授权的任务、内容版本或有效期已经变化');
      }
      if (!Number.isSafeInteger(observation.tabId) || observation.tabId < 1 || !Number.isSafeInteger(observation.observedAt) ||
          observation.observedAt > now || now - observation.observedAt > readbackTtlMs ||
          baseline.authorId !== account.platform_account_id || baseline.capturedAt > observation.observedAt || now - baseline.capturedAt > ttlMs ||
          baseline.articleIds.some(item => !adapter.receiptId.test(item)) ||
          (['weibo', 'x'].includes(adapter.id) && (options.platformArticleId !== undefined || new Set(baseline.articleIds).size !== baseline.articleIds.length)) ||
          (options.platformArticleId !== undefined && (!adapter.receiptId.test(options.platformArticleId) || baseline.articleIds.includes(options.platformArticleId)))) {
        throw blocked('submission_evidence_unbound', '提交前需要原账号的作品基线和当前编辑器证据');
      }
      const validated = validateSubmissionPreparation({ platformId: adapter.id, articleId: draft.id, attemptId: row.id,
        contentVersion: draft.revision, authorId: account.platform_account_id, intent: 'publish', publishAuthorized: true, draft: row.content_snapshot }, observation);
      if (!validated.ok) {
        throw blocked('submission_preflight_failed', '当前编辑器或稿件读回证据尚未通过提交预检');
      }
      if (adapter.id === 'cnblogs') {
        const observedDraftId = cnblogsNewEditorPostId(observation.url);
        const editorUrl = new URL(observation.url);
        const newEditor = !editorUrl.search && !editorUrl.hash && /^\/posts\/edit\/?$/.test(editorUrl.pathname) &&
          observation.finalControl?.label === '发布';
        if (new Set(baseline.articleIds).size !== baseline.articleIds.length || observation.title !== row.content_snapshot.title ||
            (options.platformArticleId === undefined ? !newEditor || observation.cnblogsDraftId !== undefined
              : observedDraftId !== options.platformArticleId || observation.cnblogsDraftId !== options.platformArticleId)) {
          throw blocked('submission_preflight_failed', '博客园编辑器须绑定本次从空白创建的原随笔和冻结版本。');
        }
        await this.assertManagedDraftAssets(client, principal, adapter.id, row.content_snapshot);
      }
      if (adapter.id === 'baijiahao' || adapter.id === 'dayu') {
        const dayu = adapter.id === 'dayu';
        const { rows: [original] } = await client.query<{ editor_target_id: string; information_source: string | null }>(
          `SELECT p.editor_target_id,j.payload->>'informationSource' AS information_source FROM publishing_preparations p
          JOIN cloud_jobs j ON j.task_id=p.task_id AND j.id=$5 AND j.kind='publication'
          WHERE p.task_id=$1 AND p.org_id=$2 AND p.draft_id=$3 AND p.content_revision=$4 AND p.state='submitted'
          AND j.payload->>'submissionId'=$6`, [job.taskId, job.orgId, draft.id, draft.revision, job.id, row.id]);
        const readback = dayu ? observation.dayu : observation.baijiahao;
        if (!original?.editor_target_id || !readback || readback.bodyRegistered !== true ||
            readback.targetId !== original.editor_target_id || !(dayu ? isDayuEditorUrl : isBaijiahaoEditorUrl)(observation.url) ||
            options.platformArticleId !== undefined || new Set(baseline.articleIds).size !== baseline.articleIds.length ||
            observation.title !== row.content_snapshot.title || observation.body !== row.content_snapshot.body.replace(/\r\n/g, '\n')) {
          throw blocked('submission_preflight_failed', dayu ? '大鱼号原编辑页、已登记正文或封面与原稿授权不一致。' :
            '百家号原编辑页、已登记正文或封面与原稿授权不一致。');
        }
        if (dayu && (baseline.dayu?.title !== row.content_snapshot.title || observation.dayu?.previewOpen !== true ||
            !DAYU_INFORMATION_SOURCES.includes(observation.dayu.informationSource) ||
            observation.dayu.informationSource !== original.information_source ||
            !validDayuBodyCovers(row.content_snapshot, observation.dayu.bodyCoverCount, observation.dayu.bodyCoverRefs))) {
          throw blocked('submission_preflight_failed', '大鱼号原文章预览、信息来源或正文封面与本次授权不一致。');
        }
        await this.assertManagedDraftAssets(client, principal, adapter.id, row.content_snapshot);
        if (row.expires_at.getTime() <= Date.now()) throw blocked('submission_permit_unavailable', '原提交授权已失效。');
      }
      if (adapter.id === 'bilibili') {
        const { rows: [original] } = await client.query<{ editor_target_id: string }>(
          `SELECT p.editor_target_id FROM publishing_preparations p JOIN cloud_jobs j ON j.task_id=p.task_id AND j.id=$5 AND j.kind='publication'
          WHERE p.task_id=$1 AND p.org_id=$2 AND p.draft_id=$3 AND p.content_revision=$4 AND p.state='submitted'
          AND j.payload->>'submissionId'=$6`, [job.taskId, job.orgId, draft.id, draft.revision, job.id, row.id]);
        const readback = observation.bilibili;
        if (!original?.editor_target_id || !readback || readback.targetId !== original.editor_target_id ||
            readback.settingsOpen !== true || readback.publicNow !== true || readback.acceptanceAbsent !== true ||
            readback.customCover !== Boolean(row.content_snapshot.coverRef) || observation.observedCoverRef !== row.content_snapshot.coverRef ||
            !isBilibiliEditorUrl(observation.url) || observation.contentFrameVerified !== true ||
            baseline.bilibili?.editorTargetId !== original.editor_target_id || baseline.articleIds.length || options.platformArticleId !== undefined ||
            observation.title !== row.content_snapshot.title || observation.body !== row.content_snapshot.body.replace(/\r\n/g, '\n')) {
          throw blocked('submission_preflight_failed', 'B 站专栏原编辑页、发布设置、正文或配图与本次授权不一致。');
        }
        await this.assertManagedDraftAssets(client, principal, adapter.id, row.content_snapshot);
        if (row.expires_at.getTime() <= Date.now()) throw blocked('submission_permit_unavailable', '原提交授权已失效。');
      }
      if (adapter.id === 'juejin') {
        const { rows: [original] } = await client.query<{ editor_target_id: string; platform_draft_id: string | null; category: string | null; tags: unknown }>(
          `SELECT p.editor_target_id,p.platform_draft_id,j.payload->>'category' AS category,j.payload->'tags' AS tags
          FROM publishing_preparations p JOIN cloud_jobs j ON j.task_id=p.task_id AND j.id=$5 AND j.kind='publication'
          WHERE p.task_id=$1 AND p.org_id=$2 AND p.draft_id=$3 AND p.content_revision=$4 AND p.state='submitted'
          AND j.payload->>'submissionId'=$6`, [job.taskId, job.orgId, draft.id, draft.revision, job.id, row.id]);
        const readback = observation.juejin;
        if (!original?.platform_draft_id || !original.category || !readback || options.platformArticleId !== undefined ||
            new Set(baseline.articleIds).size !== baseline.articleIds.length || readback.draftId !== original.platform_draft_id ||
            juejinSavedEditorId(observation.url) !== original.platform_draft_id || readback.targetId !== original.editor_target_id ||
            readback.category !== original.category || !sameJuejinTags(readback.tags, original.tags) ||
            observation.title !== row.content_snapshot.title || observation.observedCoverRef) {
          throw blocked('submission_preflight_failed', '掘金原草稿、分类或标签与本次授权不一致。');
        }
      }
      if (adapter.id === 'medium') {
        const { rows: [original] } = await client.query<{ editor_target_id: string; platform_draft_id: string | null; tags: unknown;
          publication: string | null; paywalled: boolean }>(
          `SELECT p.editor_target_id,p.platform_draft_id,j.payload->'tags' AS tags,
            j.payload->>'mediumPublication' AS publication,coalesce((j.payload->>'mediumPaywall')::boolean,false) AS paywalled
          FROM publishing_preparations p JOIN cloud_jobs j ON j.task_id=p.task_id AND j.id=$5 AND j.kind='publication'
          WHERE p.task_id=$1 AND p.org_id=$2 AND p.draft_id=$3 AND p.content_revision=$4 AND p.state='submitted'
          AND j.payload->>'submissionId'=$6`, [job.taskId, job.orgId, draft.id, draft.revision, job.id, row.id]);
        const readback = observation.medium;
        if (!original?.platform_draft_id || !readback ||
            readback.publication !== (original.publication ?? null) || readback.paywalled !== original.paywalled ||
            options.platformArticleId !== original.platform_draft_id || readback.draftId !== original.platform_draft_id ||
            mediumSavedEditorId(observation.url) !== original.platform_draft_id || readback.targetId !== original.editor_target_id ||
            new Set(baseline.articleIds).size !== baseline.articleIds.length || !sameMediumTopics(readback.topics, original.tags) ||
            observation.title !== row.content_snapshot.title || observation.body !== row.content_snapshot.body.replace(/\r\n/g, '\n') ||
            observation.observedCoverRef) {
          throw blocked('submission_preflight_failed', 'Medium 原草稿、发布目标、付费设置或主题与本次授权不一致。');
        }
        await this.assertManagedDraftAssets(client, principal, adapter.id, row.content_snapshot);
      }
      const busy = await client.query(`SELECT 1 FROM publishing_submissions WHERE account_id=$1 AND state IN ('dispatching','unknown')
        AND manual_reviewed_at IS NULL LIMIT 1`, [account.id]);
      if (busy.rowCount) throw blocked('publishing_account_busy', '同一账号有其他提交待核验');
      const fingerprint = publicationBodyFingerprint(row.content_snapshot.body);
      const priorBody = await client.query(`SELECT 1 FROM publishing_submissions WHERE account_id=$1 AND dispatched_at IS NOT NULL
        AND body_fingerprint=$2 LIMIT 1`, [account.id, fingerprint]);
      if (priorBody.rowCount) {
        throw blocked('publishing_duplicate_body', '此账号已有相同正文的提交记录，请核对原稿件');
      }
      const claimed = (await client.query<Submission>(`UPDATE publishing_submissions s SET state='dispatching',dispatched_at=clock_timestamp(),
        dispatch_job_id=$2,baseline=$3::jsonb,expected_platform_article_id=$4,body_fingerprint=$5,dispatch_fence=$6,
        updated_at=clock_timestamp() FROM cloud_tasks t
        WHERE s.id=$1 AND t.id=s.task_id AND t.lease_until>clock_timestamp() RETURNING s.*`,
      [row.id, job.id, JSON.stringify(baseline), options.platformArticleId ?? null, fingerprint, job.fence])).rows[0];
      if (!claimed) throw blocked('lease_lost', '发布执行租约已经变化');
      await client.query("UPDATE publishing_drafts SET state='submitting',updated_at=clock_timestamp() WHERE id=$1", [draft.id]);
      await audit(client, job.orgId, job.actorId, 'submission.claimed', row.id, { draftId: draft.id, revision: draft.revision, jobId: job.id });
      return { ...submissionView(claimed), tabId: observation.tabId, ref: observation.finalControl!.ref! };
    });
  }

  /** Persist a newly disclosed article ID only from the original native dispatch. */
  async bindBaijiahaoDispatchArticle(job: ClaimedJob, id: string, proof: {
    url: string; articleId: string; authorId: string; observedAt: number;
  }) {
    return this.#tx(async client => {
      await authorizeManagerWrite(client, { orgId: job.orgId, actorId: job.actorId, role: 'admin' });
      const scope = await workingLease(client, job);
      const row = await this.#submission(client, job.orgId, id, true);
      const account = await this.#account(client, job.orgId, row.account_id);
      const now = Date.now();
      if (account.platform_id !== 'baijiahao' || account.profile_id !== scope.profile_id || row.task_id !== job.taskId) throw notFound();
      if (job.kind !== 'publication' || row.state !== 'dispatching' || row.dispatch_job_id !== job.id || row.dispatch_fence !== job.fence ||
          !row.dispatched_at || !row.baseline || row.baseline.articleIds.includes(proof.articleId) || proof.authorId !== account.platform_account_id ||
          !Number.isSafeInteger(proof.observedAt) || proof.observedAt > now || proof.observedAt < row.dispatched_at.getTime() ||
          now - proof.observedAt > readbackTtlMs || baijiahaoDispatchArticleId(proof.url) !== proof.articleId ||
          (row.expected_platform_article_id && row.expected_platform_article_id !== proof.articleId)) {
        throw blocked('submission_evidence_unbound', '百家号作品编号必须来自本次派发的原编辑页。');
      }
      if (!row.expected_platform_article_id) {
        await client.query('UPDATE publishing_submissions SET expected_platform_article_id=$2,updated_at=clock_timestamp() WHERE id=$1',
          [row.id, proof.articleId]);
        await audit(client, job.orgId, job.actorId, 'submission.article_bound', row.id, { platformArticleId: proof.articleId });
      }
    });
  }

  /** Bind a fresh work seen in the original Dayu tab after its native confirmation. */
  async bindDayuDispatchArticle(job: ClaimedJob, id: string, proof: {
    url: string; articleId: string; authorId: string; title: string; body: string; coverRef: string;
    dayuCover?: DayuCover; bodyImageRefs?: readonly string[]; bodyCoverRefs?: readonly string[];
    editorTargetId: string; observedAt: number; itemCreatedAt: number;
  }) {
    return this.#tx(async client => {
      await authorizeManagerWrite(client, { orgId: job.orgId, actorId: job.actorId, role: 'admin' });
      const scope = await workingLease(client, job);
      const row = await this.#submission(client, job.orgId, id, true);
      const account = await this.#account(client, job.orgId, row.account_id);
      if (account.platform_id !== 'dayu' || account.profile_id !== scope.profile_id || row.task_id !== job.taskId) throw notFound();
      const original = (await client.query<{ editor_target_id: string }>(`SELECT editor_target_id FROM publishing_preparations
        WHERE org_id=$1 AND task_id=$2 AND draft_id=$3 AND content_revision=$4 AND state='submitted'`,
      [job.orgId, job.taskId, row.draft_id, row.content_revision])).rows[0];
      const now = Date.now();
      const expectedImages = row.content_snapshot.imageRefs ?? [];
      const verifiedImages = proof.bodyImageRefs ?? [];
      if (job.kind !== 'publication' || row.state !== 'dispatching' || row.dispatch_job_id !== job.id || row.dispatch_fence !== job.fence ||
          !original?.editor_target_id || original.editor_target_id !== proof.editorTargetId || !row.dispatched_at ||
          row.baseline?.dayu?.matchingTitle !== false || row.baseline.dayu.title !== proof.title ||
          row.baseline.articleIds.includes(proof.articleId) || proof.authorId !== account.platform_account_id ||
          proof.title !== row.content_snapshot.title || proof.body !== row.content_snapshot.body.replace(/\r\n/g, '\n') ||
          proof.coverRef !== row.content_snapshot.coverRef ||
          !sameDayuCover(row.content_snapshot.dayuCover, proof.dayuCover) ||
          !validDayuBodyCovers(row.content_snapshot, proof.bodyCoverRefs?.length ?? 0, proof.bodyCoverRefs) ||
          !Array.isArray(verifiedImages) || verifiedImages.length !== expectedImages.length ||
          expectedImages.some((ref, index) => verifiedImages[index] !== ref) ||
          !DAYU_POST_ID.test(proof.articleId) || !isDayuListUrl(proof.url) ||
          !Number.isSafeInteger(proof.observedAt) || proof.observedAt > now || proof.observedAt < row.dispatched_at.getTime() ||
          now - proof.observedAt > readbackTtlMs || !withinPublicationWindow(proof.itemCreatedAt, row.dispatched_at.getTime(), proof.observedAt) ||
          (row.expected_platform_article_id && row.expected_platform_article_id !== proof.articleId)) {
        throw blocked('submission_evidence_unbound', '大鱼号作品编号必须来自原编辑页刚完成的本次发表。');
      }
      if (!row.expected_platform_article_id) {
        await client.query('UPDATE publishing_submissions SET expected_platform_article_id=$2,updated_at=clock_timestamp() WHERE id=$1',
          [row.id, proof.articleId]);
        await audit(client, job.orgId, job.actorId, 'submission.article_bound', row.id, { platformArticleId: proof.articleId });
      }
    });
  }

  /** Called after the bound browser editor reports an explicit Medium limit before submission. */
  async observeMediumRateLimit(job: ClaimedJob) {
    if (job.recovered || (job.kind !== 'publication_prepare' && job.kind !== 'publication')) return;
    await this.#tx(async client => {
      await authorizeManagerWrite(client, { orgId: job.orgId, actorId: job.actorId, role: 'admin' });
      const scope = await workingLease(client, job);
      const { rows: [account] } = await client.query<Account>(`SELECT a.* FROM publishing_accounts a
        JOIN publishing_drafts d ON d.account_id=a.id AND d.org_id=a.org_id
        WHERE a.org_id=$1 AND a.platform_id='medium' AND a.profile_id=$2 AND NOT a.archived
          AND EXISTS (SELECT 1 FROM cloud_jobs j WHERE j.id=$3 AND j.task_id=$4 AND
            (($5='publication_prepare' AND j.kind=$5 AND EXISTS (
              SELECT 1 FROM publishing_preparations p WHERE p.task_id=j.task_id AND p.org_id=d.org_id
                AND p.draft_id=d.id AND p.content_revision=d.revision AND p.state='opening'
                AND j.payload->>'draftId'=d.id::text))
             OR ($5='publication' AND j.kind=$5 AND EXISTS (
              SELECT 1 FROM publishing_submissions s JOIN publishing_preparations p
                ON p.task_id=s.task_id AND p.org_id=s.org_id AND p.draft_id=s.draft_id AND p.content_revision=s.content_revision
              WHERE s.task_id=j.task_id AND s.org_id=d.org_id AND s.draft_id=d.id AND s.content_revision=d.revision
                AND s.state='authorized' AND p.state='submitted' AND p.platform_draft_id IS NOT NULL
                AND j.payload->>'submissionId'=s.id::text))))
        FOR UPDATE OF a`, [job.orgId, scope.profile_id, job.id, job.taskId, job.kind]);
      if (account) await recordMediumCooldown(client, job, account);
    });
  }

  async markUnknown(job: ClaimedJob, id: string, siteIssue?: MediumSiteIssue) {
    return this.#tx(async client => {
      await authorizeManagerWrite(client, { orgId: job.orgId, actorId: job.actorId, role: 'admin' });
      const scope = await workingLease(client, job);
      const row = await this.#submission(client, job.orgId, id, true);
      const account = await this.#account(client, job.orgId, row.account_id);
      if (row.task_id !== job.taskId || account.profile_id !== scope.profile_id) throw notFound();
      if (row.state !== 'dispatching') return submissionView(row);
      if (siteIssue === 'medium_rate_limited' && row.dispatch_job_id === job.id && row.dispatch_fence === job.fence) {
        await recordMediumCooldown(client, job, account);
      }
      const updated = (await client.query<Submission>(`UPDATE publishing_submissions SET state='unknown',updated_at=clock_timestamp()
        WHERE id=$1 RETURNING *`, [row.id])).rows[0];
      await client.query("UPDATE publishing_drafts SET state='unknown',updated_at=clock_timestamp() WHERE id=$1", [row.draft_id]);
      await audit(client, job.orgId, job.actorId, 'submission.unknown', row.id, {
        taskId: job.taskId, ...(account.platform_id === 'medium' && isMediumSiteIssue(siteIssue) ? { code: siteIssue } : {}),
      });
      return submissionView(updated);
    });
  }

  async recordObservation(job: ClaimedJob, id: string, observation: PublicationObservation) {
    return this.#tx(async client => {
      await authorizeManagerWrite(client, { orgId: job.orgId, actorId: job.actorId, role: 'admin' });
      const scope = await workingLease(client, job);
      const row = await this.#submission(client, job.orgId, id, true);
      const account = await this.#account(client, job.orgId, row.account_id, true);
      const adapter = getPublishingAdapter(account.platform_id);
      if ((row.task_id !== job.taskId && row.verification_task_id !== job.taskId) || account.profile_id !== scope.profile_id) throw notFound();
      if (!adapter || observation.origin !== 'browser_probe' || !row.dispatched_at || !['dispatching', 'unknown', 'submitted'].includes(row.state)) {
        throw blocked('submission_receipt_unavailable', '此记录无可核验的原提交');
      }
      const now = Date.now();
      if (!Number.isSafeInteger(observation.observedAt) || observation.observedAt > now || now - observation.observedAt > readbackTtlMs ||
          observation.observedAt < (row.last_observed_at?.getTime() ?? 0)) throw blocked('submission_evidence_unbound', '原提交的页面证据已经过期');
      const snapshot = row.content_snapshot;
      const { rows: [original] } = preparedDraftIdPattern(adapter.id)
        ? await client.query<{ platform_draft_id: string | null }>(`SELECT platform_draft_id FROM publishing_preparations
          WHERE task_id=$1 AND org_id=$2 AND draft_id=$3 AND content_revision=$4 AND state='submitted'`,
        [row.task_id, job.orgId, row.draft_id, row.content_revision]) : { rows: [] };
      if ((adapter.id === 'juejin' && observation.juejin?.kind === 'acceptance' ||
           adapter.id === 'medium' && observation.medium?.kind === 'acceptance' ||
           adapter.id === 'bilibili' && observation.bilibili?.kind === 'acceptance') &&
          (job.taskId !== row.task_id || job.id !== row.dispatch_job_id || job.fence !== row.dispatch_fence)) {
        throw blocked('submission_evidence_unbound', '受理证据须来自原派发的编辑器标签页。');
      }
      if (adapter.id === 'medium' && (!original?.platform_draft_id || original.platform_draft_id !== row.expected_platform_article_id)) {
        throw blocked('submission_evidence_unbound', 'Medium 回执须绑定本次准备的原草稿编号。');
      }
      const binding: SubmissionBinding = { articleId: row.draft_id, attemptId: row.id, contentVersion: row.content_revision,
        platformId: adapter.id, authorId: account.platform_account_id, title: snapshot.title,
        bodyHash: adapter.id === 'weibo' ? weiboReceiptBodyFingerprint(snapshot.body) : publicationBodyFingerprint(snapshot.body),
        imageCount: publicationDraftAssetRefs(snapshot).length,
        dispatchedAt: row.dispatched_at.getTime(), expectedPlatformArticleId: row.receipt?.platformArticleId || row.expected_platform_article_id || undefined,
        expectedPlatformDraftId: original?.platform_draft_id ?? undefined, baseline: row.baseline ?? undefined };
      if (!sameSubmissionScope(binding, observation) || observation.observedAt < binding.dispatchedAt || observation.authorId !== binding.authorId) {
        throw blocked('submission_evidence_unbound', '页面证据与原稿件、账号或派发轮次不一致');
      }
      const receipt = classifyPublicationReceipt(binding, observation);
      if (receipt.simulated) throw blocked('submission_evidence_unbound', '模拟回执不能完成真实发布');
      const observedAt = new Date(observation.observedAt);
      if (receipt.status === 'unknown') {
        const updated = (await client.query<Submission>(`UPDATE publishing_submissions SET state=CASE WHEN state='submitted' THEN state ELSE 'unknown' END,
          last_observed_at=$2,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [row.id, observedAt])).rows[0];
        if (row.state !== 'submitted') await client.query("UPDATE publishing_drafts SET state='unknown',updated_at=clock_timestamp() WHERE id=$1", [row.draft_id]);
        await audit(client, job.orgId, job.actorId, 'submission.unconfirmed', row.id, { reason: receipt.reason });
        return submissionView(updated);
      }
      if (receipt.platformArticleId) {
        await client.query(`INSERT INTO publishing_receipt_ownership (account_id,platform_article_id,submission_id)
          VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [account.id, receipt.platformArticleId, row.id]);
        const owner = (await client.query<{ submission_id: string }>(`SELECT submission_id FROM publishing_receipt_ownership
          WHERE account_id=$1 AND platform_article_id=$2`, [account.id, receipt.platformArticleId])).rows[0];
        if (owner?.submission_id !== row.id) throw blocked('publishing_receipt_conflict', '此平台回执已关联其他提交，保留原记录核对');
      }
      await client.query(`INSERT INTO publishing_receipts (org_id,submission_id,account_id,platform_article_id,status,projection,observed_at)
        VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT (submission_id,status) DO UPDATE
        SET platform_article_id=EXCLUDED.platform_article_id,projection=EXCLUDED.projection,observed_at=EXCLUDED.observed_at`,
      [job.orgId, row.id, account.id, receipt.platformArticleId ?? null, receipt.status, JSON.stringify(receipt), observedAt]);
      const updated = (await client.query<Submission>(`UPDATE publishing_submissions SET state=$2,receipt=$3::jsonb,last_observed_at=$4,
        updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [row.id, receipt.status, JSON.stringify(receipt), observedAt])).rows[0];
      await client.query('UPDATE publishing_drafts SET state=$2,updated_at=clock_timestamp() WHERE id=$1', [row.draft_id, receipt.status]);
      await audit(client, job.orgId, job.actorId, 'submission.receipt_recorded', row.id, { status: receipt.status, platformArticleId: receipt.platformArticleId });
      return submissionView(updated);
    });
  }

  async listReceipts(principal: Principal, draftId?: string) {
    admin(principal);
    const result = await this.#pool.query<ReceiptRow>(`SELECT r.*,s.draft_id FROM publishing_receipts r
      JOIN publishing_submissions s ON s.id=r.submission_id AND s.org_id=r.org_id
      WHERE r.org_id=$1 AND ($2::uuid IS NULL OR s.draft_id=$2) ORDER BY r.id DESC LIMIT 100`, [principal.orgId, draftId ? rowId(draftId) : null]);
    return result.rows.map(row => ({ id: row.id, submissionId: row.submission_id, draftId: row.draft_id, status: row.status,
      receipt: row.projection, observedAt: row.observed_at.toISOString() }));
  }

  /** Run periodically or on startup. Lost workers never regain a spent permit. */
  async reconcileInterrupted(limit = 100) {
    const max = z.number().int().min(1).max(500).parse(limit);
    // Query without locks, then check in the same lock order as ordinary mutations.
    const candidates = (await this.#pool.query<{ id: string; org_id: string }>(`SELECT s.id,s.org_id FROM publishing_submissions s
      JOIN cloud_tasks t ON t.id=s.task_id JOIN cloud_jobs j ON j.id=s.dispatch_job_id
      WHERE s.state='dispatching' AND (t.fence<>s.dispatch_fence OR t.lease_until IS NULL OR t.lease_until<=clock_timestamp()
        OR j.status<>'running') ORDER BY s.dispatched_at,s.id LIMIT $1`, [max])).rows;
    let reconciled = 0;
    for (const candidate of candidates) {
      reconciled += await this.#tx(async client => {
        const actor = 'worker:publishing-reconcile';
        await authorizeManagerWrite(client, { orgId: candidate.org_id, actorId: actor, role: 'admin' });
        const lost = (await client.query<Submission>(`SELECT s.* FROM publishing_submissions s
          JOIN cloud_tasks t ON t.id=s.task_id JOIN cloud_jobs j ON j.id=s.dispatch_job_id
          WHERE s.id=$1 AND s.org_id=$2 AND s.state='dispatching'
            AND (t.fence<>s.dispatch_fence OR t.lease_until IS NULL OR t.lease_until<=clock_timestamp() OR j.status<>'running')
          FOR UPDATE OF t,s`, [candidate.id, candidate.org_id])).rows[0];
        if (!lost) return 0;
        await client.query("UPDATE publishing_submissions SET state='unknown',updated_at=clock_timestamp() WHERE id=$1", [lost.id]);
        await client.query("UPDATE publishing_drafts SET state='unknown',updated_at=clock_timestamp() WHERE id=$1", [lost.draft_id]);
        await audit(client, lost.org_id, actor, 'submission.interrupted', lost.id, { taskId: lost.task_id });
        return 1;
      });
    }
    return reconciled;
  }

  async revokeInactiveManagedGrants(limit = 100) {
    const candidates = (await this.#pool.query<{ id: string; org_id: string }>(`SELECT s.id,s.org_id FROM publishing_submissions s
      JOIN cloud_tasks t ON t.id=s.task_id WHERE s.state='authorized' AND t.purpose='publication'
      AND (t.status IN ('done','failed','cancelled','unknown') OR s.expires_at<=clock_timestamp())
      ORDER BY s.expires_at,s.id LIMIT $1`, [limit])).rows;
    for (const candidate of candidates) {
      await this.#tx(async client => {
        const actor = 'worker:publishing-reconcile';
        await authorizeManagerWrite(client, { orgId: candidate.org_id, actorId: actor, role: 'admin' });
        const { rows: [revoked] } = await client.query<Submission>(`UPDATE publishing_submissions s SET state='revoked',updated_at=clock_timestamp()
          FROM cloud_tasks t WHERE s.id=$1 AND s.task_id=t.id AND s.state='authorized' AND t.purpose='publication'
            AND (t.status IN ('done','failed','cancelled','unknown') OR s.expires_at<=clock_timestamp()) RETURNING s.*`, [candidate.id]);
        if (!revoked) return;
        await client.query("UPDATE publishing_drafts SET state='draft',updated_at=clock_timestamp() WHERE id=$1 AND state='authorized'", [revoked.draft_id]);
        await audit(client, revoked.org_id, actor, 'submission.revoked', revoked.id, { taskId: revoked.task_id });
      });
    }
  }
}
