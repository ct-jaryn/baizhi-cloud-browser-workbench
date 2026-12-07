import { createHash } from 'node:crypto';
import { browserProviderRequestIdPattern } from '../contracts/browser-runs.ts';

const ORIGIN = 'https://capybrowser.app.baizhi.cloud';
const API = '/openapi/v1';
const SESSION_PATH = '/browser/sessions';
const PROFILE_PATH = '/browser/profiles';
const PROXY_PATH = '/browser/proxies';
const MAX_JSON = 3 * 1024 * 1024;
export const MAX_BROWSER_DOWNLOAD_BYTES = 16 * 1024 * 1024;

export type RunStatus = 'starting' | 'ready' | 'stopping' | 'ending_review_required' | 'released' | 'failed';
export type BillingStatus = 'preparing' | 'reserved' | 'settling' | 'settled' | 'waived' | 'review_required';
export type SaveStatus = 'none' | 'pending' | 'saved' | 'failed' | 'cleared';
export type BrowserRun = {
  id: string;
  status: RunStatus;
  expiresAt?: number;
  humanControl?: boolean;
  cleanupManagedBy?: 'platform';
  startupFailed?: boolean;
  saveStatus?: SaveStatus;
  billingStatus?: BillingStatus;
  actualChargeCentipoints?: number;
};

export type RunInput = { idempotencyKey: string; maxSeconds: number; profileId?: string; egressLineId?: string };
export type ProfileInput = { name: string; timezone?: string };
export type ProfileUpdate = Partial<ProfileInput> & { egressLineId?: string };
export type ProxyInput = {
  name: string;
  protocol: 'http' | 'https' | 'socks5';
  host: string;
  port: number;
} & ({ authAction: 'replace'; username: string; password: string } | { authAction?: 'preserve' | 'clear' });
export type ListOptions = { page?: number; pageSize?: number };
export type DownloadDescriptor = { id: string; filename: string; size_bytes: number; sha256: string; state: 'ready' };

const statuses = new Set<RunStatus>(['starting', 'ready', 'stopping', 'ending_review_required', 'released', 'failed']);
const billingStatuses = new Set<BillingStatus>(['preparing', 'reserved', 'settling', 'settled', 'waived', 'review_required']);
const saveStatuses = new Set<SaveStatus>(['none', 'pending', 'saved', 'failed', 'cleared']);
const publicErrors: Readonly<Record<string, string>> = Object.freeze({
  unauthorized: '百智云拒绝鉴权，请检查服务凭据',
  forbidden: '百智云拒绝访问此资源',
  not_found: '百智云资源不存在或不可访问',
  invalid_request: '百智云拒绝了请求参数',
  invalid_timezone: '百智云拒绝了浏览器空间的时区',
  insufficient_balance: '百智云积分不足',
  billing_pending: '百智云尚在核对本次原请求的费用预留',
  idempotency_conflict: '幂等键已关联其他请求参数',
  profile_busy: '浏览器空间正由原运行占用',
  profile_limit_exceeded: '浏览器空间数量已达上限',
  profile_recovery_required: '浏览器空间保存状态待恢复',
  profile_deletion_pending: '浏览器空间删除仍在处理',
  proxy_referenced: '代理已被浏览器空间引用',
  account_concurrency_exceeded: '百智云账号同时运行数已达上限',
  capacity_exceeded: '百智云运行容量已满',
  toolkit_capacity_exceeded: '百智云工具包运行容量已满',
  egress_capacity_exceeded: '指定线路的运行容量已满',
  account_creation_rate_exceeded: '百智云账号创建运行过于频繁',
  global_creation_rate_exceeded: '百智云服务创建运行过于频繁',
  egress_line_unavailable: '指定线路当前不可用',
  egress_preference_changed: '浏览器空间线路偏好已变化',
  egress_version_conflict: '原运行线路版本已变化',
  egress_switch_unsupported: '当前运行不支持实时换线',
  proxy_changed: '原代理配置已变化',
  human_control_active: '此云浏览器正在等待或进行人工操作',
  handoff_state_changed: '人工操作状态已经变化',
  control_busy: '原控制票据尚未完成首次连接',
  control_grant_changed: '原运行的控制票据已变化',
  control_recovery_unavailable: '原控制票据目前不能换发',
  control_recovery_forbidden: '当前凭据不能换发原控制票据',
  connection_verification_unavailable: '暂时无法确认原运行的控制授权',
  session_not_ready: '云浏览器尚未就绪或已经结束',
  runtime_unavailable: '当前浏览器运行暂不可用',
  view_link_result_unknown: '观看授权的签发结果待核对',
  download_not_ready: '文件仍在接收，请查原运行的文件清单',
  download_gone: '原浏览器运行已结束，文件不可再取回',
  download_limit_exceeded: '下载文件超过百智云限制',
});

export class CapyBrowserError extends Error {
  readonly code: string;
  readonly uncertain: boolean;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
  readonly providerRequestId?: string;

  constructor(code: string, message: string, options: {
    uncertain?: boolean; httpStatus?: number; retryAfterSeconds?: number; providerRequestId?: string;
  } = {}) {
    super(message);
    this.name = 'CapyBrowserError';
    this.code = code;
    this.uncertain = options.uncertain ?? false;
    this.httpStatus = options.httpStatus;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.providerRequestId = options.providerRequestId;
  }
}

class InvalidResponse extends Error {}
type JsonObject = Record<string, unknown>;
type Query = Record<string, string | number | undefined>;
type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
type Options = { signal?: AbortSignal; payload?: JsonObject; idempotencyKey?: string; query?: Query; publicEndpoint?: boolean; timeoutMs?: number };

function object(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidResponse();
  return value as JsonObject;
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(value);
}

function reference(base: string, id: string) {
  if (!identifier(id)) throw new CapyBrowserError('invalid_args', '百智云资源标识无效');
  return `${base}/${id}`;
}

function checkedIdempotencyKey(key: string) {
  if (typeof key !== 'string' || !/^[\x21-\x7e]{8,128}$/.test(key)) {
    throw new CapyBrowserError('invalid_args', '请提供长度为 8 至 128 的稳定幂等键');
  }
  return key;
}

function epoch(value: unknown) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

function decodeRun(value: JsonObject, expected?: string): BrowserRun {
  const { session_id: id, status, save_status: saveStatus } = value;
  if (!identifier(id) || (expected && id !== expected) || !statuses.has(status as RunStatus)) throw new InvalidResponse();
  const run: BrowserRun = { id, status: status as RunStatus };
  if (value.startup_state === 'failed') run.startupFailed = true;
  if (value.cleanup_managed_by === 'platform') run.cleanupManagedBy = 'platform';
  if (['human_action_pending', 'human'].includes(String(value.control_state)) ||
      ['waiting', 'in_progress'].includes(String(value.human_action_status))) run.humanControl = true;
  const expiresAt = epoch(value.expires_at);
  if (expiresAt !== undefined) run.expiresAt = expiresAt;
  if (saveStatuses.has(saveStatus as SaveStatus)) run.saveStatus = saveStatus as SaveStatus;
  if (value.billing && typeof value.billing === 'object' && !Array.isArray(value.billing)) {
    const billing = value.billing as JsonObject;
    if (billingStatuses.has(billing.status as BillingStatus)) run.billingStatus = billing.status as BillingStatus;
    if (typeof billing.actual_charge_centipoints === 'number' && Number.isSafeInteger(billing.actual_charge_centipoints) &&
        billing.actual_charge_centipoints >= 0 && (run.billingStatus === 'settled' || run.billingStatus === 'waived')) {
      run.actualChargeCentipoints = billing.actual_charge_centipoints;
    }
  }
  return run;
}

export function officialControlUrl(value: unknown): URL {
  try {
    if (typeof value !== 'string') throw new InvalidResponse();
    const url = new URL(value);
    if (url.protocol !== 'wss:' || !url.hostname.endsWith('.baizhi.cloud') || url.port || url.username || url.password || url.hash) {
      throw new InvalidResponse();
    }
    return url;
  } catch {
    throw new CapyBrowserError('cloud_browser_invalid_control', '百智云控制地址无效');
  }
}

function decodeControl(data: JsonObject) {
  return { cdpUrl: officialControlUrl(data.cdp_url).href, expiresAt: epoch(data.expires_at),
    ...(identifier(data.grant_id) ? { grantId: data.grant_id } : {}) };
}

function paged({ page, pageSize, ...rest }: ListOptions & Query): Query {
  return { page, page_size: pageSize, ...rest };
}

function proxyBody(config: ProxyInput): JsonObject {
  const { name, protocol, host, port, authAction } = config;
  return { name, protocol, host, port, auth_action: authAction,
    ...(config.authAction === 'replace' ? { username: config.username, password: config.password } : {}) };
}

async function readBody(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, received);
      received += value.byteLength;
      if (received > limit) throw new InvalidResponse();
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

async function failure(response: Response, value: JsonObject, mutates: boolean, providerRequestId?: string) {
  const raw = value.code;
  const code = typeof raw === 'string' && Object.hasOwn(publicErrors, raw) ? raw
    : ({ 401: 'unauthorized', 403: 'forbidden', 404: 'not_found' } as Record<number, string>)[response.status]
      || 'cloud_browser_provider_error';
  const retry = Number(value.retry_after_seconds ?? response.headers.get('retry-after'));
  return new CapyBrowserError(code, publicErrors[code] ?? `百智云请求失败（HTTP ${response.status}）`, {
    uncertain: mutates && (response.status >= 500 || response.status === 408 ||
      (response.ok && code === 'cloud_browser_provider_error') || ['billing_pending', 'view_link_result_unknown'].includes(code)),
    httpStatus: response.status,
    retryAfterSeconds: Number.isInteger(retry) && retry > 0 ? retry : undefined,
    providerRequestId,
  });
}

export class CapyBrowser {
  #apiKey: string;
  #fetch: typeof fetch;
  #timeoutMs: number;

  constructor({ apiKey, fetchImpl = fetch, timeoutMs = 8_000 }: { apiKey: string; fetchImpl?: typeof fetch; timeoutMs?: number }) {
    this.#apiKey = apiKey.trim();
    this.#fetch = fetchImpl;
    this.#timeoutMs = Math.max(100, Math.min(timeoutMs, 60_000));
  }

  async #request(method: HttpMethod, path: string, options: Options = {}) {
    if (options.signal?.aborted) throw new CapyBrowserError('cancelled', '请求已在发送前取消');
    const url = new URL(options.publicEndpoint ? path : `${API}${path}`, ORIGIN);
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const headers = new Headers({ accept: 'application/json, application/octet-stream' });
    if (!options.publicEndpoint) {
      if (!/^[\x21-\x7e]+$/.test(this.#apiKey)) throw new CapyBrowserError('unauthorized', '请配置百智云 API Key');
      headers.set('authorization', `Bearer ${this.#apiKey}`);
    }
    if (options.payload !== undefined) headers.set('content-type', 'application/json');
    if (options.idempotencyKey !== undefined) headers.set('idempotency-key', checkedIdempotencyKey(options.idempotencyKey));
    const deadline = AbortSignal.timeout(options.timeoutMs ?? this.#timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    const body = options.payload === undefined ? undefined : JSON.stringify(options.payload);
    return this.#fetch(url, { method, headers, body, redirect: 'error', signal });
  }

  async #json<T = JsonObject>(method: HttpMethod, path: string, options: Options = {},
    decode?: (value: JsonObject, httpStatus: number) => T): Promise<T> {
    let receipt: { providerRequestId: string; httpStatus: number } | undefined;
    try {
      const response = await this.#request(method, path, options);
      let envelope: JsonObject;
      try { envelope = object(JSON.parse((await readBody(response, MAX_JSON)).toString('utf8'))); }
      catch (error) {
        if (response.ok) throw error;
        envelope = {};
      }
      if (method === 'POST' && path === SESSION_PATH && typeof envelope.request_id === 'string' &&
          browserProviderRequestIdPattern.test(envelope.request_id)) {
        const requestId = envelope.request_id.toLowerCase();
        if (!requestId.includes(this.#apiKey.toLowerCase()) &&
            (!options.idempotencyKey || !requestId.includes(options.idempotencyKey.toLowerCase()))) {
          receipt = { providerRequestId: envelope.request_id, httpStatus: response.status };
        }
      }
      if (!response.ok || envelope.code !== 'ok') {
        throw await failure(response, envelope, method !== 'GET', receipt?.providerRequestId);
      }
      const data = envelope.data === undefined ? {} : object(envelope.data);
      return decode ? decode(data, response.status) : data as T;
    } catch (error) {
      if (error instanceof CapyBrowserError) throw error;
      const invalid = error instanceof SyntaxError || error instanceof InvalidResponse;
      throw new CapyBrowserError(invalid ? 'cloud_browser_invalid_response' : 'cloud_browser_provider_unreachable',
        invalid ? '百智云返回了无效响应' : '百智云请求未收到有效回执', { uncertain: method !== 'GET', ...receipt });
    }
  }

  createRun(input: RunInput, signal?: AbortSignal) {
    const { idempotencyKey, maxSeconds, profileId, egressLineId } = input;
    if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > 7_000 || profileId !== undefined && !identifier(profileId)) {
      throw new CapyBrowserError('invalid_args', '新运行时长须为 1 至 7000 秒，且浏览器空间标识须有效');
    }
    return this.#json('POST', SESSION_PATH, { signal, idempotencyKey, payload: {
      max_seconds: maxSeconds, profile_id: profileId, egress_line_id: egressLineId,
    } }, data => decodeRun(data));
  }

  getRun(id: string, signal?: AbortSignal) {
    return this.#json('GET', reference(SESSION_PATH, id), { signal }, data => decodeRun(data, id));
  }

  getRunDetails(id: string, signal?: AbortSignal) {
    return this.#json('GET', reference(SESSION_PATH, id), { signal }, data => {
      decodeRun(data, id);
      return data;
    });
  }

  stopRun(id: string, signal?: AbortSignal) {
    return this.#json<BrowserRun & { stopAccepted?: true }>('DELETE', reference(SESSION_PATH, id), { signal }, (data, httpStatus) => {
      const run = decodeRun(data, id);
      return httpStatus === 202 ? { ...run, stopAccepted: true } : run;
    });
  }

  getControl(id: string, signal?: AbortSignal) {
    return this.#json('POST', `${reference(SESSION_PATH, id)}/control`, { signal, payload: {} }, decodeControl);
  }

  recoverControl(id: string, grantId: string, signal?: AbortSignal) {
    if (!identifier(grantId)) throw new CapyBrowserError('invalid_args', '原控制票据标识无效');
    return this.#json('POST', `${reference(SESSION_PATH, id)}/control/recover`, { signal, payload: { expected_grant_id: grantId } }, decodeControl);
  }

  version(signal?: AbortSignal) { return this.#json('GET', '/version', { signal, publicEndpoint: true }); }
  identity(signal?: AbortSignal) { return this.#json('GET', '/me', { signal }); }
  pricing(signal?: AbortSignal) { return this.#json('GET', '/pricing', { signal }); }
  listEgress(signal?: AbortSignal) { return this.#json('GET', '/browser/egress-lines', { signal }); }

  listRuns(filters: ListOptions & { status?: RunStatus; query?: string } = {}, signal?: AbortSignal) {
    return this.#json('GET', SESSION_PATH, { signal, query: paged(filters) });
  }

  getRunEgress(id: string, signal?: AbortSignal) {
    return this.#json('GET', `${reference(SESSION_PATH, id)}/egress`, { signal });
  }

  switchRunEgress(id: string, input: { idempotencyKey: string; egressLineId: string; expectedVersion: number }, signal?: AbortSignal) {
    return this.#json('POST', `${reference(SESSION_PATH, id)}/egress`, { signal, idempotencyKey: input.idempotencyKey, payload: {
      egress_line_id: input.egressLineId, expected_version: input.expectedVersion,
    } });
  }

  listProfiles(filters: ListOptions & { status?: 'ready' | 'in_use' | 'recovery_required' | 'deleting'; query?: string } = {}, signal?: AbortSignal) {
    return this.#json('GET', PROFILE_PATH, { signal, query: paged(filters) });
  }

  getProfile(id: string, signal?: AbortSignal) { return this.#json('GET', reference(PROFILE_PATH, id), { signal }); }

  createProfile({ name, timezone }: ProfileInput, signal?: AbortSignal) {
    return this.#json('POST', PROFILE_PATH, { signal, payload: { name, timezone } });
  }

  updateProfile(id: string, { name, timezone, egressLineId }: ProfileUpdate, signal?: AbortSignal) {
    return this.#json('PATCH', reference(PROFILE_PATH, id), { signal, payload: { name, timezone, egress_line_id: egressLineId } });
  }

  deleteProfile(id: string, signal?: AbortSignal) { return this.#json('DELETE', reference(PROFILE_PATH, id), { signal }); }

  listProxies(filters: ListOptions & { q?: string; protocol?: ProxyInput['protocol']; status?: string } = {}, signal?: AbortSignal) {
    return this.#json('GET', PROXY_PATH, { signal, query: paged(filters) });
  }

  getProxy(id: string, signal?: AbortSignal) { return this.#json('GET', reference(PROXY_PATH, id), { signal }); }

  createProxy(config: ProxyInput, signal?: AbortSignal) {
    return this.#json('POST', PROXY_PATH, { signal, payload: proxyBody(config) });
  }

  updateProxy(id: string, config: ProxyInput, signal?: AbortSignal) {
    return this.#json('PATCH', reference(PROXY_PATH, id), { signal, payload: proxyBody(config) });
  }

  deleteProxy(id: string, signal?: AbortSignal) { return this.#json('DELETE', reference(PROXY_PATH, id), { signal }); }

  testProxy(id: string, signal?: AbortSignal) { return this.#json('POST', `${reference(PROXY_PATH, id)}/test`, { signal }); }

  testProxyDraft(config: ProxyInput, id?: string, signal?: AbortSignal) {
    const path = id ? `${reference(PROXY_PATH, id)}/test-draft` : `${PROXY_PATH}/test`;
    return this.#json('POST', path, { signal, payload: proxyBody(config) });
  }

  createViewLink(id: string, scope: 'view' | 'view_takeover', idempotencyKey: string, signal?: AbortSignal) {
    return this.#json('POST', `${reference(SESSION_PATH, id)}/view-links`, { signal, idempotencyKey, payload: { scope } });
  }

  revokeViewLink(id: string, grantId: string, signal?: AbortSignal) {
    return this.#json('DELETE', reference(`${reference(SESSION_PATH, id)}/view-links`, grantId), { signal });
  }

  beginHandoff(id: string, signal?: AbortSignal) {
    return this.#json('POST', `${reference(SESSION_PATH, id)}/handoff`, { signal, payload: {} });
  }

  reissueHandoff(id: string, signal?: AbortSignal) {
    return this.#json('POST', `${reference(SESSION_PATH, id)}/handoff/reissue`, { signal, payload: {} });
  }

  cancelHandoff(id: string, signal?: AbortSignal) {
    return this.#json('DELETE', `${reference(SESSION_PATH, id)}/handoff`, { signal });
  }

  revokeHandoff(id: string, userRequested: true, signal?: AbortSignal) {
    if (userRequested !== true) throw new CapyBrowserError('invalid_args', '撤销进行中的人工操作需要显式授权');
    return this.#json('POST', `${reference(SESSION_PATH, id)}/handoff/revoke`, { signal, payload: { user_requested: userRequested } });
  }

  listDownloads(id: string, signal?: AbortSignal) {
    return this.#json('GET', `${reference(SESSION_PATH, id)}/downloads`, { signal });
  }

  async getDownload(id: string, entry: DownloadDescriptor, signal?: AbortSignal) {
    if (entry.state !== 'ready' || !Number.isSafeInteger(entry.size_bytes) || entry.size_bytes < 0 ||
        entry.size_bytes > MAX_BROWSER_DOWNLOAD_BYTES || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
      throw new CapyBrowserError('invalid_args', '下载文件未就绪或校验信息无效');
    }
    const target = `${reference(`${reference(SESSION_PATH, id)}/downloads`, entry.id)}/content`;
    try {
      const response = await this.#request('GET', target, { signal, timeoutMs: 60_000 });
      if (!response.ok) {
        let value: JsonObject = {};
        try { value = object(JSON.parse((await readBody(response, MAX_JSON)).toString('utf8'))); } catch { /* Status still conveys rejection. */ }
        throw await failure(response, value, false);
      }
      const declaredLength = response.headers.get('content-length');
      const declaredSha = response.headers.get('x-content-sha256')?.toLowerCase();
      if (declaredLength === null || !/^\d+$/.test(declaredLength) || Number(declaredLength) !== entry.size_bytes ||
          declaredSha !== entry.sha256.toLowerCase()) {
        await response.body?.cancel().catch(() => {});
        throw new InvalidResponse();
      }
      const bytes = await readBody(response, entry.size_bytes);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (bytes.length !== entry.size_bytes || sha256 !== declaredSha) throw new InvalidResponse();
      return { bytes, sha256, filename: entry.filename };
    } catch (error) {
      if (error instanceof CapyBrowserError) throw error;
      throw new CapyBrowserError('cloud_browser_download_unconfirmed', '下载未完成或字节校验失败');
    }
  }

  listUsage(filters: ListOptions = {}, signal?: AbortSignal) {
    return this.#json('GET', '/browser/usage', { signal, query: paged(filters) });
  }

  usageSummary(since: string, until: string, signal?: AbortSignal) {
    return this.#json('GET', '/browser/usage/summary', { signal, query: { since, until } });
  }
}
