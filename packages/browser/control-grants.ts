import { createHash } from 'node:crypto';
import { AppError } from '../contracts/index.ts';
import { CapyBrowserError, officialControlUrl } from './capybrowser.ts';

export interface ControlGrantScope {
  taskId: string;
  sessionId: string;
  workerId: string;
  fence: number;
}

export interface ControlGrantReceipt {
  revision: number;
  sessionId: string;
  credentialBinding: string;
  state: 'idle' | 'issuing' | 'recovering' | 'issued' | 'connecting' | 'connected';
  priorGrantId?: string;
  grantId?: string;
  connectBefore?: number;
  recoveries: number;
}

/** Both operations verify the task owns this Session and the worker still has its live fence. */
export interface ControlGrantStore {
  read(scope: ControlGrantScope): Promise<ControlGrantReceipt | null>;
  compareAndSet(scope: ControlGrantScope, expectedRevision: number | null, receipt: ControlGrantReceipt): Promise<boolean>;
}

type Issued = { cdpUrl: string; expiresAt?: number; grantId?: string };
interface ControlProvider {
  getRunDetails(id: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
  getControl(id: string, signal?: AbortSignal): Promise<Issued>;
  recoverControl(id: string, grantId: string, signal?: AbortSignal): Promise<Issued>;
}
interface Closeable { close(): Promise<void>; closed?: boolean }
type Grant = { id: string; phase: 'awaiting_first_connection' | 'claimed' | 'expired'; connectBefore: number };
type Observation = { sessionExpiresAt: number; grant?: Grant; legacyWait?: number };
type Plan = { kind: 'issue'; prior?: Grant } | { kind: 'recover'; prior: Grant };
type GrantDisposition = 'retry' | 'blocked' | 'uncertain';

export class ControlGrantError extends CapyBrowserError {
  readonly disposition: GrantDisposition;

  constructor(code: string, message: string, disposition: GrantDisposition, retryAfterSeconds?: number) {
    super(code, message, { uncertain: disposition === 'uncertain', retryAfterSeconds });
    this.name = 'ControlGrantError';
    this.disposition = disposition;
  }
}

const maxRecoveries = 2;
const grantId = /^cgr_[a-f0-9]{32}$/;
const credentialId = /^[a-f0-9]{64}$/;
const sessionId = /^[A-Za-z0-9_-]{1,160}$/;
const idleHuman = new Set(['none', 'completed', 'cancelled', 'expired', 'revoked']);
const idleControl = new Set(['none', 'agent']);
const dispatchRejected = new Set(['external_access_revoked', 'task_cancelled', 'task_closing', 'lease_lost', 'worker_lease_lost']);
const phases = new Set(['awaiting_first_connection', 'claimed', 'expired']);

export function controlCredentialBinding(apiKey: string): string {
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new ControlGrantError('unauthorized', '请配置百智云控制凭据。', 'blocked');
  return createHash('sha256').update('jaryn:capybrowser:control-credential:v1\0').update(apiKey.trim()).digest('hex');
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function deadline(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  return Date.parse(value);
}

function delayUntil(instant: number, now: number): number {
  return Math.max(1, Math.min(300, Math.ceil((instant - now) / 1000)));
}

function active(signal?: AbortSignal) {
  if (signal?.aborted) throw new ControlGrantError('cancelled', '控制连接已取消。', 'blocked');
}

const unknownResponse = () => new ControlGrantError('cloud_browser_invalid_response', '无法核对原会话的控制状态。', 'blocked');
const lostLease = () => new ControlGrantError('lease_lost', '任务的浏览器控制租约已变化。', 'blocked');
const busy = (seconds?: number) => new ControlGrantError('control_busy', '原控制票据仍在等待首次连接。请查询同一会话。', 'retry', seconds);
const unconfirmed = () => new ControlGrantError('control_connection_unconfirmed', '原控制票据已开始连接，控制连接回执待核对。', 'uncertain');
const human = () => new ControlGrantError('human_control_active', '原云会话正在等待人工交还。', 'blocked');

function projectRun(value: Record<string, unknown>, id: string, now: number): Observation {
  const expires = deadline(value.expires_at);
  if (value.session_id !== id || typeof value.status !== 'string') throw unknownResponse();
  if (value.status === 'starting') throw new ControlGrantError('session_not_ready', '原云会话尚在启动。', 'retry', 2);
  if (value.status !== 'ready' || value.cleanup_managed_by === 'platform' || Number.isFinite(expires) && expires <= now) {
    throw new ControlGrantError('session_not_ready', '原云会话已结束或正在释放。', 'blocked');
  }
  if (!Number.isFinite(expires)) throw unknownResponse();
  if (['human_action_pending', 'human'].includes(String(value.control_state)) ||
      ['waiting', 'in_progress'].includes(String(value.human_action_status))) throw human();
  if ((value.control_state !== undefined && !idleControl.has(String(value.control_state))) ||
      (value.human_action_status !== undefined && !idleHuman.has(String(value.human_action_status))) ||
      (value.control_state === undefined && value.human_action_status === undefined)) throw unknownResponse();

  const runtime = object(value.runtime_connection);
  if (runtime?.state === 'recovering' || runtime?.state === 'unknown') {
    const reported = Number.isSafeInteger(runtime.retry_after_seconds) ? Number(runtime.retry_after_seconds) : 2;
    throw new ControlGrantError('session_recovering', '原云会话正在核对运行连接。', 'retry', Math.min(delayUntil(expires, now), Math.max(1, reported)));
  }
  if (runtime?.state === 'unavailable') throw new ControlGrantError('runtime_unavailable', '原云会话的连接恢复不可用。', 'blocked');
  if (runtime && runtime.state !== 'connected') throw unknownResponse();

  const rawGrant = object(value.control_grant);
  if (!rawGrant) {
    if (value.control_grant !== null && value.control_grant !== undefined) throw unknownResponse();
    return { sessionExpiresAt: expires,
      ...(value.control_phase === 'awaiting_first_connection' ? {
        legacyWait: Number.isSafeInteger(value.retry_after_seconds) && Number(value.retry_after_seconds) > 0
          ? Math.min(delayUntil(expires, now), Number(value.retry_after_seconds)) : 2,
      } : {}) };
  }
  const { id: current, phase } = rawGrant;
  const connectBefore = deadline(rawGrant.connect_before);
  if (typeof current !== 'string' || !grantId.test(current) || !phases.has(String(phase)) ||
      !Number.isFinite(connectBefore) || connectBefore > expires) throw unknownResponse();
  return { sessionExpiresAt: expires, grant: { id: current, phase: phase as Grant['phase'], connectBefore } };
}

function planFor(observation: Observation, previous: ControlGrantReceipt | null, binding: string, now: number): Plan {
  if (observation.legacyWait) throw busy(observation.legacyWait);
  const grant = observation.grant;
  if (!grant) {
    if (previous?.state === 'connecting' && !previous.grantId) throw unconfirmed();
    return { kind: 'issue' };
  }
  if (grant.phase === 'expired' || grant.phase === 'awaiting_first_connection' && grant.connectBefore <= now) {
    return { kind: 'issue', prior: grant };
  }
  if (grant.phase === 'claimed') {
    if (previous?.state === 'connected' && previous.grantId === grant.id && previous.credentialBinding === binding) {
      return { kind: 'issue', prior: grant };
    }
    throw unconfirmed();
  }
  if (!previous || previous.state === 'idle' || previous.state === 'connected') throw busy(delayUntil(grant.connectBefore, now));
  if (previous.credentialBinding !== binding) {
    throw new ControlGrantError('control_recovery_forbidden', '换发须使用原票据签发凭据。', 'blocked');
  }
  const lostIssue = previous.state === 'issuing' && grant.id !== previous.priorGrantId;
  const lostRecovery = previous.state === 'recovering' && grant.id !== previous.priorGrantId;
  const knownUnused = (previous.state === 'issued' || previous.state === 'connecting') &&
    (previous.grantId === grant.id || !previous.grantId && previous.connectBefore === grant.connectBefore && previous.priorGrantId !== grant.id);
  if (!lostIssue && !lostRecovery && !knownUnused) throw busy(delayUntil(grant.connectBefore, now));
  if (previous.recoveries >= maxRecoveries) {
    throw new ControlGrantError('control_recovery_unavailable', '原控制票据已达到有界换发次数。请核对原会话。', 'blocked');
  }
  return { kind: 'recover', prior: grant };
}

function providerError(error: unknown, mutation: boolean): ControlGrantError {
  const source = error instanceof CapyBrowserError ? error : undefined;
  const code = source?.code;
  if (mutation && (source === undefined || source.uncertain || code === 'cloud_browser_invalid_control')) {
    return new ControlGrantError('control_request_unconfirmed', '原控制票据请求的结果待核对。', 'uncertain', 2);
  }
  switch (code) {
    case 'human_control_active': return human();
    case 'cancelled': return new ControlGrantError(code, '控制请求已取消。', 'blocked');
    case 'unauthorized':
    case 'forbidden':
    case 'control_recovery_forbidden':
    case 'not_found':
      return new ControlGrantError(code, '当前凭据不能管理原云会话的控制票据。', 'blocked');
    case 'control_busy': return busy(source?.retryAfterSeconds);
    case 'control_grant_changed':
    case 'control_recovery_unavailable':
    case 'connection_verification_unavailable':
    case 'session_recovering':
    case 'session_not_ready':
      return new ControlGrantError(code, '控制状态已变化，请重新查询原会话。', 'retry', source?.retryAfterSeconds ?? 2);
    case 'runtime_unavailable':
      return new ControlGrantError(code, '原云会话的控制运行不可用。', 'blocked');
    default: return new ControlGrantError('control_state_unavailable', '暂时无法查询或取得原控制票据。', 'retry', 2);
  }
}

export function createControlGrantConnector(provider: ControlProvider, { store, credentialBinding, clock = Date.now }: {
  store: ControlGrantStore; credentialBinding: string; clock?: () => number;
}) {
  if (!credentialId.test(credentialBinding)) throw new ControlGrantError('invalid_args', '控制凭据绑定无效。', 'blocked');

  /** Open one controller only after the caller has discarded its prior local socket. */
  async function connect<T extends Closeable>(scope: ControlGrantScope, open: (url: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!scope.taskId || !scope.workerId || !sessionId.test(scope.sessionId) || !Number.isSafeInteger(scope.fence) || scope.fence < 1) throw lostLease();
    active(signal);
    let receipt = await store.read(scope);
    if (receipt && receipt.sessionId !== scope.sessionId) throw lostLease();

    async function persist(state: Omit<ControlGrantReceipt, 'sessionId' | 'revision' | 'credentialBinding'>) {
      const previous = receipt?.revision ?? null;
      const next = { ...state, revision: (previous ?? 0) + 1, sessionId: scope.sessionId, credentialBinding };
      if (!await store.compareAndSet(scope, previous, next)) throw lostLease();
      receipt = next;
      return next;
    }

    async function observe() {
      active(signal);
      let state;
      try { state = await provider.getRunDetails(scope.sessionId, signal); }
      catch (error) { throw providerError(error, false); }
      return projectRun(state, scope.sessionId, clock());
    }

    async function issue(plan: Plan, sessionExpiresAt: number) {
      const previous = receipt;
      const recoveries = plan.kind === 'recover' ? (previous?.recoveries ?? 0) + 1 : 0;
      const priorGrantId = plan.prior?.id;
      const pending = { ...(priorGrantId ? { priorGrantId } : {}), recoveries };
      await persist({ ...pending, state: plan.kind === 'recover' ? 'recovering' : 'issuing' });
      let result: Issued;
      try {
        active(signal);
        result = plan.kind === 'recover'
          ? await provider.recoverControl(scope.sessionId, plan.prior.id, signal)
          : await provider.getControl(scope.sessionId, signal);
      } catch (error) {
        const failure = error instanceof ControlGrantError ? error : providerError(error, true);
        if (failure.disposition !== 'uncertain') {
          if (plan.kind === 'recover') {
            await persist({ state: 'issued', grantId: plan.prior.id, connectBefore: plan.prior.connectBefore, recoveries });
          } else if (previous?.state === 'connected' && previous.credentialBinding === credentialBinding) {
            await persist({ state: 'connected', grantId: previous.grantId, connectBefore: previous.connectBefore, recoveries: previous.recoveries });
          } else {
            await persist({ state: 'idle', recoveries });
          }
        }
        throw failure;
      }
      const expiresAt = result.expiresAt;
      if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= clock() || expiresAt > sessionExpiresAt ||
          (plan.kind === 'recover' || result.grantId !== undefined) &&
          (typeof result.grantId !== 'string' || !grantId.test(result.grantId) || result.grantId === priorGrantId)) {
        throw new ControlGrantError('control_request_unconfirmed', '无法核对新控制票据的有效期或引用。', 'uncertain');
      }
      let address: string;
      try { address = officialControlUrl(result.cdpUrl).href; }
      catch { throw new ControlGrantError('control_request_unconfirmed', '原会话返回的控制地址无效。', 'uncertain'); }
      const recorded = { ...pending, ...(result.grantId ? { grantId: result.grantId } : {}), connectBefore: expiresAt };
      await persist({ ...recorded, state: 'issued' });
      const current = await observe();
      const observed = current.grant;
      if (observed && (observed.phase !== 'awaiting_first_connection' || observed.id === priorGrantId || observed.connectBefore !== expiresAt ||
          result.grantId && result.grantId !== observed.id)) {
        throw new ControlGrantError('control_grant_changed', '无法确认当前未使用票据属于本次签发。', 'uncertain');
      }
      if (!observed && result.grantId) throw new ControlGrantError('control_grant_changed', '无法核对本次签发的票据。', 'uncertain');
      return { recorded: observed ? { ...recorded, grantId: observed.id } : recorded, address };
    }

    let current = await observe();
    for (let attempt = 0; attempt < 2; attempt++) {
      const plan = planFor(current, receipt, credentialBinding, clock());
      // A failed handshake only permits one guarded replacement in this call.
      // A new ordinary issue never occurs in the failed handshake branch.
      if (attempt && plan.kind !== 'recover') {
        throw new ControlGrantError('control_grant_expired', '原控制票据已失效，请查询同一会话后重新连接。', 'retry', 1);
      }
      const { address, recorded } = await issue(plan, current.sessionExpiresAt);
      await persist({ ...recorded, state: 'connecting' });
      if (signal?.aborted || recorded.connectBefore <= clock()) {
        await persist({ ...recorded, state: 'issued' });
        active(signal);
        throw new ControlGrantError('control_grant_expired', '控制票据已过首次连接期限。请查询原会话。', 'retry', 1);
      }
      let browser: T | undefined;
      try { browser = await open(address); }
      catch (error) {
        if (error instanceof AppError && dispatchRejected.has(error.code)) throw error;
        // Transport errors can contain the signed address.
      }
      if (browser && !browser.closed) {
        try {
          active(signal);
          await persist({ ...recorded, state: 'connected' });
          active(signal);
          return browser;
        } catch (error) {
          await browser.close().catch(() => {});
          throw error;
        }
      }
      await browser?.close().catch(() => {});
      active(signal);
      current = await observe();
      if (current.grant?.phase === 'claimed') throw unconfirmed();
      if (attempt || !current.grant && !current.legacyWait) break;
    }
    throw new ControlGrantError('cloud_browser_connection_failed', '原云会话控制连接建立失败，请核对原票据。', 'retry', 2);
  }
  return { connect };
}
