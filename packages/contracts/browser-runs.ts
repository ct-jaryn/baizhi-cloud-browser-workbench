import type { BrowserStatus, BrowserSummary } from './index.ts';

export function readyBeforeSessionDeadline(session: { sessionStatus: string; sessionExpiresAt: number | null }, now = Date.now()) {
  return session.sessionStatus === 'ready' && session.sessionExpiresAt !== null &&
    Number.isFinite(session.sessionExpiresAt) && session.sessionExpiresAt > now;
}

export type BrowserRunScope = 'current' | 'history' | 'review';

export const browserRunStatuses = {
  current: ['starting', 'ready', 'stopping', 'release_pending'],
  history: ['released', 'failed'],
  review: ['starting', 'release_pending'],
} as const satisfies Record<BrowserRunScope, readonly BrowserStatus[]>;

export type BrowserRunListOptions = {
  scope?: BrowserRunScope;
  cursor?: string;
  query?: string;
  status?: BrowserStatus;
};

export const browserProviderRequestIdPattern = /^(?!sk[-_]|jaryn_(?:agent|key)_|bearer)[a-z0-9][a-z0-9_-]{0,127}$/i;

export type BrowserStartReview = {
  reservedAt: string;
  createChecks: number;
  lastUnconfirmedAt?: string;
  closeStatus?: 'queued' | 'running';
  maxSeconds?: number;
  lastDispatchRecordedAt?: string;
  providerRequest?: { id: string; receivedAt: string; httpStatus?: number };
};

export type BrowserRunListItem = {
  id: string;
  title: string;
  browser: BrowserSummary;
  review?: BrowserStartReview;
};

export type BrowserRunPage = { runs: BrowserRunListItem[]; nextCursor?: string };
