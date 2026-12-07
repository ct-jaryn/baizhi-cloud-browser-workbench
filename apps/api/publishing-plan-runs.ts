import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { controlPlanRunInput, startPlanRunInput } from '../../packages/domain/publishing/store/plan-runs.ts';
import type { PublishingPlanRuns } from '../../packages/domain/publishing/store/plan-runs.ts';
import { id } from './external.ts';

export async function publishingPlanRunRoutes(store: PublishingPlanRuns, principal: Principal, method: string | undefined,
  url: URL, body: () => Promise<unknown>, availability: { browserConfigured: boolean; handoffConfigured: boolean }) {
  const plan = /^\/api\/publishing\/plans\/([^/]+)\/runs$/.exec(url.pathname);
  const detail = /^\/api\/publishing\/plan-runs\/([^/]+)$/.exec(url.pathname);
  if (!plan && !detail) return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '稿件计划由工作台管理员操作。', 403);
  if (plan) {
    const planId = id.parse(plan[1]);
    if (method === 'GET') return { status: 200, data: { runs: await store.list(principal, planId) } };
    if (method === 'POST') {
      const data = await store.start(principal, planId, startPlanRunInput.parse(await body()), availability);
      return { status: data.created ? 202 : 200, data };
    }
  }
  if (detail) {
    const runId = id.parse(detail[1]);
    if (method === 'GET') return { status: 200, data: { run: await store.get(principal, runId) } };
    if (method === 'PATCH') return { status: 200, data: { run: await store.control(principal, runId, controlPlanRunInput.parse(await body()), availability) } };
  }
  return null;
}
