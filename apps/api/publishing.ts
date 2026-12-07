import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { createHumanControl } from '../../packages/browser/human-control.ts';
import { dayuCoverSchema } from '../../packages/domain/publishing/draft-schema.ts';
import { listPublishingPlatforms } from '../../packages/domain/publishing/index.ts';
import { managedSubmissionInput, preparationInput } from '../../packages/domain/publishing/store/store.ts';
import type { PublishingStore } from '../../packages/domain/publishing/store/store.ts';
import { providerFailure } from './browser-management.ts';
import { id, idempotencyKey } from './external.ts';

const revision = z.number().int().positive();
const label = z.string().trim().min(1).max(180);
const content = z.object({
  title: z.string().max(180),
  body: z.string().min(1).max(60000).refine(body => Boolean(body.trim()), '请输入需要保存的正文。'),
  bodyFormat: z.enum(['plain', 'markdown']),
  coverRef: id.optional(),
  baijiahaoAdditionalCoverRefs: z.tuple([id, id]).optional(),
  dayuCover: dayuCoverSchema(id).optional(),
  imageRefs: z.array(id).max(9).optional(),
  imageRequirement: z.enum(['required', 'absent']).optional(),
  wordMin: z.number().int().positive().optional(),
  wordMax: z.number().int().positive().optional(),
});

type PublishingOptions = { provider?: Parameters<typeof createHumanControl>[0]; handoffConfigured?: boolean; signal?: AbortSignal };

function requireHandoff({ provider, handoffConfigured }: PublishingOptions) {
  if (!provider || !handoffConfigured) throw new AppError('task_handoff_unavailable', '请先配置云浏览器和受控人工接管。', 503);
  return provider;
}

async function preparationProof(store: PublishingStore, principal: Principal, taskId: string, options: PublishingOptions) {
  const proof = await store.preparationControl(principal, taskId);
  if (!proof) return undefined;
  const provider = requireHandoff(options);
  try {
    const current = await createHumanControl(provider).read(proof.sessionId, options.signal);
    if (current.controlState === 'human' || current.controlState === 'human_action_pending' ||
        current.status === 'waiting' || current.status === 'in_progress') {
      throw new AppError('cloud_browser_handoff', '请先在原准备任务中交还浏览器，再授权提交。', 409);
    }
    if (current.sessionStatus !== 'ready' || current.sessionExpiresAt === null || current.sessionExpiresAt <= Date.now() ||
        !['agent', 'none'].includes(current.controlState) || current.status !== 'completed') {
      throw new AppError('cloud_browser_not_ready', '尚未确认原准备会话已交还工作台。', 409);
    }
    return proof;
  } catch (error) { return providerFailure(error); }
}

export async function publishingRoutes(store: PublishingStore, principal: Principal, method: string | undefined, url: URL, body: () => Promise<unknown>, browserConfigured = false, options: PublishingOptions = {}) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '发文原稿和账号由工作台管理员操作。', 403);
  const match = /^\/api\/publishing\/(platforms|accounts|drafts|plans|receipts|submissions)(?:\/([^/]+)(?:\/(submissions|receipts|submit|verify|preparations|review))?)?$/.exec(url.pathname);
  if (!match) return null;
  const [, area, rawId, action] = match;
  const resource = rawId ? id.parse(rawId) : undefined;
  if (area === 'platforms' && method === 'GET' && !resource) return { status: 200, data: { platforms: listPublishingPlatforms() } };
  if (area === 'drafts' && resource && action === 'preparations') {
    if (method === 'GET') return { status: 200, data: { preparations: await store.listPreparations(principal, resource) } };
    if (method === 'POST') {
      if (!browserConfigured) throw new AppError('cloud_browser_unavailable', '请先配置百智云 API 凭据。', 503);
      requireHandoff(options);
      const data = await store.startPreparation(principal, resource, preparationInput.parse(await body()));
      return { status: data.created ? 202 : 200, data };
    }
  }
  if (method === 'POST' && resource && area === 'drafts' && action === 'submit') {
    if (!browserConfigured) throw new AppError('cloud_browser_unavailable', '请先配置百智云 API 凭据。', 503);
    const input = managedSubmissionInput.parse(await body());
    const data = input.preparationTaskId
      ? await store.startManagedSubmission(principal, resource, input, await preparationProof(store, principal, input.preparationTaskId, options))
      : await store.startManagedSubmission(principal, resource, input);
    return { status: data.created ? 202 : 200, data };
  }
  if (method === 'POST' && resource && area === 'submissions' && action === 'verify') {
    if (!browserConfigured) throw new AppError('cloud_browser_unavailable', '请先配置百智云 API 凭据。', 503);
    const data = await store.startManagedVerification(principal, resource, z.strictObject({ idempotencyKey }).parse(await body()).idempotencyKey);
    return { status: data.created ? 202 : 200, data };
  }
  if (method === 'POST' && resource && area === 'submissions' && action === 'review') {
    const input = z.strictObject({ confirmed: z.literal(true), note: z.string().trim().min(1).max(500) }).parse(await body());
    return { status: 200, data: { submission: await store.acknowledgeJuejinUnknown(principal, resource, input) } };
  }
  if (area === 'submissions' && method === 'GET' && resource && !action) {
    return { status: 200, data: { submission: await store.getSubmission(principal, resource) } };
  }
  if (area === 'accounts' && !action) {
    if (method === 'GET' && !resource) return { status: 200, data: { accounts: await store.listAccounts(principal) } };
    if (method === 'POST' && !resource) {
      const input = z.object({ identityJobId: id }).parse(await body());
      return { status: 201, data: { account: await store.bindAccount(principal, input) } };
    }
    if (method === 'PATCH' && resource) {
      const { expectedRevision, ...patch } = z.object({ expectedRevision: revision, displayName: label.optional(), archived: z.boolean().optional() }).parse(await body());
      return { status: 200, data: { account: await store.updateAccount(principal, resource, expectedRevision, patch) } };
    }
  }
  if (area === 'drafts') {
    if (method === 'GET' && !resource) return { status: 200, data: { drafts: await store.listDrafts(principal) } };
    if (method === 'POST' && !resource) {
      const input = z.object({ accountId: id, content, idempotencyKey }).parse(await body());
      return { status: 201, data: { draft: await store.createDraft(principal, input) } };
    }
    if (method === 'GET' && resource && !action) return { status: 200, data: { draft: await store.getDraft(principal, resource) } };
    if (method === 'PATCH' && resource && !action) {
      const { expectedRevision, ...patch } = z.object({ expectedRevision: revision, content: content.optional(), archived: z.boolean().optional() }).parse(await body());
      return { status: 200, data: { draft: await store.updateDraft(principal, resource, expectedRevision, patch) } };
    }
  }
  if (area === 'plans' && !action) {
    if (method === 'GET' && !resource) return { status: 200, data: { plans: await store.listPlans(principal) } };
    if (method === 'POST' && !resource) {
      const input = z.object({ accountId: id, label, draftIds: z.array(id).max(100), idempotencyKey }).parse(await body());
      return { status: 201, data: { plan: await store.createPlan(principal, input) } };
    }
    if (method === 'PATCH' && resource) {
      const { expectedRevision, ...patch } = z.object({
        expectedRevision: revision, label: label.optional(), draftIds: z.array(id).max(100).optional(),
        status: z.enum(['draft', 'paused', 'archived']).optional(),
      }).parse(await body());
      return { status: 200, data: { plan: await store.updatePlan(principal, resource, expectedRevision, patch) } };
    }
  }
  if (method === 'GET' && (area === 'receipts' && !resource || action === 'receipts')) {
    return { status: 200, data: { receipts: await store.listReceipts(principal, resource) } };
  }
  if (method === 'GET' && (area === 'submissions' && !resource || action === 'submissions')) {
    return { status: 200, data: { submissions: await store.listSubmissions(principal, resource) } };
  }
  return null;
}
