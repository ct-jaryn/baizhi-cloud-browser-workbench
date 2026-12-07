import type { WorkspaceBrowserCapacityView } from '../../../packages/contracts/browser-capacity.js';
import type { AppEdition, AppFeature } from '../../../packages/contracts/edition.js';

export type ServiceStatus = {
  browserConfigured: boolean;
  modelConfigured: boolean;
  deploymentModelConfigured?: boolean;
  modelSettingsConfigured?: boolean;
  capacity: { limit: number; used: number };
  workspaceCapacity?: WorkspaceBrowserCapacityView;
  /** 部署形态与已开启的能力；旧服务端不返回时按内部自用处理。 */
  edition?: AppEdition;
  features?: Partial<Record<AppFeature, boolean>>;
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * 内嵌在 baizhi-ops 时使用的短期 Bearer。
 * 只放内存：刷新页面后由壳层重新下发交接令牌，不写 Cookie / localStorage。
 */
let accessToken: string | null = null;

export function setAccessToken(token: string | null) {
  accessToken = token;
}

export type OpsSession = {
  token: string;
  expiresIn: number;
  user: { id: string; username: string; name: string; title: string; scopes: string[]; products: string[] };
};

/** 用统一工作台的 5 分钟交接令牌换本产品会话。 */
export async function exchangeOpsToken(opsToken: string): Promise<OpsSession> {
  const response = await fetch('/api/auth/exchange', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { authorization: `Bearer ${opsToken}`, accept: 'application/json' },
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.token) {
    throw new ApiError(
      data?.error?.message ?? '统一工作台登录失败，请从工作台重新进入。',
      response.status,
      data?.error?.code ?? '',
    );
  }
  setAccessToken(data.token);
  return data as OpsSession;
}

export async function request<T>(path: string, options?: { body?: object; signal?: AbortSignal; method?: string }) {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options?.body) headers['content-type'] = 'application/json';
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  const response = await fetch(path, {
    method: options?.method ?? (options?.body ? 'POST' : 'GET'),
    credentials: 'same-origin',
    cache: 'no-store',
    signal: options?.signal,
    headers,
    ...(options?.body ? { body: JSON.stringify(options.body) } : {}),
  });
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(data?.error?.message ?? `请求未完成（${response.status}）`, response.status, data?.error?.code ?? '');
  }
  if (data === null) throw new ApiError('服务返回了无法读取的内容，请刷新后重试。', response.status, '');
  return data as T;
}

export function errorText(error: unknown) {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return '连接服务器失败，请检查网络后重试。';
}

export const taskPath = (id: string) => `/api/tasks/${encodeURIComponent(id)}`;
