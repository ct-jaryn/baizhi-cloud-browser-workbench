import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { BROWSER_DEPLOYMENT_LIMIT } from '../../packages/contracts/browser-capacity.ts';
import type { WorkspaceBrowserCapacity, WorkspaceBrowserCapacityView } from '../../packages/contracts/browser-capacity.ts';
import type { Repository } from '../../packages/storage/index.ts';

type CapacityStore = Pick<Repository, 'workspaceBrowserCapacity' | 'setWorkspaceBrowserLimit'>;
const input = z.strictObject({
  limit: z.number().int().min(1).max(BROWSER_DEPLOYMENT_LIMIT),
  expectedRevision: z.number().int().min(0).max(2_147_483_647),
});

export function browserCapacityView(capacity: WorkspaceBrowserCapacity, providerLimit: number | null): WorkspaceBrowserCapacityView {
  return { ...capacity, providerLimit, canEdit: true };
}

export async function browserCapacitySettings(repo: CapacityStore, principal: Principal, method: 'GET' | 'PATCH',
  providerLimit: number | null, body: () => Promise<unknown>) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '云浏览器并发上限由工作区管理员管理。', 403);
  if (method === 'PATCH') {
    const { expectedRevision, limit } = input.parse(await body());
    const capacity = await repo.setWorkspaceBrowserLimit(principal, expectedRevision, limit);
    return { capacity: browserCapacityView(capacity, providerLimit) };
  }
  return { capacity: browserCapacityView(await repo.workspaceBrowserCapacity(principal.orgId), providerLimit) };
}
