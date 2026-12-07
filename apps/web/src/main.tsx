import { StrictMode, Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Task } from '../../../packages/contracts/index.js';
import { TASK_LIST_DEFAULT_LIMIT } from '../../../packages/contracts/task-list.js';
import type { TaskListPage, TaskListStatus } from '../../../packages/contracts/task-list.js';
import { ApiError, errorText, exchangeOpsToken, request, setAccessToken, taskPath } from './api';
import { isEmbedded, requestOpsToken } from './embed';
import { setAppStatus, useEdition, useFeature } from './features';
import type { ServiceStatus } from './api';
import { CloudRuns, CreateTask, Icon, PanelHeading, RecentTasks, ServiceStrip, TaskDetail } from './task-view';
import type { BrowserRunFilters } from './task-view';
// The workbench stays eager. Management sections are loaded when opened so
// the initial bundle does not carry every editor and report surface.
const CloudManagement = lazy(() => import('./cloud-management').then(module => ({ default: module.CloudManagement })));
const AccessManagement = lazy(() => import('./access-management').then(module => ({ default: module.AccessManagement })));
const ExternalModelSettings = lazy(() => import('./external-model-settings').then(module => ({ default: module.ExternalModelSettings })));
const Automation = lazy(() => import('./automation').then(module => ({ default: module.Automation })));
const Collection = lazy(() => import('./collection').then(module => ({ default: module.Collection })));
const Publishing = lazy(() => import('./publishing').then(module => ({ default: module.Publishing })));
const Library = lazy(() => import('./library').then(module => ({ default: module.Library })));
const OperationsPanel = lazy(() => import('./operations-panel').then(module => ({ default: module.OperationsPanel })));
const ModelSettings = lazy(() => import('./model-settings').then(module => ({ default: module.ModelSettings })));
const ModelRequests = lazy(() => import('./model-requests').then(module => ({ default: module.ModelRequests })));
const CapacitySettings = lazy(() => import('./capacity-settings').then(module => ({ default: module.CapacitySettings })));
const BrowserSearchSettings = lazy(() => import('./browser-search-settings').then(module => ({ default: module.BrowserSearchSettings })));
const BrowserBudget = lazy(() => import('./browser-budget').then(module => ({ default: module.BrowserBudget })));
const BrowserCredentialSettings = lazy(() => import('./browser-credential').then(module => ({ default: module.BrowserCredentialSettings })));
const ModelBudget = lazy(() => import('./model-budget').then(module => ({ default: module.ModelBudget })));
import './styles.css';

// 尽早标记嵌入模式，避免品牌头在 React 挂载前闪现。
if (isEmbedded()) document.documentElement.dataset.embed = '1';

const sections = [
  { id: 'workbench', label: '工作台', icon: 'workbench' },
  { id: 'cloud', label: '云浏览器', icon: 'browser' },
  { id: 'automation', label: '自动化', icon: 'status' },
  { id: 'collection', label: '数据采集', icon: 'workbench' },
  { id: 'publishing', label: '内容与发布', icon: 'workbench' },
  { id: 'library', label: '资料库', icon: 'workbench' },
  { id: 'integrations', label: '外部接入', icon: 'integration' },
  { id: 'status', label: '运行配置', icon: 'status' },
] as const;
type Section = (typeof sections)[number]['id'];
type Route = { section: Section; taskId?: string };

function currentRoute(): Route {
  const match = /^#\/tasks\/([^/]+)$/.exec(window.location.hash);
  if (match) {
    try { return { section: 'workbench', taskId: decodeURIComponent(match[1]) }; }
    catch { return { section: 'workbench' }; }
  }
  const section = sections.find(item => window.location.hash === `#/${item.id}`);
  return { section: section?.id ?? 'workbench' };
}

function useRoute() {
  const [route, setRoute] = useState(currentRoute);
  useEffect(() => {
    const change = () => setRoute(currentRoute());
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  return route;
}

function Brand({ link = false }: { link?: boolean }) {
  const mark = <><span className="brand-mark" aria-hidden="true">B</span><span>
    <span className="brand-name">Baizhi</span><span className="brand-caption">云浏览器工作台</span>
  </span></>;
  return link ? <a className="brand" href="#/workbench" aria-label="Baizhi 云浏览器工作台">{mark}</a> : <div className="brand">{mark}</div>;
}

function Gate({ children }: { children: ReactNode }) {
  return <main className="gate"><section className="gate-card"><Brand />{children}</section></main>;
}

function Login({ onSuccess }: { onSuccess: () => void }) {
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!password || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError('');
    try {
      await request('/api/auth/login', { body: { password } });
      const result = await request<{ authenticated: boolean }>('/api/session');
      if (!result.authenticated) {
        setError('登录会话未建立，请允许此站点使用 Cookie 后重试。');
        return;
      }
      setPassword('');
      onSuccess();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return <Gate>
    <h1>登录工作台</h1>
    <p>使用工作区密码登录。此浏览器会保留登录状态，共用设备用完后请退出。</p>
    <form className="form" onSubmit={submit}>
      <div className="field">
        <label htmlFor="workspace-password">工作区密码</label>
        <input id="workspace-password" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required />
      </div>
      {error ? <p className="alert failure" role="alert">{error}</p> : null}
      <button className="btn primary" type="submit" disabled={pending || !password}>{pending ? '正在登录…' : '登录'}</button>
    </form>
  </Gate>;
}

type DetailState = { id: string; task?: Task; error?: string };
type WorkspaceState = {
  service: ServiceStatus | null;
  detail: DetailState | null;
  failed: string[];
};

function useWorkspace(taskId: string | undefined, onUnauthorized: () => void) {
  const [state, setState] = useState<WorkspaceState>({ service: null, detail: null, failed: [] });
  const pending = useRef<AbortController | null>(null);

  const refresh = useCallback(() => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    const detailRequest = taskId ? request<{ task: Task }>(taskPath(taskId), { signal }) : Promise.resolve(null);
    void Promise.allSettled([
      request<ServiceStatus>('/api/status', { signal }),
      detailRequest,
    ] as const).then(([status, detail]) => {
      if (signal.aborted) return;
      if ([status, detail].some(result => result.status === 'rejected' && result.reason instanceof ApiError && result.reason.status === 401)) {
        onUnauthorized();
        return;
      }
      const failed = [
        ...(status.status === 'rejected' ? [`工作区状态 · ${errorText(status.reason)}`] : []),
      ];
      setState(previous => ({
        service: status.status === 'fulfilled' ? status.value : previous.service,
        detail: !taskId ? null : detail.status === 'fulfilled' && detail.value ? { id: taskId, task: detail.value.task } : {
          id: taskId,
          task: previous.detail?.id === taskId ? previous.detail.task : undefined,
          error: detail.status === 'rejected' ? errorText(detail.reason) : '未找到这个任务。',
        },
        failed,
      }));
    });
  }, [taskId, onUnauthorized]);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 8000);
    return () => {
      window.clearInterval(timer);
      pending.current?.abort();
    };
  }, [refresh]);

  function updateTask(task: Task) {
    setState(previous => ({
      ...previous,
      detail: { id: task.id, task },
    }));
  }
  return { ...state, refresh, updateTask };
}

type TaskDiscoveryState = {
  status: TaskListStatus;
  query: string;
  searchText: string;
  tasks: Task[];
  loading: boolean;
  error: string;
  pageIndex: number;
  canPrevious: boolean;
  canNext: boolean;
  setStatus: (status: TaskListStatus) => void;
  setSearchText: (value: string) => void;
  search: (event: FormEvent<HTMLFormElement>) => void;
  clear: () => void;
  previous: () => void;
  next: () => void;
  refresh: () => void;
};

function useTaskDiscovery(enabled: boolean, onUnauthorized: () => void): TaskDiscoveryState {
  const [status, setStatus] = useState<TaskListStatus>('all');
  const [query, setQuery] = useState('');
  const [searchText, setSearchText] = useState('');
  const [cursorStack, setCursorStack] = useState<Array<string | undefined>>([undefined]);
  const [pageIndex, setPageIndex] = useState(0);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refreshVersion, setRefreshVersion] = useState(0);
  const requestVersion = useRef(0);
  const requestInFlight = useRef(false);
  const lastQueryKey = useRef<string | undefined>(undefined);
  const before = cursorStack[pageIndex];

  const refresh = useCallback(() => setRefreshVersion(value => value + 1), []);

  useEffect(() => {
    if (!enabled) return;
    const version = ++requestVersion.current;
    const controller = new AbortController();
    requestInFlight.current = true;
    const queryKey = JSON.stringify([status, query, before]);
    const changedQuery = lastQueryKey.current !== queryKey;
    lastQueryKey.current = queryKey;
    if (changedQuery) {
      setTasks([]);
      setNextCursor(undefined);
    }
    setLoading(true);
    setError('');
    const params = new URLSearchParams({ status, limit: String(TASK_LIST_DEFAULT_LIMIT),
      ...(query ? { q: query } : {}), ...(before ? { before } : {}) });
    void request<TaskListPage>(`/api/tasks/search?${params}`, { signal: controller.signal }).then(page => {
      if (controller.signal.aborted || version !== requestVersion.current) return;
      setTasks(page.tasks);
      setNextCursor(page.nextCursor);
    }).catch(failure => {
      if (controller.signal.aborted || version !== requestVersion.current) return;
      if (failure instanceof ApiError && failure.status === 401) onUnauthorized();
      else setError(errorText(failure));
    }).finally(() => {
      if (version === requestVersion.current) {
        requestInFlight.current = false;
        setLoading(false);
      }
    });
    return () => {
      controller.abort();
      if (version === requestVersion.current) {
        requestVersion.current++;
        requestInFlight.current = false;
      }
    };
  }, [enabled, status, query, before, refreshVersion, onUnauthorized]);

  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => {
      if (!requestInFlight.current) refresh();
    }, 8_000);
    return () => window.clearInterval(timer);
  }, [enabled, refresh]);

  const resetPage = useCallback(() => {
    setCursorStack([undefined]);
    setPageIndex(0);
    setNextCursor(undefined);
    setTasks([]);
    setLoading(true);
    setError('');
  }, []);
  const changeStatus = useCallback((value: TaskListStatus) => {
    if (value === status && pageIndex === 0) { refresh(); return; }
    setStatus(value);
    resetPage();
  }, [pageIndex, refresh, resetPage, status]);
  const submitSearch = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextQuery = searchText.trim();
    if (nextQuery === query && pageIndex === 0) { refresh(); return; }
    setQuery(nextQuery);
    resetPage();
  }, [pageIndex, query, refresh, resetPage, searchText]);
  const clearSearch = useCallback(() => {
    setSearchText('');
    if (!query && pageIndex === 0) return;
    setQuery('');
    resetPage();
  }, [pageIndex, query, resetPage]);
  const previous = useCallback(() => {
    if (pageIndex > 0) {
      setTasks([]);
      setNextCursor(undefined);
      setLoading(true);
      setError('');
      setPageIndex(value => value - 1);
    }
  }, [pageIndex]);
  const next = useCallback(() => {
    if (!nextCursor) return;
    setTasks([]);
    setNextCursor(undefined);
    setLoading(true);
    setError('');
    setCursorStack(previousStack => {
      const nextStack = previousStack.slice(0, pageIndex + 1);
      nextStack[pageIndex + 1] = nextCursor;
      return nextStack;
    });
    setPageIndex(value => value + 1);
  }, [nextCursor, pageIndex]);

  return { status, query, searchText, tasks, loading, error, pageIndex, canPrevious: pageIndex > 0,
    canNext: Boolean(nextCursor), setStatus: changeStatus, setSearchText, search: submitSearch,
    clear: clearSearch, previous, next, refresh };
}

function Integrations() {
  // 内部自用形态没有申请与审批流程，直接用部署环境里的固定接入令牌。
  const onboarding = useFeature('onboarding');
  return <div className="detail">
    <section className="panel">
      <PanelHeading title="浏览器 MCP"><span className="tag">Streamable HTTP</span></PanelHeading>
      <div className="panel-body">
        {onboarding
          ? <p className="quiet">批准接入后，在外部工具中添加以下服务地址，并设置请求头 <code>Authorization: Bearer &lt;accessToken&gt;</code>。</p>
          : <p className="quiet">在外部工具中添加以下服务地址，请求头填部署环境变量 <code>EXTERNAL_ACCESS_TOKEN</code>：
            <code>Authorization: Bearer &lt;EXTERNAL_ACCESS_TOKEN&gt;</code>。内部形态不提供申请与审批流程。</p>}
        <pre className="code-sample">{window.location.origin}/mcp</pre>
        <ol className="instructions">
          {onboarding ? <>
            <li>管理员创建申请密钥。助手用 <code>Authorization: Bearer &lt;申请密钥&gt;</code> 请求 <code>POST /api/agent/connect</code>，发送 <code>{'{"name":"助手名称"}'}</code>。</li>
            <li>用返回的 <code>accessToken</code> 作为 Bearer 凭据查询 <code>pollUrl</code>。管理员批准后，等待回执中的 <code>status</code> 变为 <code>approved</code>，再将同一令牌用于 MCP 和外部 HTTP API。</li>
          </> : null}
          <li>调用 <code>browser_targets</code> 确认已启用云浏览器，再用 <code>task_begin</code> 登记任务。</li>
          <li>用任务 ID 调用 <code>task_start</code> 预先启动，或直接调用 <code>tabs_create</code> 启动并打开网页。按 <code>tools/list</code> 的目录操作页面。</li>
          <li>收到 <code>pending</code> 时用 <code>job_status</code> 查原动作。网页下载后，用 <code>task_downloads</code> 等待文件就绪。至多 1 MiB 的文件可用 <code>task_download</code> 取回，更大的文件用同一 Bearer 令牌访问清单中的 <code>downloadPath</code>，上限 16 MiB。</li>
          <li>核对结果并取回所需文件后调用 <code>task_end</code>，再用 <code>task_status</code> 确认原会话已释放。</li>
        </ol>
      </div>
    </section>
    <section className="panel">
      <PanelHeading title="外部 HTTP API" />
      <div className="panel-body">
        <p className="quiet">通过 <code>GET /api/agent/catalog</code> 查看支持的命令，向 <code>POST /api/agent/call</code> 发送带 <code>type</code> 和 <code>params</code> 的 JSON，并沿用同一个 Bearer 请求头（内部形态即 <code>EXTERNAL_ACCESS_TOKEN</code>）。</p>
        <pre className="code-sample">{JSON.stringify({
          type: 'external.task.begin',
          params: { deviceId: 'capybrowser', title: '读取示例页', goal: '打开 https://example.com 并核对页面标题。', idempotencyKey: 'example-title-01' },
        }, null, 2)}</pre>
        <p className="quiet">后续 <code>agent.tool</code> 调用沿用原 <code>externalTaskId</code>。带上稳定的 <code>requestId</code>，用 <code>external.job.get</code> 核对等待中的动作，完成后使用 <code>external.task.end</code> 收尾。</p>
      </div>
    </section>
    {onboarding ? <section className="panel">
      <PanelHeading title="外部助手委托智能任务" />
      <div className="panel-body">
        <ol className="instructions">
          <li>管理员开启外部模型委托，并选择工作区模型或部署默认模型。助手沿用已经获批的接入令牌。</li>
          <li>通过 MCP <code>agent_run</code> 或 HTTP <code>agent.run</code> 提交 <code>title</code>、<code>goal</code> 和 <code>idempotencyKey</code>。网络重试沿用原幂等键。</li>
          <li>用原任务 ID 调用 <code>task_status</code> 查看模型结果和云浏览器状态，或用 <code>tasks_list</code> 传 <code>mode: "agent"</code> 找回已登记任务。</li>
          <li>需要停止时调用 <code>task_stop</code>。云会话若已创建，继续核对原会话的释放状态。</li>
        </ol>
      </div>
    </section> : null}
    <section className="panel">
    <PanelHeading title="调用工作台智能任务" />
    <div className="panel-body">
      <ol className="instructions">
        <li><strong>建立会话。</strong>向 <code>POST /api/auth/login</code> 发送 JSON 字段 <code>password</code>，后续请求沿用服务返回的会话 Cookie。</li>
        <li><strong>登记智能任务。</strong>调用 <code>POST /api/tasks</code>，网络中断后重试同一任务须复用原幂等键。
          <pre className="code-sample">{JSON.stringify({
            title: '读取示例页',
            goal: '打开 https://example.com 并核对页面标题。',
            mode: 'agent',
            idempotencyKey: 'example-title-01',
          }, null, 2)}</pre>
        </li>
        <li><strong>查询或订阅。</strong>用返回的任务 ID 调用 <code>GET /api/tasks/:id</code> 获取当前状态，或通过 <code>GET /api/tasks/:id/events</code> 订阅执行事件。</li>
        <li><strong>停止任务。</strong>需要提前停止时调用 <code>POST /api/tasks/:id/finish</code>，传入 <code>status: "cancelled"</code> 和该停止操作的幂等键。随后在任务详情核对释放和计费结果。</li>
      </ol>
    </div>
    </section>
  </div>;
}

function RuntimeStatus({ service, onUnauthorized, onChanged }: { service: ServiceStatus | null; onUnauthorized: () => void; onChanged: () => void }) {
  return <div className="detail"><section className="panel">
    <PanelHeading title="部署状态" />
    <div className="panel-body integration-status">
      <div className="detail-block">
        <h3>百智云云浏览器</h3>
        <p className="quiet">{service?.browserConfigured === true ? '已配置百智云凭据。' : service ? '在下方「云浏览器连接」保存百智云 API Key（或由部署设置 CAPYBROWSER_API_KEY）。' : '正在读取服务端配置。'}</p>
      </div>
      <div className="detail-block">
        <h3>部署模型</h3>
        <p className="quiet">{(service?.deploymentModelConfigured ?? service?.modelConfigured) === true ? '已配置部署模型，可供现有计划和智能任务使用。' : service ? '可在下方添加连接，并在新建智能任务时选择。' : '正在读取服务端配置。'}</p>
      </div>
    </div>
  </section><CapacitySettings service={service} onUnauthorized={onUnauthorized} onChanged={onChanged} />
    <BrowserSearchSettings onUnauthorized={onUnauthorized} />
    <BrowserCredentialSettings onUnauthorized={onUnauthorized} onChanged={onChanged} />
    <BrowserBudget onUnauthorized={onUnauthorized} /><ModelBudget onUnauthorized={onUnauthorized} /><ModelSettings onUnauthorized={onUnauthorized} onChanged={onChanged} />
    <ModelRequests onUnauthorized={onUnauthorized} />
    <OperationsPanel onUnauthorized={onUnauthorized} /></div>;
}

function PageHeading({ title, description, children }: { title: string; description?: string; children?: ReactNode }) {
  return <header className="page-heading">
    <div><h1>{title}</h1>{description ? <p>{description}</p> : null}</div>
    {children ? <div className="actions">{children}</div> : null}
  </header>;
}

function Shell({ onUnauthorized }: { onUnauthorized: () => void }) {
  const route = useRoute();
  const data = useWorkspace(route.taskId, onUnauthorized);
  const edition = useEdition();
  // 状态到达后同步部署形态；面板通过 useFeature 读取，未到达前按内部自用隐藏商业化入口。
  useEffect(() => {
    if (data.service) setAppStatus(data.service.edition, data.service.features);
  }, [data.service]);
  const taskDiscovery = useTaskDiscovery(route.section === 'workbench', onUnauthorized);
  const [cloudRunFilters, setCloudRunFilters] = useState<BrowserRunFilters>({ scope: 'current', query: '', status: 'all' });
  const [logoutError, setLogoutError] = useState('');
  const [loggingOut, setLoggingOut] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#0b1220' : '#f4f7fb');
  }, [theme]);
  // 没有手动选择过主题时跟随系统配色，并响应系统切换；手动切换后以保存值为准。
  useEffect(() => {
    let saved: string | null = null;
    try { saved = localStorage.getItem('jaryn-theme'); } catch { /* 私有模式只跟随系统 */ }
    if (saved === 'light' || saved === 'dark') return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = (event: MediaQueryListEvent) => setTheme(event.matches ? 'dark' : 'light');
    setTheme(query.matches ? 'dark' : 'light');
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);
  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    try { localStorage.setItem('jaryn-theme', next); } catch { /* 私有模式下沿用内存中的选择 */ }
  }
  const current = sections.find(section => section.id === route.section)!;
  const selected = data.detail?.id === route.taskId ? data.detail : null;
  const task = selected?.task || taskDiscovery.tasks.find(item => item.id === route.taskId);

  async function logout() {
    setLogoutError('');
    setLoggingOut(true);
    try {
      await request('/api/auth/logout', { method: 'POST' });
      onUnauthorized();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) onUnauthorized();
      else setLogoutError(errorText(failure));
    } finally {
      setLoggingOut(false);
    }
  }

  function onCreated(newTask: Task) {
    data.updateTask(newTask);
    taskDiscovery.refresh();
    window.location.hash = `#/tasks/${encodeURIComponent(newTask.id)}`;
  }

  const refreshButton = <button className="btn button-icon" type="button" onClick={data.refresh} title="刷新数据" aria-label="刷新数据">⟳</button>;
  const refreshWorkbenchButton = <button className="btn button-icon" type="button" onClick={() => { data.refresh(); taskDiscovery.refresh(); }} title="刷新数据" aria-label="刷新数据">⟳</button>;
  const recentTasks = <RecentTasks tasks={taskDiscovery.tasks} current={route.taskId} status={taskDiscovery.status}
    query={taskDiscovery.query} searchText={taskDiscovery.searchText} loading={taskDiscovery.loading} error={taskDiscovery.error}
    pageIndex={taskDiscovery.pageIndex} canPrevious={taskDiscovery.canPrevious} canNext={taskDiscovery.canNext}
    onStatusChange={taskDiscovery.setStatus} onQueryChange={taskDiscovery.setSearchText} onSearch={taskDiscovery.search}
    onClear={taskDiscovery.clear} onPrevious={taskDiscovery.previous} onNext={taskDiscovery.next} />;
  return <div className="shell">
    <a href="#main-content" className="skip-link" onClick={event => { event.preventDefault(); document.getElementById('main-content')?.focus(); }}>跳至主要内容</a>
    <aside className="sidebar">
      <Brand link />
      <nav className="nav" aria-label="主导航">
        {sections.map(item => <a key={item.id} href={`#/${item.id}`} aria-current={item.id === route.section ? 'page' : undefined}>
          <Icon name={item.icon} /><span>{item.label}</span>
        </a>)}
      </nav>
      <div className="sidebar-footer">
        <button type="button" onClick={toggleTheme} aria-pressed={theme === 'dark'}>
          <span className="icon" aria-hidden="true">{theme === 'dark' ? '☀' : '☾'}</span>{theme === 'dark' ? '浅色主题' : '深色主题'}
        </button>
        {edition === 'internal' ? <p className="sidebar-edition" title="由统一工作台进入，不启用额度、对外接入审批和跨工作区迁移">内部自用</p> : null}
        <button type="button" onClick={() => void logout()} disabled={loggingOut}><span className="icon" aria-hidden="true">↗</span>{loggingOut ? '正在退出…' : '退出登录'}</button>
      </div>
    </aside>
    <div className="frame">
      <header className="topbar">
        <nav className="crumbs" aria-label="当前位置">
          {route.taskId ? <><a href="#/workbench">工作台</a><span aria-hidden="true">/</span><span className="crumb-current">任务详情</span></> :
            <span className="crumb-current">{current.label}</span>}
        </nav>
        <span className="live-label"><span className={`dot ${data.failed.length ? 'warn' : data.service ? 'ok' : ''}`} aria-hidden="true" />
          {data.failed.length ? '连接需检查' : data.service ? '工作区已连接' : '正在连接'}</span>
      </header>
      <main className="content" id="main-content" tabIndex={-1}>
        <Suspense fallback={<p className="quiet" role="status">正在加载工作台模块…</p>}>
        {route.section === 'workbench' ? <PageHeading title={route.taskId ? '任务详情' : '任务工作台'} description={route.taskId ? undefined : '提交智能任务，跟踪云浏览器执行与结果。'}>{refreshWorkbenchButton}
          {route.taskId ? <a className="btn primary" href="#/workbench"><span aria-hidden="true">＋</span>新建任务</a> : null}
        </PageHeading> : null}
        {route.section === 'cloud' ? <PageHeading title="云浏览器" description="查看任务绑定的运行、释放情况和使用回执。" /> : null}
        {route.section === 'automation' ? <PageHeading title="自动化" description="安排周期任务，核对每轮派发及执行结果。" /> : null}
        {route.section === 'collection' ? <PageHeading title="数据采集" description="配置采集来源、字段和去重规则，跟踪批次与结果。" /> : null}
        {route.section === 'publishing' ? <PageHeading title="内容与发布" description="管理账号、草稿和稿件计划，核对原始提交与平台回执。" /> : null}
        {route.section === 'library' ? <PageHeading title="资料库" description="管理供任务使用的图片素材和知识资料。" /> : null}
        {route.section === 'integrations' ? <PageHeading title="外部接入" description="通过 MCP 或 HTTP API 运行浏览器任务。" /> : null}
        {route.section === 'status' ? <PageHeading title="运行配置" description="查看部署配置和并发资源。">{refreshButton}</PageHeading> : null}
        {data.failed.length || logoutError ? <div className="alert failure notice" role="alert">
          {data.failed.map(problem => <div key={problem}>{problem}</div>)}{logoutError ? <div>{logoutError}</div> : null}
        </div> : null}
        {route.section !== 'integrations' ? <ServiceStrip status={data.service} /> : null}
        {route.section === 'workbench' ? route.taskId ? <div className="workbench detail-layout">
          {recentTasks}
          <div>
            {selected?.error ? <p className="alert failure notice" role="alert">{selected.error}</p> : null}
            {selected?.error && !task ? <a className="btn" href="#/workbench">返回工作台</a> :
              <TaskDetail key={route.taskId} id={route.taskId} task={task} onChange={data.refresh} onFinished={task => { data.updateTask(task); taskDiscovery.refresh(); }} onUnauthorized={onUnauthorized} />}
          </div>
        </div> : <div className="workbench">
          <CreateTask service={data.service} onCreated={onCreated} onUnauthorized={onUnauthorized} />
          {recentTasks}
        </div> : null}
        {route.section === 'cloud' ? <CloudManagement browserConfigured={data.service?.browserConfigured} onUnauthorized={onUnauthorized}>
          <CloudRuns filters={cloudRunFilters} onFiltersChange={setCloudRunFilters} onUnauthorized={onUnauthorized} />
        </CloudManagement> : null}
        {route.section === 'automation' ? <Automation service={data.service} onUnauthorized={onUnauthorized} /> : null}
        {route.section === 'collection' ? <Collection onUnauthorized={onUnauthorized} /> : null}
        {route.section === 'publishing' ? <Publishing onUnauthorized={onUnauthorized} /> : null}
        {route.section === 'library' ? <Library onUnauthorized={onUnauthorized} /> : null}
        {route.section === 'integrations' ? <div className="detail">
          <AccessManagement onUnauthorized={onUnauthorized} />
          <ExternalModelSettings onUnauthorized={onUnauthorized} />
          <Integrations />
        </div> : null}
        {route.section === 'status' ? <RuntimeStatus service={data.service} onUnauthorized={onUnauthorized} onChanged={data.refresh} /> : null}
        </Suspense>
      </main>
    </div>
  </div>;
}

function App() {
  const embedded = isEmbedded();

  const [session, setSession] = useState<'loading' | 'signed-out' | 'signed-in' | 'unavailable' | 'embedded-failed'>('loading');
  const [embedError, setEmbedError] = useState('');
  const [check, scheduleCheck] = useState(0);
  const booting = useRef(false);
  const confirmSession = useCallback(() => setSession('signed-in'), []);

  /** 嵌入模式：向壳层要 5 分钟交接令牌，换本产品 8 小时 Bearer。 */
  const bootstrap = useCallback(async () => {
    if (booting.current) return;
    booting.current = true;
    setSession('loading');
    setEmbedError('');
    try {
      const opsToken = await requestOpsToken();
      await exchangeOpsToken(opsToken);
      setSession('signed-in');
    } catch (failure) {
      setAccessToken(null);
      setEmbedError(errorText(failure));
      setSession('embedded-failed');
    } finally {
      booting.current = false;
    }
  }, []);

  useEffect(() => {
    if (embedded) {
      void bootstrap();
      return;
    }
    const controller = new AbortController();
    void request<{ authenticated: boolean }>('/api/session', { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setSession(result.authenticated ? 'signed-in' : 'signed-out');
    }).catch(failure => {
      if (controller.signal.aborted) return;
      setSession(failure instanceof ApiError && failure.status === 401 ? 'signed-out' : 'unavailable');
    });
    return () => controller.abort();
  }, [embedded, bootstrap, check]);

  // 嵌入模式下的 401 不再跳登录页，而是重新向壳层换一次交接令牌。
  const handleUnauthorized = useCallback(() => {
    if (embedded) void bootstrap();
    else setSession('signed-out');
  }, [embedded, bootstrap]);

  if (session === 'signed-in') return <Shell onUnauthorized={handleUnauthorized} />;

  if (embedded && (session === 'loading' || session === 'embedded-failed')) {
    const failed = session === 'embedded-failed';
    return <Gate>
      <h1>{failed ? '无法进入云浏览器工作台' : '正在从统一工作台登录…'}</h1>
      <p role={failed ? 'alert' : 'status'}>
        {failed ? embedError : '正在接收工作台下发的身份，请稍候。'}
      </p>
      {failed ? <button className="btn primary" type="button" onClick={() => void bootstrap()}>重新连接</button> : null}
    </Gate>;
  }

  if (session === 'signed-out') return <Login onSuccess={confirmSession} />;
  if (session === 'unavailable') return <Gate>
    <h1>工作台暂时不可用</h1>
    <p role="alert">无法检查登录会话，请确认工作区服务已启动。</p>
    <button className="btn primary" type="button" onClick={() => { setSession('loading'); scheduleCheck(value => value + 1); }}>重新连接</button>
  </Gate>;
  return <Gate><h1>正在连接工作台</h1><p role="status">正在检查登录会话…</p></Gate>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
