import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { AppError, BROWSER_START_JOB, isTerminal, observationalBrowserTools } from '../../packages/contracts/index.ts';
import type { BrowserRecord, BrowserWait, ClaimedJob, JsonObject, ToolResult } from '../../packages/contracts/index.ts';
import { externalTaskItems } from '../../packages/contracts/external-results.ts';
import type { ExternalTaskReport } from '../../packages/contracts/external-results.ts';
import { webSearchName } from '../../packages/contracts/internal-browser-search.ts';
import type { WebSearchArgs } from '../../packages/contracts/internal-browser-search.ts';
import { MIAOXIANG_BATCH_OPEN_REQUEST_ID, MIAOXIANG_GENERATE_TOOL, MIAOXIANG_SITE, MIAOXIANG_STATUS_TOOL,
  MIAOXIANG_STUDIO_URL, miaoxiangGenerationId, needsMiaoxiangBrowserSite } from '../../packages/contracts/miaoxiang.ts';
import { observationalExternalBrowserTools } from '../../packages/contracts/tools.ts';
import { CapyBrowserError, connectBrowser } from '../../packages/browser/index.ts';
import type { quoteBrowserRun } from '../../packages/browser/budget-quote.ts';
import { ControlGrantError, createControlGrantConnector } from '../../packages/browser/control-grants.ts';
import { createHumanControl } from '../../packages/browser/human-control.ts';
import type { BrowserConnection, BrowserRun, CapyBrowser, UploadPayload } from '../../packages/browser/index.ts';
import type { Repository } from '../../packages/storage/index.ts';
import { recoverBrowserSearchTarget, searchUsingBrowser, unconfirmedSearchCleanup } from '../../packages/browser/search-execution.ts';
import type { SearchGrant } from '../../packages/browser/search-execution.ts';
import { validateCollectionUrl } from '../../packages/domain/collection/index.ts';
import { knowledgePreviewProxyId } from '../../packages/domain/knowledge/web-preview-policy.ts';

const batchTabUnavailable = () => new AppError('miaoxiang_batch_tab_unbound', '原妙响页签已不可用。', 409);
const batchOpenResult = z.object({ tabId: z.number().int().positive() });
const batchTabs = z.array(batchOpenResult.extend({ url: z.string() }));

async function resolveBatchTab(browser: BrowserConnection, { tabId, targetId }: { tabId: number; targetId: string }, signal: AbortSignal) {
  const readTarget = browser.nativeTargetId?.bind(browser);
  if (!readTarget) throw batchTabUnavailable();
  if (await readTarget(tabId).catch(() => null) === targetId) return tabId;
  // A new control connection may number existing pages differently.
  const listed = await browser.execute('tabs_list', {}, signal);
  const tabs = batchTabs.safeParse(listed.data);
  if (listed.ok && tabs.success) {
    for (const tab of tabs.data) {
      if (tab.tabId === tabId || tab.url !== MIAOXIANG_STUDIO_URL) continue;
      signal.throwIfAborted();
      if (await readTarget(tab.tabId).catch(() => null) === targetId) return tab.tabId;
    }
  }
  throw batchTabUnavailable();
}
const terminalBrowser = new Set(['released', 'failed']);
const createRefusals = new Set(['unauthorized', 'forbidden', 'not_found', 'invalid_args', 'invalid_request', 'insufficient_balance',
  'profile_busy', 'profile_recovery_required', 'profile_deletion_pending', 'egress_line_unavailable', 'egress_preference_changed', 'proxy_changed',
  'account_concurrency_exceeded', 'capacity_exceeded', 'toolkit_capacity_exceeded', 'egress_capacity_exceeded',
  'account_creation_rate_exceeded', 'global_creation_rate_exceeded']);
const initiallyUsable = new Set(['tabs_list', 'tabs_create']);
function implicitStartTool(name: unknown) {
  return typeof name === 'string' && initiallyUsable.has(name);
}
const unknownOperations = new Set(['device_command_unconfirmed', 'navigation_timeout', 'navigation_network_error', 'click_uncertain', 'fill_uncertain', 'key_uncertain', 'miaoxiang_generation_unknown']);
const verificationReadRetryMs = 3_000;
const closePayload = z.object({ status: z.enum(['done', 'failed', 'cancelled', 'unknown']),
  summary: z.string().optional(), items: externalTaskItems.optional() });
export const browserReleaseRetrySeconds = 5;
export const unconfirmedStop = '已请求结束任务，原网页操作的结果仍待核对。';
export const browserBudgetDenied = (code?: string) => code === 'workspace_browser_budget_exhausted' || code === 'workspace_browser_budget_unpriced';

export class RetryJob extends Error {
  readonly seconds: number;
  readonly browserWaitReason?: BrowserWait['reason'];
  readonly rejectedBrowserCreateKey?: string;

  constructor(seconds: number, browserWaitReason?: BrowserWait['reason'], rejectedBrowserCreateKey?: string) {
    super('retry_job');
    this.seconds = seconds;
    this.browserWaitReason = browserWaitReason;
    this.rejectedBrowserCreateKey = rejectedBrowserCreateKey;
  }
}

export class InterruptedDelivery extends Error {}
export class ReconnectBrowser extends Error {}

type Delivery = { before(): Promise<void>; finish(result: ToolResult): Promise<void> };
type SearchAccess = {
  settings(): Promise<{ enabled: boolean } & SearchGrant>;
  assertActive(): Promise<void>;
};
const handoffActive = () => new AppError('cloud_browser_handoff', '当前浏览器正在等待人工交还。', 409);
const originalUnavailable = () => new AppError('cloud_browser_not_ready', '原云浏览器会话已不可用，请核对原任务。', 409);
const verificationUnavailable = () => new AppError('task_verification_session_unavailable', '原核验会话的有效期或控制权无法确认，已停止只读检查。', 409);
const previewProxyUnavailable = () => new AppError('knowledge_preview_proxy_unavailable', '无法确认网页预览专用 HTTPS 代理。', 503);
const previewEgressUnconfirmed = () => new AppError('knowledge_preview_egress_unconfirmed', '原云浏览器的网页预览出口未确认。', 409);
const previewSelection = z.object({ line_id: z.string(), version: z.number().int().positive(), config_version: z.string().optional() });
const previewEgress = z.object({
  session_id: z.string(), session_status: z.literal('ready'), status: z.literal('confirmed'),
  creation: previewSelection, last_confirmed: previewSelection, operation: z.null().optional(),
});
const previewProxy = z.object({ id: z.string(), protocol: z.literal('https'), updated_at: z.iso.datetime({ offset: true }) });

function usableOriginal(record?: BrowserRecord | null): record is BrowserRecord & { sessionId: string } {
  return Boolean(record?.sessionId && record.status === 'ready' && !record.stopRequested && !record.cleanupManagedBy &&
    (!record.expiresAt || Date.parse(record.expiresAt) > Date.now()));
}

function retryableVerificationRead(error: unknown): error is CapyBrowserError {
  return error instanceof CapyBrowserError && (error.code === 'cloud_browser_provider_unreachable' ||
    error.code === 'cloud_browser_provider_error' && [502, 503, 504].includes(error.httpStatus ?? 0));
}

function providerPatch(run: BrowserRun, knownCleanup?: BrowserRecord['cleanupManagedBy']): Partial<BrowserRecord> {
  const cleanupManagedBy = run.cleanupManagedBy ?? knownCleanup;
  const status = run.status === 'ending_review_required' ||
    (cleanupManagedBy === 'platform' && run.status !== 'released') ||
    (run.status === 'failed' && !run.startupFailed) ? 'release_pending' : run.status;
  return {
    status, sessionId: run.id,
    expiresAt: run.expiresAt === undefined ? undefined : new Date(run.expiresAt).toISOString(),
    saveStatus: run.saveStatus, billingStatus: run.billingStatus, actualChargeCentipoints: run.actualChargeCentipoints,
    cleanupManagedBy,
    stopRequested: ['stopping', 'ending_review_required', 'released'].includes(run.status),
  };
}

function validateStartPage(value: unknown) {
  let url: URL | undefined;
  if (typeof value === 'string') {
    try { url = new URL(value); } catch { /* Checked below. */ }
  }
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new AppError('invalid_args', '请提供完整的 HTTP 或 HTTPS 网页地址。');
  }
}

type BrowserRepository = Pick<Repository, 'appendEvent' | 'cancellationRequested' | 'completeJob' | 'controlGrantStore' |
  'deferJob' | 'getBrowser' | 'markExternalPageOpenDispatched' | 'miaoxiangBatchTab' | 'rememberBrowserCreateReceipt' | 'reserveBrowser' | 'updateBrowser' |
  'pendingBrowserSearch' | 'beginBrowserSearch' | 'finishBrowserSearch'>;

export function createBrowsers(repo: BrowserRepository, providerSource: CapyBrowser | undefined | (() => CapyBrowser | undefined), {
  providerLimit, maxSeconds, activeActor, loadUpload, connect = connectBrowser, credentialBinding, quoteRun, beforeCreate,
}: {
  providerLimit: number; maxSeconds: number; activeActor(job: ClaimedJob): Promise<boolean>;
  loadUpload?(job: ClaimedJob, id: string): Promise<UploadPayload>;
  connect?: typeof connectBrowser;
  credentialBinding?: string | (() => string | undefined);
  quoteRun?: typeof quoteBrowserRun;
  beforeCreate?(job: ClaimedJob): Promise<void>;
}) {
  // 凭据可以在运行中由页面修改，所以这里每用一次都取当前实例。
  const provider = () => typeof providerSource === 'function' ? providerSource() : providerSource;
  const connections = new Map<string, { sessionId: string; browser: BrowserConnection }>();
  async function disconnect(taskId: string) {
    const connection = connections.get(taskId);
    connections.delete(taskId);
    await connection?.browser.close().catch(() => {});
  }

  function requireProvider() {
    const current = provider();
    if (!current) throw new AppError('cloud_browser_unavailable', '请配置百智云 API 凭据。', 503);
    return current;
  }

  async function reserve(job: ClaimedJob, seconds = maxSeconds, scope?: { site: typeof MIAOXIANG_SITE; wait: boolean }) {
    const pending = scope ? repo.reserveBrowser(job, providerLimit, seconds, scope.site, scope.wait)
      : repo.reserveBrowser(job, providerLimit, seconds);
    const browser = await pending.catch(error => {
      if (scope?.wait !== false && error instanceof AppError && error.code === 'browser_site_busy') throw new RetryJob(3, 'site_busy');
      if (error instanceof AppError && error.code === 'cloud_browser_start_backoff' &&
          'retryAfterSeconds' in error && typeof error.retryAfterSeconds === 'number') {
        throw new RetryJob(error.retryAfterSeconds, 'provider_throttled');
      }
      throw error;
    });
    if (!browser || browser.reacquireCapacity) throw new RetryJob(3, 'browser_capacity');
    return browser;
  }

  async function canDispatch(job: ClaimedJob, signal: AbortSignal) {
    signal.throwIfAborted();
    if (await repo.cancellationRequested(job)) throw new AppError('task_cancelled', '任务已请求停止。', 409);
    if (job.kind !== 'close' && !await activeActor(job)) throw new AppError('external_access_revoked', '原接入已撤销或过期。', 403);
    signal.throwIfAborted();
  }

  async function ensureConnection(job: ClaimedJob, record: BrowserRecord, signal: AbortSignal, allowedHosts?: readonly string[],
    verificationSessionId?: string, assertWriteWindow?: () => void) {
    if (terminalBrowser.has(record.status) || record.stopRequested || record.cleanupManagedBy === 'platform') {
      throw new AppError('cloud_browser_ended', '本任务的云浏览器已结束或正在释放。', 409);
    }
    if (verificationSessionId !== undefined && (!usableOriginal(record) || record.sessionId !== verificationSessionId)) throw verificationUnavailable();
    const previous = connections.get(job.taskId);
    if (previous && previous.sessionId === record.sessionId && !previous.browser.closed) {
      if (verificationSessionId !== undefined) await checkVerificationAuthority(job, verificationSessionId, signal, true);
      return previous.browser;
    }
    await disconnect(job.taskId);
    const cloud = requireProvider();
    await canDispatch(job, signal);
    let run: BrowserRun;
    if (record.sessionId) {
      run = verificationSessionId === undefined ? await cloud.getRun(record.sessionId, signal)
        : await checkVerificationAuthority(job, verificationSessionId, signal, false);
    } else {
      const createChecks = record.createDispatched ? Math.max(1, record.createChecks ?? 0) : 0;
      if (createChecks >= 2) {
        throw new AppError('cloud_browser_create_unknown', '启动已尝试核对原请求。等待供应商确认原运行。', 409);
      }
      const frozen = record.createRequest;
      const quoteRecord = frozen ? { ...record, egressLineId: frozen.egressLineId } : record;
      const quote = record.createDispatched ? undefined : await quoteRun?.(cloud, quoteRecord, signal);
      const createEgress = frozen ? frozen.egressLineId : quote?.egressLineId ?? record.egressLineId;
      await canDispatch(job, signal);
      assertWriteWindow?.();
      await repo.updateBrowser(job, { createDispatched: true, createChecks: createChecks + 1 }, quote);
      try {
        await canDispatch(job, signal);
        await beforeCreate?.(job);
        signal.throwIfAborted();
        assertWriteWindow?.();
      }
      catch (error) {
        if (!record.createDispatched) await repo.updateBrowser(job, { createDispatched: false });
        throw error;
      }
      try {
        // Once dispatched, finish reading the bounded provider receipt so a
        // concurrent stop can release the exact session that was created.
        run = await cloud.createRun({
          idempotencyKey: record.createKey, maxSeconds: record.maxSeconds,
          profileId: record.profileId, egressLineId: createEgress,
        });
      } catch (error) {
        if (error instanceof CapyBrowserError && !error.uncertain && !record.createDispatched &&
            (createRefusals.has(error.code) || error.code === 'cancelled' && error.httpStatus === undefined)) {
          if (error.httpStatus === 429) {
            throw new RetryJob(Math.max(1, Math.min(error.retryAfterSeconds ?? 5, 300)), 'provider_throttled', record.createKey);
          }
          await repo.updateBrowser(job, { status: 'failed', createDispatched: false });
        } else {
          await repo.appendEvent(job, 'browser.create_unconfirmed', { code: 'cloud_browser_create_unknown',
            ...(error instanceof CapyBrowserError && error.providerRequestId
              ? { providerRequestId: error.providerRequestId, providerHttpStatus: error.httpStatus } : {}) });
          if (!signal.aborted && createChecks === 0 && error instanceof CapyBrowserError && error.uncertain &&
              (job.kind === 'knowledge_preview' || job.kind === 'tool' && (job.payload.name === BROWSER_START_JOB || implicitStartTool(job.payload.name)))) {
            throw new RetryJob(2);
          }
        }
        throw error;
      }
    }
    try {
      await repo.updateBrowser(job, providerPatch(run));
    } catch (error) {
      if (!record.sessionId && error instanceof AppError && error.code === 'lease_lost') {
        // Preserve the successful create receipt without restoring the expired worker's authority.
        await repo.rememberBrowserCreateReceipt(job, record.createKey, run.id).catch(() => {
          console.error('browser_create_receipt_record_failed');
        });
      }
      throw error;
    }
    await canDispatch(job, signal);
    if (run.status === 'starting' && !run.cleanupManagedBy) throw new RetryJob(2, 'session_starting');
    if (run.humanControl) throw handoffActive();
    if (run.status !== 'ready') {
      throw new AppError('cloud_browser_not_ready', run.status === 'starting' ? '百智云仍在启动。请查询原任务。' : '百智云未能建立可用会话。', 503);
    }
    const pendingSearch = job.kind === 'agent' && record.sessionId ? await repo.pendingBrowserSearch(job, run.id) : null;
    if (pendingSearch?.targetId === null) throw unconfirmedSearchCleanup();
    const open = async (url: string) => {
      await canDispatch(job, signal);
      return connect(url, { signal,
        ...(allowedHosts ? { allowDocument: (address: string) => {
          try { validateCollectionUrl(address, allowedHosts); return true; } catch { return false; }
        } } : {}),
        ...(loadUpload ? { loadUpload: async (id, currentSignal) => {
          currentSignal?.throwIfAborted();
          return loadUpload(job, id);
        } } : {}),
      });
    };
    let browser: BrowserConnection;
    try {
      const binding = typeof credentialBinding === 'function' ? credentialBinding() : credentialBinding;
      if (binding) {
        const connector = createControlGrantConnector(cloud, { store: repo.controlGrantStore(job, run.id), credentialBinding: binding });
        browser = await connector.connect({ taskId: job.taskId, sessionId: run.id, workerId: job.workerId, fence: job.fence }, open, signal);
      } else {
        browser = await open((await cloud.getControl(run.id, signal)).cdpUrl);
      }
    } catch (error) {
      if (error instanceof CapyBrowserError && error.code === 'human_control_active') throw handoffActive();
      if (error instanceof ControlGrantError && (error.disposition === 'retry' || error.code === 'control_request_unconfirmed') && run.expiresAt) {
        const remaining = Math.floor((run.expiresAt - Date.now()) / 1000);
        if (remaining > 1) {
          const seconds = Math.max(1, Math.min(error.retryAfterSeconds ?? 2, remaining - 1, 30));
          await repo.appendEvent(job, 'browser.control_retry', { code: error.code, retryAfterSeconds: seconds });
          throw new RetryJob(seconds, 'control_pending');
        }
      }
      throw error;
    }
    try {
      if (verificationSessionId !== undefined) {
        await checkVerificationAuthority(job, verificationSessionId, signal, true);
      } else if (record.sessionId) {
        const current = await cloud.getRun(run.id, signal);
        if (current.humanControl) throw handoffActive();
        if (current.status !== 'ready') {
          await repo.updateBrowser(job, providerPatch(current));
          throw new AppError('cloud_browser_not_ready', '原会话当前不可操作。', 409);
        }
      }
      await canDispatch(job, signal);
      if (pendingSearch?.targetId) {
        const target = { sessionId: run.id, targetId: pendingSearch.targetId };
        await recoverBrowserSearchTarget(browser, target.targetId, signal, async () => {
          await canDispatch(job, signal);
          const current = await repo.pendingBrowserSearch(job, run.id);
          if (current?.targetId !== target.targetId) throw unconfirmedSearchCleanup();
        });
        await repo.finishBrowserSearch(job, target, true);
      }
      await canDispatch(job, signal);
      connections.set(job.taskId, { sessionId: run.id, browser });
      return browser;
    } catch (error) {
      await browser.close();
      throw error;
    }
  }

  async function start(job: ClaimedJob, signal: AbortSignal): Promise<ToolResult> {
    requireProvider();
    await canDispatch(job, signal);
    const existing = await repo.getBrowser(job.taskId);
    const record = existing && !existing.reacquireCapacity ? existing : await reserve(job);
    await ensureConnection(job, record, signal);
    await canDispatch(job, signal);
    return { ok: true, text: '本任务的云浏览器已就绪。' };
  }

  async function canRecoverImplicitStart(job: ClaimedJob): Promise<boolean> {
    if (job.kind !== 'tool' || !implicitStartTool(job.payload.name)) return false;
    if (job.payload.name === 'tabs_list') return true;
    if (job.externalPageOpenPhase) return job.externalPageOpenPhase === 'before_dispatch';
    const record = await repo.getBrowser(job.taskId);
    // A page tool cannot have been dispatched before the provider session ID was persisted.
    return !record || record.status === 'starting' && !record.sessionId && !record.stopRequested && !record.cleanupManagedBy;
  }

  async function execute(job: ClaimedJob, name: string, args: JsonObject, signal: AbortSignal,
    allowedHosts?: readonly string[], delivery?: Delivery, expectedConnection?: BrowserConnection,
    nativeSearch?: (browser: BrowserConnection) => Promise<ToolResult>) {
    const searching = name === webSearchName && Boolean(nativeSearch);
    if (name === webSearchName && !searching) throw new AppError('tool_not_allowed', '当前入口不允许联网搜索。', 403);
    const canStart = initiallyUsable.has(name) || searching;
    if (name === 'tabs_create' || name === 'navigate') validateStartPage(args.url);
    let record = await repo.getBrowser(job.taskId);
    if (expectedConnection) {
      const attached = connections.get(job.taskId);
      if (!usableOriginal(record) || attached?.sessionId !== record.sessionId || attached?.browser !== expectedConnection ||
          expectedConnection.closed) throw originalUnavailable();
    }
    const music = needsMiaoxiangBrowserSite(name, args);
    if ((!record || record.reacquireCapacity) && !canStart) {
      throw new AppError('browser_not_started', '请先打开网页或列出页签以启动本任务的云浏览器。', 409);
    }
    if (!record || record.reacquireCapacity || music) {
      requireProvider();
      // A generic agent may already have dispatched actions. Return a visible conflict to its current model step.
      record = await reserve(job, undefined, music ? { site: MIAOXIANG_SITE, wait: job.kind !== 'agent' } : undefined);
    }
    if (!record.sessionId && !canStart) {
      throw new AppError('browser_not_started', '请先打开网页或列出页签以取得页签编号。', 409);
    }
    if (delivery && connections.get(job.taskId)?.browser.closed) throw new ReconnectBrowser();
    const browser = expectedConnection ?? await ensureConnection(job, record, signal, allowedHosts);
    const isBatch = Boolean(job.task.miaoxiangBatchSize);
    let actionArgs = args;
    if (isBatch && (name === MIAOXIANG_GENERATE_TOOL || name === MIAOXIANG_STATUS_TOOL)) {
      const original = await repo.miaoxiangBatchTab(job);
      if (args.tabId !== original.tabId) throw batchTabUnavailable();
      actionArgs = { ...args, tabId: await resolveBatchTab(browser, original, signal) };
    }
    if (record.sessionId && !observationalExternalBrowserTools.has(name)) {
      const current = await requireProvider().getRun(record.sessionId, signal);
      if (current.humanControl) {
        await disconnect(job.taskId);
        throw handoffActive();
      }
      if (current.status !== 'ready') {
        await repo.updateBrowser(job, providerPatch(current));
        throw new AppError('cloud_browser_not_ready', '云浏览器当前不可操作，请核对原会话状态。', 409);
      }
    }
    await canDispatch(job, signal);
    await repo.appendEvent(job, 'tool.started', { name });
    await canDispatch(job, signal);
    if (name === 'tabs_create' && job.externalPageOpenPhase === 'before_dispatch') {
      await repo.markExternalPageOpenDispatched(job);
      signal.throwIfAborted();
    }
    if (delivery) {
      try { await delivery.before(); }
      catch (error) {
        if (error instanceof AppError) throw error;
        throw new InterruptedDelivery();
      }
    }
    let result: ToolResult;
    try { result = nativeSearch ? await nativeSearch(browser) : await browser.execute(name, actionArgs, signal); }
    catch (error) {
      if (delivery) throw new InterruptedDelivery();
      throw error;
    }
    if (isBatch && name === 'tabs_create' && job.requestId === MIAOXIANG_BATCH_OPEN_REQUEST_ID &&
        args.url === MIAOXIANG_STUDIO_URL && args.reuse === false && result.ok) {
      const opened = batchOpenResult.safeParse(result.data);
      if (!opened.success || !browser.nativeTargetId) throw batchTabUnavailable();
      const target = miaoxiangGenerationId.safeParse(await browser.nativeTargetId(opened.data.tabId).catch(() => null));
      if (!target.success) throw batchTabUnavailable();
      result = { ...result, evidence: { ...result.evidence, miaoxiangTargetId: target.data } };
    }
    const publicResult: ToolResult = {
      ok: result.ok, text: result.text,
      ...(result.code ? { code: result.code } : {}),
      ...(result.data !== undefined ? { data: result.data } : {}),
      ...(result.effect ? { effect: result.effect } : {}),
      ...(result.evidence ? { evidence: result.evidence } : {}),
      ...(result.image && result.image.data.length <= 5_600_000 ? { image: result.image } : {}),
    };
    if (delivery) {
      try { await delivery.finish(publicResult); }
      catch { throw new InterruptedDelivery(); }
    }
    await repo.appendEvent(job, 'tool.completed', {
      name, ok: result.ok, code: result.code,
      text: searching && result.ok ? '已读取公开搜索结果。' : result.text.slice(0, 1600), screenshot: Boolean(publicResult.image),
    });
    return publicResult;
  }

  async function search(job: ClaimedJob, input: WebSearchArgs, access: SearchAccess, signal: AbortSignal, delivery?: Delivery) {
    if (job.kind !== 'agent' || job.task.mode !== 'agent' || job.task.purpose || !(await access.settings()).enabled) {
      return { ok: false, code: 'search_unavailable', text: '此任务未启用联网搜索。' };
    }
    return execute(job, webSearchName, {}, signal, undefined, delivery, undefined, async browser => {
      const attached = connections.get(job.taskId);
      if (!attached || attached.browser !== browser) throw new ReconnectBrowser();
      try {
        return await searchUsingBrowser(browser, {
          ...input,
          async admit(targetId) {
            await canDispatch(job, signal);
            return repo.beginBrowserSearch(job, { sessionId: attached.sessionId, targetId });
          },
          async check(grant) {
            await canDispatch(job, signal);
            await access.assertActive();
            const current = await access.settings();
            if (!current.enabled || current.revision !== grant.revision || current.engine !== grant.engine) {
              throw new AppError('search_unavailable', '联网搜索配置已变化，本次搜索已停止。', 409);
            }
          },
          settle: (targetId, block) => repo.finishBrowserSearch(job, { sessionId: attached.sessionId, targetId }, block),
        }, signal);
      } catch (error) {
        if (error instanceof AppError && error.code === 'search_cleanup_unconfirmed') await disconnect(job.taskId);
        throw error;
      }
    });
  }

  function hasConnection(taskId: string) {
    const connection = connections.get(taskId);
    return Boolean(connection && !connection.browser.closed);
  }

  async function verificationRecord(job: ClaimedJob, sessionId: string, signal: AbortSignal) {
    await canDispatch(job, signal);
    const record = await repo.getBrowser(job.taskId);
    if (!usableOriginal(record) || record.sessionId !== sessionId) throw verificationUnavailable();
    return record;
  }

  async function checkVerificationAuthority(job: ClaimedJob, sessionId: string, signal: AbortSignal, attached: boolean): Promise<BrowserRun> {
    const cloud = requireProvider();
    let platformCleanup = false;
    const control = createHumanControl({
      getRunDetails: async (id, activeSignal) => {
        const detail = await cloud.getRunDetails(id, activeSignal);
        platformCleanup = detail.cleanup_managed_by === 'platform';
        return detail;
      },
      beginHandoff: cloud.beginHandoff.bind(cloud), reissueHandoff: cloud.reissueHandoff.bind(cloud),
      cancelHandoff: cloud.cancelHandoff.bind(cloud), revokeHandoff: cloud.revokeHandoff.bind(cloud),
    });
    const current = await control.read(sessionId, signal).catch(async error => {
      if (!retryableVerificationRead(error)) throw error;
      const original = await verificationRecord(job, sessionId, signal);
      if (!original.expiresAt) throw verificationUnavailable();
      const remaining = Math.min(verificationReadRetryMs, Date.parse(original.expiresAt) - Date.now());
      const wait = (error.retryAfterSeconds ?? 0) * 1_000;
      if (remaining <= wait) throw error;
      const retrySignal = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
      if (wait > 0) {
        await delay(wait, undefined, { signal: retrySignal });
        await verificationRecord(job, sessionId, retrySignal);
      }
      return control.read(sessionId, retrySignal);
    }).catch(async error => {
      signal.throwIfAborted();
      await disconnect(job.taskId);
      throw error instanceof AppError ? error : verificationUnavailable();
    });
    if (current.controlState === 'human' || current.controlState === 'human_action_pending' ||
        current.status === 'waiting' || current.status === 'in_progress') {
      await disconnect(job.taskId);
      throw handoffActive();
    }
    const automated = current.controlState === 'agent' || !attached && current.controlState === 'none';
    if (!automated || current.status === 'unknown' || current.sessionStatus !== 'ready' || platformCleanup ||
        current.sessionExpiresAt === null || current.sessionExpiresAt <= Date.now()) {
      await disconnect(job.taskId);
      throw verificationUnavailable();
    }
    await canDispatch(job, signal);
    return { id: current.sessionId, status: 'ready', expiresAt: current.sessionExpiresAt };
  }

  async function executeVerification(job: ClaimedJob, sessionId: string, name: string, args: JsonObject, signal: AbortSignal, delivery?: Delivery) {
    if (!observationalBrowserTools.has(name)) throw new AppError('task_verification_read_only', '人工核验后的继续执行仅允许读取原会话。', 409);
    await verificationRecord(job, sessionId, signal);
    const attached = connections.get(job.taskId);
    if (!attached || attached.sessionId !== sessionId || attached.browser.closed) throw new ReconnectBrowser();
    await checkVerificationAuthority(job, sessionId, signal, true);
    return execute(job, name, args, signal, undefined, delivery, attached.browser);
  }

  async function observeForResume(job: ClaimedJob, signal: AbortSignal, verificationSessionId?: string) {
    await disconnect(job.taskId);
    const record = verificationSessionId !== undefined ? await verificationRecord(job, verificationSessionId, signal) : await repo.getBrowser(job.taskId);
    if (!record || !record.sessionId && !record.createDispatched) return '原任务尚未启动云浏览器。';
    if (record.sessionId && record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) {
      throw new AppError('cloud_browser_ended', '原云浏览器已到期。', 409);
    }
    const browser = await ensureConnection(job, record, signal, undefined, verificationSessionId);
    const tabs = await browser.execute('tabs_list', {}, signal);
    if (!tabs.ok) throw new ReconnectBrowser();
    const active = Array.isArray(tabs.data) ? tabs.data.find(tab => tab?.active && Number.isSafeInteger(tab?.tabId)) : undefined;
    if (active && verificationSessionId !== undefined) await checkVerificationAuthority(job, verificationSessionId, signal, true);
    const page = active && await browser.execute('read_page', { tabId: active.tabId, maxChars: 2400 }, signal);
    const observation = page?.ok ? `\n当前页面\n${page.text.slice(0, 6400)}` : '';
    return `原会话当前标签页\n${tabs.text.slice(0, 6000)}${observation}`;
  }

  async function publicationConnection(job: ClaimedJob, signal: AbortSignal, allowedHosts: readonly string[], {
    requireExisting = false, assertWriteWindow,
  }: { requireExisting?: boolean; assertWriteWindow?: () => void } = {}) {
    if (job.kind !== 'publication' && job.kind !== 'publication_verify' && job.kind !== 'publication_prepare') {
      throw new AppError('permission_denied', '当前任务没有受控发布权限。', 403);
    }
    await canDispatch(job, signal);
    const existing = await repo.getBrowser(job.taskId);
    if (requireExisting && !usableOriginal(existing)) throw originalUnavailable();
    assertWriteWindow?.();
    const record = existing && !existing.reacquireCapacity ? existing : await reserve(job);
    return ensureConnection(job, record, signal, allowedHosts, undefined, assertWriteWindow);
  }

  async function beforePublicationWrite(job: ClaimedJob, signal: AbortSignal, { requireReturnedControl = false } = {}) {
    if (job.kind !== 'publication' && job.kind !== 'publication_prepare') {
      throw new AppError('permission_denied', '回执核验只允许读取原作品状态。', 403);
    }
    await canDispatch(job, signal);
    const record = await repo.getBrowser(job.taskId);
    if (!record?.sessionId) throw new AppError('browser_not_started', '发布任务尚无云会话。', 409);
    if (!usableOriginal(record)) throw originalUnavailable();
    if (requireReturnedControl) {
      const current = await createHumanControl(requireProvider()).read(record.sessionId, signal);
      if (current.sessionStatus !== 'ready' || !current.sessionExpiresAt || current.sessionExpiresAt <= Date.now() ||
          current.status !== 'completed' || current.controlState !== 'agent' && current.controlState !== 'none') {
        await disconnect(job.taskId);
        throw handoffActive();
      }
      await canDispatch(job, signal);
      return;
    }
    const current = await requireProvider().getRun(record.sessionId, signal);
    if (current.humanControl || current.status !== 'ready') {
      if (current.humanControl) await disconnect(job.taskId);
      else await repo.updateBrowser(job, providerPatch(current));
      throw new AppError('cloud_browser_not_ready', '云浏览器当前没有可用的自动化控制权。', 409);
    }
    if (current.expiresAt !== undefined && current.expiresAt <= Date.now()) throw originalUnavailable();
    await canDispatch(job, signal);
  }

  async function knowledgePreviewConnection(job: ClaimedJob, egressLineId: string, configuredProxyId: unknown, signal: AbortSignal) {
    if (job.kind !== 'knowledge_preview' || job.task.purpose !== 'knowledge_preview') {
      throw new AppError('permission_denied', '当前任务没有网页预览权限。', 403);
    }
    const proxyId = knowledgePreviewProxyId(configuredProxyId);
    if (proxyId === null || proxyId !== egressLineId) throw previewProxyUnavailable();
    await canDispatch(job, signal);
    const cloud = requireProvider();
    const readProxy = async () => {
      const response = await cloud.getProxy(proxyId, signal).catch(() => {
        signal.throwIfAborted();
        throw previewProxyUnavailable();
      });
      const parsed = previewProxy.safeParse(response);
      if (!parsed.success || parsed.data.id !== proxyId) throw previewProxyUnavailable();
      return parsed.data;
    };
    const proxy = await readProxy();
    await canDispatch(job, signal);
    const existing = await repo.getBrowser(job.taskId);
    const record = existing && !existing.reacquireCapacity ? existing : await reserve(job, Math.min(maxSeconds, 120));
    if (record.profileId !== undefined || record.egressLineId !== proxyId) throw previewEgressUnconfirmed();
    const browser = await ensureConnection(job, record, signal);
    const sessionId = connections.get(job.taskId)?.sessionId;
    if (!sessionId || (record.sessionId && sessionId !== record.sessionId)) throw previewEgressUnconfirmed();
    const raw = await cloud.getRunEgress(sessionId, signal).catch(() => {
      signal.throwIfAborted();
      throw previewEgressUnconfirmed();
    });
    const confirmed = previewEgress.safeParse(raw);
    if (!confirmed.success) throw previewEgressUnconfirmed();
    const { session_id, creation, last_confirmed } = confirmed.data;
    if (session_id !== sessionId || creation.line_id !== proxyId || last_confirmed.line_id !== proxyId ||
        creation.version !== last_confirmed.version || creation.config_version !== last_confirmed.config_version) {
      throw previewEgressUnconfirmed();
    }
    if ((await readProxy()).updated_at !== proxy.updated_at) throw previewProxyUnavailable();
    await canDispatch(job, signal);
    return browser;
  }

  async function release(job: ClaimedJob, signal: AbortSignal): Promise<'released' | 'not_started' | 'unconfirmed' | 'awaiting_create_receipt'> {
    await disconnect(job.taskId);
    const record = await repo.getBrowser(job.taskId);
    if (!record) return 'not_started';
    if (record.status === 'released') return 'released';
    if (record.status === 'failed') return 'not_started';
    if (!record.sessionId) {
      if (!record.createDispatched) {
        await repo.updateBrowser(job, { status: 'failed' });
        return 'not_started';
      }
      await repo.updateBrowser(job, { status: 'release_pending' });
      return 'awaiting_create_receipt';
    }
    const releaseProvider = provider();
    if (!releaseProvider) {
      await repo.updateBrowser(job, { status: 'release_pending' });
      return 'unconfirmed';
    }
    const recordRelease = async (run: BrowserRun, knownCleanup: BrowserRecord['cleanupManagedBy'], stopAccepted = false) => {
      const patch = providerPatch(run, knownCleanup);
      const confirmed = !stopAccepted && (patch.status === 'released' || patch.status === 'failed');
      const observation = { ...patch, status: confirmed ? patch.status : 'release_pending',
        stopRequested: stopAccepted || patch.stopRequested } satisfies Partial<BrowserRecord>;
      await repo.updateBrowser(job, observation);
      return observation;
    };
    await canDispatch(job, signal);
    try {
      const run = await releaseProvider.getRun(record.sessionId, signal);
      let patch = await recordRelease(run, record.cleanupManagedBy);
      if (!record.stopRequested && !run.humanControl && !patch.cleanupManagedBy && ['ready', 'starting'].includes(run.status)) {
        await canDispatch(job, signal);
        const stopped = await releaseProvider.stopRun(record.sessionId, signal);
        patch = await recordRelease(stopped, patch.cleanupManagedBy, stopped.stopAccepted);
      }
      if (patch.status === 'released') return 'released';
      if (patch.status === 'failed') return 'not_started';
    } catch (error) {
      if (!(error instanceof CapyBrowserError)) throw error;
      await repo.appendEvent(job, 'browser.release_pending', { code: error.code });
      await repo.updateBrowser(job, { status: 'release_pending' });
    }
    return 'unconfirmed';
  }

  async function closeTask(job: ClaimedJob, signal: AbortSignal, verificationRequired = false) {
    const request = closePayload.parse(job.payload);
    const status = isTerminal(job.task.status) ? job.task.status : verificationRequired ? 'unknown' : request.status;
    const released = await release(job, signal);
    if (released === 'awaiting_create_receipt') {
      // If the receipt arrived after reading the run, finish the original close now.
      // Otherwise the repository parks it until that exact receipt is recorded.
      await repo.deferJob(job, 0, 'release_confirmation');
      return;
    }
    if (released === 'unconfirmed') { await repo.deferJob(job, browserReleaseRetrySeconds, 'release_confirmation'); return; }
    const record = await repo.getBrowser(job.taskId);
    let externalReport: ExternalTaskReport | undefined;
    if (request.items && job.task.mode === 'external' && !job.task.purpose && !job.task.miaoxiangBatchSize) {
      const counts = { done: 0, failed: 0, unknown: 0 };
      for (const item of request.items) counts[item.status]++;
      externalReport = { source: 'assistant', items: request.items, counts };
    }
    await repo.completeJob(job, { ok: true, cleanup: { status: released }, ...(externalReport ? { externalReport } : {}),
      ...(record?.billingStatus ? { billingStatus: record.billingStatus } : {}) },
      { taskStatus: status, summary: job.task.summary || (verificationRequired ? unconfirmedStop : request.summary) });
  }

  return {
    start, canRecoverImplicitStart, execute, search, executeVerification, release, closeTask, reserve, disconnect, hasConnection, observeForResume, publicationConnection, beforePublicationWrite,
    knowledgePreviewConnection,
    async canContinueScheduleLoop(job: ClaimedJob, signal: AbortSignal) {
      const current = await repo.getBrowser(job.taskId);
      // A round may end before its first tool call. The next round can still use the original reservation.
      if (current?.status === 'starting' && !current.sessionId && !current.createDispatched && !current.stopRequested) return true;
      if (!usableOriginal(current)) return false;
      await canDispatch(job, signal);
      const run = await requireProvider().getRun(current.sessionId, signal);
      if (run.id !== current.sessionId) return false;
      await repo.updateBrowser(job, providerPatch(run));
      const expiresAt = run.expiresAt ?? (current.expiresAt ? Date.parse(current.expiresAt) : 0);
      return run.status === 'ready' && !run.humanControl && !run.cleanupManagedBy && expiresAt > Date.now();
    },
    isUncertain: (result: ToolResult) => result.code !== undefined && unknownOperations.has(result.code),
    async disconnectAll() { await Promise.allSettled([...connections.keys()].map(disconnect)); },
  };
}
