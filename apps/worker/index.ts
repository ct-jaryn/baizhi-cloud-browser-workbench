import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { z } from 'zod';
import { AppError, BROWSER_START_JOB, DEFAULT_WORKER_CONNECTIONS } from '../../packages/contracts/index.ts';
import type { ClaimedJob, TerminalStatus, ToolResult } from '../../packages/contracts/index.ts';
import { integerEnv, requiredEnv, workerDatabasePoolSize } from '../../packages/contracts/runtime.ts';
import { BROWSER_DEPLOYMENT_LIMIT, DEFAULT_CAPYBROWSER_PROVIDER_LIMIT } from '../../packages/contracts/browser-capacity.ts';
import { WORKER_HEARTBEAT_INTERVAL_MS } from '../../packages/contracts/worker-runtime.ts';
import { DOUYIN_LOOP_MODE } from '../../packages/contracts/schedule-loop.ts';
import type { ModelRequestSource } from '../../packages/contracts/model-requests.ts';
import { webSearchArgs, webSearchName } from '../../packages/contracts/internal-browser-search.ts';
import { CapyBrowserError } from '../../packages/browser/index.ts';
import { createBrowserProviderRuntime } from '../../packages/browser/credential-runtime.ts';
import { BrowserCredentialStore, browserCredentialKey } from '../../packages/domain/browser-settings/index.ts';
import { quoteBrowserRun } from '../../packages/browser/budget-quote.ts';
import { controlCredentialBinding } from '../../packages/browser/control-grants.ts';
import { validatePublicBrowserTool } from '../../packages/browser/tool-arguments.ts';
import { createModel, finalizeStoppedScheduleLoop, runAgent } from '../../packages/agent/index.ts';
import { ModelRateLimitError } from '../../packages/agent/model.ts';
import { Repository } from '../../packages/storage/index.ts';
import { WorkerRuntimeStore } from '../../packages/storage/worker-runtime.ts';
import { acquireDeploymentLock } from '../../packages/storage/deployment-lock.ts';
import { ExternalAccess } from '../../packages/storage/access.ts';
import { AutomationStore } from '../../packages/domain/automation/index.ts';
import { GoalPolishStore } from '../../packages/domain/automation/goal-polish.ts';
import { KnowledgeRepository } from '../../packages/domain/knowledge/index.ts';
import { KnowledgeAnalysisStore } from '../../packages/domain/knowledge/analysis.ts';
import { MemoryTidyStore } from '../../packages/domain/knowledge/memory-tidy.ts';
import { KnowledgePreviewStore } from '../../packages/domain/knowledge/web-preview.ts';
import { PublishingStore } from '../../packages/domain/publishing/store/store.ts';
import { PublishingPlanRuns } from '../../packages/domain/publishing/store/plan-runs.ts';
import { PublishingWritingPlans } from '../../packages/domain/publishing/store/writing-plans.ts';
import { AssetRepository, DiskAssetObjects } from '../../packages/domain/assets/index.ts';
import { ExternalKnowledgeRepository } from '../../packages/domain/external-kb/index.ts';
import { CollectionStore, collectionToolAllowed, validateCollectionUrl } from '../../packages/domain/collection/index.ts';
import type { CollectionExecution } from '../../packages/domain/collection/index.ts';
import { browserBudgetDenied, browserReleaseRetrySeconds, createBrowsers, RetryJob, unconfirmedStop } from './browser.ts';
import { runPublishingJob, runPublishingPreparation } from './publishing.ts';
import { synthesizePublicationDraft } from './publishing-writing.ts';
import { runKnowledgePreviewJob } from './knowledge-preview.ts';
import { organizeKnowledgeText } from './knowledge-analysis.ts';
import { polishTaskGoal } from './goal-polish.ts';
import { tidyMemory } from './memory-tidy.ts';
import { configuredModelSettings } from '../../packages/domain/model-settings/environment.ts';
import type { ResolvedModelConnection } from '../../packages/domain/model-settings/index.ts';
import { ModelBudgetStore } from '../../packages/domain/model-budget/index.ts';
import { BrowserSearchSettingsStore } from '../../packages/domain/browser-search/index.ts';
import { TaskExecutionStore } from '../../packages/domain/task-execution/index.ts';
import type { ExecutionCheckpoint } from '../../packages/domain/task-execution/index.ts';
import { getTaskMode, resolveTaskMode } from '../../packages/domain/site-rules/index.ts';
import { MIAOXIANG_SITE, MIAOXIANG_TASK_MODE } from '../../packages/contracts/miaoxiang.ts';
import { continuationLimits, createAgentExecution } from './task-execution.ts';
import { assertActiveScheduleLoop, completedScheduleLoopBoundary, scheduleLoopHooks, scheduleLoopSource } from './schedule-loop.ts';

const leaseSeconds = 35;
const connectionLimit = integerEnv('WORKER_CONNECTIONS', DEFAULT_WORKER_CONNECTIONS, 1, 100);
const databaseUrl = requiredEnv('DATABASE_URL');
const pool = new Pool({ connectionString: databaseUrl, max: workerDatabasePoolSize(connectionLimit), connectionTimeoutMillis: 4000 });
pool.on('error', () => console.error('worker_database_unavailable'));
const repo = new Repository(pool);
const workerRuntime = new WorkerRuntimeStore(pool);
const access = new ExternalAccess(pool);
const automation = new AutomationStore(pool);
const goalPolishes = new GoalPolishStore(pool);
const collection = new CollectionStore(pool);
const assetDirectory = process.env.ASSET_OBJECT_DIRECTORY?.trim();
const objects = assetDirectory ? new DiskAssetObjects(assetDirectory) : undefined;
const assets = objects ? new AssetRepository(pool, objects) : undefined;
const publishing = new PublishingStore(pool, assets);
const publishingPlanRuns = new PublishingPlanRuns(pool, publishing);
const knowledge = new KnowledgeRepository(pool);
const knowledgeAnalysis = new KnowledgeAnalysisStore(pool);
const memoryTidy = new MemoryTidyStore(pool);
const knowledgePreview = new KnowledgePreviewStore(pool);
const modelBudget = new ModelBudgetStore(pool);
const searchSettings = new BrowserSearchSettingsStore(pool);
const externalKb = objects ? new ExternalKnowledgeRepository(pool, { objects, allowedOrigins: [] }) : undefined;
const approvedActor = /^external-[a-f0-9]{8}-[a-f0-9-]{27}$/i;
const activeActor = (job: ClaimedJob) => approvedActor.test(job.actorId)
  ? access.isActiveActor(job.orgId, job.actorId) : Promise.resolve(true);
const cloudKey = process.env.CAPYBROWSER_API_KEY?.trim();
const browserSettingsSecret = process.env.BROWSER_SETTINGS_SECRET?.trim();
const browserCredentials = new BrowserCredentialStore(pool, {
  envKey: cloudKey,
  ...(browserSettingsSecret ? { encryptionKey: browserCredentialKey(browserSettingsSecret) } : {}),
});
const browserRuntime = createBrowserProviderRuntime(browserCredentials);
await browserRuntime.refresh();
const publishingWritingPlans = new PublishingWritingPlans(pool, publishing, { browserConfigured: () => browserRuntime.configured() });
const knowledgeProxyId = process.env.KNOWLEDGE_WEB_PROXY_ID?.trim();
const providerLimit = integerEnv('CAPYBROWSER_PROVIDER_LIMIT', DEFAULT_CAPYBROWSER_PROVIDER_LIMIT, 1, BROWSER_DEPLOYMENT_LIMIT);
const browsers = createBrowsers(repo, () => browserRuntime.provider(), {
  quoteRun: quoteBrowserRun,
  providerLimit,
  maxSeconds: integerEnv('CAPYBROWSER_MAX_SECONDS', 900, 1, 7000),
  activeActor,
  async beforeCreate(job) {
    if (job.kind === 'agent' && job.payload.scheduleLoop !== undefined) {
      await assertActiveScheduleLoop(job, scheduleLoopSource.parse(job.payload.scheduleLoop), automation);
    }
  },
  credentialBinding: () => {
    const credential = browserRuntime.credential();
    return credential ? controlCredentialBinding(credential.apiKey) : undefined;
  },
  loadUpload: assets ? async (job, id) => (await assets.loadForBrowser({
    orgId: job.orgId, actorId: job.actorId, role: job.actorId === 'admin' ? 'admin' : 'external',
  }, [id]))[0] : undefined,
});
const idleSeconds = integerEnv('CAPYBROWSER_IDLE_SECONDS', 120, 15, 3600);
const maxSteps = integerEnv('MODEL_TASK_MAX_STEPS', 20, 1, 100);
const tokenBudget = integerEnv('MODEL_TASK_TOKEN_BUDGET', 30_000, 1000, 500_000);

const modelUrl = process.env.MODEL_API_URL?.trim(), modelKey = process.env.MODEL_API_KEY?.trim(), modelName = process.env.MODEL_NAME?.trim();
const deploymentModel = modelUrl && modelKey && modelName
  ? { url: modelUrl, key: modelKey, model: modelName, vision: process.env.MODEL_VISION === '1' } : undefined;
const modelSettings = configuredModelSettings(pool);
const checkpointSecret = process.env.TASK_EXECUTION_SECRET?.trim();
const executions = checkpointSecret ? new TaskExecutionStore(pool, { encryptionKey: checkpointSecret }) : undefined;
const workerId = 'worker-' + randomUUID();
const active = new Map<string, { taskId: string; controller: AbortController; promise: Promise<void> }>();
const stop = new AbortController();
const toolPayload = z.object({ name: z.string(), args: z.record(z.string(), z.unknown()) });

function describe(error: unknown) {
  if (error instanceof AppError || error instanceof CapyBrowserError) return { code: error.code, text: error.message };
  return { code: 'execution_failed', text: '执行未完成，请核对任务状态。' };
}

async function closeJob(job: ClaimedJob, signal: AbortSignal) {
  if (job.task.purpose === 'publication_writing') {
    signal.throwIfAborted();
    await repo.completeJob(job, { ok: true, cleanup: { status: 'not_started' } },
      { taskStatus: 'cancelled', summary: '写作任务已停止。' }).catch(recoverDatabase);
    return;
  }
  const control = await executions?.get({ orgId: job.orgId, actorId: job.actorId, role: 'admin' }, job.taskId);
  await browsers.closeTask(job, signal, control?.phase === 'verification_required');
}

async function checkCollectionTool(job: ClaimedJob, context: CollectionExecution, name: string, args: Record<string, unknown>, signal: AbortSignal) {
  if (!collectionToolAllowed(name)) throw new AppError('collection_read_only', '采集任务只允许打开、导航和读取页面。', 403);
  const latest = await collection.executionFor(job);
  if (!latest || latest.stopRequested) throw new AppError('task_cancelled', '采集任务已请求停止。', 409);
  if (name === 'tabs_create' || name === 'navigate') validateCollectionUrl(args.url, context.allowedHosts);
  if (['read_page', 'query_elements', 'wait_for', 'screenshot'].includes(name)) {
    const tabs = await browsers.execute(job, 'tabs_list', {}, signal, context.allowedHosts);
    const target = Array.isArray(tabs.data) ? tabs.data.find(item => item?.tabId === args.tabId) : undefined;
    if (!target) throw new AppError('no_tab', '请从当前云会话取得页签编号。');
    validateCollectionUrl(target.url, context.allowedHosts);
  }
}

function recoverDatabase(error: unknown): never {
  if (error instanceof AppError) throw error;
  throw new RetryJob(3);
}

type JobModel = NonNullable<typeof deploymentModel> | ResolvedModelConnection;

function usageMeterFor(orgId: string, source: ModelRequestSource, configuration: JobModel, taskId?: string) {
  const connection = 'id' in configuration
    ? { id: configuration.id, revision: configuration.revision, name: configuration.name } : undefined;
  const model = Array.from(configuration.model.toWellFormed()).slice(0, 512).join('').trim();
  const pricing = 'id' in configuration ? configuration.pricing : undefined;
  return { reserve: (tokens: number) => modelBudget.reserve(orgId, tokens, { source, model, connection, pricing, taskId }) };
}

function createJobModel(job: ClaimedJob, configuration: JobModel | undefined, source: ModelRequestSource) {
  if (!configuration) return undefined;
  let modelRetryPending = job.modelRetryPending;
  return createModel({
    ...configuration,
    usageMeter: usageMeterFor(job.orgId, source, configuration, job.taskId),
    beforeSend: async () => {
      if (await repo.cancellationRequested(job)) throw new AppError('task_cancelled', '任务已请求停止。', 409);
      if (!await activeActor(job)) throw new AppError('external_access_revoked', '原接入已撤销或过期。', 403);
      const browser = job.task.browser;
      if (modelRetryPending && browser && (browser.status !== 'ready' || !(Date.parse(browser.expiresAt ?? '') > Date.now()))) {
        throw new AppError('cloud_browser_ended', '重试时原云浏览器会话已结束或超过运行时限。', 409);
      }
      modelRetryPending = undefined;
    },
  });
}

async function previewModel(job: ClaimedJob, current: { modelId: string | null; modelRevision: number | null },
  source: 'knowledge_analysis' | 'memory_tidy' | 'publication_writing') {
  const selected = current.modelId
    ? await modelSettings?.resolveForRun(job.orgId, current.modelId, current.modelRevision ?? undefined).catch(recoverDatabase)
    : undefined;
  const model = createJobModel(job, current.modelId ? selected : deploymentModel, source);
  if (!model) throw new AppError('model_unavailable', '所选模型连接当前不可用。', 503);
  return { model, limits: { maxContextTokens: selected?.maxContextTokens, requestMaxTokens: selected?.requestMaxTokens,
    tokenBudget: selected?.tokenBudget ?? tokenBudget } };
}

async function runGoalPolish() {
  const claim = await goalPolishes.claim(workerId);
  if (!claim) return;
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(75_000)]);
  let suggestion: string;
  try {
    signal.throwIfAborted();
    const selected = claim.modelId
      ? await modelSettings?.resolveForRun(claim.orgId, claim.modelId, claim.modelRevision ?? undefined)
      : undefined;
    const configuration = claim.modelId ? selected : deploymentModel;
    if (!configuration) throw new AppError('model_unavailable', '所选模型连接当前不可用。', 503);
    const model = createModel({
      ...configuration, tools: false,
      usageMeter: usageMeterFor(claim.orgId, 'goal_polish', configuration),
      beforeSend: async () => {
        if (!await goalPolishes.isClaimCurrent(claim)) throw new AppError('goal_polish_expired', '本次润色已超过执行期限。', 409);
      },
    });
    suggestion = await polishTaskGoal(model, claim.goal, { maxContextTokens: selected?.maxContextTokens,
      maxTaskTokens: selected?.tokenBudget ?? tokenBudget, requestMaxTokens: selected?.requestMaxTokens }, signal);
  } catch (error) {
    const code = error instanceof AppError ? error.code : 'goal_polish_failed';
    const resultUnconfirmed = signal.aborted || code === 'goal_polish_timeout' || code === 'goal_polish_unconfirmed';
    await goalPolishes.complete(claim, resultUnconfirmed ? { status: 'unknown', code: 'goal_polish_unconfirmed' } :
      { status: 'failed', code });
    return;
  }
  await goalPolishes.complete(claim, { status: 'done', suggestion });
}

async function runKnowledgeAnalysis(job: ClaimedJob, signal: AbortSignal) {
  const read = () => knowledgeAnalysis.readForWorker(job).catch(recoverDatabase);
  const finish = async (organized: boolean) => {
    const summary = organized ? 'AI 整理完成，请在知识项目中检查预览。' : '原模型请求的整理结果待核对。';
    const result = organized ? { ok: true, summary } : { ok: false, code: 'knowledge_analysis_unconfirmed', text: summary };
    await repo.completeJob(job, result, { taskStatus: organized ? 'done' : 'unknown', failed: !organized, summary }).catch(recoverDatabase);
  };
  const current = await read();
  if (current.started) {
    await finish(current.organized);
    return;
  }
  const { model, limits } = await previewModel(job, current, 'knowledge_analysis');
  signal.throwIfAborted();
  const source = await knowledgeAnalysis.beginAnalysis(job).catch(recoverDatabase);
  const content = await organizeKnowledgeText(model, source, signal, limits);
  signal.throwIfAborted();
  await knowledgeAnalysis.recordAnalysis(job, content).catch(recoverDatabase);
  await finish(true);
}

async function runMemoryTidy(job: ClaimedJob, signal: AbortSignal) {
  const complete = async (ready: boolean) => {
    const summary = ready ? '记忆整理预览已准备，可在长期记忆中核对。' : '原模型请求的记忆整理结果待核对。';
    const result = ready ? { ok: true, summary } : { ok: false, code: 'memory_tidy_unconfirmed', text: summary };
    await repo.completeJob(job, result, { failed: !ready, taskStatus: ready ? 'done' : 'unknown', summary }).catch(recoverDatabase);
  };
  const current = await memoryTidy.readForWorker(job).catch(recoverDatabase);
  if (current.started) {
    await complete(current.prepared);
    return;
  }
  const { model, limits } = await previewModel(job, current, 'memory_tidy');
  signal.throwIfAborted();
  const source = await memoryTidy.begin(job).catch(recoverDatabase);
  const proposal = await tidyMemory(model, source, signal, limits);
  signal.throwIfAborted();
  await memoryTidy.record(job, proposal).catch(recoverDatabase);
  await complete(true);
}

async function runPublicationWriting(job: ClaimedJob, signal: AbortSignal) {
  const complete = async (draftId: string | null) => {
    const summary = draftId ? '写作草稿已保存，请在稿件库中审阅。' : '原模型请求的写作结果待核对。';
    const result = draftId ? { ok: true, draftId, summary } : { ok: false, code: 'publishing_writing_unconfirmed', text: summary };
    await repo.completeJob(job, result, { failed: !draftId, taskStatus: draftId ? 'done' : 'unknown', summary }).catch(recoverDatabase);
  };
  const current = await publishingWritingPlans.readForWorker(job).catch(recoverDatabase);
  if (current.started) {
    await complete(current.draftId ?? null);
    return;
  }
  const { model, limits } = await previewModel(job, current, 'publication_writing');
  const budgets = { ...limits, tokenBudget: Math.min(current.tokenBudget, limits.tokenBudget ?? current.tokenBudget) };
  signal.throwIfAborted();
  const input = await publishingWritingPlans.begin(job).catch(recoverDatabase);
  const draft = await synthesizePublicationDraft(model, input, signal, budgets);
  signal.throwIfAborted();
  const { draftId } = await publishingWritingPlans.recordDraft(job, draft).catch(recoverDatabase);
  await complete(draftId);
}

async function executeJob(job: ClaimedJob, signal: AbortSignal) {
  const preparingPublication = job.kind === 'publication_prepare';
  const managedPublication = preparingPublication || job.kind === 'publication' || job.kind === 'publication_verify';
  const previewingKnowledge = job.kind === 'knowledge_preview';
  const modelPreview = job.kind === 'knowledge_analysis' || job.kind === 'memory_tidy' || job.kind === 'publication_writing';
  let runtime: ReturnType<typeof createAgentExecution> | undefined;
  let verification: ExecutionCheckpoint['verification'];
  try {
    if (job.kind === 'close') { await closeJob(job, signal); return; }
    // Explicit startup can resume with the original create key. Page commands
    // still pass through the separate interrupted-delivery check below.
    if (job.kind === 'tool' && job.payload.name === BROWSER_START_JOB) {
      await repo.completeJob(job, await browsers.start(job, signal));
      return;
    }
    if (previewingKnowledge) {
      if (!await activeActor(job)) throw new AppError('external_access_revoked', '原接入已撤销或过期。', 403);
      await runKnowledgePreviewJob(knowledgePreview, browsers, repo, job, knowledgeProxyId, signal);
      return;
    }
    if (modelPreview) {
      if (!await activeActor(job)) throw new AppError('external_access_revoked', '原接入已撤销或过期。', 403);
      if (job.kind === 'memory_tidy') await runMemoryTidy(job, signal);
      else if (job.kind === 'publication_writing') await runPublicationWriting(job, signal);
      else await runKnowledgeAnalysis(job, signal);
      return;
    }
    let journal: ExecutionCheckpoint | undefined;
    const continuation = z.object({ continuationOf: z.uuid().optional() }).parse(job.payload);
    if (job.kind === 'agent' && executions) {
      const candidate = createAgentExecution(executions, repo, browsers, job, signal, continuation.continuationOf);
      if (await candidate.get()) { runtime = candidate; journal = await candidate.load(); }
    }
    verification = journal?.verification;
    if (job.externalPageOpenPhase === 'dispatched' ||
        job.recovered && !journal?.checkpoint && !journal?.interrupted && !await browsers.canRecoverImplicitStart(job)) {
      await repo.completeJob(job, { ok: false, code: 'device_command_unconfirmed', text: '原进程中断。请核对页面，避免重放原操作。' },
        { failed: true, ...(job.kind === 'agent' || managedPublication ? { taskStatus: 'unknown', summary: '原执行进程中断，操作结果待核对。' } : {}) });
      return;
    }
    if (!await activeActor(job)) throw new AppError('external_access_revoked', '原接入已撤销或过期。', 403);
    if (preparingPublication) {
      await runPublishingPreparation(publishing, browsers, job, signal);
      return;
    }
    if (job.kind === 'tool') {
      const { name, args } = toolPayload.parse(job.payload);
      // 手动会话的内嵌接管使用坐标/键盘工具：只对 manual_session 任务开放，且不进入公开目录。
      const manualControl = job.task.purpose === 'manual_session' &&
        (name === 'manual_frame' || name === 'manual_input');
      if (!manualControl) validatePublicBrowserTool(name, args);
      await repo.assertExternalWriteAllowed(job);
      const result = await browsers.execute(job, name, args, signal);
      await repo.completeJob(job, result, { failed: !result.ok });
      return;
    }
    if (managedPublication) {
      const { result, status, summary } = await runPublishingJob(publishing, browsers, job, signal);
      await repo.completeJob(job, { ok: status === 'done', ...result, summary }, { failed: status !== 'done', taskStatus: status, summary });
      return;
    }
    const references = z.object({
      projectIds: z.array(z.uuid()).max(10).optional(), memoryGroupIds: z.array(z.uuid()).max(10).optional(),
      modelId: z.uuid().optional(), modelRevision: z.number().int().positive().optional(),
      taskModeId: z.string().max(128).optional(),
      scheduleLoop: scheduleLoopSource.optional(),
    }).parse(job.payload);
    const taskMode = references.taskModeId === undefined ? undefined : getTaskMode(references.taskModeId);
    if (taskMode === null || references.taskModeId === '') throw new AppError('task_mode_invalid', '当前任务模式不可用。', 409);
    const scheduleLoop = references.scheduleLoop;
    let finalizeOnly = false;
    if (scheduleLoop) {
      if (taskMode?.id !== DOUYIN_LOOP_MODE) throw new AppError('schedule_loop_invalid', '此任务无法运行刷抖音循环。', 409);
      if (!runtime) throw new AppError('schedule_loop_checkpoint_required', '刷抖音循环需要先配置任务检查点密钥。', 503);
      if (!verification && !await automation.loopActive(job, scheduleLoop)) {
        if (!completedScheduleLoopBoundary(journal)) throw new AppError('task_cancelled', '所属抖音计划已停止循环。', 409);
        finalizeOnly = true;
      }
    }
    const execution = runtime && journal ? await runtime.prepare(journal, { finalizeOnly }) : undefined;
    if (execution === null) return;
    const finishAgent = (outcome: { status: TerminalStatus; summary: string }) => repo.completeJob(job,
      { ok: outcome.status === 'done', summary: outcome.summary },
      { failed: outcome.status !== 'done', taskStatus: outcome.status, summary: outcome.summary, requireActiveExecution: Boolean(runtime) });
    if (finalizeOnly) {
      if (!execution) throw new AppError('task_checkpoint_invalid', '原循环缺少可收尾的检查点。', 409);
      await finishAgent(await finalizeStoppedScheduleLoop(execution, signal, (type, data) => repo.appendEvent(job, type, data)));
      return;
    }
    if (!browserRuntime.configured()) throw new AppError('cloud_browser_unavailable', '请配置百智云 API 凭据。', 503);
    const collect = await collection.executionFor(job);
    if (collect?.stopRequested) throw new AppError('task_cancelled', '采集任务已请求停止。', 409);
    if (scheduleLoop) {
      if (collect) throw new AppError('schedule_loop_invalid', '此任务无法运行刷抖音循环。', 409);
      if (!verification) await assertActiveScheduleLoop(job, scheduleLoop, automation);
    }
    if ((references.modelId !== undefined) !== (references.modelRevision !== undefined)) {
      throw new AppError('model_connection_invalid', '任务缺少绑定的模型连接版本。', 409);
    }
    const selected = references.modelId ? await modelSettings?.resolveForRun(job.orgId, references.modelId, references.modelRevision) : undefined;
    const model = createJobModel(job, references.modelId ? selected : deploymentModel, collect ? 'collection' : 'agent');
    if (!model) throw new AppError('model_unavailable', '任务选择的模型连接当前不可用。', 503);
    const context = !continuation.continuationOf && (references.projectIds?.length || references.memoryGroupIds?.length)
      ? await knowledge.taskContext({ orgId: job.orgId, actorId: job.actorId, role: 'admin' }, references) : '';
    const inherited = continuation.continuationOf ? journal?.checkpoint : undefined;
    const taskTokenBudget = selected?.tokenBudget ?? tokenBudget;
    const limits = continuationLimits(inherited, continuation.continuationOf ? job.taskId : undefined, taskTokenBudget, maxSteps);
    const webSearch = !collect && !verification && !job.task.purpose && (await searchSettings.get(job.orgId)).enabled;
    if (!verification) {
      const music = !collect && !job.task.purpose &&
        (taskMode ?? resolveTaskMode({ task: job.task.goal })).id === MIAOXIANG_TASK_MODE;
      await browsers.reserve(job, undefined, music ? { site: MIAOXIANG_SITE, wait: true } : undefined);
    }
    if (taskMode) await repo.appendEvent(job, 'agent.mode', { taskModeId: taskMode.id, name: taskMode.label });
    if (selected) await repo.appendEvent(job, 'agent.model', { modelId: selected.id, revision: selected.revision, model: selected.model });
    const outcome = await runAgent({
      goal: job.task.goal, model, signal, maxSteps: limits.maxSteps,
      tokenBudget: Math.min(limits.tokenBudget, scheduleLoop?.tokenBudget ?? limits.tokenBudget),
      maxContextTokens: selected?.maxContextTokens, requestMaxTokens: selected?.requestMaxTokens, readOnly: Boolean(collect || verification), context,
      execution, webSearch, taskModeId: taskMode?.id, ...(continuation.continuationOf && !verification ? {
        continuationId: job.taskId, continuationPrompt: job.task.goal,
      } : {}),
      ...(scheduleLoop && !verification ? { loop: scheduleLoopHooks(job, scheduleLoop, signal, automation, repo, browsers) } : {}),
      execute: async (name, args, activeSignal, delivery): Promise<ToolResult> => {
        try {
          const gate = delivery && runtime?.gate(name, delivery);
          if (name === webSearchName && webSearch) {
            return await browsers.search(job, webSearchArgs.parse(args), {
              settings: () => searchSettings.get(job.orgId),
              async assertActive() {
                const control = await runtime?.get();
                if (control && control.phase !== 'active') throw new AppError('task_execution_changed', '当前任务已暂停搜索。', 409);
              },
            }, activeSignal, gate);
          }
          validatePublicBrowserTool(name, args);
          if (verification) return await browsers.executeVerification(job, verification.sessionId, name, args, activeSignal, gate);
          if (collect) await checkCollectionTool(job, collect, name, args, activeSignal);
          const result = await browsers.execute(job, name, args, activeSignal, collect?.allowedHosts, gate);
          if (collect && result.ok) {
            const value = result.data;
            const urls = Array.isArray(value) ? value.map(entry => entry?.url) : value && typeof value === 'object' && 'url' in value ? [value.url] : [];
            for (const url of urls) if (typeof url === 'string' && url !== 'about:blank') validateCollectionUrl(url, collect.allowedHosts);
          }
          return result;
        }
        catch (error) {
          if (activeSignal.aborted || error instanceof RetryJob || runtime?.propagates(error) ||
              error instanceof AppError && browserBudgetDenied(error.code)) throw error;
          return { ok: false, ...describe(error) };
        }
      },
      event: (type, data) => repo.appendEvent(job, type, data),
    });
    await finishAgent(outcome);
  } catch (error) {
    if (error instanceof RetryJob && error.rejectedBrowserCreateKey) {
      // The supplier confirmed that this create never started. Record that fact
      // even when stop or pause arrived while its response was in flight.
      await repo.deferJob(job, error.seconds, error.browserWaitReason, error.rejectedBrowserCreateKey);
      return;
    }
    if (stop.signal.aborted) return;
    let failure = signal.aborted ? signal.reason : error;
    if (job.kind === 'agent' && failure instanceof ModelRateLimitError) {
      try { if (await repo.deferModelJob(job, failure.retryAfterSeconds)) return; }
      catch (stateError) { failure = stateError; }
    } else if (runtime && !signal.aborted && !['lease_lost','worker_lease_lost','task_cancelled','task_closing'].includes(describe(failure).code)) {
      try { if (await runtime.settle(failure)) return; }
      catch (stateError) { failure = stateError; }
    }
    if (failure instanceof RetryJob) { await repo.deferJob(job, failure.seconds, failure.browserWaitReason); return; }
    const result = describe(failure);
    if (result.code === 'worker_lease_lost' || result.code === 'lease_lost') {
      await browsers.disconnect(job.taskId);
      return;
    }
    if (job.kind === 'close') {
      await browsers.disconnect(job.taskId);
      await repo.deferJob(job, browserReleaseRetrySeconds, 'release_confirmation');
      return;
    }
    const cancelled = ['task_cancelled', 'task_closing', 'external_access_revoked'].includes(result.code);
    if (cancelled && runtime && (await runtime.reconcileCancellation()).phase === 'verification_required') {
      await browsers.disconnect(job.taskId);
      await repo.completeJob(job, { ok: false, code: 'device_command_unconfirmed', text: unconfirmedStop },
        { failed: true, taskStatus: 'unknown', summary: unconfirmedStop });
      return;
    }
    const outcome: TerminalStatus = cancelled ? 'cancelled' : verification ? 'unknown' : 'failed';
    await repo.completeJob(job, { ok: false, ...result }, {
      failed: true, ...(previewingKnowledge || modelPreview || managedPublication || job.kind === 'agent' ||
          result.code === 'external_access_revoked' || browserBudgetDenied(result.code)
        ? { taskStatus: outcome, summary: result.text } : {}),
    });
  }
}

function startJob(job: ClaimedJob) {
  const controller = new AbortController();
  let checking = false;
  const watcher = job.kind === 'close' ? undefined : setInterval(async () => {
    if (checking || controller.signal.aborted) return;
    checking = true;
    try {
      if (await repo.cancellationRequested(job)) controller.abort(new AppError('task_cancelled', '任务已请求停止。', 409));
      else if (!await activeActor(job)) controller.abort(new AppError('external_access_revoked', '原接入已撤销或过期。', 403));
    } catch {
      controller.abort(new AppError('worker_lease_lost', '执行归属已变更。', 409));
    } finally { checking = false; }
  }, 1500);
  const promise = executeJob(job, controller.signal).catch(async error => {
    console.error('worker_job_failed', job.kind, error instanceof AppError ? error.code : 'execution_failed');
    await browsers.disconnect(job.taskId);
  }).finally(() => {
    if (watcher) clearInterval(watcher);
    active.delete(job.id);
  });
  active.set(job.id, { taskId: job.taskId, controller, promise });
}

let lastHeartbeat = 0, lastSweep = 0, lastAssetSweep = 0, lastKnowledgeSweep = 0, lastGoalPolish = 0;
let runtimeReport: Promise<void> | undefined;
let billingCheck: Promise<void> | undefined;
let maintenance: Promise<void> | undefined;
let goalPolish: Promise<void> | undefined;

async function maintain(now: number) {
  const run = async (step: () => Promise<unknown>) => {
    if (!stop.signal.aborted) await step().catch(() => console.error('worker_maintenance_failed'));
  };
  await run(() => repo.enqueueIdleClosures(idleSeconds));
  await run(() => publishing.reconcileInterrupted());
  await run(() => publishing.revokeInactiveManagedGrants());
  await run(() => publishingWritingPlans.maintain());
  await run(() => publishingPlanRuns.maintain({ browserConfigured: browserRuntime.configured(), handoffConfigured: Boolean(executions) },
    (principal, taskId, requestId) => repo.enqueue(principal, taskId, {
      kind: 'close', requestId, payload: { status: 'cancelled', summary: '稿件批次已请求停止。' },
    })));
  if (now - lastKnowledgeSweep >= 60_000) {
    await run(() => knowledgePreview.pruneExpired());
    await run(() => knowledgeAnalysis.pruneExpired());
    await run(() => memoryTidy.maintain());
    await run(() => goalPolishes.maintain());
    lastKnowledgeSweep = now;
  }
  if (assets && now - lastAssetSweep >= 60_000) {
    const store = assets;
    await run(() => store.collectGarbage());
    if (externalKb) await run(() => externalKb.collectGarbage());
    lastAssetSweep = now;
  }
  await run(() => automation.dispatchDue((input, principal, client) => {
    if (input.scheduleLoop && !executions) {
      throw new AppError('schedule_loop_checkpoint_required', '刷抖音循环需要先配置任务检查点密钥。', 409);
    }
    return repo.createTask(principal, input, client);
  }));
  await run(() => collection.dispatchPending((input, principal) => repo.createTask(principal, input), {
    stopTask: (principal, taskId, requestId) => repo.enqueue(principal, taskId, {
      kind: 'close', requestId, payload: { status: 'cancelled', summary: '采集批次已请求停止。' },
    }),
  }));
}
const deployment = await acquireDeploymentLock(databaseUrl, {
  objects: { directory: assetDirectory },
  onLost: () => {
    console.error('deployment_lock_lost');
    process.exit(1);
  },
});
for (const name of ['SIGINT', 'SIGTERM'] as const) {
  process.once(name, () => {
    stop.abort();
    for (const { controller } of active.values()) controller.abort();
    void browsers.disconnectAll();
  });
}
console.log('Baizhi worker ready');
try {
  while (!stop.signal.aborted) {
    try {
      const now = Date.now();
      if (now - lastHeartbeat >= WORKER_HEARTBEAT_INTERVAL_MS) {
        await repo.heartbeat(workerId, leaseSeconds, [...active.values()].map(job => job.taskId));
        lastHeartbeat = now;
        if (!runtimeReport && !stop.signal.aborted) {
          runtimeReport = workerRuntime.report(workerId, { connectionLimit, activeJobs: active.size, browserConfigured: browserRuntime.configured() })
            .catch(() => console.error('worker_runtime_unavailable')).finally(() => { runtimeReport = undefined; });
        }
      }
      if (stop.signal.aborted) break;
      if (!goalPolish && now - lastGoalPolish >= 1000) {
        lastGoalPolish = now;
        goalPolish = runGoalPolish().catch(() => console.error('worker_goal_polish_failed')).finally(() => { goalPolish = undefined; });
      }
      if (now - lastSweep >= 5000) {
        // 页面保存的凭据在数秒内生效，不需要重启 Worker。
        await browserRuntime.refresh().catch(() => console.error('worker_browser_credential_unavailable'));
        if (!maintenance) maintenance = maintain(now).finally(() => { maintenance = undefined; });
        const currentProvider = browserRuntime.provider();
        if (currentProvider && !billingCheck) {
          billingCheck = repo.claimBillingChecks().then(async rows => {
            await Promise.allSettled(rows.map(async ({ taskId, sessionId }) => {
              const details = await currentProvider.getRun(sessionId, stop.signal);
              if (details.status === 'released' || details.status === 'failed') await repo.updateBilling(taskId, sessionId, details);
            }));
          }).catch(() => console.error('worker_billing_check_failed')).finally(() => { billingCheck = undefined; });
        }
        lastSweep = now;
      }
      const job = active.size < connectionLimit
        ? await repo.claimJob(workerId, leaseSeconds, connectionLimit, { checkpointEnabled: Boolean(executions), providerLimit }) : null;
      if (job && !stop.signal.aborted) { startJob(job); continue; }
    } catch {
      if (Date.now() - lastHeartbeat > leaseSeconds * 1000 - 5000) {
        for (const { controller } of active.values()) controller.abort(new AppError('worker_lease_lost', '数据库租约未确认。', 409));
        await browsers.disconnectAll();
      }
      if (!stop.signal.aborted) console.error('worker_queue_unavailable');
    }
    await delay(350, undefined, { signal: stop.signal }).catch(() => {});
  }
} finally {
  try {
    await runtimeReport;
    await workerRuntime.withdraw(workerId).catch(() => console.error('worker_runtime_unavailable'));
    await browsers.disconnectAll();
    await Promise.allSettled([...active.values()].map(item => item.promise));
    await Promise.allSettled([billingCheck, maintenance, goalPolish]);
    await pool.end();
  } finally {
    await deployment.close();
  }
}
