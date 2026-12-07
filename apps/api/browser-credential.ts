import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { CapyBrowser, CapyBrowserError } from '../../packages/browser/index.ts';
import { maskBrowserAccount } from '../../packages/domain/browser-settings/index.ts';
import type { BrowserCredentialStore } from '../../packages/domain/browser-settings/index.ts';
import type { BrowserProviderRuntime } from '../../packages/browser/credential-runtime.ts';
import { providerFailure } from './browser-management.ts';

export type BrowserCredentialDeps = {
  store: BrowserCredentialStore;
  runtime: BrowserProviderRuntime;
  /** 保存后重建依赖 provider 实例的存储。 */
  rebind(): void;
};

const apiKey = z.string().trim().min(16).max(4096);

/**
 * 页面管理部署级云浏览器凭据：
 *   GET    /api/settings/browser-credential   当前来源与核对信息（不含密钥）
 *   PUT    /api/settings/browser-credential   先用 /me 验证，再加密保存
 *   DELETE /api/settings/browser-credential   删除页面保存的凭据，回退到环境变量
 */
export async function browserCredentialRoutes(
  deps: BrowserCredentialDeps, principal: Principal, method: string | undefined, pathname: string, body: () => Promise<unknown>,
) {
  if (pathname !== '/api/settings/browser-credential') return null;
  if (principal.role !== 'admin') throw new AppError('permission_denied', '云浏览器凭据仅由工作台管理员管理。', 403);

  if (method === 'GET') return { status: 200, data: { credential: await deps.store.view() } };

  if (method === 'PUT' || method === 'PATCH') {
    const input = z.object({ apiKey }).parse(await body());
    try {
      const credential = await deps.store.save(principal, input.apiKey, async key => {
        // 先用 /me 核对凭据；核对失败不保存，避免把无效 Key 写进库。
        const me = await new CapyBrowser({ apiKey: key }).identity();
        return maskBrowserAccount(accountLabel(me));
      });
      await deps.runtime.refresh().catch(() => undefined);
      deps.rebind();
      return { status: 200, data: { credential } };
    } catch (error) {
      // 凭据本身无效时给出明确的 400，而不是把供应商 401 当成网关错误。
      if (error instanceof CapyBrowserError && (error.code === 'unauthorized' || error.code === 'forbidden' || error.httpStatus === 401)) {
        throw new AppError('browser_credential_rejected', '百智云拒绝了这个 API Key，请核对后重试。', 400);
      }
      throw providerFailure(error);
    }
  }

  if (method === 'DELETE') {
    const credential = await deps.store.clear(principal);
    await deps.runtime.refresh().catch(() => undefined);
    deps.rebind();
    return { status: 200, data: { credential } };
  }

  return null;
}

/** 从 /me 回执里取一个可读的账号标识；不同字段名都兼容。 */
export function accountLabel(record: unknown): string | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const value = record as Record<string, unknown>;
  const nested = (value.data && typeof value.data === 'object' ? value.data : {}) as Record<string, unknown>;
  for (const candidate of [value.name, value.email, value.username, value.account, nested.name, nested.email, nested.username, nested.account]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  for (const candidate of [value.id, value.user_id, value.uid, nested.id, nested.user_id, nested.uid]) {
    if (typeof candidate === 'string' || typeof candidate === 'number') return String(candidate);
  }
  return undefined;
}
