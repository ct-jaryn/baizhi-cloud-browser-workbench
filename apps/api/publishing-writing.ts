import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { controlWritingPlanInput, createWritingPlanInput } from '../../packages/domain/publishing/store/writing-plans.ts';
import type { PublishingWritingPlans } from '../../packages/domain/publishing/store/writing-plans.ts';
import { id } from './external.ts';

type WritingPlans = Pick<PublishingWritingPlans, 'list' | 'create' | 'detail' | 'control'>;

export async function publishingWritingRoutes(store: WritingPlans, principal: Principal, method: string | undefined,
  url: URL, body: () => Promise<unknown>) {
  const match = /^\/api\/publishing\/writing-plans(?:\/([^/]+))?$/.exec(url.pathname);
  if (!match) return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '写作计划由工作台管理员管理。', 403);
  const planId = match[1] ? id.parse(match[1]) : undefined;
  if (!planId && method === 'GET') return { status: 200, data: { plans: await store.list(principal) } };
  if (!planId && method === 'POST') {
    const data = await store.create(principal, createWritingPlanInput.parse(await body()));
    return { status: data.created ? 202 : 200, data };
  }
  if (planId && method === 'GET') return { status: 200, data: await store.detail(principal, planId) };
  if (planId && method === 'PATCH') {
    const plan = await store.control(principal, planId, controlWritingPlanInput.parse(await body()));
    return { status: 200, data: { plan } };
  }
  return null;
}
