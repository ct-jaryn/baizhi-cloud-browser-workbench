import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { updateWritingPresetInput } from '../../packages/domain/publishing/store/writing-presets.ts';
import type { PublishingWritingPresets } from '../../packages/domain/publishing/store/writing-presets.ts';

export async function publishingPresetRoutes(store: Pick<PublishingWritingPresets, 'get' | 'update'>, principal: Principal,
  method: string | undefined, url: URL, body: () => Promise<unknown>) {
  if (url.pathname !== '/api/publishing/writing-presets') return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '写作预设由工作台管理员管理。', 403);
  if (method === 'GET') return { status: 200, data: await store.get(principal) };
  if (method === 'PATCH') return { status: 200, data: await store.update(principal, updateWritingPresetInput.parse(await body())) };
  return null;
}
