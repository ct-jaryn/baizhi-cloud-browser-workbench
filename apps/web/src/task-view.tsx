import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { browserToolNames } from '../../../packages/contracts/index.js';
import type { BrowserStatus, BrowserWait, ExecutionControl, ExternalAttemptHistory, Task, TaskEvent } from '../../../packages/contracts/index.js';
import { browserRunStatuses } from '../../../packages/contracts/browser-runs.js';
import type { BrowserRunListItem, BrowserRunPage, BrowserRunScope } from '../../../packages/contracts/browser-runs.js';
import { modelIncompleteMessages } from '../../../packages/contracts/model-progress.js';
import { TASK_LIST_MAX_QUERY_LENGTH } from '../../../packages/contracts/task-list.js';
import type { TaskListStatus } from '../../../packages/contracts/task-list.js';
import type { ModelConnection } from '../../../packages/domain/model-settings/index.js';
import type { ControlReceipt } from '../../../packages/domain/task-execution/index.js';
import { ApiError, errorText, request, taskPath } from './api';
import type { ServiceStatus } from './api';
import { BrowserInspection } from './browser-inspection';
import { ManualSessionPanel } from './manual-session-panel';
import type { HandoffGate } from './browser-handoff';
import type { EgressGate } from './browser-egress';
import { TaskVerificationPanel, useTaskVerification } from './task-verification';
import { PublicationAssets } from './publishing-dayu-assets';
import { ErrorBanner, useLibraryRead } from './library-controls';

type Tone = 'ok' | 'active' | 'warn' | 'error' | 'neutral';
type Badge = { label: string; tone: Tone };

export const taskStates: Record<Task['status'], Badge> = {
  queued: { label: '排队中', tone: 'neutral' },
  running: { label: '运行中', tone: 'active' },
  done: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'error' },
  cancelled: { label: '已停止', tone: 'neutral' },
  unknown: { label: '结果待确认', tone: 'warn' },
};

const browserWaitMessages = {
  browser_capacity: '等待云浏览器名额或资料空间释放',
  site_busy: '等待原妙响任务释放',
  release_confirmation: '等待确认原云浏览器释放',
  provider_throttled: '云浏览器服务正限流，等待重试',
  session_starting: '云浏览器会话启动中',
  control_pending: '等待确认云浏览器控制连接',
} satisfies Record<BrowserWait['reason'], string>;

function browserWaitText(reason: unknown, awaitingCreateReceipt?: unknown) {
  if (reason === 'release_confirmation' && awaitingCreateReceipt === true) return '等待原云浏览器创建回执';
  return typeof reason === 'string' && Object.hasOwn(browserWaitMessages, reason)
    ? browserWaitMessages[reason as keyof typeof browserWaitMessages]
    : undefined;
}

function currentBrowserWait(task: Task) {
  if (!task.browserWait || (!active(task) && task.browserWait.reason !== 'release_confirmation')) return undefined;
  return browserWaitText(task.browserWait.reason, task.browserWait.awaitingCreateReceipt);
}

const browserStates: Record<NonNullable<Task['browser']>['status'], Badge> = {
  starting: { label: '启动中', tone: 'active' },
  ready: { label: '运行中', tone: 'ok' },
  stopping: { label: '释放中', tone: 'active' },
  release_pending: { label: '释放待确认', tone: 'warn' },
  released: { label: '已释放', tone: 'neutral' },
  failed: { label: '启动失败', tone: 'error' },
};

const eventLabels: Record<string, string> = {
  'task.created': '任务已登记',
  'task.started': '任务开始',
  'task.resumed': '外部任务已续跑',
  'task.finished': '任务已结束',
  'task.knowledge_preview.ready': '网页正文可预览',
  'task.knowledge_analysis.ready': 'AI 整理结果可预览',
  'task.publication_writing.ready': '发文草稿已保存',
  'task.memory_tidy.preview': '记忆整理可预览',
  'task.memory_tidy.applied': '已应用记忆整理',
  'task.memory_tidy.undone': '已撤销记忆整理',
  'job.queued': '操作已入队',
  'job.completed': '操作已结束',
  'browser.updated': '云浏览器状态更新',
  'browser.create_unconfirmed': '启动结果待确认',
  'browser.create_receipt_recovered': '已找回原云浏览器启动回执',
  'task.deferred': '云浏览器等待中',
  'browser.starting': '正在准备云浏览器',
  'browser.ready': '云浏览器已就绪',
  'browser.stopping': '正在释放云浏览器',
  'browser.released': '云浏览器已释放',
  'browser.release_pending': '云浏览器释放待确认',
  'browser.failed': '云浏览器启动失败',
  'tool.started': '正在调用工具',
  'tool.completed': '工具返回结果',
  'agent.mode': '任务模式已确认',
  'agent.model.started': '正在请求模型',
  'agent.model.incomplete': '模型响应未完成',
  'agent.model.retry_scheduled': '模型限流，等待重试',
  'agent.usage': '模型用量更新',
  'agent.loop.stopped': '抖音循环已结束',
  'agent.plan.receipt': '组合计划回执',
  'task.execution.active': '智能任务继续执行',
  'task.execution.pausing': '正在暂停智能任务',
  'task.execution.paused': '智能任务已暂停',
  'task.execution.resuming': '正在恢复智能任务',
  'task.execution.verification_required': '原工具回执待核对',
  'task.verification.ready': '原操作已停驻，可进行人工核对',
  'task.verification.recorded': '已保存原操作的人工核对记录',
  'external.write.verification_required': '外部写操作待核对',
  'external.write.verified': '外部调用方已登记核对',
  'task.handoff.pending': '正在处理人工接管请求',
  'task.handoff.applied': '人工接管操作已确认',
  'task.handoff.rejected': '人工接管操作未通过',
  'task.handoff.unknown': '人工接管结果待核对',
  'task.egress.pending': '正在切换浏览器出口',
  'task.egress.applied': '浏览器出口已切换',
  'task.egress.rejected': '浏览器出口切换未完成',
  'task.egress.unknown': '浏览器出口切换结果待核对',
};

const executionBadges: Record<ExecutionControl['phase'], Badge> = {
  active: { label: '可暂停', tone: 'ok' },
  pausing: { label: '正在暂停', tone: 'active' },
  paused: { label: '已暂停', tone: 'warn' },
  resuming: { label: '正在恢复', tone: 'active' },
  verification_required: { label: '需要核对', tone: 'warn' },
};
const executionNotes: Record<ExecutionControl['phase'], string> = {
  active: '暂停请求会等待当前操作到达可暂停的位置。',
  pausing: '正在等待当前操作的回执。',
  paused: '恢复后会从本次任务保存的进度继续。',
  resuming: '正在核对本次执行进度和浏览器状态。',
  verification_required: '原工具的结果待核对。请查看执行动态，确认该操作在目标站点上的实际结果。',
};
type ExecutionAction = 'pause' | 'resume';
const active = (task: Task) => task.status === 'queued' || task.status === 'running';
export const taskHref = (id: string) => `#/tasks/${encodeURIComponent(id)}`;
const isPublishingPreparation = (task?: Task) => task?.purpose === 'publication_prepare';
function modeLabel(task: Task) {
  if (isPublishingPreparation(task)) return '发布准备';
  if (task.purpose === 'publication') return '受控发布';
  if (task.purpose === 'publication_receipt') return '发布回执核验';
  if (task.purpose === 'publication_writing') return '模型写稿';
  if (task.purpose === 'knowledge_preview') return '网页导入预览';
  if (task.purpose === 'knowledge_analysis') return '知识文档 AI 整理';
  if (task.purpose === 'memory_tidy') return '长期记忆整理';
  return task.mode === 'external' ? '外部任务' : '智能任务';
}

export function timeText(timestamp?: string, timeOnly = false) {
  if (!timestamp) return '—';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    ...(!timeOnly ? { month: 'short', day: 'numeric' } : {}),
    hour: '2-digit', minute: '2-digit', ...(timeOnly ? { second: '2-digit' } : {}),
  }).format(date);
}

function requestKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
}

export function Icon({ name }: { name: 'workbench' | 'browser' | 'integration' | 'status' }) {
  return <span className={`icon ${name}`} aria-hidden="true">
    {name === 'workbench' ? <><i /><i /><i /><i /></> : null}
  </span>;
}

export function PanelHeading({ title, children }: { title: string; children?: ReactNode }) {
  return <header className="panel-heading"><h2>{title}</h2>{children}</header>;
}

export function Tag({ badge }: { badge: Badge }) {
  return <span className={`tag ${badge.tone}`}><span className="dot" aria-hidden="true" />{badge.label}</span>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><Icon name="status" /><strong>{title}</strong>{children}</div>;
}

export function ServiceStrip({ status }: { status: ServiceStatus | null }) {
  const label = (configured?: boolean) => configured === undefined ? '待检查' : configured ? '已配置' : '待配置';
  const capacity = status?.workspaceCapacity ?? status?.capacity;
  const filled = capacity ? Math.max(0, Math.min(100, capacity.used / Math.max(1, capacity.limit) * 100)) : 0;
  return <section className="ready-strip" aria-label="工作区服务状态">
    <div className="metric">
      <span className="metric-icon"><Icon name="browser" /></span>
      <div><span className="metric-label">云浏览器</span><span className="metric-value">
        <span className={`dot ${status?.browserConfigured ? 'ok' : status ? 'warn' : ''}`} aria-hidden="true" />
        {label(status?.browserConfigured)}</span></div>
    </div>
    <div className="metric">
      <span className="metric-icon"><Icon name="integration" /></span>
      <div><span className="metric-label">模型 API</span><span className="metric-value">
        <span className={`dot ${status?.modelConfigured ? 'ok' : status ? 'warn' : ''}`} aria-hidden="true" />
        {label(status?.modelConfigured)}</span></div>
    </div>
    <div className="metric">
      <span className="metric-icon"><Icon name="status" /></span>
      <div><span className="metric-label">{status?.workspaceCapacity ? '工作区并发' : '并发用量'}</span><span className="metric-value">
        {capacity ? <>{capacity.used}<span className="limit">/ {capacity.limit}</span></> : '待检查'}</span>
        {capacity ? <div className="meter" aria-hidden="true"><span style={{ width: `${filled}%` }} /></div> : null}</div>
    </div>
  </section>;
}

type ContextOption = { id: string; name: string; itemCount: number };
type ModelOption = Pick<ModelConnection, 'id' | 'revision' | 'name' | 'model' | 'vision'>;
type TaskModeOption = { id: string; label: string };
const contextLimit = 10;
const modelOptionValue = ({ id, revision }: ModelOption) => `${id}:${revision}`;

function TaskContextOptions({ label, options, selected, onChange, disabled, error }: {
  label: string; options?: ContextOption[]; selected: string[]; onChange: (ids: string[]) => void; disabled: boolean; error?: string;
}) {
  return <fieldset className="task-context-options" disabled={disabled}>
    <legend>{label} <small>{selected.length} / {contextLimit}</small></legend>
    <ErrorBanner message={error} />
    {options?.length ? options.map(option => {
      const checked = selected.includes(option.id);
      return <label key={option.id}>
        <input type="checkbox" checked={checked} disabled={!checked && selected.length >= contextLimit}
          onChange={() => onChange(checked ? selected.filter(id => id !== option.id) : [...selected, option.id])} />
        <span>{option.name} <small>· {option.itemCount} 条</small></span>
      </label>;
    }) : error ? null : <p className="quiet">{options ? `暂无${label}` : '正在读取…'}</p>}
  </fieldset>;
}

export function CreateTask({ service, onCreated, onUnauthorized }: {
  service: ServiceStatus | null;
  onCreated: (task: Task) => void;
  onUnauthorized: () => void;
}) {
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [contextOpened, openContext] = useState(false);
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [memoryGroupIds, setMemoryGroupIds] = useState<string[]>([]);
  const [modelChoice, chooseModel] = useState<ModelOption>();
  const [modelGeneration, refreshModels] = useState(0);
  const [choiceChanged, markChoiceChanged] = useState(false);
  const [modeChoice, chooseMode] = useState('');
  const [modeGeneration, refreshModes] = useState(0);
  const deploymentModel = service?.deploymentModelConfigured ?? service?.modelConfigured;
  const modelSettings = service?.modelSettingsConfigured ?? (service?.deploymentModelConfigured === false && service.modelConfigured);
  const models = useLibraryRead<{ models: ModelOption[] }>(modelSettings ? '/api/models/selectable' : null, modelGeneration, onUnauthorized);
  const taskModes = useLibraryRead<{ modes: TaskModeOption[] }>('/api/task-modes', modeGeneration, onUnauthorized);
  const projects = useLibraryRead<{ projects: ContextOption[] }>(contextOpened ? '/api/knowledge/projects' : null, 0, onUnauthorized);
  const memories = useLibraryRead<{ groups: ContextOption[] }>(contextOpened ? '/api/memory/groups' : null, 0, onUnauthorized);
  const lastAttempt = useRef<{ fingerprint: string; key: string } | null>(null);
  const inFlight = useRef(false);
  const modelOptions = models?.data?.models ?? [];
  const choiceValue = modelChoice ? modelOptionValue(modelChoice) : '';
  const selectedModel = modelOptions.find(option => modelOptionValue(option) === choiceValue);
  const missingChoice = Boolean(modelChoice && (!selectedModel || choiceChanged));
  const modelReady = modelChoice ? Boolean(selectedModel && !choiceChanged && !models?.error) : Boolean(deploymentModel);
  const modeOptions = (taskModes?.data?.modes ?? []).filter(option => option.id);
  const missingMode = Boolean(modeChoice && !modeOptions.some(option => option.id === modeChoice));
  const ready = service?.browserConfigured && modelReady && !missingMode;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = {
      title: title.trim(), goal: goal.trim(),
      ...(projectIds.length ? { projectIds: [...projectIds].sort() } : {}),
      ...(memoryGroupIds.length ? { memoryGroupIds: [...memoryGroupIds].sort() } : {}),
      ...(selectedModel ? { modelId: selectedModel.id, modelRevision: selectedModel.revision } : {}),
      ...(modeChoice ? { taskModeId: modeChoice } : {}),
    };
    if (!ready || inFlight.current || !input.title || !input.goal) return;
    const fingerprint = JSON.stringify(input);
    if (lastAttempt.current?.fingerprint !== fingerprint) {
      lastAttempt.current = { fingerprint, key: requestKey() };
    }
    inFlight.current = true;
    setSending(true);
    setError('');
    try {
      const { task } = await request<{ task: Task }>('/api/tasks', {
        body: { ...input, idempotencyKey: lastAttempt.current.key, mode: 'agent' },
      });
      lastAttempt.current = null;
      setTitle('');
      setGoal('');
      setProjectIds([]);
      setMemoryGroupIds([]);
      chooseModel(undefined);
      markChoiceChanged(false);
      chooseMode('');
      onCreated(task);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) onUnauthorized();
      else {
        if (selectedModel && failure instanceof ApiError && ['model_connection_changed', 'model_connection_not_found', 'model_unavailable'].includes(failure.code)) {
          markChoiceChanged(true);
          refreshModels(value => value + 1);
        }
        if (modeChoice && failure instanceof ApiError && failure.code === 'task_mode_invalid') refreshModes(value => value + 1);
        setError(errorText(failure));
      }
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  return <section className="panel" id="new-task">
    <PanelHeading title="新建智能任务"><span className="tag">云浏览器 · API 模型</span></PanelHeading>
    <form className="panel-body form" onSubmit={submit}>
      <div className="field">
        <label htmlFor="task-title">任务名称</label>
        <input id="task-title" name="title" value={title} maxLength={180} onChange={event => setTitle(event.target.value)} placeholder="例如 检查产品页的更新" required disabled={sending} />
      </div>
      <div className="field">
        <label htmlFor="task-goal">任务目标</label>
        <textarea id="task-goal" name="goal" value={goal} maxLength={16_000} onChange={event => setGoal(event.target.value)} placeholder="写明入口网址、要执行的操作和完成条件。" required disabled={sending} />
      </div>
      <div className="field">
        <label htmlFor="task-mode">任务模式</label>
        <select id="task-mode" className="btn" style={{ minWidth: 0, width: '100%' }} disabled={sending}
          value={modeChoice} aria-describedby="task-mode-status" onChange={event => { chooseMode(event.target.value); setError(''); }}>
          <option value="">自动识别</option>
          {missingMode ? <option value={modeChoice} disabled>原模式已不可用</option> : null}
          {modeOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
        <span className="field-note" id="task-mode-status">
          {missingMode ? '请选择其他模式或使用自动识别。' : taskModes?.error ? '暂时无法读取任务模式，可以使用自动识别。' :
            !taskModes ? '正在读取任务模式…' : '模式提供站点操作指引，任务目标决定操作授权。'}
          {taskModes?.error ? <> <button className="btn text" type="button" disabled={sending}
            onClick={() => refreshModes(value => value + 1)}>重新读取</button></> : null}
        </span>
      </div>
      {modelSettings || modelChoice ? <div className="field">
        <label htmlFor="task-model">模型连接</label>
        <select id="task-model" className="btn" style={{ minWidth: 0, width: '100%' }} disabled={sending} value={missingChoice ? 'stale' : choiceValue} aria-describedby="task-model-status" onChange={event => {
          chooseModel(modelOptions.find(option => modelOptionValue(option) === event.target.value));
          markChoiceChanged(false);
          setError('');
        }}>
          <option value="" disabled={!deploymentModel}>{deploymentModel ? '使用部署默认模型' : '选择已保存的模型连接'}</option>
          {missingChoice ? <option value="stale" disabled>{modelChoice?.name}（请重新选择）</option> : null}
          {modelOptions.map(option => <option key={modelOptionValue(option)} value={modelOptionValue(option)}>{option.name} · {option.model}{option.vision ? ' · 支持图片' : ''}</option>)}
        </select>
        <span className="field-note" id="task-model-status">
          {missingChoice ? '已选模型连接不可用，请重新选择。' : models?.error ? '暂时无法读取已保存的模型连接。' :
            !models ? '正在读取已保存的模型连接…' : !modelOptions.length ? '当前没有可用的已保存模型连接。' :
              !deploymentModel ? '当前部署未配置默认模型，请选择一项连接。' : '可选择已保存的连接用于本次任务。'}
          {models?.error && modelSettings ? <> <button className="btn text" type="button" onClick={() => refreshModels(value => value + 1)}>重新读取</button></> : null}
        </span>
      </div> : null}
      <details className="task-context" onToggle={event => { if (event.currentTarget.open) openContext(true); }}>
        <summary>使用资料 {projectIds.length + memoryGroupIds.length ? <span className="tag">已选 {projectIds.length + memoryGroupIds.length} 项</span> : <small>可选</small>}</summary>
        <div className="task-context-grid">
          <TaskContextOptions label="知识项目" options={projects?.data?.projects} selected={projectIds} onChange={setProjectIds} disabled={sending} error={projects?.error} />
          <TaskContextOptions label="长期记忆分组" options={memories?.data?.groups} selected={memoryGroupIds} onChange={setMemoryGroupIds} disabled={sending} error={memories?.error} />
        </div>
        <a className="task-context-link" href="#/library">管理资料库</a>
      </details>
      {service && (!service.browserConfigured || (!service.modelConfigured && !modelReady)) ? <p className="alert">
        {service.browserConfigured ? '请先配置模型 API。' : service.modelConfigured || modelReady ? '请先配置云浏览器。' : '请先配置云浏览器和模型 API。'}
        {' '}<a href="#/status">查看运行配置</a>
      </p> : null}
      {error ? <p className="alert failure" role="alert">{error}</p> : null}
      <div className="form-footer">
        <span className="field-note">提交后进入队列，可在任务详情查看进展。</span>
        <button className="btn primary" type="submit" disabled={!ready || sending || !title.trim() || !goal.trim()}>
          <span aria-hidden="true">↗</span>{sending ? '正在提交…' : '提交任务'}
        </button>
      </div>
    </form>
  </section>;
}

const taskListFilters: Array<{ id: TaskListStatus; label: string }> = [
  { id: 'all', label: '全部' }, { id: 'active', label: '进行中' }, { id: 'finished', label: '已结束' },
];
export function RecentTasks({ tasks, current, status, query, searchText, loading, error, pageIndex, canPrevious, canNext,
  onStatusChange, onQueryChange, onSearch, onClear, onPrevious, onNext }: {
  tasks: Task[];
  current?: string;
  status: TaskListStatus;
  query: string;
  searchText: string;
  loading: boolean;
  error: string;
  pageIndex: number;
  canPrevious: boolean;
  canNext: boolean;
  onStatusChange: (status: TaskListStatus) => void;
  onQueryChange: (value: string) => void;
  onSearch: (event: FormEvent<HTMLFormElement>) => void;
  onClear: () => void;
  onPrevious: () => void;
  onNext: () => void;
}) {
  return <section className="panel recent-panel">
    <PanelHeading title="近期任务" />
    <div className="list-filter">
      <div className="filterbar" role="group" aria-label="按任务状态筛选">
        {taskListFilters.map(item => <button type="button" key={item.id} aria-pressed={status === item.id}
          onClick={() => onStatusChange(item.id)}>{item.label}</button>)}
      </div>
      <form className="form" onSubmit={onSearch}>
        <div className="field">
          <label htmlFor="task-list-query">搜索任务标题或完整任务 ID</label>
          <div className="actions">
            <input id="task-list-query" type="search" value={searchText} maxLength={TASK_LIST_MAX_QUERY_LENGTH} placeholder="输入标题文字或完整 UUID"
              onChange={event => onQueryChange(event.target.value)} style={{ flex: '1 1 180px', minWidth: 0 }} />
            <button className="btn primary" type="submit">搜索</button>
            <button className="btn" type="button" disabled={!searchText && !query} onClick={onClear}>清除</button>
          </div>
        </div>
      </form>
    </div>
    {error ? <div className="panel-body"><p className="alert failure" role="alert">{error}</p></div> : null}
    {tasks.length ? <ul className="task-list">
      {tasks.map(task => <li key={task.id}><a className="task-row" href={taskHref(task.id)} aria-current={current === task.id ? 'page' : undefined}>
        <span className="task-glyph" aria-hidden="true" />
        <span><span className="task-title">{task.title}</span><span className="task-meta">{modeLabel(task)}
          {task.attempt && task.attempt > 1 ? ` · 第 ${task.attempt} 轮` : ''} · {timeText(task.createdAt)}</span>
          {currentBrowserWait(task) ? <span className="task-meta" role="status">{currentBrowserWait(task)}</span> : null}
        </span>
        <Tag badge={taskStates[task.status]} />
      </a></li>)}
    </ul> : <Empty title={loading ? '正在读取任务…' : error ? '任务列表暂不可用' : query ? '没有匹配的任务' : status !== 'all' ? '这个状态下暂无任务' : '还没有任务'}>
      {loading ? null : error ? null : query ? '请检查搜索内容，或清除搜索条件。' : status !== 'all' ? '尝试切换任务状态筛选。' : '提交第一项任务后，记录会显示在这里。'}
    </Empty>}
    <div className="panel-body form-footer">
      <span className="field-note">第 {pageIndex + 1} 页 · {tasks.length} 项</span>
      <div className="actions">
        <button className="btn" type="button" disabled={loading || !canPrevious} onClick={onPrevious}>上一页</button>
        <button className="btn" type="button" disabled={loading || !canNext} onClick={onNext}>下一页</button>
      </div>
    </div>
  </section>;
}

const externalWriteEvents = new Set(['external.write.verification_required', 'external.write.verified']);

function validActionId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
}

function knownBrowserTool(value: unknown): value is string {
  return typeof value === 'string' && browserToolNames.has(value);
}

function externalWriteEventText(event: TaskEvent) {
  const { jobId, name, readJobId, outcome } = event.data;
  if (!validActionId(jobId)) return '';
  if (event.type === 'external.write.verification_required') {
    return knownBrowserTool(name) ? `原操作 ${name} · 动作编号 ${jobId}` : '';
  }
  if (!validActionId(readJobId) || (outcome !== 'applied' && outcome !== 'not_applied')) return '';
  return `${outcome === 'applied' ? '登记为已生效' : '登记为未生效'} · 原动作 ${jobId} · 只读核对 ${readJobId}`;
}

function eventText(event: TaskEvent) {
  if (externalWriteEvents.has(event.type)) return externalWriteEventText(event);
  if (event.type === 'task.deferred') {
    return browserWaitText(event.data.reason, event.data.awaitingCreateReceipt) || '等待云浏览器资源可用后继续';
  }
  if (event.type === 'agent.model.retry_scheduled') {
    const { retryCount, retryAt } = event.data;
    const count = retryCount === 1 || retryCount === 2 ? `第 ${retryCount} 次重试` : '';
    const date = typeof retryAt === 'string' && retryAt.length === 24 ? new Date(retryAt) : undefined;
    const time = date && Number.isFinite(date.getTime()) && date.toISOString() === retryAt
      ? `最早重试于 ${timeText(retryAt, true)}` : '';
    return [count, time].filter(Boolean).join(' · ');
  }
  if (event.type === 'agent.model.started' || event.type === 'agent.model.incomplete' || event.type === 'agent.usage') {
    const { step, code, tokens, totalTokens, inputTokens, outputTokens } = event.data;
    const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    const stepText = count(step) && step > 0 ? `第 ${step} 轮` : '';
    if (event.type === 'agent.model.started') return stepText;
    if (event.type === 'agent.model.incomplete') {
      const reason = typeof code === 'string' && Object.hasOwn(modelIncompleteMessages, code)
        ? modelIncompleteMessages[code as keyof typeof modelIncompleteMessages] : '';
      return [stepText, reason].filter(Boolean).join(' · ');
    }
    const total = count(tokens) ? `累计 ${tokens.toLocaleString('zh-CN')} Token` :
      count(totalTokens) ? `${totalTokens.toLocaleString('zh-CN')} Token` : '';
    const split = count(inputTokens) && count(outputTokens) ? `输入 ${inputTokens} / 输出 ${outputTokens} Token` : '';
    return [stepText, total, split].filter(Boolean).join(' · ');
  }
  if (event.type === 'agent.loop.stopped') {
    const { round, tokens } = event.data;
    return [typeof round === 'number' ? `第 ${round} 轮` : '',
      typeof tokens === 'number' ? `累计 ${tokens.toLocaleString('zh-CN')} Token` : ''].filter(Boolean).join(' · ');
  }
  if (event.type === 'agent.plan.receipt') {
    const { name, planned, attempted, skipped, ok, code } = event.data;
    const identifier = (value: unknown) => typeof value === 'string' && /^[a-z][a-z0-9_]{0,59}$/.test(value) ? value : '';
    const counts = [planned, attempted, skipped].every(count => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)
      ? `计划 ${planned} 项，尝试 ${attempted} 项，跳过 ${skipped} 项` : '';
    const outcome = ok === true ? '已完成' : ok === false ? '有未完成步骤' : '';
    return [identifier(name), counts, outcome, identifier(code)].filter(Boolean).join(' · ');
  }
  const { message, text, summary, code, status, name, totalTokens, inputTokens, outputTokens } = event.data;
  const detail = [message, summary, text].find(item => typeof item === 'string' && item.length);
  if (typeof detail === 'string') return detail.slice(0, 700);
  const fields = [name, code, status].filter(item => typeof item === 'string').join(' · ');
  if (fields) return fields;
  if (typeof totalTokens === 'number') return `${totalTokens.toLocaleString('zh-CN')} Token`;
  if (typeof inputTokens === 'number' && typeof outputTokens === 'number') return `输入 ${inputTokens} / 输出 ${outputTokens} Token`;
  return '';
}

function useActivity(id: string, onChange: () => void) {
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [stream, setStream] = useState<'opening' | 'online' | 'retrying'>('opening');

  useEffect(() => {
    let refresh: number | null = null;
    const source = new EventSource(`${taskPath(id)}/events`);
    source.onopen = () => setStream('online');
    source.onerror = () => setStream('retrying');
    source.onmessage = event => {
      try {
        const item = JSON.parse(event.data) as TaskEvent;
        if (typeof item.id !== 'string' || typeof item.type !== 'string' || !item.data || typeof item.data !== 'object') return;
        const externalWriteEvent = externalWriteEvents.has(item.type);
        if (externalWriteEvent && !externalWriteEventText(item)) return;
        setEvents(previous => previous.some(entry => entry.id === item.id) ? previous : [...previous.slice(-149), item]);
        if (externalWriteEvent || item.type.startsWith('task.') || item.type.startsWith('browser.')) {
          if (refresh !== null) window.clearTimeout(refresh);
          refresh = window.setTimeout(onChange, 220);
        }
      } catch { /* A malformed event cannot corrupt details or the reconnect cursor. */ }
    };
    return () => {
      if (refresh !== null) window.clearTimeout(refresh);
      source.close();
    };
  }, [id, onChange]);
  return { events, stream };
}

export function BrowserFacts({ browser }: { browser: NonNullable<Task['browser']> }) {
  const billingLabel: Record<string, string> = { pending: '待结算', preparing: '准备计费', reserved: '已预留', settling: '结算中', settled: '已结算', waived: '已免除费用', review_required: '账单待确认', failed: '结算失败' };
  const saveLabel: Record<string, string> = { pending: '保存中', saved: '已保存', failed: '保存失败' };
  return <dl className="facts">
    <div><dt>浏览器状态</dt><dd>{browserStates[browser.status].label}</dd></div>
    {browser.expiresAt ? <div><dt>运行到期</dt><dd>{timeText(browser.expiresAt)}</dd></div> : null}
    <div><dt>登录状态保存</dt><dd>{browser.saveStatus ? saveLabel[browser.saveStatus] || browser.saveStatus : '无回执'}</dd></div>
    <div><dt>计费状态</dt><dd>{browser.billingStatus ? billingLabel[browser.billingStatus] || browser.billingStatus : '无回执'}</dd></div>
    {typeof browser.actualChargeCentipoints === 'number' ? <div><dt>实际计费</dt><dd>{(browser.actualChargeCentipoints / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} 点</dd></div> : null}
  </dl>;
}

function TaskAttemptHistory({ id, task, onUnauthorized }: { id: string; task: Task; onUnauthorized: () => void }) {
  const [version, setVersion] = useState(0);
  const history = useLibraryRead<ExternalAttemptHistory>(`${taskPath(id)}/attempts`, version, onUnauthorized);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) setVersion(current => current + 1);
    }, 8000);
    return () => window.clearInterval(timer);
  }, []);

  const runs = history?.data;
  const multiple = Boolean(runs && runs.attempts.length > 1);
  const rootId = task.attempt && task.externalRootId;
  if (!multiple && !rootId && !history?.error) return null;
  return <div className="detail-block">
    {runs && multiple ? <nav aria-label="任务运行轮次">
      <h3>运行轮次</h3>
      <ol className="task-list">
        {runs.attempts.map(run => {
          const selected = run.taskId === id;
          const browser = selected ? task.browser : run.browser;
          const release = browser && browserStates[browser.status];
          return <li key={run.taskId}>
            <a className="task-row" href={taskHref(run.taskId)} aria-current={selected ? 'page' : undefined}>
              <span className="task-glyph" aria-hidden="true" />
              <span><span className="task-title">第 {run.attempt} 轮</span>
                <span className="task-meta">{run.taskId === runs.currentTaskId ? '当前轮 · ' : ''}{timeText(run.createdAt)}</span></span>
              <span className="actions"><Tag badge={taskStates[selected ? task.status : run.status]} />
                {release ? <Tag badge={{ ...release, label: `浏览器 · ${release.label}` }} /> : null}</span>
            </a>
          </li>;
        })}
      </ol>
    </nav> : rootId ? <>
      <p className="quiet">外部任务第 {task.attempt} 轮</p>
      <a className="btn text" href={taskHref(rootId)}>查看首轮记录</a>
    </> : null}
    {history?.error ? <>
      <ErrorBanner message={history.error} />
      <button className="btn" type="button" onClick={() => setVersion(current => current + 1)}>重新读取运行轮次</button>
    </> : null}
  </div>;
}

export function TaskDetail({ id, task, onChange, onFinished, onUnauthorized }: {
  id: string;
  task: Task | undefined;
  onChange: () => void;
  onFinished: (task: Task) => void;
  onUnauthorized: () => void;
}) {
  const { events, stream } = useActivity(id, onChange);
  const [confirm, setConfirm] = useState(false);
  const [stopRequested, setStopRequested] = useState(false);
  const [pending, setPending] = useState(false);
  const [continuationGoal, setContinuationGoal] = useState('');
  const [error, setError] = useState('');
  const [acceptedExecution, setAcceptedExecution] = useState<ExecutionControl>();
  const [executionAction, setExecutionAction] = useState<ExecutionAction>();
  const [handoffGate, setHandoffGate] = useState<HandoffGate>();
  const [egressGate, setEgressGate] = useState<EgressGate>();
  const finishKey = useRef('');
  const continuationAttempt = useRef<{ fingerprint: string; requestId: string } | undefined>(undefined);
  const executionRequest = useRef<{ revision: number; action: ExecutionAction; requestId: string } | undefined>(undefined);
  const inFlight = useRef(false);
  const preparation = isPublishingPreparation(task);
  const baijiahaoManualAssets = task?.publicationAssets?.platformId === 'baijiahao' &&
    Boolean(task.publicationAssets.baijiahaoAdditionalCoverRefs || task.publicationAssets.imageRefs.length);
  const mediumBodyImages = task?.publicationAssets?.platformId === 'medium' && task.publicationAssets.imageRefs.length > 0;
  const writing = task?.purpose === 'publication_writing';
  const modelOnly = writing || task?.purpose === 'knowledge_analysis' || task?.purpose === 'memory_tidy';
  const browserWait = task && currentBrowserWait(task);
  const taskExecution = task && (preparation || task.mode === 'agent' && !task.purpose) && active(task) ? task.execution : undefined;
  const execution = taskExecution && acceptedExecution && acceptedExecution.revision > taskExecution.revision ? acceptedExecution : taskExecution;
  const waitingForVerification = execution?.phase === 'verification_required';
  const externalWriteReview = task?.mode === 'external' && !task.purpose && !task.miaoxiangBatchSize ? task.externalWriteReview : undefined;
  const readinessEventId = events.findLast(event => event.type === 'task.verification.ready')?.id;
  const verification = useTaskVerification({ id, enabled: task?.mode === 'agent' && !task.purpose,
    version: [execution?.revision, task?.updatedAt, readinessEventId].join('|'), onUnauthorized, onChange });
  const verificationClosing = verification.record?.decision?.action === 'close';
  const continuationOf = task?.continuationOf;
  const continuationEligible = Boolean(task && task.mode === 'agent' && !task.purpose &&
    ['done', 'failed', 'cancelled'].includes(task.status) &&
    (!task.browser || task.browser.status === 'released' || task.browser.status === 'failed') &&
    !verification.loading && !verification.readError && (!verification.record ||
      Boolean(verification.record.decision && verification.record.decision.outcome !== 'unresolved' &&
        verification.record.decision.action !== 'continue_read_only')));
  const hasVerificationClose = waitingForVerification && !confirm && !pending && !stopRequested &&
    !verification.readError && (verification.loading || verification.record?.canClose);
  const handoff = execution && (task?.browser?.status === 'ready' || task?.browser?.status === 'release_pending');
  const checkBrowserControls = Boolean(handoff && execution.phase === 'paused' && task?.browser?.status === 'ready' && !preparation);
  const currentHandoff = handoff && handoffGate?.revision === execution.revision ? handoffGate : undefined;
  const handoffBusy = Boolean(currentHandoff?.busy || currentHandoff?.mutationPending);
  const currentEgress = handoff && egressGate?.revision === execution.revision ? egressGate : undefined;
  const egressBusy = Boolean(currentEgress?.busy || currentEgress?.mutationPending);
  const egressBlocked = Boolean(egressBusy || currentEgress?.unconfirmed || checkBrowserControls && !currentEgress);
  const handoffBlocksResume = Boolean(currentHandoff?.resumeBlocked || checkBrowserControls && !currentHandoff);
  const resumeBlocked = handoffBlocksResume || egressBlocked;
  const browserMutationPending = Boolean(currentHandoff?.mutationPending || currentEgress?.mutationPending);
  const checkingBrowserControls = checkBrowserControls && (!currentHandoff || !currentEgress || currentHandoff.busy || currentEgress.busy);

  async function control(action: ExecutionAction) {
    if (preparation || inFlight.current || !execution || stopRequested || verification.busy || verificationClosing || confirm || handoffBusy || egressBusy || action === 'resume' && resumeBlocked) return;
    if (action === 'pause' && execution.phase !== 'active' || action === 'resume' && execution.phase !== 'paused') return;
    let current = executionRequest.current;
    if (!current || current.revision !== execution.revision || current.action !== action) {
      current = { revision: execution.revision, action, requestId: requestKey() };
      executionRequest.current = current;
    }
    inFlight.current = true;
    setExecutionAction(action);
    setError('');
    try {
      const { execution: confirmed } = await request<ControlReceipt>(`${taskPath(id)}/${action}`, {
        body: { expectedRevision: current.revision, requestId: current.requestId },
      });
      setAcceptedExecution(confirmed);
      onChange();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) onUnauthorized();
      else {
        setError(errorText(failure));
        if (failure instanceof ApiError && failure.status === 409) onChange();
      }
    } finally {
      inFlight.current = false;
      setExecutionAction(undefined);
    }
  }

  async function finish() {
    if (inFlight.current || !task || verification.busy || verificationClosing || hasVerificationClose || browserMutationPending) return;
    inFlight.current = true;
    finishKey.current ||= requestKey();
    setError('');
    setPending(true);
    try {
      const outcome = await request<{ task?: Task; ok?: boolean; pending?: boolean; text?: string }>(`${taskPath(id)}/finish`, {
        body: { status: 'cancelled', idempotencyKey: finishKey.current },
      });
      if (outcome.ok === false || !outcome.task) {
        setError(outcome.text || '停止请求未得到确认，请查看执行动态后重试。');
        return;
      }
      setConfirm(false);
      setStopRequested(outcome.pending === true);
      onFinished(execution && active(outcome.task) ? { ...outcome.task, execution } : outcome.task);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) onUnauthorized();
      else setError(errorText(failure));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  async function continueTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const goal = continuationGoal.trim();
    if (!task || !continuationEligible || !goal || inFlight.current) return;
    const fingerprint = JSON.stringify({ goal });
    if (continuationAttempt.current?.fingerprint !== fingerprint) {
      continuationAttempt.current = { fingerprint, requestId: requestKey() };
    }
    inFlight.current = true;
    setPending(true);
    setError('');
    try {
      const { task: continued } = await request<{ task: Task; created: boolean }>(taskPath(id) + '/continue', {
        body: { goal, idempotencyKey: continuationAttempt.current.requestId },
      });
      continuationAttempt.current = undefined;
      setContinuationGoal('');
      onFinished(continued);
      window.location.hash = taskHref(continued.id);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) onUnauthorized();
      else {
        setError(errorText(failure));
        if (failure instanceof ApiError && failure.status === 409) onChange();
      }
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  const lastEvents = [...events].reverse();
  return <div className="detail">
    {task ? <section className="panel detail-header">
      <header className="panel-heading">
        <div><h2>{task.title}</h2><p>{modeLabel(task)} · 创建于 {timeText(task.createdAt)}</p></div>
        <Tag badge={taskStates[task.status]} />
      </header>
      <div className="panel-body">
        {continuationOf ? <div className="detail-block"><a className="btn text" href={taskHref(continuationOf)}>返回原任务</a></div> : null}
        {task.mode === 'external' && !task.purpose && !task.miaoxiangBatchSize
          ? <TaskAttemptHistory key={id} id={id} task={task} onUnauthorized={onUnauthorized} /> : null}
        <div className="detail-block"><h3>任务目标</h3><p className="text-block">{task.goal}</p>
          {task.miaoxiangBatchSize && <p className="text-block">妙响批次 · {task.miaoxiangBatchSize} 首</p>}
        </div>
        {task.summary ? <div className="detail-block"><h3>任务结果</h3><p className="text-block">{task.summary}</p></div> : null}
        {task.externalReport?.items.length ? <section className="detail-block" aria-labelledby="external-report-title">
          <h3 id="external-report-title">外部助手自报结果</h3>
          <p className="quiet">发布状态以平台回执为准。</p>
          <ol className="instructions">
            {task.externalReport.items.map((item, index) => <li key={index}>
              <p className="text-block"><strong>{item.title}</strong> <Tag badge={taskStates[item.status]} /></p>
              {item.url ? <p className="text-block muted">{item.url}</p> : null}
              {item.note ? <p className="text-block">{item.note}</p> : null}
            </li>)}
          </ol>
        </section> : null}
        {continuationEligible ? <div className="detail-block">
          <h3>修改要求并继续</h3>
          <p className="quiet">新任务会保留原任务对话、操作记录和累计用量，并启动新的云浏览器会话。</p>
          <form className="form" onSubmit={event => void continueTask(event)}>
            <div className="field">
              <label htmlFor="task-continuation-goal">新的任务要求</label>
              <textarea id="task-continuation-goal" name="goal" value={continuationGoal} maxLength={16_000}
                onChange={event => setContinuationGoal(event.target.value)} placeholder="补充或调整要求，系统会参考原任务上下文继续。" required disabled={pending} />
            </div>
            <div className="form-footer">
              <span className="field-note">原任务记录会保留。</span>
              <button className="btn primary" type="submit" disabled={pending || !continuationGoal.trim()}>
                {pending ? '正在创建续跑任务…' : '继续任务'}
              </button>
            </div>
          </form>
        </div> : null}
        {preparation ? <div className="detail-block">
          <h3>平台发文准备</h3>
          {execution?.phase === 'paused' ? <>
            <p className="quiet" role="status">编辑器已就绪，可以人工核对。</p>
            <ol className="publishing-step-list publication-preparation-guide">
              <li>接管下方的云浏览器，核对当前账号、标题和正文。</li>
              <li>今日头条选用无封面，保持首发声明和同步微头条未选，打开「确认发布」弹层。掘金点顶栏「发布」打开设置，选定分类和标签。</li>
              <li>Medium {mediumBodyImages ? '从下方下载本版正文配图，在同一个草稿中按列表顺序逐张上传并插入。图注留空，图片不加链接。再' : ''}
                点顶部 Publish，确认发布目标（个人主页或出版物）、付费设置和所选主题。</li>
              <li>{baijiahaoManualAssets ? `百家号按冻结顺序上传封面和正文配图原图，${task?.publicationAssets?.baijiahaoAdditionalCoverRefs ? '设置第 1–3 张封面' : '设置本版必选封面'}并插入正文配图；核对 4:3 预览。不要点击发布，保留原编辑页并交还浏览器，回到工作台后授权一次性提交。` :
                '百家号在原图文编辑页核对工作台已上传的唯一封面及 4:3 预览，最终的「发布」交给工作台执行。'}</li>
              <li>大鱼号核对本版原稿，编辑器为空时按原稿填写。先把此处列出的封面和正文配图原图上传到原 UEditor 的个人素材库，再按顺序设置第 1 张必选横版封面、可选第 2、3 张横版封面和可选 3:4 竖版封面；按列表顺序插入正文配图。平台可能把各封面图在正文保留一次，请核对并避免重复插入。核对默认作者与信息来源，点「发表」打开「文章预览」，最终的「确认发表」交给工作台执行。</li>
              <li>B 站专栏按本版原稿填写标题和正文，下载并按冻结顺序插入正文配图，位置可在各段之间调整。打开「发布设置」，选择「所有人可见」并关闭定时发布。如有封面，上传本版 16:9 封面并确认预览保留整张图，否则保持自定义封面关闭。蓝色「发布」交给工作台执行。</li>
              <li>保留站点的确认区并交还浏览器。回到发文草稿核对本版稿件和设置，再授权工作台执行最终提交。</li>
            </ol>
          </> : active(task) ? <p className="quiet" role="status">正在准备编辑器。浏览器就绪后可人工核对。</p> : null}
          {task.publicationAssets ? <div className="detail-block">
            <p className="quiet">第 {task.publicationAssets.contentRevision} 版{task.publicationAssets.platformId === 'bilibili' ? 'B 站专栏' :
              task.publicationAssets.platformId === 'baijiahao' ? '百家号' :
                task.publicationAssets.platformId === 'medium' ? ' Medium 正文配图' : '大鱼号'}原图</p>
            <PublicationAssets platformId={task.publicationAssets.platformId} coverRef={task.publicationAssets.coverRef}
              dayuCover={task.publicationAssets.dayuCover} baijiahaoAdditionalCoverRefs={task.publicationAssets.baijiahaoAdditionalCoverRefs}
              imageRefs={task.publicationAssets.imageRefs} />
          </div> : null}
          <a className="btn text" href="#/publishing">返回发文草稿</a>
        </div> : null}
        {execution && !preparation && !waitingForVerification ? <div className="detail-block task-execution-controls">
          <div className="actions"><h3>执行控制</h3><Tag badge={executionBadges[execution.phase]} /></div>
          <p className="quiet" role="status">{executionNotes[execution.phase]}</p>
          {execution.phase === 'active' || execution.phase === 'paused' ? <div className="actions">
            {execution.phase === 'active' ? <button type="button" className="btn" disabled={Boolean(executionAction) || pending || confirm || stopRequested || verification.busy || verificationClosing || handoffBusy || egressBusy}
              onClick={() => void control('pause')}>{executionAction === 'pause' ? '正在申请暂停…' : '暂停执行'}</button> :
              <button type="button" className="btn primary" disabled={Boolean(executionAction) || pending || confirm || stopRequested || verification.busy || verificationClosing || handoffBusy || resumeBlocked}
                onClick={() => void control('resume')}>{executionAction === 'resume' ? '正在申请恢复…' : '恢复执行'}</button>}
          </div> : null}
          {checkingBrowserControls ? <p className="quiet" role="status">正在核对原会话的接管和出口状态。</p> : null}
          {execution.phase === 'paused' && !checkingBrowserControls && egressBlocked ? <p className="quiet">请查询原会话的出口状态，确认后可恢复执行。</p> : null}
          {execution.phase === 'paused' && !checkingBrowserControls && handoffBlocksResume ? <p className="quiet">请查询下方的接管状态，确认人工操作已结束后恢复执行。</p> : null}
        </div> : null}
        <TaskVerificationPanel state={verification} waiting={waitingForVerification} terminal={!active(task)} canView={task.browser?.status === 'ready'}
          disabled={active(task) && (pending || confirm || stopRequested || Boolean(executionAction) || handoffBusy || egressBusy)}
          onUnauthorized={onUnauthorized} />
        {externalWriteReview ? <section className="detail-block" aria-labelledby="external-write-review-title">
          <h3 id="external-write-review-title">外部写操作待核对</h3>
          <p className="quiet" role="status">{active(task) ? <>
            请用发起任务的外部工具只读检查原会话页面，再调用 <code>task_verify_action</code> 登记观察结果。
          </> : '原操作结果仍待确认，当前轮次已结束。'}</p>
          <dl className="facts">
            {knownBrowserTool(externalWriteReview.name) ? <div><dt>原操作</dt><dd><code>{externalWriteReview.name}</code></dd></div> : null}
            {validActionId(externalWriteReview.jobId) ? <div><dt>动作编号</dt><dd><code>{externalWriteReview.jobId}</code></dd></div> : null}
          </dl>
        </section> : null}
        {modelOnly ? null : <div className="detail-block"><h3>云浏览器</h3>
          {browserWait ? <p className="quiet" role="status">{browserWait}。
            {task.browserWait?.reason === 'release_confirmation'
              ? task.browserWait.awaitingCreateReceipt === true ? '收到原会话编号后，系统会继续核对释放。' : '系统会继续核对原会话。'
              : '条件就绪后会继续执行。'}</p> : null}
          {task.browser ? <BrowserFacts browser={task.browser} /> : !browserWait ? <p className="quiet">当前任务未取得浏览器运行回执。</p> : null}
          {task.purpose !== 'knowledge_preview' && task.purpose !== 'manual_session' && (task.browser?.status === 'ready' || handoff) ? <BrowserInspection key={id} taskId={id} readOnly={Boolean(task.purpose || handoff)} onUnauthorized={onUnauthorized}
            egress={handoff && !preparation ? { revision: execution.revision,
              allowed: execution.phase === 'paused' && task.browser?.status === 'ready' && !stopRequested,
              disabled: pending || confirm || Boolean(executionAction) || handoffBusy || handoffBlocksResume,
              checkOnOpen: checkBrowserControls,
              onGate: gate => setEgressGate(previous => previous && previous.revision > gate.revision ? previous : gate),
            } : undefined}
            handoff={handoff && execution.phase !== 'verification_required' ? {
              revision: execution.revision, allowed: execution.phase === 'paused', disabled: pending || confirm || Boolean(executionAction) || egressBlocked,
              closing: stopRequested, checkOnOpen: checkBrowserControls,
              onGate: gate => setHandoffGate(previous => previous && previous.revision > gate.revision ? previous : gate),
            } : undefined} /> : null}
        </div>}
        {task.purpose === 'manual_session' && (task.browser?.status === 'ready' || active(task)) ?
          <ManualSessionPanel taskId={id} onUnauthorized={onUnauthorized} onChanged={onChange} /> : null}
        {active(task) && !verificationClosing && (!hasVerificationClose || stopRequested) ? <div className="detail-block cancel-row">
          <p className="quiet" role={stopRequested ? 'status' : undefined}>{modelOnly ? stopRequested ? '已发送停止请求，正在等待回执。' :
            confirm ? `确定停止本次${writing ? '模型写稿' : ' AI 整理'}？` : writing ? '可停止本次写稿。' : '可停止正在进行的 AI 整理。' :
            stopRequested ? '已发送停止请求，正在等待停止与释放回执。' :
            confirm ? '确定停止任务并申请释放云浏览器？' : waitingForVerification ? '停止后，任务结果保留为未确认。' : '停止后仍可查看已有结果和浏览器释放状态。'}</p>
          {stopRequested ? null : confirm ? <div className="actions">
            <button type="button" className="btn" disabled={pending} onClick={() => { setConfirm(false); setError(''); }}>{execution?.phase === 'paused' || execution?.phase === 'verification_required' ? '取消停止' : '继续运行'}</button>
            <button type="button" className="btn danger" disabled={pending || verification.busy || browserMutationPending} onClick={() => void finish()}>{pending ? '正在停止…' : '确认停止'}</button>
          </div> : <button type="button" className="btn danger" disabled={Boolean(executionAction) || verification.busy || browserMutationPending} onClick={() => setConfirm(true)}>停止任务</button>}
        </div> : null}
        {error ? <p className="alert failure" role="alert">{error}</p> : null}
      </div>
    </section> : <section className="panel"><Empty title="等待任务详情" /></section>}
    <section className="panel">
      <PanelHeading title="执行动态"><span className="live-label" role="status">
        <span className={`dot ${stream === 'online' ? 'ok' : 'warn'}`} aria-hidden="true" />
        {stream === 'online' ? '实时连接' : stream === 'opening' ? '正在连接' : '正在重连'}
      </span></PanelHeading>
      {lastEvents.length ? <ol className="event-list" aria-label="最新事件在前">
        {lastEvents.map(event => {
          const text = eventText(event);
          return <li key={event.id}>
            <span className="dot" aria-hidden="true" />
            <span className="event-label">{eventLabels[event.type] || event.type}</span>
            <small>{timeText(event.createdAt, true)}</small>
            {text ? <p>{text}</p> : null}
          </li>;
        })}
      </ol> : <Empty title="暂无执行事件" />}
    </section>
  </div>;
}

type BrowserRunState = {
  path?: string;
  runs: BrowserRunListItem[];
  nextCursor?: string;
  loading: boolean;
  refreshing: boolean;
  loadingMore: boolean;
  error: string;
  retryMore: boolean;
};

const emptyBrowserRunState: BrowserRunState = {
  runs: [], loading: true, refreshing: false, loadingMore: false, error: '', retryMore: false,
};

export type BrowserRunFilters = {
  scope: BrowserRunScope;
  query: string;
  status: BrowserStatus | 'all';
};

function browserRunsPath({ scope, query, status }: BrowserRunFilters, cursor?: string) {
  const params = new URLSearchParams({ scope });
  if (query) params.set('q', query);
  if (status !== 'all') params.set('status', status);
  if (cursor) params.set('cursor', cursor);
  return `/api/browser/runs?${params}`;
}

function uniqueRuns(runs: BrowserRunListItem[]) {
  return [...new Map(runs.map(run => [run.id, run])).values()];
}

function appendUniqueRuns(existing: BrowserRunListItem[], incoming: BrowserRunListItem[]) {
  const byId = new Map(existing.map(task => [task.id, task]));
  for (const task of incoming) byId.set(task.id, task);
  return [...byId.values()];
}

type ReviewDetail = { label: string; value?: string; format?: 'code' | 'time' };

function reviewTime(value?: string) {
  const time = value === undefined ? NaN : Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function CopyReviewDetails({ taskId, details }: { taskId: string; details: ReviewDetail[] }) {
  const [feedback, setFeedback] = useState<'copied' | 'failed'>();
  async function copy() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(details.flatMap(({ label, value }) => value === undefined ? [] : [`${label}: ${value}`]).join('\n'));
      setFeedback('copied');
    } catch {
      setFeedback('failed');
    }
  }
  return <span className="actions">
    <button className="btn text" type="button" onClick={() => void copy()} aria-label={`复制任务 ${taskId} 的核对信息`}>
      {feedback === 'copied' ? '已复制核对信息' : '复制核对信息'}
    </button>
    {feedback === 'failed' ? <small role="status">复制失败，可手动选择文本。</small> : null}
  </span>;
}

function BrowserRunReview({ run }: { run: BrowserRunListItem }) {
  const review = run.review;
  if (!review) return <div className="detail-block"><p className="quiet" role="status">启动核对记录暂不可用，请打开任务详情检查原回执。</p></div>;
  const closeProgress = review.closeStatus === 'running' ? '正在收尾' :
    review.closeStatus === 'queued' ? '收尾排队中' : '暂无进行中的收尾';
  const details: ReviewDetail[] = [
    { label: '任务 ID', value: run.id, format: 'code' },
    { label: '预留时间（UTC）', value: reviewTime(review.reservedAt), format: 'time' },
    { label: '最近的不确定回执（UTC）', value: reviewTime(review.lastUnconfirmedAt), format: 'time' },
    { label: '启动尝试次数', value: String(review.createChecks) },
  ];
  if (review.maxSeconds !== undefined) details.push({ label: '配置运行上限', value: `${review.maxSeconds} 秒` });
  if (review.lastDispatchRecordedAt) {
    details.push({ label: '创建派发记录（UTC）', value: reviewTime(review.lastDispatchRecordedAt), format: 'time' });
  }
  if (review.providerRequest) {
    const { id, receivedAt, httpStatus } = review.providerRequest;
    details.push({ label: '供应商请求编号', value: id, format: 'code' },
      { label: '供应商回执接收时间（UTC）', value: reviewTime(receivedAt), format: 'time' });
    if (httpStatus !== undefined) details.push({ label: 'HTTP 状态', value: String(httpStatus) });
  }
  details.push({ label: '收尾进度', value: closeProgress });
  return <div className="detail-block">
    <dl className="facts">
      {details.map(({ label, value, format }) => <div key={label}><dt>{label}</dt><dd>{value === undefined ? '暂无记录' :
        format === 'time' ? <time dateTime={value}>{value}</time> : format === 'code' ? <code>{value}</code> : value}</dd></div>)}
    </dl>
    <CopyReviewDetails taskId={run.id} details={details} />
  </div>;
}

export function CloudRuns({ filters, onFiltersChange, onUnauthorized }: {
  filters: BrowserRunFilters;
  onFiltersChange: (filters: BrowserRunFilters) => void;
  onUnauthorized: () => void;
}) {
  const { scope, query, status } = filters;
  const [searchText, setSearchText] = useState(query);
  const [refreshVersion, refresh] = useState(0);
  const [savedState, setState] = useState<BrowserRunState>(emptyBrowserRunState);
  const path = browserRunsPath(filters);
  const state = savedState.path === path ? savedState : emptyBrowserRunState;
  const requestVersion = useRef(0);
  const currentPath = useRef(path);
  const requestInFlight = useRef(false);
  const moreController = useRef<AbortController | null>(null);
  currentPath.current = path;

  function changeScope(next: BrowserRunScope) {
    if (next !== scope) onFiltersChange({ ...filters, scope: next, status: 'all' });
  }

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onFiltersChange({ ...filters, query: searchText.trim() });
  }

  function clearSearch() {
    setSearchText('');
    onFiltersChange({ ...filters, query: '' });
  }

  useEffect(() => {
    const version = ++requestVersion.current;
    const controller = new AbortController();
    requestInFlight.current = true;
    moreController.current?.abort();
    setState(previous => previous.path !== path ? { ...emptyBrowserRunState, path } : {
      ...previous, loading: previous.runs.length === 0, refreshing: previous.runs.length > 0,
      loadingMore: false, error: '', retryMore: false,
    });
    void request<BrowserRunPage>(path, { signal: controller.signal }).then(page => {
      if (controller.signal.aborted || version !== requestVersion.current || currentPath.current !== path) return;
      setState({ path, runs: uniqueRuns(page.runs), nextCursor: page.nextCursor, loading: false, refreshing: false,
        loadingMore: false, error: '', retryMore: false });
    }).catch(failure => {
      if (controller.signal.aborted || version !== requestVersion.current || currentPath.current !== path) return;
      if (failure instanceof ApiError && failure.status === 401) { onUnauthorized(); return; }
      setState(previous => ({ ...previous, loading: false, refreshing: false, loadingMore: false,
        error: errorText(failure), retryMore: false }));
    }).finally(() => {
      if (version === requestVersion.current) requestInFlight.current = false;
    });
    return () => {
      controller.abort();
      moreController.current?.abort();
    };
  }, [path, refreshVersion, onUnauthorized]);

  useEffect(() => {
    if (scope !== 'current' && scope !== 'review') return;
    const timer = window.setInterval(() => {
      if (!requestInFlight.current) refresh(value => value + 1);
    }, 8_000);
    return () => window.clearInterval(timer);
  }, [scope]);

  async function loadMore() {
    const cursor = state.nextCursor;
    const version = requestVersion.current;
    if (scope !== 'history' || !cursor || state.loading || state.refreshing || state.loadingMore) return;
    moreController.current?.abort();
    const controller = new AbortController();
    moreController.current = controller;
    setState(previous => ({ ...previous, loadingMore: true, error: '', retryMore: false }));
    try {
      const page = await request<BrowserRunPage>(browserRunsPath(filters, cursor), { signal: controller.signal });
      if (controller.signal.aborted || version !== requestVersion.current || currentPath.current !== path) return;
      setState(previous => ({ ...previous, runs: appendUniqueRuns(previous.runs, page.runs), nextCursor: page.nextCursor,
        loadingMore: false, error: '', retryMore: false }));
    } catch (failure) {
      if (controller.signal.aborted || version !== requestVersion.current || currentPath.current !== path) return;
      if (failure instanceof ApiError && failure.status === 401) { onUnauthorized(); return; }
      setState(previous => ({ ...previous, loadingMore: false, error: errorText(failure), retryMore: true }));
    }
  }

  const retryMore = state.retryMore;
  return <section className="panel">
    <PanelHeading title="浏览器运行"><div className="filterbar" role="group" aria-label="选择浏览器运行范围">
      <button type="button" aria-pressed={scope === 'current'} onClick={() => changeScope('current')}>当前运行</button>
      <button type="button" aria-pressed={scope === 'review'} onClick={() => changeScope('review')}>启动待核对</button>
      <button type="button" aria-pressed={scope === 'history'} onClick={() => changeScope('history')}>历史运行</button>
    </div><button className="btn button-icon" type="button" onClick={() => refresh(value => value + 1)}
      disabled={state.loading || state.refreshing || state.loadingMore} title="刷新运行列表" aria-label="刷新运行列表">⟳</button></PanelHeading>
    {scope === 'review' ? <div className="panel-body">
      <p className="quiet">这些运行仍占用浏览器名额。可打开任务详情查看事件，并复制核对信息向百智云排查。 <a href="https://capybrowser.app.baizhi.cloud/docs/reference-lifecycle.md" target="_blank" rel="noreferrer">百智云运行与释放说明</a></p>
    </div> : null}
    <div className="list-filter">
      <div className="filterbar run-status-filter" role="group" aria-label="按浏览器状态筛选">
        <button type="button" aria-pressed={status === 'all'} onClick={() => onFiltersChange({ ...filters, status: 'all' })}>全部状态</button>
        {browserRunStatuses[scope].map(value => <button key={value} type="button" aria-pressed={status === value}
          onClick={() => onFiltersChange({ ...filters, status: value })}>{browserStates[value].label}</button>)}
      </div>
      <form className="form" role="search" aria-label="搜索浏览器运行" onSubmit={submitSearch}>
        <div className="field">
          <label htmlFor="browser-run-query">搜索任务标题或完整任务 ID</label>
          <div className="actions">
            <input id="browser-run-query" type="search" value={searchText} maxLength={TASK_LIST_MAX_QUERY_LENGTH}
              onChange={event => setSearchText(event.target.value)} style={{ flex: '1 1 180px', minWidth: 0 }} />
            <button className="btn primary" type="submit">搜索</button>
            <button className="btn" type="button" disabled={!searchText && !query} onClick={clearSearch}>清除搜索</button>
          </div>
        </div>
      </form>
    </div>
    {state.error ? <div className="panel-body"><p className="alert failure" role="alert">{state.error}
      {retryMore ? <button className="btn" type="button" disabled={state.loadingMore} onClick={() => void loadMore()}>重试加载</button> : null}
    </p></div> : null}
    {state.loading ? <Empty title={scope === 'history' ? '正在读取历史运行…' : scope === 'review' ? '正在读取启动待核对列表…' : '正在读取当前运行…'} /> : state.runs.length ? <div className="cloud-list" aria-busy={state.refreshing}>
      {state.runs.map(task => <article className="cloud-card" key={task.id}>
        <header><h3><a href={taskHref(task.id)}>{task.title}</a></h3><Tag badge={scope === 'review' && task.browser.status === 'starting' ?
          { label: '启动待核对', tone: 'warn' } : browserStates[task.browser.status]} /></header>
        {scope === 'review' ? <BrowserRunReview run={task} /> : <BrowserFacts browser={task.browser} />}
      </article>)}
    </div> : state.error ? null : query || status !== 'all' ? <Empty title="没有符合条件的运行" /> :
    <Empty title={scope === 'history' ? '暂无历史运行' : scope === 'review' ? '暂无启动待核对记录' : '当前没有运行中的浏览器'}>
      {scope === 'history' ? '浏览器会话结束后，状态和释放回执会显示在这里。' :
        scope === 'review' ? '创建结果尚未关联到原会话的任务会显示在这里。' : null}
    </Empty>}
    {scope === 'history' && state.nextCursor && !state.loading ? <div className="panel-body">
      <button className="btn" type="button" disabled={state.loadingMore || state.refreshing} onClick={() => void loadMore()}>
        {state.loadingMore ? '正在读取更多…' : '加载更多历史'}
      </button>
    </div> : null}
  </section>;
}
