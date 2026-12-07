import type { MiaoxiangBatchItem } from './miaoxiang.ts';
import type { ScheduleLoop } from './schedule-loop.ts';
import type { DayuCover } from './publishing-settings.ts';
import type { ExternalTaskReport } from './external-results.ts';
import type { ExternalWriteReview } from './external-write-review.ts';

export const BROWSER_TARGET = 'capybrowser';
export const BROWSER_START_JOB = 'browser_start';
export const BROWSER_CAPACITY = 100;
export const DEFAULT_WORKER_CONNECTIONS = 12;

export type JsonObject = Record<string, unknown>;

export interface Principal {
  orgId: string;
  actorId: string;
  role: 'admin' | 'external';
}

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'unknown';
export type TerminalStatus = Extract<TaskStatus, 'done' | 'failed' | 'cancelled' | 'unknown'>;
export type BrowserStatus = 'starting' | 'ready' | 'stopping' | 'release_pending' | 'released' | 'failed';

export const browserWaitReasons = ['browser_capacity', 'provider_throttled', 'session_starting', 'control_pending', 'site_busy', 'release_confirmation'] as const;
export type BrowserWait =
  | { reason: typeof browserWaitReasons[number]; retryAt: string; awaitingCreateReceipt?: undefined }
  | { reason: 'release_confirmation'; awaitingCreateReceipt: true; retryAt?: undefined };

export type KnowledgeWebPreview = {
  id: string;
  taskId: string;
  status: 'queued' | 'running' | 'ready' | 'failed' | 'cancelled' | 'unknown' | 'expired';
  sourceOrigin: string;
  sourceUrl?: string;
  title?: string;
  text?: string;
  truncated?: boolean;
  errorCode?: string;
  createdAt: string;
  expiresAt: string;
  browser?: { status: BrowserStatus };
};

export type KnowledgeAnalysis = {
  id: string;
  status: Exclude<TaskStatus, 'done'> | 'ready' | 'expired';
  text?: string;
  errorCode?: string;
  createdAt: string;
  expiresAt: string;
};

export type MemoryTidyChange = {
  id: string;
  kind: 'add' | 'update' | 'merge' | 'remove';
  before?: { title: string; content: string };
  after?: { title: string; content: string };
  mergeInto?: string;
  derivedFrom?: string[];
};

export type MemoryTidyPlan = {
  id: string;
  status: Exclude<TaskStatus, 'done'> | 'preview' | 'expired' | 'applied' | 'undone';
  createdAt: string;
  expiresAt: string;
  appliedAt?: string;
  undoneAt?: string;
  scopeSize: number;
  itemIds?: string[];
  changeCount: number;
  changes?: MemoryTidyChange[];
  references?: Array<{ id: string; title: string; content: string }>;
  errorCode?: string;
};

export interface TaskInput {
  title: string;
  goal: string;
  mode: 'agent' | 'external';
  idempotencyKey: string;
  profileId?: string;
  egressLineId?: string;
  projectIds?: string[];
  memoryGroupIds?: string[];
  modelId?: string;
  modelRevision?: number;
  taskModeId?: string;
  scheduleLoop?: ScheduleLoop;
  miaoxiangBatch?: readonly MiaoxiangBatchItem[];
}

export interface BrowserSummary {
  status: BrowserStatus;
  expiresAt?: string;
  saveStatus?: string;
  billingStatus?: string;
  actualChargeCentipoints?: number;
}

export type ExecutionPhase = 'active' | 'pausing' | 'paused' | 'resuming' | 'verification_required';
export type ExecutionControl = {
  phase: ExecutionPhase;
  revision: number;
  reason?: 'user' | 'unconfirmed_tool';
  updatedAt: string;
};

export type ToolVerificationOutcome = 'applied' | 'not_applied' | 'unresolved';
export type ToolVerificationAction = 'continue_read_only' | 'close';
export type TaskVerification = {
  callId: string;
  tool: string;
  createdAt: string;
  revision: number;
  canContinue: boolean;
  canClose: boolean;
  decision?: {
    action: ToolVerificationAction;
    outcome: ToolVerificationOutcome;
    note?: string;
    actorId: string;
    decidedAt: string;
  };
};

export interface Task {
  id: string;
  continuationOf?: string;
  attempt?: number;
  externalRootId?: string;
  title: string;
  goal: string;
  mode: TaskInput['mode'];
  miaoxiangBatchSize?: number;
  purpose?: 'publication' | 'publication_receipt' | 'publication_prepare' | 'publication_writing' | 'knowledge_preview' | 'knowledge_analysis' | 'memory_tidy' | 'manual_session';
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  summary?: string;
  externalReport?: ExternalTaskReport;
  externalWriteReview?: ExternalWriteReview;
  browser?: BrowserSummary;
  browserWait?: BrowserWait;
  execution?: ExecutionControl;
  publicationAssets?: { platformId: 'dayu' | 'bilibili' | 'baijiahao' | 'medium'; contentRevision: number; coverRef?: string;
    dayuCover?: DayuCover; baijiahaoAdditionalCoverRefs?: readonly [string, string]; imageRefs: readonly string[] };
}

export type ExternalAttemptHistory = {
  rootId: string;
  currentTaskId: string;
  attempts: Array<{
    taskId: string;
    attempt: number;
    status: TaskStatus;
    createdAt: string;
    updatedAt: string;
    browser?: BrowserSummary;
  }>;
};

export interface TaskEvent {
  id: string;
  type: string;
  createdAt: string;
  data: JsonObject;
}

export interface JobSpec {
  kind: 'agent' | 'tool' | 'close' | 'publication' | 'publication_verify' | 'publication_prepare' | 'publication_writing' | 'knowledge_preview' | 'knowledge_analysis' | 'memory_tidy';
  requestId: string;
  payload: JsonObject;
}

export interface Job extends JobSpec {
  id: string;
  attempt?: number;
  taskId: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  browserWait?: BrowserWait;
  result?: unknown;
}

export interface ClaimedJob extends Job {
  modelRetryPending?: true;
  externalPageOpenPhase?: 'before_dispatch' | 'dispatched';
  task: Task;
  orgId: string;
  actorId: string;
  workerId: string;
  fence: number;
  recovered: boolean;
}

export interface BrowserRecord extends BrowserSummary {
  taskId: string;
  sessionId?: string;
  createKey: string;
  createDispatched?: boolean;
  createChecks?: number;
  reacquireCapacity?: boolean;
  createRetryAt?: string;
  createRequest?: { egressLineId?: string };
  maxSeconds: number;
  profileId?: string;
  egressLineId?: string;
  stopRequested?: boolean;
  cleanupManagedBy?: string;
  createdAt: string;
}

export class AppError extends Error {
  code: string;
  status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
  }
}

export function isTerminal(status: TaskStatus): status is TerminalStatus {
  return status === 'done' || status === 'failed' || status === 'cancelled' || status === 'unknown';
}

export type BrowserToolEffect = {
  dispatched: boolean;
  verified?: boolean;
  verifiedScope?: 'page_effect';
  uncertain?: boolean;
  targetVerified?: boolean;
  pointerMoved?: boolean;
  pageChanged?: boolean;
  domChanged?: boolean;
  focusChanged?: boolean;
  promptAppeared?: boolean;
  postconditionSatisfied?: boolean;
};

export interface ToolResult {
  ok: boolean;
  text: string;
  code?: string;
  data?: unknown;
  effect?: BrowserToolEffect;
  evidence?: Record<string, unknown>;
  image?: { mimeType: 'image/jpeg' | 'image/png'; data: string };
}

export { browserTools, browserToolNames, observationalBrowserTools } from './tools.ts';
