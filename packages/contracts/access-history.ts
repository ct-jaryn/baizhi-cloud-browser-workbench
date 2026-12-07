import type { Task, TaskStatus } from './index.ts';

export const accessScopes = ['browser', 'browser_observer'] as const;
export type AccessScope = typeof accessScopes[number];
export type BrowserObserverIdentity = { orgId: string; actorId: string };

export type AccessStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'revoked';
export type AccessRequest = {
  requestId: string;
  keyId: string;
  name: string;
  status: AccessStatus;
  wasApproved: boolean;
  createdAt: string;
  expiresAt: string;
  scope?: AccessScope;
  decidedAt?: string;
  lastSeenAt?: string;
  revokedAt?: string;
};

export const CONNECTION_TASK_STATUSES = ['all', 'queued', 'running', 'done', 'failed', 'cancelled', 'unknown'] as const satisfies readonly (TaskStatus | 'all')[];
export const CONNECTION_TASK_PAGE_SIZE = 25;
export const CONNECTION_TASK_MAX_LIMIT = 100;

export type ConnectionTaskListStatus = typeof CONNECTION_TASK_STATUSES[number];
export type ConnectionTaskListOptions = { status?: ConnectionTaskListStatus; limit?: number; before?: string };
export type ConnectionTask = Pick<Task, 'id' | 'title' | 'mode' | 'status' | 'createdAt' | 'browser' | 'attempt' | 'externalRootId'>;
export type ConnectionTaskPage = { tasks: ConnectionTask[]; nextCursor?: string };
export type ConnectionTaskHistory = ConnectionTaskPage & { connection: AccessRequest };
