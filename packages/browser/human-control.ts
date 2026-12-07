import { CapyBrowserError } from './capybrowser.ts';
import type { CapyBrowser, RunStatus } from './capybrowser.ts';

const officialOrigin = 'https://capybrowser.app.baizhi.cloud';
const runStatuses = ['starting', 'ready', 'stopping', 'ending_review_required', 'released', 'failed'] as const satisfies readonly RunStatus[];
const humanStatuses = ['none', 'waiting', 'in_progress', 'completed', 'cancelled', 'expired', 'revoked'] as const;
const controlStates = ['none', 'agent', 'human_action_pending', 'human'] as const;
const pictureStates = ['unrecorded', 'not_issued', 'not_opened', 'connecting', 'displayed', 'disconnected', 'expired', 'revoked', 'ended'] as const;
const idleStatuses = ['none', 'completed', 'cancelled', 'expired', 'revoked'] as const;

export type HumanActionStatus = typeof humanStatuses[number];
type IdleStatus = typeof idleStatuses[number];
type ControlState = typeof controlStates[number];
type Address = { sessionId: string };
type ExpectedActive<S extends 'waiting' | 'in_progress'> = Address & { expectedStatus: S; expectedExpiresAt?: number };

export type HumanControlView = Address & {
  sessionStatus: RunStatus;
  sessionExpiresAt: number | null;
  controlState: ControlState | 'unknown';
  status: HumanActionStatus | 'unknown';
  expiresAt: number | null;
  expiryKind?: 'enter_before' | 'operation_deadline';
  viewer?: {
    state: typeof pictureStates[number]; channel: 'view' | 'handoff' | null;
    issuedAt: number | null; connectedAt: number | null; displayedAt: number | null; lastDisplayedAt: number | null;
    disconnectedAt: number | null; leaseExpiresAt: number | null; observedAt: number;
  };
};

/** Immediate response only. Keep the URL out of persistence, telemetry, reads and events. */
export type IssuedHandoff = Address & { status: 'waiting'; controlState: 'human_action_pending'; expiresAt: number; url: string };
type EndedHandoff<S extends 'cancelled' | 'revoked'> = Address & { status: S; controlState: 'agent' };

type Provider = Pick<CapyBrowser, 'getRunDetails' | 'beginHandoff' | 'reissueHandoff' | 'cancelHandoff' | 'revokeHandoff'>;

function oneOf<const T extends readonly string[]>(input: unknown, options: T): input is T[number] {
  return typeof input === 'string' && options.includes(input);
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function epoch(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function parseViewer(value: unknown): HumanControlView['viewer'] {
  const view = obj(value);
  if (!view || view.scope !== 'session_latest_picture_connection' || !oneOf(view.state, pictureStates)) return undefined;
  const observedAt = epoch(view.observed_at);
  if (observedAt === null) return undefined;
  return { state: view.state, channel: oneOf(view.channel, ['view', 'handoff']) ? view.channel : null,
    issuedAt: epoch(view.issued_at), connectedAt: epoch(view.connected_at), displayedAt: epoch(view.displayed_at),
    lastDisplayedAt: epoch(view.last_displayed_at), disconnectedAt: epoch(view.disconnected_at),
    leaseExpiresAt: epoch(view.lease_expires_at), observedAt };
}

function invalidResponse(uncertain: boolean) {
  return new CapyBrowserError('cloud_browser_invalid_response', '百智云返回的人工处理状态无效', { uncertain });
}

const stateChanged = () => new CapyBrowserError('handoff_state_changed', '原云浏览器的人工处理状态已经变化，请刷新核对');

function requireSession(value: unknown, sessionId: string, uncertain = false) {
  const data = obj(value);
  if (!data || data.session_id !== sessionId) throw invalidResponse(uncertain);
  return data;
}

function safeHandoffUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 8_192 || /[\u0000-\u0020\u007f\\]/.test(value) ||
      !value.startsWith(`${officialOrigin}/`)) return null;
  try {
    const url = new URL(value);
    return url.origin === officialOrigin && !url.username && !url.password && !url.port ? value : null;
  } catch { return null; }
}

function notCancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw new CapyBrowserError('cancelled', '人工处理请求已在发送前取消');
}

async function request<T>(operation: () => Promise<T>, uncertain: boolean) {
  try { return await operation(); }
  catch (error) {
    if (error instanceof CapyBrowserError) throw error;
    throw new CapyBrowserError('cloud_browser_provider_unreachable', '百智云人工处理请求未收到有效回执', { uncertain });
  }
}

export function createHumanControl(provider: Provider, { clock = Date.now }: { clock?: () => number } = {}) {
  async function read(sessionId: string, signal?: AbortSignal): Promise<HumanControlView> {
    notCancelled(signal);
    if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(sessionId)) {
      throw new CapyBrowserError('invalid_args', '百智云运行标识无效');
    }
    const data = requireSession(await request(() => provider.getRunDetails(sessionId, signal), false), sessionId);
    if (!oneOf(data.status, runStatuses)) throw invalidResponse(false);
    const status = oneOf(data.human_action_status, humanStatuses) ? data.human_action_status : 'unknown';
    const controlState = oneOf(data.control_state, controlStates) ? data.control_state : 'unknown';
    const expiryKind = status === 'waiting' ? 'enter_before' : status === 'in_progress' ? 'operation_deadline' : undefined;
    const viewer = parseViewer(data.viewer_observation);
    return { sessionId, sessionStatus: data.status, sessionExpiresAt: epoch(data.expires_at), status, controlState,
      expiresAt: expiryKind ? epoch(obj(data.human_action)?.expires_at) : null,
      ...(expiryKind ? { expiryKind } : {}), ...(viewer ? { viewer } : {}) };
  }

  async function preflight(input: Address & { expectedStatus: HumanActionStatus; expectedExpiresAt?: number }, signal?: AbortSignal) {
    const view = await read(input.sessionId, signal);
    const now = clock();
    if (view.sessionStatus !== 'ready' || view.sessionExpiresAt === null || view.sessionExpiresAt <= now) {
      throw new CapyBrowserError('session_not_ready', '原云浏览器尚未就绪或运行已到期');
    }
    const wanted = input.expectedStatus === 'waiting' ? 'human_action_pending' : input.expectedStatus === 'in_progress' ? 'human' : 'agent';
    if (view.status !== input.expectedStatus || !(view.controlState === wanted || wanted === 'agent' && view.controlState === 'none') ||
        wanted !== 'agent' && (view.expiresAt === null || view.expiresAt <= now || view.expiresAt > view.sessionExpiresAt) ||
        input.expectedExpiresAt !== undefined && input.expectedExpiresAt !== view.expiresAt) throw stateChanged();
    notCancelled(signal);
    return view.sessionExpiresAt;
  }

  function issued(response: unknown, sessionId: string, sessionExpiresAt: number): IssuedHandoff {
    const data = requireSession(response, sessionId, true);
    const action = obj(data.human_action);
    const url = safeHandoffUrl(action?.url);
    const expiresAt = epoch(action?.expires_at);
    if (data.control_state !== 'human_action_pending' || !url || expiresAt === null || expiresAt <= clock() ||
        expiresAt > sessionExpiresAt) throw invalidResponse(true);
    return { sessionId, status: 'waiting', controlState: 'human_action_pending', expiresAt, url };
  }

  async function confirmEnd<S extends 'cancelled' | 'revoked'>(response: unknown, sessionId: string, status: S,
    signal?: AbortSignal): Promise<EndedHandoff<S>> {
    const data = requireSession(response, sessionId, true);
    if (data.control_state !== 'agent') throw invalidResponse(true);
    // The mutation acknowledges Agent control. The session read identifies how it was restored.
    const observed = await read(sessionId, signal).catch(error => {
      if (error instanceof CapyBrowserError && error.code === 'cloud_browser_invalid_response') throw invalidResponse(true);
      throw new CapyBrowserError('cloud_browser_provider_unreachable', '百智云已响应人工处理请求，原会话结果待核对', { uncertain: true });
    });
    if (observed.status !== status || observed.controlState !== 'agent' || observed.sessionStatus !== 'ready' ||
        observed.sessionExpiresAt === null || observed.sessionExpiresAt <= clock()) throw invalidResponse(true);
    return { sessionId, status, controlState: 'agent' };
  }

  return {
    read,
    async begin(input: Address & { expectedStatus: IdleStatus }, signal?: AbortSignal) {
      if (!oneOf(input.expectedStatus, idleStatuses)) throw stateChanged();
      const expiresAt = await preflight(input, signal);
      return issued(await request(() => provider.beginHandoff(input.sessionId, signal), true), input.sessionId, expiresAt);
    },
    async reissue(input: ExpectedActive<'waiting'>, signal?: AbortSignal) {
      if (input.expectedStatus !== 'waiting') throw stateChanged();
      const expiresAt = await preflight(input, signal);
      return issued(await request(() => provider.reissueHandoff(input.sessionId, signal), true), input.sessionId, expiresAt);
    },
    async cancel(input: ExpectedActive<'waiting'>, signal?: AbortSignal) {
      if (input.expectedStatus !== 'waiting') throw stateChanged();
      await preflight(input, signal);
      return confirmEnd(await request(() => provider.cancelHandoff(input.sessionId, signal), true), input.sessionId, 'cancelled', signal);
    },
    async revoke(input: ExpectedActive<'in_progress'> & { userRequested: true }, signal?: AbortSignal) {
      if (input.userRequested !== true) throw new CapyBrowserError('invalid_args', '撤销进行中的人工操作需要用户明确指示');
      if (input.expectedStatus !== 'in_progress') throw stateChanged();
      await preflight(input, signal);
      return confirmEnd(await request(() => provider.revokeHandoff(input.sessionId, true, signal), true), input.sessionId, 'revoked', signal);
    },
  };
}
