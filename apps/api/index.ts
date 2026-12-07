import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { extname, resolve, sep } from 'node:path';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { z, ZodError } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import { appFeatures, featureDisabledMessage, resolveAppEdition } from '../../packages/contracts/edition.ts';
import type { AppFeature } from '../../packages/contracts/edition.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { API_DB_POOL_SIZE, integerEnv, requiredEnv } from '../../packages/contracts/runtime.ts';
import { BROWSER_DEPLOYMENT_LIMIT, DEFAULT_CAPYBROWSER_PROVIDER_LIMIT } from '../../packages/contracts/browser-capacity.ts';
import { BrowserCredentialStore, browserCredentialKey } from '../../packages/domain/browser-settings/index.ts';
import { createBrowserProviderRuntime } from '../../packages/browser/credential-runtime.ts';
import { quoteBrowserEgress } from '../../packages/browser/budget-quote.ts';
import { Repository } from '../../packages/storage/index.ts';
import { WorkerRuntimeStore } from '../../packages/storage/worker-runtime.ts';
import { acquireDeploymentLock } from '../../packages/storage/deployment-lock.ts';
import { readDeploymentMetrics } from '../../packages/storage/metrics.ts';
import { renderMetrics } from './metrics.ts';
import { bearerFrom, createAuth, DEFAULT_LOGIN_SESSION_HOURS } from './auth.ts';
import { ExternalAccess } from '../../packages/storage/access.ts';
import { accessRoutes } from './access-routes.ts';
import { attemptNumber, catalog, delegatedTaskApiInput, dispatch, id, idempotencyKey, taskInput, terminal } from './external.ts';
import { handleMcp } from './mcp.ts';
import { handleBrowserObserverMcp } from './browser-observer-mcp.ts';
import { browserManagement } from './browser-management.ts';
import { browserCredentialRoutes } from './browser-credential.ts';
import { manualSessionRoutes } from './manual-sessions.ts';
import { browserRuns } from './browser-runs.ts';
import { searchTasks } from './task-search.ts';
import { streamTaskEvents } from './task-events.ts';
import { browserCapacitySettings, browserCapacityView } from './browser-capacity.ts';
import { browserBudgetSettings } from './browser-budget.ts';
import { BrowserBudgetStore } from '../../packages/domain/browser-budget/index.ts';
import { browserSearchSettings } from './browser-search.ts';
import { externalModelSettings } from './external-model-settings.ts';
import { delegatedModelAvailable, ExternalModelSettingsStore } from '../../packages/domain/external-model/index.ts';
import { BrowserSearchSettingsStore } from '../../packages/domain/browser-search/index.ts';
import { browserObservation } from './browser-observation.ts';
import { taskBrowserDownloads, withBrowserDownloadTransfer } from './browser-downloads.ts';
import { AutomationStore } from '../../packages/domain/automation/index.ts';
import { GoalPolishStore } from '../../packages/domain/automation/goal-polish.ts';
import { automationRoutes } from './automation.ts';
import { goalPolishRoutes } from './goal-polish.ts';
import { CollectionStore } from '../../packages/domain/collection/index.ts';
import { collectionRoutes } from './collection.ts';
import { PublishingStore } from '../../packages/domain/publishing/store/store.ts';
import { publishingRoutes } from './publishing.ts';
import { publishingPlanRunRoutes } from './publishing-plan-runs.ts';
import { PublishingPlanRuns } from '../../packages/domain/publishing/store/plan-runs.ts';
import { publishingWritingRoutes } from './publishing-writing.ts';
import { publishingPresetRoutes } from './publishing-presets.ts';
import { PublishingWritingPlans } from '../../packages/domain/publishing/store/writing-plans.ts';
import { PublishingWritingPresets } from '../../packages/domain/publishing/store/writing-presets.ts';
import { publishingBackupRoutes } from './publishing-backup.ts';
import { PublishingBackupStore } from '../../packages/domain/operations/publishing-backup.ts';
import { maxPublishingBackupBytes } from '../../packages/domain/operations/publishing-manifest.ts';
import { AssetRepository, DiskAssetObjects, ASSET_MAX_BYTES } from '../../packages/domain/assets/index.ts';
import { assetRoutes } from './assets.ts';
import { taskContinuationRoute } from './task-continuation.ts';
import { assetBackupRoutes } from './asset-backup.ts';
import { AssetRestoreStore } from '../../packages/domain/operations/asset-restore.ts';
import { maxAssetArchiveBytes } from '../../packages/domain/operations/asset-archive.ts';
import { OperationsImportStore, OperationsStore } from '../../packages/domain/operations/index.ts';
import { operationsRoutes } from './operations.ts';
import { libraryBackupRoutes } from './library-backup.ts';
import { LibraryBackupStore } from '../../packages/domain/operations/library.ts';
import { maxLibraryBackupBytes } from '../../packages/domain/operations/library-manifest.ts';
import { maxBackupBytes } from '../../packages/domain/operations/manifest.ts';
import { KnowledgeRepository } from '../../packages/domain/knowledge/index.ts';
import { knowledgeRoutes } from './knowledge.ts';
import { KnowledgeAnalysisStore } from '../../packages/domain/knowledge/analysis.ts';
import { knowledgeAnalysisRoutes } from './knowledge-analysis.ts';
import { MemoryTidyStore } from '../../packages/domain/knowledge/memory-tidy.ts';
import { memoryTidyRoutes } from './memory-tidy.ts';
import { knowledgeWebPreviewRoutes } from './knowledge-web-preview.ts';
import { KnowledgePreviewStore } from '../../packages/domain/knowledge/web-preview.ts';
import { knowledgePreviewProxyId } from '../../packages/domain/knowledge/web-preview-policy.ts';
import { ExternalKnowledgeRepository } from '../../packages/domain/external-kb/index.ts';
import { externalKbRoutes } from './external-kb.ts';
import { getSiteRules, getTaskMode, listSiteRules, listTaskModes } from '../../packages/domain/site-rules/index.ts';
import { configuredModelSettings } from '../../packages/domain/model-settings/environment.ts';
import { modelSettingsRoutes } from './model-settings.ts';
import { ModelBudgetStore } from '../../packages/domain/model-budget/index.ts';
import { modelBudgetSettings, modelRequestHistory } from './model-budget.ts';
import { TaskExecutionStore } from '../../packages/domain/task-execution/index.ts';
import { TaskHandoffStore } from '../../packages/domain/task-execution/handoff.ts';
import { TaskEgressStore } from '../../packages/domain/task-execution/egress.ts';
import { createHumanControl } from '../../packages/browser/human-control.ts';
import { requestTaskControl, taskVerificationRoute } from './task-execution.ts';

const databaseUrl = requiredEnv('DATABASE_URL');
const pool = new Pool({ connectionString: databaseUrl, max: integerEnv('API_DB_POOL_SIZE', API_DB_POOL_SIZE.default, 1, API_DB_POOL_SIZE.max), connectionTimeoutMillis: 5000 });
pool.on('error', () => console.error('api_database_unavailable'));
const repo = new Repository(pool);
const workerRuntime = new WorkerRuntimeStore(pool);
const access = new ExternalAccess(pool);
const collection = new CollectionStore(pool);
const assetDirectory = process.env.ASSET_OBJECT_DIRECTORY?.trim();
const objects = assetDirectory ? new DiskAssetObjects(assetDirectory) : undefined;
const assets = objects ? new AssetRepository(pool, objects) : undefined;
const publishing = new PublishingStore(pool, assets);
const publishingPlanRuns = new PublishingPlanRuns(pool, publishing);
const operations = new OperationsStore(pool);
const operationsImport = new OperationsImportStore(pool);
const libraryBackup = new LibraryBackupStore(pool);
const knowledge = new KnowledgeRepository(pool);
const knowledgeAnalyses = new KnowledgeAnalysisStore(pool);
const memoryTidies = new MemoryTidyStore(pool);
const knowledgePreviews = new KnowledgePreviewStore(pool);
const knowledgeProxyId = knowledgePreviewProxyId(process.env.KNOWLEDGE_WEB_PROXY_ID?.trim());
const publishingBackup = new PublishingBackupStore(pool, publishing, assets);
const assetRestore = assets ? new AssetRestoreStore(pool, assets) : undefined;
const externalOrigins = process.env.EXTERNAL_KB_ALLOWED_ORIGINS?.split(/[\s,]+/).filter(Boolean) ?? [];
const externalKb = objects && externalOrigins.length ? new ExternalKnowledgeRepository(pool, {
  objects, allowedOrigins: externalOrigins, encryptionKey: process.env.EXTERNAL_KB_ENCRYPTION_KEY?.trim() || undefined,
}) : undefined;
const opsSessionSecret = process.env.OPS_SESSION_SECRET?.trim();
const opsProductSlug = process.env.OPS_PRODUCT_SLUG?.trim() || 'cloud-browser';
const opsRequiredScope = process.env.OPS_REQUIRED_SCOPE?.trim() || 'cloud.use';
const frameAncestors = process.env.APP_FRAME_ANCESTORS?.trim() || "'self' http://127.0.0.1:5173";
const edition = resolveAppEdition(process.env.APP_EDITION);
const features = appFeatures(edition);
// 监控端点默认关闭；配置至少 24 字节的令牌后，只有带该 Bearer 的抓取才能读取。
const metricsToken = process.env.METRICS_TOKEN?.trim() || '';
if (metricsToken && metricsToken.length < 24) throw new Error('METRICS_TOKEN 至少需要 24 字节。');
const auth = createAuth({
  password: requiredEnv('APP_ADMIN_PASSWORD'),
  signingKey: requiredEnv('APP_SESSION_SECRET'),
  loginSessionHours: integerEnv('APP_LOGIN_SESSION_HOURS', DEFAULT_LOGIN_SESSION_HOURS, 1, 90 * 24),
  externalToken: process.env.EXTERNAL_ACCESS_TOKEN?.trim(),
  secure: process.env.APP_COOKIE_SECURE === '1',
  publicOrigin: process.env.APP_PUBLIC_ORIGIN?.trim(),
  opsSecret: opsSessionSecret,
  opsProduct: opsProductSlug,
  opsScope: opsRequiredScope,
});
const browserKey = process.env.CAPYBROWSER_API_KEY?.trim();
const browserBudget = new BrowserBudgetStore(pool);
const browserSearch = new BrowserSearchSettingsStore(pool);
// 云浏览器凭据可以在「运行配置」里保存：数据库优先，环境变量作为回退。
const browserSettingsSecret = process.env.BROWSER_SETTINGS_SECRET?.trim();
const browserCredentials = new BrowserCredentialStore(pool, {
  envKey: browserKey,
  ...(browserSettingsSecret ? { encryptionKey: browserCredentialKey(browserSettingsSecret) } : {}),
});
const browserRuntime = createBrowserProviderRuntime(browserCredentials);
await browserRuntime.refresh().catch(() => console.error('browser_credential_unavailable'));
const browserProviderLimitValue = () => browserConfiguredNow()
  ? integerEnv('CAPYBROWSER_PROVIDER_LIMIT', DEFAULT_CAPYBROWSER_PROVIDER_LIMIT, 1, BROWSER_DEPLOYMENT_LIMIT) : null;
const deploymentModelConfigured = Boolean(process.env.MODEL_API_URL?.trim() && process.env.MODEL_NAME?.trim() &&
  (process.env.MODEL_API_KEY?.trim() || process.env.MODEL_CONFIGURED === '1'));
const modelSettings = configuredModelSettings(pool);
const modelBudget = new ModelBudgetStore(pool);
async function validateSelectedModel(principal: Principal, model: { id: string; revision: number }, client?: PoolClient, lock = false) {
  const selected = await modelSettings?.get(principal, model.id, client, lock);
  if (!selected?.selectable) throw new AppError('model_unavailable', '所选模型连接当前不可用。', 409);
  if (selected.revision !== model.revision) throw new AppError('model_connection_changed', '所选模型连接已更新，请刷新后重试。', 409);
}
const delegatedModel = { defaultEnabled: process.env.ALLOW_EXTERNAL_MODEL === '1', modelConfigured: deploymentModelConfigured,
  validateModel: (principal: Principal, model: { id: string; revision: number }, client?: PoolClient) =>
    validateSelectedModel(principal, model, client, Boolean(client)) };
const externalModel = new ExternalModelSettingsStore(pool, delegatedModel.defaultEnabled, delegatedModel.validateModel);
const publishingPresets = new PublishingWritingPresets(pool);
const publishingWritingPlans = new PublishingWritingPlans(pool, publishing, {
  browserConfigured: () => browserRuntime.configured(), presets: publishingPresets,
  async validateModel(principal, model, client) {
    if (model) return validateSelectedModel(principal, model, client);
    if (!deploymentModelConfigured) throw new AppError('model_unavailable', '请选择工作区模型，或配置部署模型 API。', 503);
  },
});
const automation = new AutomationStore(pool, { validateModel: validateSelectedModel });
const goalPolishes = new GoalPolishStore(pool);
const checkpointSecret = process.env.TASK_EXECUTION_SECRET?.trim();
const executions = checkpointSecret ? new TaskExecutionStore(pool, { encryptionKey: checkpointSecret }) : undefined;
// These two stores capture the provider instance, so rebuild them whenever the
// credential changes instead of at boot only.
let handoffs: TaskHandoffStore | undefined;
let egressSwitches: TaskEgressStore | undefined;
function bindBrowserStores(instance = browserRuntime.provider()) {
  handoffs = executions && instance ? new TaskHandoffStore(pool, createHumanControl(instance)) : undefined;
  egressSwitches = instance ? new TaskEgressStore(pool, instance, {
    quoteEgress: (line, signal) => quoteBrowserEgress(instance, line, signal),
  }) : undefined;
}
bindBrowserStores();
const browserConfiguredNow = () => browserRuntime.configured();
const providerNow = () => browserRuntime.provider();
const dist = fileURLToPath(new URL('../web/dist/', import.meta.url));
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(body));
}

async function readBytes(req: IncomingMessage, limit: number, keepResponse = false) {
  let size = 0;
  const chunks: Buffer[] = [];
  const stream = (keepResponse ? req.iterator({ destroyOnReturn: false }) : req) as AsyncIterable<Buffer>;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new AppError('request_too_large', '请求体超过允许大小。', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const externalToolBodyLimit = 2 * 1024 * 1024;

async function readJson(req: IncomingMessage, limit = 512 * 1024) {
  const bytes = await readBytes(req, limit);
  try { return JSON.parse(bytes.toString('utf8') || '{}') as unknown; }
  catch { throw new AppError('invalid_json', '请求体须为有效 JSON。'); }
}

function timingSafeEqualString(left: string, right: string) {
  const a = createHash('sha256').update(left).digest();
  const b = createHash('sha256').update(right).digest();
  return timingSafeEqual(a, b);
}

function requireAuth(principal: Principal | undefined) {
  if (!principal) throw new AppError('auth_required', '请登录工作台或提供外部接入令牌。', 401);
  return principal;
}

/** 关闭的能力直接当接口不存在：前端隐藏入口，手拼 URL 也拿不到数据。 */
function requireFeature(feature: AppFeature) {
  if (features[feature]) return;
  throw new AppError('feature_disabled', featureDisabledMessage(feature), 404);
}

async function serveWeb(req: IncomingMessage, res: ServerResponse, pathname: string) {
  let candidate: string;
  try { candidate = resolve(dist, '.' + decodeURIComponent(pathname)); } catch { return false; }
  if (candidate !== resolve(dist) && !candidate.startsWith(resolve(dist) + sep)) return false;
  if (!extname(candidate)) candidate = resolve(dist, 'index.html');
  const file = await stat(candidate).catch(() => null);
  if (!file?.isFile()) return false;
  res.writeHead(200, {
    'content-type': mime[extname(candidate)] ?? 'application/octet-stream',
    'content-length': file.size, 'cache-control': candidate.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    // 只有统一工作台可以嵌本产品；不允许时浏览器直接白屏，而不是静默加载。
    'content-security-policy': `frame-ancestors ${frameAncestors}`,
  });
  if (req.method === 'HEAD') res.end();
  else createReadStream(candidate).on('error', () => res.destroy()).pipe(res);
  return true;
}

async function handleRequest(req: IncomingMessage, res: ServerResponse) {
  try {
    const method = req.method, url = new URL(req.url ?? '/', 'http://localhost');
    const { pathname } = url;
    if (method === 'POST' || method === 'PATCH' || method === 'DELETE') auth.checkOrigin(req);
    const bearer = bearerFrom(req);
    if (pathname === '/mcp/admin') {
      requireFeature('onboarding');
      const observer = await access.authenticateBrowserObserver(bearer);
      if (!observer) throw new AppError('browser_observer_token_required', '请提供已批准的云浏览器只读接入令牌。', 401);
      if (method !== 'POST') { res.setHeader('allow', 'POST'); return json(res, 405, { error: { code: 'method_not_allowed', message: 'MCP 使用 POST。' } }); }
      return await handleBrowserObserverMcp(req, res, await readJson(req, externalToolBodyLimit), observer, { repo, workerRuntime, browserProviderLimit: browserProviderLimitValue() });
    }
    const principal = auth.principal(req) ?? (bearer.startsWith('jaryn_agent_') ? await access.authenticate(bearer) : undefined);
    if (/^\/api\/(?:mcp\/keys|agent\/(?:connect|requests|approved))(?:\/|$)/.test(pathname)) {
      requireFeature('onboarding');
      const result = await accessRoutes({ access, repo, url, pathname, method, principal, bearer, body: () => readJson(req) });
      if (result) return json(res, result.status, result.data);
    }
    if (method === 'GET' && pathname === '/healthz') {
      // 给统一工作台和容器编排用的轻量探针：不查库，避免数据库抖动时把产品判死。
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      });
      return res.end('{"ok":true}');
    }
    if (method === 'GET' && pathname === '/metrics') {
      // 未配置令牌时端点不存在，避免默认暴露部署内的队列与账单计数。
      if (!metricsToken) return json(res, 404, { error: { code: 'metrics_disabled', message: '未启用监控端点。' } });
      if (!bearerFrom(req) || !timingSafeEqualString(bearerFrom(req), metricsToken)) {
        res.setHeader('www-authenticate', 'Bearer');
        return json(res, 401, { error: { code: 'metrics_token_required', message: '请提供监控抓取令牌。' } });
      }
      const text = renderMetrics(await readDeploymentMetrics(pool));
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(text);
    }
    if (method === 'GET' && pathname === '/health') {
      await repo.capacity();
      return json(res, 200, { ok: true });
    }
    if (method === 'GET' && pathname === '/api/agent/catalog') {
      // 内部形态不提供外部模型委托，目录里也不再出现 agent_run。
      const settings = features.onboarding && principal ? await externalModel.get(principal.orgId) : undefined;
      const available = Boolean(features.onboarding && principal && settings?.enabled && browserConfiguredNow() &&
        await delegatedModelAvailable(principal, settings.model, deploymentModelConfigured, delegatedModel.validateModel));
      return json(res, 200, catalog(browserConfiguredNow(), Boolean(settings?.enabled), available));
    }
    if (pathname === '/api/settings/external-model' && (method === 'GET' || method === 'PATCH')) {
      requireFeature('onboarding');
      const result = await externalModelSettings(externalModel, requireAuth(principal), method, () => readJson(req));
      return json(res, 200, result);
    }
    if (method === 'GET' && pathname === '/api/agent/site-packs') return json(res, 200, { sitePacks: listSiteRules() });
    const sitePack = /^\/api\/agent\/site-packs\/([a-z0-9-]+)$/.exec(pathname);
    if (method === 'GET' && sitePack) {
      const pack = getSiteRules(sitePack[1]);
      if (!pack) throw new AppError('site_pack_not_found', '未找到站点规则。', 404);
      return json(res, 200, { sitePack: pack });
    }
    if (method === 'GET' && pathname === '/api/task-modes') {
      requireAuth(principal);
      return json(res, 200, { modes: listTaskModes() });
    }
    if (method === 'GET' && pathname === '/agent-guide.md') {
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' });
      return res.end('# Baizhi 云浏览器工作台外部接口\n\n用 GET /api/agent/catalog 发现工具。用申请密钥作为 Bearer 调用 POST /api/agent/connect，正文提供 name。保存返回的 accessToken，用它访问 pollUrl 等待管理员审批。申请获批后，POST /api/agent/call 使用该 Bearer 令牌并携带 type 和 params。先登记 external.task.begin。用 external.task.start 可预先启动原会话，沿用 task.id 调用 agent.tool。已完成收尾的普通外部任务可用 external.task.resume 按当前 expectedAttempt 和稳定 requestId 开启新轮次，之后的操作提供新轮次的 expectedAttempt。任务结束时调用 external.task.end，也可用 external.task.stop 取消。普通外部任务可在结束时提供 items，逐项报告 title、status、可选的 url 和 note。通过 external.job.get 查询原动作回执，或用 external.task.get 核对 browser.status=released。browserWait.awaitingCreateReceipt=true 表示原收尾作业正在等待原创建回执。浏览器操作的 MCP 地址为 /mcp。单独获批的云浏览器运维只读令牌接入 /mcp/admin，通过工具目录查看容量、Worker 和浏览器运行查询。\n\n普通外部任务收到 externalWriteReview 后，用 read_page 或 query_elements 核对原页面。调用 task_verify_action 或 external.task.verify_action 登记原写动作 jobId、同轮次只读 readJobId 和 outcome（applied 或 not_applied），再用新的请求编号派发改动。第 2 轮起提供 expectedAttempt。直接结束任务仍会释放原会话，业务状态保留为 unknown。\n\n如管理员已开启外部模型委托，使用 agent.run 或 MCP agent_run 提交 title、goal 和 idempotencyKey，由管理员配置的模型执行。继续用原任务 ID 查询状态与释放，tasks_list 可按 mode=agent 查询已委托任务。\n');
    }
    if (pathname === '/mcp') {
      const caller = requireAuth(principal);
      if (caller.role !== 'external') throw new AppError('external_token_required', 'MCP 需要外部接入令牌。', 403);
      if (method !== 'POST') { res.setHeader('allow', 'POST'); return json(res, 405, { error: { code: 'method_not_allowed', message: 'MCP 使用 POST。' } }); }
      await handleMcp(req, res, await readJson(req, externalToolBodyLimit), repo, caller, browserConfiguredNow(), providerNow(),
        features.onboarding ? delegatedModel : undefined);
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/exchange') {
      // 内嵌在 baizhi-ops 时：5 分钟交接令牌 → 本产品 8 小时 Bearer。
      const exchanged = auth.exchange(bearer);
      const { cookie, ...body } = exchanged;
      res.setHeader('set-cookie', cookie);
      return json(res, 200, body);
    }
    if (method === 'POST' && pathname === '/api/auth/login') {
      const { password } = z.object({ password: z.string().min(1).max(2048) }).parse(await readJson(req));
      res.setHeader('set-cookie', auth.startSession(password));
      return json(res, 200, { authenticated: true });
    }
    if (method === 'POST' && pathname === '/api/auth/logout') {
      res.writeHead(204, { 'set-cookie': auth.endSession(), 'cache-control': 'no-store' });
      res.end();
      return;
    }
    if (method === 'GET' && pathname === '/api/session') return json(res, 200, { authenticated: principal?.role === 'admin' });
    if (method === 'GET' && pathname === '/api/status') {
      const caller = requireAuth(principal);
      const admin = caller.role === 'admin';
      const [savedModelReady, workspace] = await Promise.all([
        admin ? modelSettings?.hasSelectable(caller.orgId) : false,
        admin ? repo.workspaceBrowserCapacity(caller.orgId) : undefined,
      ]);
      const capacity = workspace ? { limit: workspace.deploymentLimit, used: workspace.deploymentUsed } : await repo.capacity();
      return json(res, 200, { browserConfigured: browserConfiguredNow(), modelConfigured: deploymentModelConfigured || Boolean(savedModelReady),
        deploymentModelConfigured, modelSettingsConfigured: Boolean(modelSettings),
        externalKbConfigured: Boolean(externalKb), capacity, edition, features,
        ...(workspace ? { workspaceCapacity: browserCapacityView(workspace, browserProviderLimitValue()) } : {}) });
    }
    if (pathname === '/api/settings/browser-credential') {
      const result = await browserCredentialRoutes(
        { store: browserCredentials, runtime: browserRuntime, rebind: () => bindBrowserStores() },
        requireAuth(principal), method, pathname, () => readJson(req));
      if (result) return json(res, result.status, result.data);
    }
    if (method === 'GET' && pathname === '/api/settings/browser-runtime') {
      const caller = requireAuth(principal);
      if (caller.role !== 'admin') throw new AppError('permission_denied', '调度状态仅向工作台管理员开放。', 403);
      return json(res, 200, { runtime: await workerRuntime.get(caller.orgId) });
    }
    if (pathname === '/api/settings/browser-capacity' && (method === 'GET' || method === 'PATCH')) {
      return json(res, 200, await browserCapacitySettings(repo, requireAuth(principal), method, browserProviderLimitValue(), () => readJson(req)));
    }
    if (pathname === '/api/settings/browser-budget' && (method === 'GET' || method === 'PATCH')) {
      requireFeature('billing');
      return json(res, 200, await browserBudgetSettings(browserBudget, requireAuth(principal), method, () => readJson(req)));
    }
    if (pathname === '/api/settings/browser-search' && (method === 'GET' || method === 'PATCH')) {
      return json(res, 200, await browserSearchSettings(browserSearch, requireAuth(principal), method, () => readJson(req)));
    }
    if (pathname === '/api/settings/model-budget' && (method === 'GET' || method === 'PATCH')) {
      requireFeature('billing');
      return json(res, 200, await modelBudgetSettings(modelBudget, requireAuth(principal), method, () => readJson(req)));
    }
    if (method === 'GET' && pathname === '/api/settings/model-requests') {
      return json(res, 200, await modelRequestHistory(modelBudget, requireAuth(principal), url));
    }
    if (method === 'GET' && pathname === '/api/settings/model-cost') {
      requireFeature('billing');
      return json(res, 200, await modelBudget.getCost(requireAuth(principal)));
    }
    if (pathname === '/api/models' || pathname.startsWith('/api/models/')) {
      const caller = requireAuth(principal);
      if (caller.role !== 'admin') throw new AppError('permission_denied', '模型连接由工作台管理员管理。', 403);
      if (!modelSettings) throw new AppError('model_settings_unavailable', '请配置模型连接密钥和允许的模型 API 来源。', 503);
      const disconnected = new AbortController();
      res.once('close', () => disconnected.abort());
      const result = await modelSettingsRoutes(modelSettings, caller, method, url, () => readJson(req), disconnected.signal,
        connection => ({ reserve: estimate => modelBudget.reserve(caller.orgId, estimate, {
          source: 'connection_test', model: connection.model,
          connection: { id: connection.id, revision: connection.revision, name: connection.name },
          pricing: connection.pricing,
        }) }));
      if (res.destroyed) return;
      if (result?.status === 204) { res.writeHead(204); res.end(); return; }
      if (result) return json(res, result.status, result.data);
    }
    if (pathname.startsWith('/api/external-kb/')) {
      const caller = requireAuth(principal);
      if (caller.role !== 'admin') throw new AppError('permission_denied', '外部知识库由工作台管理员使用。', 403);
      if (!externalKb) throw new AppError('external_kb_unavailable', '请配置外部知识库允许访问的来源和私有素材目录。', 503);
      const result = await externalKbRoutes(externalKb, caller, method, url, () => readJson(req));
      if (result?.file) { res.writeHead(result.status, result.file.headers); res.end(result.file.bytes); return; }
      if (result?.status === 204) { res.writeHead(204); res.end(); return; }
      if (result) return json(res, result.status, result.data);
    }
    if (pathname.startsWith('/api/knowledge/') || pathname.startsWith('/api/memory/')) {
      const caller = requireAuth(principal);
      const analysis = await knowledgeAnalysisRoutes(knowledgeAnalyses, caller, method, url, () => readJson(req), {
        deploymentModelConfigured, validateSelectedModel,
      });
      if (analysis) return json(res, analysis.status, analysis.data);
      const tidy = await memoryTidyRoutes(memoryTidies, caller, method, url, () => readJson(req), {
        deploymentModelConfigured, validateSelectedModel,
      });
      if (tidy) return json(res, tidy.status, tidy.data);
      const preview = await knowledgeWebPreviewRoutes(knowledgePreviews, caller, method, url, () => readJson(req), providerNow() ? knowledgeProxyId : null);
      if (preview) return json(res, preview.status, preview.data);
      const result = await knowledgeRoutes(knowledge, caller, method, url, async () => {
        try { return JSON.parse((await readBytes(req, 12 * 1024 * 1024)).toString('utf8')) as unknown; }
        catch (error) {
          if (error instanceof AppError) throw error;
          throw new AppError('invalid_json', '请提供可读取的知识库 JSON。');
        }
      });
      if (result?.attachment) res.setHeader('content-disposition', 'attachment; filename="jaryn-knowledge.json"');
      if (result?.status === 204) { res.writeHead(204); res.end(); return; }
      if (result) return json(res, result.status, result.data);
    }
    if (pathname.startsWith('/api/operations/')) {
      const caller = requireAuth(principal);
      // 恢复与导入属于跨环境迁移能力；导出和审计保持可用。
      if (method === 'POST' && /^\/api\/operations\/(?:backup\/(?:preview|config-preview|config-apply)|library-backup\/(?:preview|apply))$/.test(pathname)) {
        requireFeature('migration');
      }
      const readBackupBody = (limit: number) => async () => {
        try { return JSON.parse((await readBytes(req, limit)).toString('utf8')) as unknown; }
        catch (error) {
          if (error instanceof AppError) throw error;
          throw new AppError('invalid_json', '请提供可读取的业务快照 JSON。');
        }
      };
      const snapshot = await libraryBackupRoutes(libraryBackup, caller, method, url, readBackupBody(maxLibraryBackupBytes + 1024 * 1024));
      if (snapshot?.attachment) res.setHeader('content-disposition', 'attachment; filename="jaryn-library-backup.json"');
      if (snapshot) return json(res, snapshot.status, snapshot.data);
      const result = await operationsRoutes(operations, operationsImport, caller, method, url, readBackupBody(maxBackupBytes + 1024 * 1024));
      if (result?.attachment) res.setHeader('content-disposition', 'attachment; filename="jaryn-cloud-web-backup.json"');
      if (result) return json(res, result.status, result.data);
    }
    if (pathname.startsWith('/api/publishing-backup/')) {
      const caller = requireAuth(principal);
      if (method === 'POST' && (/^\/api\/publishing-backup\/(?:preview|import)$/.test(pathname) ||
        /^\/api\/publishing-backup\/archives\/[^/]+\/restore(?:-preview)?$/.test(pathname))) {
        requireFeature('migration');
      }
      const large = pathname === '/api/publishing-backup/preview' || pathname === '/api/publishing-backup/import';
      const result = await publishingBackupRoutes(publishingBackup, caller, method, url, async () => {
        const limit = large ? maxPublishingBackupBytes + 64 * 1024 : 4096;
        if (Number(req.headers['content-length']) > limit) throw new AppError('request_too_large', '发文备份超过允许的上传大小。', 413);
        const bytes = await readBytes(req, limit, true);
        try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown; }
        catch { throw new AppError('invalid_json', '请提供可读取的发文备份 JSON。'); }
      });
      if (result?.attachment) res.setHeader('content-disposition', 'attachment; filename="jaryn-publishing-backup.json"');
      if (result) return json(res, result.status, result.data);
    }
    if (pathname.startsWith('/api/publishing/')) {
      const caller = requireAuth(principal);
      const presets = await publishingPresetRoutes(publishingPresets, caller, method, url, () => readJson(req));
      if (presets) return json(res, presets.status, presets.data);
      const writing = await publishingWritingRoutes(publishingWritingPlans, caller, method, url, () => readJson(req));
      if (writing) return json(res, writing.status, writing.data);
      const batch = await publishingPlanRunRoutes(publishingPlanRuns, caller, method, url, () => readJson(req),
        { browserConfigured: browserConfiguredNow(), handoffConfigured: Boolean(handoffs) });
      if (batch) return json(res, batch.status, batch.data);
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const result = await publishingRoutes(publishing, caller, method, url, () => readJson(req), browserConfiguredNow(),
        { provider: providerNow(), handoffConfigured: Boolean(handoffs), signal: controller.signal });
      if (result) {
        if (!res.destroyed) return json(res, result.status, result.data);
        return;
      }
    }
    if (pathname.startsWith('/api/asset-backup/')) {
      const caller = requireAuth(principal);
      if (method === 'POST' && /^\/api\/asset-backup\/(?:preview|apply)$/.test(pathname)) requireFeature('migration');
      const result = await assetBackupRoutes(assetRestore, caller, method, url, req.headers,
        async () => readBytes(req, maxAssetArchiveBytes, true));
      if (result?.file) {
        res.writeHead(result.status, { 'content-type': 'application/octet-stream', 'content-length': result.file.bytes.length,
          'content-disposition': `attachment; filename="${result.file.name}"`, 'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff' });
        return res.end(result.file.bytes);
      }
      if (result) return json(res, result.status, result.data);
    }
    if (pathname.startsWith('/api/assets/')) {
      const caller = requireAuth(principal);
      if (!assets) throw new AppError('asset_storage_unavailable', '请配置私有素材目录。', 503);
      const result = await assetRoutes(assets, caller, method, url, () => readJson(req),
        () => readBytes(req, ASSET_MAX_BYTES), req.headers['content-type']?.split(';', 1)[0]);
      if (result?.file) {
        res.writeHead(200, { 'content-type': result.file.item.mime, 'content-length': result.file.bytes.length,
          'x-content-sha256': result.file.item.sha256, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
        res.end(result.file.bytes);
        return;
      }
      if (result?.status === 204) { res.writeHead(204); res.end(); return; }
      if (result) return json(res, result.status, result.data);
    }
    if (pathname.startsWith('/api/collection/')) {
      const caller = requireAuth(principal);
      const result = await collectionRoutes(collection, caller, method, url, () => readJson(req));
      if (result?.csv) {
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="collection.csv"',
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-schema-version': String(result.csv.schemaVersion),
          'x-has-more': String(result.csv.hasMore) });
        res.end(result.csv.csv);
        return;
      }
      if (result) return json(res, result.status, result.data);
    }
    if (pathname.startsWith('/api/automation/')) {
      const caller = requireAuth(principal);
      const polish = await goalPolishRoutes(goalPolishes, caller, method, url, () => readJson(req), {
        deploymentModelConfigured, validateSelectedModel,
      });
      if (polish) return json(res, polish.status, polish.data);
      const result = await automationRoutes(automation, caller, method, url, () => readJson(req), { checkpointConfigured: Boolean(executions) });
      if (result) return json(res, result.status, result.data);
    }
    if (method === 'GET' && pathname === '/api/browser/runs') {
      return json(res, 200, await browserRuns(repo, requireAuth(principal), url));
    }
    if (pathname.startsWith('/api/browser/manual-sessions')) {
      const result = await manualSessionRoutes(repo, requireAuth(principal), method, pathname, () => readJson(req),
        { browserConfigured: browserConfiguredNow() });
      if (result) return json(res, result.status, result.data);
    }
    if (pathname.startsWith('/api/browser/')) {
      const caller = requireAuth(principal);
      if (caller.role !== 'admin') throw new AppError('permission_denied', '云配置仅由工作台管理员管理。', 403);
      const managementProvider = providerNow();
      if (!managementProvider) throw new AppError('cloud_browser_unavailable', '请配置百智云 API 凭据。', 503);
      const result = await browserManagement(managementProvider, method, url, () => readJson(req), { reservedProxyId: knowledgeProxyId ?? undefined });
      if (result?.status === 204) { res.writeHead(204); res.end(); return; }
      if (result) return json(res, result.status, result.data);
    }
    if (method === 'POST' && pathname === '/api/agent/call') {
      const caller = requireAuth(principal);
      const body = z.object({
        type: z.string().min(1).max(100), params: z.record(z.string(), z.unknown()).default({}),
        timeoutMs: z.number().int().min(0).max(90_000).optional(), requestId: idempotencyKey.optional(),
      }).parse(await readJson(req, externalToolBodyLimit));
      const disconnected = new AbortController();
      res.once('close', () => disconnected.abort());
      const result = await dispatch(repo, caller, body.type, body.params, { browserConfigured: browserConfiguredNow(), delegatedModel, ...body, signal: disconnected.signal });
      if (!res.destroyed) return json(res, 'pending' in result && result.pending ? 202 : 200, result);
      return;
    }
    const continuation = /^\/api\/tasks\/([^/]+)\/continue$/.exec(pathname);
    if (continuation) {
      const caller = requireAuth(principal);
      const result = await taskContinuationRoute({ method, principal: caller, taskId: id.parse(continuation[1]), repo, executions,
        body: () => readJson(req) });
      if (result) return json(res, result.status, result.data);
    }
    if (method === 'GET' && pathname === '/api/tasks/search') {
      return json(res, 200, await searchTasks(repo, requireAuth(principal), url));
    }
    if (pathname === '/api/tasks') {
      const caller = requireAuth(principal);
      if (method === 'GET') {
        const tasks = caller.role === 'admin' ? await repo.listTasks(caller) : (await repo.listExternalTasks(caller, { mode: 'all', limit: 100 })).tasks;
        return json(res, 200, { tasks });
      }
      if (method === 'POST') {
        const raw = await readJson(req);
        const input = taskInput.parse(raw);
        if (input.mode === 'agent' && caller.role !== 'admin') {
          const delegatedInput = delegatedTaskApiInput.parse(raw);
          const result = await repo.createDelegatedModelTask(caller, delegatedInput, { ...delegatedModel, browserConfigured: browserConfiguredNow() });
          return json(res, result.created ? 201 : 200, result);
        }
        if (input.taskModeId !== undefined) {
          if (caller.role !== 'admin' || input.mode !== 'agent') throw new AppError('permission_denied', '此任务不能选择任务模式。', 403);
          if (!getTaskMode(input.taskModeId)) {
            const replay = await repo.replayTask(caller, input);
            if (replay) return json(res, 200, replay);
            throw new AppError('task_mode_invalid', '所选任务模式不可用。', 400);
          }
        }
        if (input.projectIds?.length || input.memoryGroupIds?.length) {
          if (caller.role !== 'admin' || input.mode !== 'agent') throw new AppError('permission_denied', '当前任务不能使用工作区资料。', 403);
          await knowledge.taskContext(caller, input);
        }
        if (input.modelId !== undefined || input.modelRevision !== undefined) {
          if (caller.role !== 'admin' || input.mode !== 'agent') throw new AppError('permission_denied', '此任务不能选择工作区模型。', 403);
          if (!input.modelId || input.modelRevision === undefined) throw new AppError('model_connection_invalid', '请选择模型连接和当前版本。', 400);
          const replay = await repo.replayTask(caller, input);
          if (replay) return json(res, 200, replay);
          await validateSelectedModel(caller, { id: input.modelId, revision: input.modelRevision });
        } else if (input.mode === 'agent' && !deploymentModelConfigured) {
          throw new AppError('model_unavailable', '请选择工作区模型，或配置部署模型 API。', 503);
        }
        const result = await repo.createTask(caller, input);
        const task = input.mode === 'external' && caller.role === 'external'
          ? await repo.getExternalTask(caller, result.task.id) ?? result.task
          : result.task;
        return json(res, result.created ? 201 : 200, { ...result, task });
      }
    }
    const observation = /^\/api\/tasks\/([^/]+)\/browser\/(state|view|egress|downloads|handoff)(?:\/([a-zA-Z0-9_-]{1,160}))?$/.exec(pathname);
    if (observation) {
      const caller = requireAuth(principal);
      const observationProvider = providerNow();
      if (!observationProvider) throw new AppError('cloud_browser_unavailable', '请配置百智云 API 凭据。', 503);
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const requestedId = id.parse(observation[1]);
      const observe = async () => {
        if (caller.role === 'external' && observation[2] === 'downloads' && method === 'GET') {
          const attempt = url.searchParams.has('attempt') ? attemptNumber.parse(Number(url.searchParams.get('attempt'))) : 1;
          const taskId = await repo.externalTaskRunId(caller, requestedId, attempt);
          if (!taskId) throw new AppError('task_not_found', '未找到指定任务轮次。', 404);
          return taskBrowserDownloads({ repo, provider: observationProvider, principal: caller, taskId, publicTask: { id: requestedId, attempt },
            downloadId: observation[3], signal: controller.signal });
        }
        return browserObservation({ repo, provider: observationProvider, executions, handoffs, egressSwitches, principal: caller, taskId: requestedId,
          action: observation[2], resourceId: observation[3], method, body: () => readJson(req), signal: controller.signal });
      };
      const result = method === 'GET' && observation[2] === 'downloads' && observation[3]
        ? await withBrowserDownloadTransfer(res, observe) : await observe();
      if (result?.download) {
        if (res.destroyed) return;
        const { bytes, filename, sha256 } = result.download;
        const encoded = encodeURIComponent(filename).replace(/['()*]/g, character => '%' + character.charCodeAt(0).toString(16));
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length,
          'x-content-sha256': sha256, 'content-disposition': "attachment; filename*=UTF-8''" + encoded,
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.end(bytes);
        return;
      }
      if (result?.status === 204) { res.writeHead(204); res.end(); return; }
      if (result) return json(res, result.status, result.data);
    }
    const match = /^\/api\/tasks\/([^/]+)(?:\/(attempts|events|finish|pause|resume|verification))?$/.exec(pathname);
    if (match) {
      const caller = requireAuth(principal), taskId = id.parse(match[1]), action = match[2];
      if (method === 'GET' && action === 'attempts') {
        return json(res, 200, await repo.externalAttemptHistory(caller, taskId));
      }
      if (action === 'verification' && (method === 'GET' || method === 'POST')) {
        const result = await taskVerificationRoute({ method, executions, principal: caller, taskId, body: () => readJson(req) });
        return json(res, result.status, result.data);
      }
      if (method === 'GET' && action === 'events') {
        const events = caller.role === 'admin' ? repo : {
          getTask: (principal: Principal, taskId: string) => repo.getExternalTask(principal, taskId),
          listEvents: async (principal: Principal, taskId: string, after: string) =>
            (await repo.listExternalEvents(principal, taskId, { after })).events,
        };
        return await streamTaskEvents(events, caller, taskId, String(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0'), res);
      }
      if (method === 'POST' && (action === 'pause' || action === 'resume')) {
        if (caller.role === 'admin' && (await repo.getTask(caller, taskId))?.purpose === 'publication_prepare') {
          throw new AppError('task_control_unavailable', '请在原稿件的发布确认中继续准备任务。', 409);
        }
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        const result = await requestTaskControl({ action, executions, repo, provider: providerNow(), principal: caller, taskId,
          body: () => readJson(req), signal: controller.signal });
        if (!res.destroyed) return json(res, result.replayed ? 200 : 202, result);
        return;
      }
      if (method === 'POST' && action === 'finish') {
        const input = z.object({ status: terminal.default('cancelled'), idempotencyKey: idempotencyKey.optional(),
          summary: z.string().max(12000).optional(), items: z.unknown().optional(), expectedAttempt: attemptNumber.optional(),
        }).parse(await readJson(req));
        const result = await dispatch(repo, caller, 'external.task.end', {
          externalTaskId: taskId, status: input.status, requestId: input.idempotencyKey, summary: input.summary, items: input.items,
          expectedAttempt: input.expectedAttempt,
        }, { browserConfigured: browserConfiguredNow(), timeoutMs: 0, physicalTask: caller.role === 'admin' });
        return json(res, 'pending' in result && result.pending ? 202 : 200, result);
      }
      if (method === 'GET' && !action) {
        const task = caller.role === 'admin' ? await repo.getTask(caller, taskId) : await repo.getExternalTask(caller, taskId);
        if (!task) throw new AppError('task_not_found', '未找到任务。', 404);
        const execution = caller.role === 'admin' && await executions?.get(caller, taskId);
        if (execution) task.execution = execution;
        if (caller.role === 'admin' && task.purpose === 'publication_prepare') {
          task.publicationAssets = await publishing.publicationPreparationAssets(caller, taskId);
        }
        return json(res, 200, { task });
      }
    }
    if ((method === 'GET' || method === 'HEAD') && !pathname.startsWith('/api/') && await serveWeb(req, res, pathname)) return;
    throw new AppError('route_not_found', '未找到请求入口。', 404);
  } catch (error) {
    if (res.headersSent) { res.end(); return; }
    if (!req.complete && /^\/api\/(?:asset|publishing)-backup\//.test(req.url ?? '')) res.setHeader('connection', 'close');
    if (error instanceof AppError) return json(res, error.status, { error: { code: error.code, message: error.message } });
    if (error instanceof ZodError) {
      // 把首个字段问题带回前端，避免只显示「请求参数有误」而无从定位。
      const first = error.issues[0];
      const field = first?.path.length ? first.path.join('.') : '';
      const detail = first ? `${field ? field + ' ' : ''}${first.message}`.slice(0, 200) : '请求参数有误。';
      console.error('api_invalid_args', req.url ?? '', detail);
      return json(res, 400, { error: { code: 'invalid_args', message: '请求参数有误：' + detail } });
    }
    console.error('api_request_failed', error instanceof Error ? error.name : 'unknown');
    return json(res, 500, { error: { code: 'request_failed', message: '请求未完成，请稍后再试。' } });
  }
}

const requests = new Set<Promise<void>>();
let stopping = false;
const server = createServer((req, res) => {
  if (stopping) {
    res.setHeader('connection', 'close');
    return json(res, 503, { error: { code: 'api_stopping', message: '服务正在停止。' } });
  }
  const running = handleRequest(req, res).catch(() => res.destroy()).then(() => { requests.delete(running); });
  requests.add(running);
});

const host = process.env.APP_HOST?.trim() || '127.0.0.1';
const port = integerEnv('PORT', 7476, 1, 65535);
const deployment = await acquireDeploymentLock(databaseUrl, {
  objects: { directory: assetDirectory },
  onLost: () => {
    console.error('deployment_lock_lost');
    process.exit(1);
  },
});
let sweeping: Promise<void> | undefined;
const sweep = () => {
  if (stopping || sweeping) return;
  sweeping = Promise.all([
    access.sweep().catch(() => console.error('access_sweep_failed')),
    assetRestore?.pruneExpired().catch(() => console.error('asset_backup_sweep_failed')),
    publishingBackup.pruneExpired().catch(() => console.error('publishing_backup_sweep_failed')),
  ]).then(() => { sweeping = undefined; });
};
const sweepTimer = setInterval(sweep, 3600_000);
sweepTimer.unref();
// 云浏览器凭据由页面保存时，API 和 Worker 都在数秒内切换，不需要重启进程。
const browserCredentialTimer = setInterval(() => {
  void browserRuntime.refresh().then(() => {
    if (browserRuntime.changed()) bindBrowserStores();
  }).catch(() => console.error('browser_credential_unavailable'));
}, 5000);
browserCredentialTimer.unref();
server.listen(port, host, () => { console.log(`Baizhi API listening on ${host}:${port}`); sweep(); });

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(sweepTimer);
  clearInterval(browserCredentialTimer);
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  const forceClose = setTimeout(() => server.closeAllConnections(), 3000).unref();
  try {
    await closed;
    await Promise.allSettled([...requests, sweeping]);
    await pool.end();
  } finally {
    clearTimeout(forceClose);
    await deployment.close();
  }
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void shutdown().catch(() => { console.error('api_shutdown_failed'); process.exitCode = 1; });
  });
}
