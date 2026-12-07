import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { DOUYIN_LOOP_MODE, SCHEDULE_LOOP_MAX_TOKENS, SCHEDULE_LOOP_MIN_TOKENS } from '../../../packages/contracts/schedule-loop';
import type { Cadence, Schedule, ScheduleInput, ScheduleRotation, ScheduleRun, ScheduleVariant } from '../../../packages/domain/automation/index.js';
import { ApiError, errorText, request } from './api';
import type { ServiceStatus } from './api';
import { Empty, PanelHeading, Tag, timeText } from './task-view';
import './automation.css';

const schedulesPath = '/api/automation/schedules';
const schedulePath = (id: string) => `${schedulesPath}/${encodeURIComponent(id)}`;
const requestId = () => 'schedule-' + Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
type List<T extends string, V> = Record<T, V[]>;
type Choice = { id: string; name: string };
type EditorChoice = { kind: 'create' } | { kind: 'edit'; schedule: Schedule } | { kind: 'copy'; schedule: Schedule };
type ActionChoice = EditorChoice | { kind: Operation; schedule: Schedule };
type GoalPolishStatus = 'queued' | 'running' | 'done' | 'failed' | 'unknown';
type GoalPolishResult = { id: string; status: GoalPolishStatus; suggestion?: string; code?: string };
type GoalPolishResponse = { polish: GoalPolishResult };
type GoalPolishView = { fingerprint: string; requestId: string; polish?: GoalPolishResult };
type GoalPolishAction = 'start' | 'query' | 'retry' | 'new';
const scheduleTitleLimit = 180;
const goalPolishWaitLimitMs = 185_000;
const loopTokenRange = `${SCHEDULE_LOOP_MIN_TOKENS.toLocaleString('zh-CN')}–${SCHEDULE_LOOP_MAX_TOKENS.toLocaleString('zh-CN')}`;
const loopTokenText = (tokens: number) => `${tokens.toLocaleString('zh-CN')} Token`;

function copyTitle(title: string) {
  const suffix = '（副本）';
  return title.slice(0, scheduleTitleLimit - suffix.length).replace(/[\ud800-\udbff]$/, '').trimEnd() + suffix;
}

function requestUuid() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function describeCadence(cadence: Cadence) {
  if (cadence.kind === 'interval') return `每 ${cadence.minutes} 分钟`;
  if (cadence.kind === 'cron') return `Cron ${cadence.expression}`;
  return `${cadence.start}–${cadence.end} 内随机执行 ${cadence.count} 次 · 最短间隔 ${cadence.minGap} 分钟`;
}

function inZone(timestamp: string, timezone: string) {
  try {
    return new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(timestamp));
  } catch { return timeText(timestamp); }
}

function readFailure(error: unknown, onUnauthorized: () => void) {
  if (error instanceof ApiError && error.status === 401) { onUnauthorized(); return ''; }
  return errorText(error);
}

function useRead<T>(path: string | null, onUnauthorized: () => void, poll = 0) {
  const [data, setData] = useState<{ path: string; value: T }>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(Boolean(path));
  const flight = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    if (!path) return;
    flight.current?.abort();
    const controller = new AbortController();
    flight.current = controller;
    setLoading(true);
    setError('');
    void request<T>(path, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setData({ path, value });
    }).catch(failure => {
      if (!controller.signal.aborted) setError(readFailure(failure, onUnauthorized));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
  }, [path, onUnauthorized]);
  useEffect(() => {
    refresh();
    const timer = poll ? window.setInterval(refresh, poll) : null;
    return () => {
      if (timer !== null) window.clearInterval(timer);
      flight.current?.abort();
    };
  }, [refresh, poll]);
  return { data: data?.path === path ? data.value : undefined, error, loading, refresh };
}

function useWrite(onUnauthorized: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  async function perform(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError(readFailure(failure, onUnauthorized)); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return { busy, error, setError, perform };
}

function Modal({ title, busy, onClose, children }: { title: string; busy: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const trigger = document.activeElement;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  return <dialog className="resource-dialog automation-dialog" ref={ref} aria-labelledby="schedule-dialog-title" onCancel={event => {
    event.preventDefault();
    if (!busy) onClose();
  }}>
    <header className="panel-heading"><h2 id="schedule-dialog-title">{title}</h2>
      <button className="btn button-icon" type="button" aria-label="关闭对话框" onClick={onClose} disabled={busy}>×</button>
    </header>
    {children}
  </dialog>;
}

function Alert({ text }: { text: string }) {
  return text ? <p className="alert failure" role="alert">{text}</p> : null;
}

const goalPolishPath = (id: string) => `/api/automation/goal-polish/${encodeURIComponent(id)}`;
const goalPolishStatusText: Record<GoalPolishStatus, string> = {
  queued: '排队中', running: '正在润色', done: '建议已生成', failed: '润色失败', unknown: '结果待确认',
};
const goalPolishCodeText: Record<string, string> = {
  goal_polish_expired: '排队时间超过上限，可重新发起润色。',
  goal_polish_unconfirmed: '润色结果待确认。请查询同一请求状态。',
  goal_polish_queue_full: '润色队列已满，请稍后使用同一请求编号重试。',
  goal_polish_not_found: '润色请求不存在或已过期。',
  goal_polish_input_invalid: '目标为空或包含无效字符。',
  goal_polish_input_too_large: '目标超过所选模型的上下文或 Token 上限，请缩短目标或更换模型。',
  goal_polish_output_invalid: '模型没有返回可以采用的任务目标。',
  goal_polish_output_truncated: '模型返回的目标不完整，请缩短目标或选择允许更长输出的模型。',
  goal_polish_model_failed: '模型调用未完成，请检查模型连接。',
  model_unavailable: '所选模型当前不可用，请刷新模型目录或选择其他模型。',
  model_connection_not_found: '所选模型已不可用，请重新选择。',
  model_connection_changed: '所选模型版本已变化，请重新选择模型。',
  workspace_model_budget_exhausted: '工作区当月 Token 预算不足，请核对额度。',
};
function goalPolishErrorText(error: unknown) {
  if (error instanceof ApiError) return goalPolishCodeText[error.code] || (error.code ? 'AI 润色请求未完成，请查询当前请求或稍后重试。' : error.message);
  return errorText(error);
}

function waitForGoalPolishPoll(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal.aborted) { resolve(); return; }
    let timer = 0;
    const finish = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    timer = window.setTimeout(finish, 2_000);
    signal.addEventListener('abort', finish, { once: true });
  });
}

const scheduleKinds: { id: Cadence['kind']; label: string }[] = [
  { id: 'interval', label: '固定间隔' }, { id: 'cron', label: 'Cron 表达式' }, { id: 'random', label: '每日随机时段' },
];

const runModes = {
  single: { label: '单任务', hint: '每次触发派发同一项任务。' },
  ordered: { label: '顺序轮换', hint: '每次选择一套方案，按列表顺序循环。' },
  random: { label: '随机轮换', hint: '每轮打乱方案顺序，依次用完后再开始下一轮。' },
  fanout: { label: '全部派发', hint: '每次触发将所有方案作为一批任务加入队列。' },
} as const;
type RunMode = 'single' | ScheduleRotation;
type VariantDraft = ScheduleVariant & { key: number };
type BrowserOptions = { profiles: Choice[]; lines: Choice[] };
type BrowserValues = Pick<ScheduleInput, 'profileId' | 'egressLineId'>;
type TaskBindings = Pick<ScheduleInput, 'taskModeId' | 'model'>;
type ModelBinding = NonNullable<TaskBindings['model']>;
type ModeChoice = { id: string; label: string; hint?: string };
type ModelChoice = ModelBinding & { name: string; model: string };
type BindingCatalog = { modes?: ModeChoice[]; models?: ModelChoice[]; modelSettings: boolean; deploymentModel?: boolean };
const minVariants = 2;
const maxVariants = 8;

const modelValue = ({ id, revision }: ModelBinding) => `model:${id}:${revision}`;

function bindingValues({ taskModeId, model }: TaskBindings): TaskBindings {
  return { ...(taskModeId === undefined ? {} : { taskModeId }), ...(model === undefined ? {} : { model }) };
}

function describeMode(id: TaskBindings['taskModeId'], catalog: BindingCatalog) {
  return id ? catalog.modes?.find(item => item.id === id)?.label ?? id : '自动识别';
}

function describeModel(model: TaskBindings['model'], catalog: BindingCatalog) {
  if (!model) return '部署默认模型';
  const current = catalog.models?.find(item => item.id === model.id);
  return `${current?.name ?? model.id} · 版本 ${model.revision}`;
}

function ScheduleBindingsSummary({ schedule, catalog }: { schedule: Schedule; catalog: BindingCatalog }) {
  const mode = describeMode(schedule.taskModeId, catalog);
  const model = describeModel(schedule.model, catalog);
  const bindings = [schedule, ...(schedule.variants ?? [])];
  const { modes, models } = catalog;
  const staleMode = modes && bindings.some(({ taskModeId }) => taskModeId && !modes.some(item => item.id === taskModeId));
  const staleModel = models && bindings.some(({ model }) => model && !models.some(item => modelValue(item) === modelValue(model)));
  return <>
    {schedule.taskModeId || schedule.model ? <p>任务模式 {mode} · 模型 {model}</p> : null}
    {staleMode || staleModel ? <p className="schedule-binding-warning">{staleMode && staleModel ? '部分模式和模型版本当前不可用。' :
      staleMode ? '有已保存的任务模式当前不可用。' : '有已保存的模型版本当前不可用。'}</p> : null}
    {schedule.variants?.length ? <details className="schedule-bindings-summary">
      <summary>查看方案设置</summary>
      <ul>{schedule.variants.map((variant, index) => <li key={index}><strong>{variant.title}</strong>
        <p>任务模式 {variant.taskModeId === undefined ? `沿用计划 · ${mode}` : describeMode(variant.taskModeId, catalog)}</p>
        <p>模型 {variant.model === undefined ? `沿用计划 · ${model}` : describeModel(variant.model, catalog)}</p>
      </li>)}</ul>
    </details> : null}
  </>;
}

function BindingFields({ values, catalog, inherited, copying, onChange }: {
  values: TaskBindings; catalog: BindingCatalog; inherited?: boolean; copying?: boolean; onChange: (patch: TaskBindings) => void;
}) {
  const modeLabel = useId();
  const modelLabel = useId();
  const { taskModeId, model } = values;
  const activeMode = catalog.modes?.find(option => option.id === taskModeId);
  const savedMode = Boolean(taskModeId && !activeMode);
  const activeModel = model && catalog.models?.find(option => modelValue(option) === modelValue(model));
  const savedModel = Boolean(model && !activeModel);
  const updatedModel = model && catalog.models?.find(option => option.id === model.id);
  const modeValue = taskModeId ? `mode:${taskModeId}` : inherited && taskModeId === undefined ? 'inherit' : 'automatic';
  const chosenModel = model ? modelValue(model) : inherited && model === undefined ? 'inherit' : 'deployment';
  return <div className="resource-form-row schedule-task-bindings">
    <label className="field"><span id={modeLabel}>任务模式</span>
      <select aria-labelledby={modeLabel} value={modeValue} onChange={event => {
        const value = event.target.value;
        onChange({ taskModeId: value === 'inherit' ? undefined : value === 'automatic' ? null : value.slice('mode:'.length) });
      }}>
        {inherited ? <option value="inherit">沿用计划任务模式</option> : null}
        <option value="automatic">自动识别任务模式</option>
        {savedMode ? <option value={modeValue}>已保存模式 · {taskModeId}</option> : null}
        {(catalog.modes ?? []).map(option => <option key={option.id} value={`mode:${option.id}`}>{option.label}</option>)}
      </select>
      {savedMode && catalog.modes ? <small className="field-note schedule-binding-warning">{copying
        ? '原任务模式当前不可用。复制时请选择可用的模式。' : '此模式当前不在目录内，保存会保留原设置。'}</small> :
        activeMode?.hint ? <small className="field-note">{activeMode.hint}</small> : null}
    </label>
    <label className="field"><span id={modelLabel}>模型连接</span>
      <select aria-labelledby={modelLabel} value={chosenModel} onChange={event => {
        const value = event.target.value;
        const option = catalog.models?.find(item => modelValue(item) === value);
        if (option) onChange({ model: { id: option.id, revision: option.revision } });
        else if (value === 'inherit' || value === 'deployment') onChange({ model: value === 'inherit' ? undefined : null });
      }}>
        {inherited ? <option value="inherit">沿用计划模型</option> : null}
        <option value="deployment">使用部署默认模型</option>
        {model && savedModel ? <option value={chosenModel}>已保存 · {describeModel(model, catalog)}</option> : null}
        {(catalog.models ?? []).map(option => <option key={modelValue(option)} value={modelValue(option)}>{option.name} · {option.model} · 版本 {option.revision}</option>)}
      </select>
      {savedModel && (catalog.models || !catalog.modelSettings) ? <small className="field-note schedule-binding-warning">
        {copying ? (updatedModel ? `原计划绑定版本 ${model?.revision}，当前可选版本为 ${updatedModel.revision}。请选择新计划要使用的模型。`
          : '原模型连接当前不可用。请选择新计划要使用的模型。') :
          updatedModel ? `此计划保存的是版本 ${model?.revision}，当前可选版本为 ${updatedModel.revision}。保存会保留原版本。` : '原模型连接当前不可用，保存会保留原绑定。'}
      </small> : chosenModel === 'deployment' && catalog.deploymentModel === false ? <small className="field-note schedule-binding-warning">当前部署模型未配置，使用此选项的任务暂时无法派发。</small> : null}
    </label>
  </div>;
}

function GoalPolish({ goal, model, modelLabel, modelChecking, modelUnavailable, attempts, attemptScope, onApply, onUnauthorized }: {
  goal: string; model?: ModelBinding; modelLabel: string; modelChecking: boolean; modelUnavailable: boolean;
  attempts: Map<string, string>; attemptScope: string; onApply: (suggestion: string) => void; onUnauthorized: () => void;
}) {
  const fingerprint = JSON.stringify({ goal, modelId: model?.id ?? null, modelRevision: model?.revision ?? null });
  const registryKey = `${attemptScope}\u0000${fingerprint}`;
  const fingerprintRef = useRef(fingerprint);
  fingerprintRef.current = fingerprint;
  const [view, setView] = useState<GoalPolishView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [retrySameId, setRetrySameId] = useState(false);
  const [appliedGoal, setAppliedGoal] = useState<string>();
  const generation = useRef(0);
  const activeController = useRef<AbortController | null>(null);
  const deadlineTimer = useRef<number | null>(null);
  const inFlight = useRef(false);

  useEffect(() => {
    generation.current++;
    if (deadlineTimer.current !== null) window.clearTimeout(deadlineTimer.current);
    deadlineTimer.current = null;
    activeController.current?.abort();
    activeController.current = null;
    inFlight.current = false;
    setBusy(false);
    setView(undefined);
    setError('');
    setNotice('');
    setRetrySameId(false);
    return () => {
      if (deadlineTimer.current !== null) window.clearTimeout(deadlineTimer.current);
      deadlineTimer.current = null;
      activeController.current?.abort();
    };
  }, [fingerprint]);

  const currentView = view?.fingerprint === fingerprint ? view : undefined;
  const requestAlreadyStarted = attempts.has(registryKey);
  const polish = currentView?.polish;
  const canQuery = Boolean(goal.trim());
  const canStart = canQuery && !modelChecking && !modelUnavailable;
  const operationCurrent = (controller: AbortController, version: number, capturedFingerprint: string) =>
    !controller.signal.aborted && generation.current === version && fingerprintRef.current === capturedFingerprint;

  async function followStatus(attemptId: string, initial: GoalPolishResult, controller: AbortController, version: number, capturedFingerprint: string) {
    let latest = initial;
    for (let poll = 0; poll < 92 && (latest.status === 'queued' || latest.status === 'running'); poll++) {
      await waitForGoalPolishPoll(controller.signal);
      if (!operationCurrent(controller, version, capturedFingerprint)) return;
      const { polish: updated } = await request<GoalPolishResponse>(goalPolishPath(attemptId), { signal: controller.signal });
      if (!operationCurrent(controller, version, capturedFingerprint)) return;
      latest = updated;
      setView({ fingerprint: capturedFingerprint, requestId: attemptId, polish: updated });
    }
    if (operationCurrent(controller, version, capturedFingerprint) && (latest.status === 'queued' || latest.status === 'running')) {
      setNotice('已自动等待约 3 分钟，任务可能仍在处理。可继续查询或使用同一编号重试。');
    }
  }

  async function perform(action: GoalPolishAction) {
    if (!canQuery || inFlight.current || action !== 'query' && !canStart) return;
    let attemptId = action === 'new' ? undefined : attempts.get(registryKey);
    if (!attemptId) {
      if (action !== 'start' && action !== 'new') return;
      attemptId = requestUuid();
      attempts.set(registryKey, attemptId);
      while (attempts.size > 24) {
        const oldest = attempts.keys().next().value;
        if (oldest === undefined) break;
        attempts.delete(oldest);
      }
    }
    const requestId = attemptId;
    const capturedFingerprint = fingerprint;
    const version = ++generation.current;
    const controller = new AbortController();
    activeController.current?.abort();
    activeController.current = controller;
    inFlight.current = true;
    deadlineTimer.current = window.setTimeout(() => {
      if (!operationCurrent(controller, version, capturedFingerprint)) return;
      controller.abort();
      activeController.current = null;
      deadlineTimer.current = null;
      inFlight.current = false;
      setBusy(false);
      setRetrySameId(true);
      setNotice('已自动等待约 3 分钟，任务可能仍在处理。可继续查询或使用同一编号重试。');
    }, goalPolishWaitLimitMs);
    setBusy(true);
    setError('');
    setNotice('');
    if (action !== 'query') setRetrySameId(false);
    setView({ fingerprint: capturedFingerprint, requestId });
    try {
      const response = action === 'query'
        ? await request<GoalPolishResponse>(goalPolishPath(requestId), { signal: controller.signal })
        : await request<GoalPolishResponse>('/api/automation/goal-polish', {
          body: { requestId, goal, ...(model ? { modelId: model.id, modelRevision: model.revision } : {}) }, signal: controller.signal,
        });
      if (!operationCurrent(controller, version, capturedFingerprint)) return;
      setView({ fingerprint: capturedFingerprint, requestId, polish: response.polish });
      setRetrySameId(false);
      if (response.polish.status === 'queued' || response.polish.status === 'running') {
        await followStatus(requestId, response.polish, controller, version, capturedFingerprint);
      }
    } catch (failure) {
      if (!operationCurrent(controller, version, capturedFingerprint)) return;
      if (failure instanceof ApiError && failure.status === 401) { onUnauthorized(); return; }
      setError(goalPolishErrorText(failure));
      const canReplay = !(failure instanceof ApiError) || failure.status >= 500 ||
        ['goal_polish_queue_full', 'goal_polish_not_found', 'model_unavailable'].includes(failure.code) ||
        action === 'query' && retrySameId;
      setRetrySameId(canReplay);
      if (canReplay) setNotice('查询或重试将沿用同一请求编号。');
    } finally {
      if (deadlineTimer.current !== null && activeController.current === controller) {
        window.clearTimeout(deadlineTimer.current);
        deadlineTimer.current = null;
      }
      if (operationCurrent(controller, version, capturedFingerprint)) {
        inFlight.current = false;
        setBusy(false);
        activeController.current = null;
      }
    }
  }

  function stopWaiting() {
    const controller = activeController.current;
    if (!controller) return;
    generation.current++;
    if (deadlineTimer.current !== null) window.clearTimeout(deadlineTimer.current);
    deadlineTimer.current = null;
    controller.abort();
    activeController.current = null;
    inFlight.current = false;
    setBusy(false);
    setNotice('已停止等待，服务端任务状态未改变。可使用同一编号继续查询。');
  }

  function adoptSuggestion() {
    if (!polish?.suggestion) return;
    setAppliedGoal(polish.suggestion);
    onApply(polish.suggestion);
  }

  const statusText = polish ? `${goalPolishStatusText[polish.status]}${polish.code ? ` · ${goalPolishCodeText[polish.code] || '服务返回了暂不可用的错误，请稍后重试或联系管理员。'}` : ''}` : '';
  const needsRecovery = Boolean(currentView && !busy && polish?.status !== 'done');
  const startAction: GoalPolishAction = requestAlreadyStarted ? 'query' : 'start';
  return <div className="schedule-goal-polish">
    <p className="field-note">使用{model ? `计划模型 · ${modelLabel}` : '部署默认模型'}。建议只填入目标草稿；检查后需手动采用并保存计划。</p>
    {modelChecking ? <p className="field-note" role="status">正在核对当前模型版本…</p> : null}
    {modelUnavailable ? <p className="field-note schedule-binding-warning" role="alert">当前计划模型版本不在工作区模型目录中。请刷新目录或选择其他模型后再润色。</p> : null}
    {appliedGoal === goal ? <p className="field-note" role="status">建议已填入目标草稿；请检查并保存计划。</p> : null}
    {busy ? <p className="field-note" role="status">正在{polish?.status === 'running' ? '等待模型生成建议' : '提交或核对润色请求'}…</p> : null}
    {statusText ? <p className="field-note" role="status">{statusText}</p> : null}
    <Alert text={error} />
    {notice ? <p className="field-note" role="status">{notice}</p> : null}
    {polish?.status === 'done' ? <div className="schedule-goal-polish-result">
      <h3>润色建议</h3>
      {polish.suggestion ? <p>{polish.suggestion}</p> : <p className="quiet">服务未返回建议，请核对目标或稍后重试。</p>}
      {polish.suggestion ? <button className="btn" type="button" onClick={adoptSuggestion}>采用建议</button> : null}
    </div> : null}
    <div className="resource-actions">
      {!currentView ? <button className="btn" type="button" disabled={!(requestAlreadyStarted ? canQuery : canStart) || busy}
        onClick={() => void perform(startAction)}>{requestAlreadyStarted ? '查询此请求' : 'AI 润色'}</button> : null}
      {needsRecovery ? <>
        <button className="btn" type="button" disabled={!canQuery || busy} onClick={() => void perform('query')}>查询状态</button>
        {retrySameId ? <button className="btn" type="button" disabled={!canStart || busy}
          onClick={() => void perform('retry')}>用同一编号重试</button> : null}
        {polish?.status === 'failed' ? <button className="btn" type="button" disabled={!canStart || busy}
          onClick={() => void perform('new')}>重新润色</button> : null}
      </> : null}
      {busy ? <button className="btn" type="button" onClick={stopWaiting}>停止等待</button> : null}
    </div>
  </div>;
}

function BrowserFields({ profiles, lines, profileId, egressLineId, inherited, onChange }: BrowserOptions & BrowserValues & {
  inherited?: boolean; onChange: (key: keyof BrowserValues, value: string) => void;
}) {
  const profileLabel = useId();
  const egressLabel = useId();
  return <div className="resource-form-row">
    <label className="field"><span id={profileLabel}>浏览器空间</span><select aria-labelledby={profileLabel} value={profileId ?? ''} onChange={event => onChange('profileId', event.target.value)}>
      <option value="">{inherited ? '使用计划默认空间' : '独立临时运行'}</option>
      {profileId && !profiles.some(item => item.id === profileId) ? <option value={profileId}>当前空间 · {profileId}</option> : null}
      {profiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    <label className="field"><span id={egressLabel}>网络出口</span><select aria-labelledby={egressLabel} value={egressLineId ?? ''} onChange={event => onChange('egressLineId', event.target.value)}>
      <option value="">{inherited ? '使用计划默认出口' : '沿用空间或服务偏好'}</option>
      {egressLineId && !lines.some(item => item.id === egressLineId) ? <option value={egressLineId}>当前线路 · {egressLineId}</option> : null}
      {lines.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
  </div>;
}

function browserValues(profileId?: string, egressLineId?: string): BrowserValues {
  return { ...(profileId ? { profileId } : {}), ...(egressLineId ? { egressLineId } : {}) };
}

function VariantFields({ entry, index, count, options, catalog, mode, copying, onChange, onMove, onRemove }: {
  entry: VariantDraft; index: number; count: number; options?: BrowserOptions; catalog: BindingCatalog; mode: ScheduleRotation; copying: boolean;
  onChange: (patch: Partial<ScheduleVariant>) => void; onMove: (offset: -1 | 1) => void; onRemove: () => void;
}) {
  const label = `方案 ${index + 1}`;
  const goalId = useId();
  return <fieldset className="schedule-variant">
    <legend>{label}</legend>
    <label className="field"><span>任务名称</span><input value={entry.title} maxLength={180} required onChange={event => onChange({ title: event.target.value })} /></label>
    <div className="field"><label htmlFor={goalId}>任务目标</label><textarea id={goalId} value={entry.goal} maxLength={16_000} required onChange={event => onChange({ goal: event.target.value })} /></div>
    {options ? <BrowserFields {...options} profileId={entry.profileId} egressLineId={entry.egressLineId} inherited
      onChange={(key, value) => onChange({ [key]: value })} /> : null}
    <BindingFields values={entry} catalog={catalog} inherited copying={copying} onChange={onChange} />
    <div className="resource-actions">
      {mode === 'ordered' ? <>
        <button className="btn" type="button" aria-label={`上移${label}`} disabled={index === 0} onClick={() => onMove(-1)}>上移</button>
        <button className="btn" type="button" aria-label={`下移${label}`} disabled={index === count - 1} onClick={() => onMove(1)}>下移</button>
      </> : null}
      <button className="btn danger" type="button" aria-label={`移除${label}`} disabled={count <= minVariants} onClick={onRemove}>移除</button>
    </div>
  </fieldset>;
}

function CadenceFields({ kind, initial }: { kind: Cadence['kind']; initial?: Cadence }) {
  if (kind === 'cron') return <div className="field" key={kind}>
    <label htmlFor="schedule-cron">Cron 表达式</label>
    <input id="schedule-cron" name="expression" aria-describedby="schedule-cron-hint" defaultValue={initial?.kind === 'cron' ? initial.expression : '0 9 * * 1-5'} maxLength={160} required />
    <small className="field-note" id="schedule-cron-hint">五段依次为分、时、日、月、周。示例表示工作日 09:00。</small>
  </div>;
  if (kind === 'interval') return <label className="field" key={kind}><span>执行间隔（分钟）</span>
    <input name="minutes" type="number" min={1} max={525600} step={1} defaultValue={initial?.kind === 'interval' ? initial.minutes : 60} required />
  </label>;
  const existing = initial?.kind === 'random' ? initial : undefined;
  return <div className="resource-form-row" key={kind}>
    <label className="field"><span>时段开始</span><input name="start" type="time" defaultValue={existing?.start ?? '09:00'} required /></label>
    <label className="field"><span>时段结束</span><input name="end" type="time" defaultValue={existing?.end ?? '18:00'} required /></label>
    <label className="field"><span>每天执行次数</span><input name="count" type="number" min={1} max={1000} step={1} defaultValue={existing?.count ?? 2} required /></label>
    <label className="field"><span>最短间隔（分钟）</span><input name="minGap" type="number" min={1} max={1440} step={1} defaultValue={existing?.minGap ?? 30} required /></label>
  </div>;
}

function asCadence(kind: Cadence['kind'], form: FormData): Cadence {
  if (kind === 'cron') return { kind, expression: String(form.get('expression') ?? '').trim() };
  if (kind === 'interval') return { kind, minutes: Number(form.get('minutes')) };
  return { kind, start: String(form.get('start')), end: String(form.get('end')), count: Number(form.get('count')), minGap: Number(form.get('minGap')) };
}

function ScheduleEditor({ target, browserConfigured, catalog, catalogError, catalogLoading, refreshCatalog, polishAttempts, onUnauthorized, onClose, onDone }: {
  target: EditorChoice; browserConfigured?: boolean; catalog: BindingCatalog; catalogError: boolean; catalogLoading: boolean; refreshCatalog: () => void;
  polishAttempts: Map<string, string>; onUnauthorized: () => void; onClose: () => void; onDone: (message: string) => void;
}) {
  const schedule = target.kind === 'create' ? undefined : target.schedule;
  const editing = target.kind === 'edit' ? target.schedule : undefined;
  const copying = target.kind === 'copy';
  const [kind, setKind] = useState<Cadence['kind']>(schedule?.cadence.kind ?? 'interval');
  const [goal, setGoal] = useState(schedule?.goal ?? '');
  const [browser, setBrowser] = useState<BrowserValues>(() => browserValues(schedule?.profileId, schedule?.egressLineId));
  const [bindings, setBindings] = useState<TaskBindings>(() => bindingValues(schedule ?? {}));
  const [mode, setMode] = useState<RunMode>(schedule?.variants?.length ? schedule.rotation ?? 'ordered' : 'single');
  const [loopEnabled, setLoopEnabled] = useState(editing?.loopTokenBudget != null);
  const [loopTokens, setLoopTokens] = useState(schedule?.loopTokenBudget?.toString() ?? '');
  const allowsLoop = mode === 'single' && bindings.taskModeId === DOUYIN_LOOP_MODE;
  const willLoop = allowsLoop && loopEnabled;
  const selectedPolishModel = bindings.model && typeof bindings.model === 'object' ? bindings.model : undefined;
  const selectedPolishModelEntry = selectedPolishModel && catalog.models?.find(item => modelValue(item) === modelValue(selectedPolishModel));
  const polishModelChecking = Boolean(selectedPolishModel && catalogLoading && !catalog.models);
  const polishModelUnavailable = Boolean(selectedPolishModel && !polishModelChecking && !selectedPolishModelEntry);
  const polishModelLabel = selectedPolishModelEntry ? `${selectedPolishModelEntry.name} · ${selectedPolishModelEntry.model} · 版本 ${selectedPolishModelEntry.revision}` :
    describeModel(selectedPolishModel, catalog);
  const [variants, setVariants] = useState<VariantDraft[]>(() => schedule?.variants?.length
    ? schedule.variants.map((variant, key) => ({ ...variant, key }))
    : Array.from({ length: minVariants }, (_, key) => ({ key, title: '', goal: '' })));
  const nextKey = useRef(variants.length);
  const write = useWrite(onUnauthorized);
  const profileData = useRead<List<'profiles', Choice & { status?: string }>>(browserConfigured ? '/api/browser/profiles' : null, onUnauthorized);
  const egressData = useRead<List<'lines', Choice & { available?: boolean }>>(browserConfigured ? '/api/browser/egress' : null, onUnauthorized);
  const proxyData = useRead<List<'proxies', Choice>>(browserConfigured ? '/api/browser/proxies' : null, onUnauthorized);
  const profiles = (profileData.data?.profiles ?? []).filter(profile => profile.status !== 'deleting' && profile.status !== 'recovery_required');
  const lines = [
    { id: 'default', name: '默认云出口（覆盖空间偏好）' },
    ...(egressData.data?.lines ?? []).filter(item => item.id !== 'default' && item.available === true),
    ...(proxyData.data?.proxies ?? []).map(item => ({ id: item.id, name: `${item.name}（自有代理）` })),
  ];
  const options = { profiles, lines };
  const creation = useRef<{ payload: string; key: string }>(null);

  function clearLoop() {
    setLoopEnabled(false);
    setLoopTokens('');
  }

  function changeRunMode(next: RunMode) {
    setMode(next);
    if (next !== 'single') clearLoop();
  }

  function changeBindings(patch: TaskBindings) {
    setBindings(previous => ({ ...previous, ...patch }));
    if (Object.hasOwn(patch, 'taskModeId') && patch.taskModeId !== DOUYIN_LOOP_MODE) clearLoop();
  }

  function addVariant() {
    const entry = { key: nextKey.current++, title: '', goal: '' };
    setVariants(previous => [...previous, entry]);
  }

  function moveVariant(index: number, offset: -1 | 1) {
    setVariants(previous => {
      const reordered = [...previous];
      const other = index + offset;
      [reordered[index], reordered[other]] = [reordered[other], reordered[index]];
      return reordered;
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const entries = variants.map(variant => ({
      title: variant.title.trim(), goal: variant.goal.trim(), ...browserValues(variant.profileId, variant.egressLineId), ...bindingValues(variant),
    }));
    if (mode !== 'single' && entries.some(entry => !entry.title || !entry.goal)) {
      write.setError('请为每套方案填写任务名称和目标。');
      return;
    }
    const budget = Number(loopTokens);
    if (willLoop && (!/^[0-9]+$/.test(loopTokens) || !Number.isSafeInteger(budget) ||
      budget < SCHEDULE_LOOP_MIN_TOKENS || budget > SCHEDULE_LOOP_MAX_TOKENS)) {
      write.setError(`循环总 Token 预算须为 ${loopTokenRange} 之间的整数。`);
      return;
    }
    const loopTokenBudget = willLoop ? budget : null;
    const input: ScheduleInput = {
      title: String(form.get('title') ?? '').trim(),
      goal: goal.trim() || (mode === 'single' ? '' : entries[0].goal),
      timezone: String(form.get('timezone') ?? '').trim(),
      enabled: form.get('enabled') === 'on', cadence: asCadence(kind, form),
      ...browserValues(browser.profileId, browser.egressLineId),
      ...bindingValues(bindings),
      ...(loopTokenBudget !== (editing?.loopTokenBudget ?? null) ? { loopTokenBudget } : {}),
      ...(mode !== 'single' ? { variants: entries, rotation: mode } : editing?.variants?.length ? { variants: null } : {}),
    };
    if (!input.title || !input.goal || !input.timezone) { write.setError('请填写计划名称、任务目标和 IANA 时区。'); return; }
    void write.perform(async () => {
      if (editing) await request(schedulePath(editing.id), { method: 'PATCH', body: { ...input, expectedRevision: editing.revision } });
      else {
        const payload = JSON.stringify(input);
        if (creation.current?.payload !== payload) creation.current = { payload, key: requestId() };
        await request(schedulesPath, { body: { ...input, requestId: creation.current.key } });
      }
      onDone(editing ? '已保存自动化计划。' : copying ? '已复制为新计划。' : '已创建自动化计划。');
    });
  }

  const title = target.kind === 'copy' ? copyTitle(target.schedule.title) : schedule?.title;
  return <Modal title={editing ? '编辑计划' : copying ? '复制为新计划' : '新建自动化计划'} busy={write.busy} onClose={onClose}>
    <form className="panel-body form" onSubmit={submit}>
      <fieldset className="resource-fields" disabled={write.busy}>
        <label className="field"><span>计划名称</span><input name="title" defaultValue={title} maxLength={scheduleTitleLimit} required data-initial-focus /></label>
        <label className="field"><span id="schedule-run-mode-label">执行方式</span><select value={mode} onChange={event => changeRunMode(event.target.value as RunMode)}
          aria-labelledby="schedule-run-mode-label" aria-describedby="schedule-mode-hint">
          {(Object.entries(runModes) as [RunMode, (typeof runModes)[RunMode]][]).map(([value, option]) => <option key={value} value={value}>{option.label}</option>)}
        </select></label>
        <p className="field-note schedule-mode-note" id="schedule-mode-hint">{runModes[mode].hint}</p>
        {mode === 'single' ? <div className="field"><label htmlFor="schedule-goal">任务目标</label>
          <textarea id="schedule-goal" name="goal" value={goal} onChange={event => setGoal(event.target.value)} maxLength={16_000} required />
          <GoalPolish goal={goal} model={selectedPolishModel} modelLabel={polishModelLabel} modelChecking={polishModelChecking}
            modelUnavailable={polishModelUnavailable} attempts={polishAttempts} attemptScope={schedule?.id ?? 'new-plan'}
            onApply={setGoal} onUnauthorized={onUnauthorized} />
        </div> : null}
        <div className="resource-form-row">
          <label className="field"><span>时区</span><input name="timezone" defaultValue={schedule?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} maxLength={80} required /></label>
          <label className="field"><span id="schedule-cadence-label">执行频率</span><select aria-labelledby="schedule-cadence-label" value={kind} onChange={event => setKind(event.target.value as Cadence['kind'])}>
            {scheduleKinds.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select></label>
        </div>
        <CadenceFields kind={kind} initial={schedule?.cadence} />
        <BindingFields values={bindings} catalog={catalog} copying={copying} onChange={changeBindings} />
        {allowsLoop ? <fieldset className="publishing-choices resource-fields">
          <legend>抖音循环</legend>
          <label className="schedule-check"><input type="checkbox" checked={willLoop} onChange={event => setLoopEnabled(event.target.checked)} />启用抖音循环</label>
          {copying && schedule?.loopTokenBudget != null && !willLoop ?
            <p className="field-note">原计划循环上限为 {loopTokenText(schedule.loopTokenBudget)}。副本需要重新确认启用循环。</p> : null}
          {willLoop ? <>
            <label className="field"><span>循环总 Token 预算</span><input type="text" inputMode="numeric" pattern="[0-9]+"
              value={loopTokens} onChange={event => setLoopTokens(event.target.value)} required aria-describedby="schedule-loop-token-hint" /></label>
            <p className="field-note" id="schedule-loop-token-hint">填写 {loopTokenRange} 的整数。一次调度在同一云浏览器会话内逐轮执行，所有轮次共用这个总上限。累计用量也受所选模型的单任务预算限制，模型调用和会话创建继续核对工作区额度。原会话到期后结束本次循环。</p>
          </> : null}
        </fieldset> : null}
        {editing?.loopTokenBudget != null && !willLoop ?
          <p className="field-note" role="status">保存后将关闭此计划的循环设置，后续触发只执行单轮。</p> : null}
        <div className="actions schedule-catalog-refresh">
          <button className="btn text" type="button" disabled={catalogLoading} onClick={refreshCatalog}>{catalogLoading ? '正在读取模式和模型…' : '刷新模式和模型'}</button>
          {catalogError ? <small className="field-note schedule-binding-warning">{copying
            ? '部分模式或模型目录暂不可用，创建时会核对原绑定。' : '部分模式或模型目录暂不可用，可保留原设置。'}</small> : null}
        </div>
        {browserConfigured || schedule?.profileId || schedule?.egressLineId ? <div className="schedule-browser-defaults">
          {mode !== 'single' ? <p className="field-note">未指定浏览器设置的方案沿用计划默认值。</p> : null}
          <BrowserFields {...options} {...browser} onChange={(key, value) => setBrowser(previous => ({ ...previous, [key]: value }))} />
        </div> : null}
        {profileData.error || egressData.error || proxyData.error ? <small className="field-note">部分云浏览器选项暂不可用，可保留原配置。</small> : null}
        {mode !== 'single' ? <section className="schedule-variants" aria-labelledby="schedule-variants-title">
          <div className="schedule-variants-header"><h3 id="schedule-variants-title">任务方案</h3><span className="field-note">{variants.length} / {maxVariants}</span></div>
          {variants.map((entry, index) => <VariantFields key={entry.key} entry={entry} index={index} count={variants.length} mode={mode} catalog={catalog} copying={copying}
            options={browserConfigured || entry.profileId || entry.egressLineId ? options : undefined}
            onChange={patch => setVariants(previous => previous.map(item => item.key === entry.key ? { ...item, ...patch } : item))}
            onMove={offset => moveVariant(index, offset)}
            onRemove={() => setVariants(previous => previous.filter(item => item.key !== entry.key))} />)}
          <button className="btn" type="button" disabled={variants.length >= maxVariants} onClick={addVariant}>添加方案</button>
        </section> : editing?.variants?.length ? <p className="field-note">保存单任务设置后，计划将清除已有方案。</p> : null}
        <label className="schedule-check"><input name="enabled" type="checkbox" defaultChecked={editing?.enabled ?? false} />启用自动执行</label>
      </fieldset>
      <Alert text={write.error} />
      <div className="resource-actions">
        <button className="btn" type="button" onClick={onClose} disabled={write.busy}>取消</button>
        <button className="btn primary" type="submit" disabled={write.busy}>{write.busy ? '正在保存…' : '保存计划'}</button>
      </div>
    </form>
  </Modal>;
}

const operations = {
  run: { title: '立即执行', note: '确认后会按当前计划参数将一轮任务加入队列。', done: '已登记本轮执行。' },
  pause: { title: '暂停计划', note: '暂停后停用后续调度，并取消尚未派发的计划轮次。', done: '已暂停自动执行。' },
  enable: { title: '启用计划', note: '计划会按所设时区和频率自动执行。', done: '已启用自动执行。' },
  remove: { title: '移入回收站', note: '计划停止调度。可在回收站恢复，原执行记录仍可查询。', done: '已将计划移入回收站。' },
  restore: { title: '恢复计划', note: '恢复后会沿用删除前的启用状态和任务设置。', done: '已恢复自动化计划。' },
} as const;
type Operation = keyof typeof operations;

function operationNote(kind: Operation, schedule: Schedule) {
  if (kind === 'run') {
    if (schedule.rotation === 'fanout' && schedule.variants?.length) return `确认后将 ${schedule.variants.length} 套方案作为一批任务加入队列。`;
    if (schedule.loopTokenBudget != null) return schedule.enabled
      ? `确认后将一次抖音循环加入队列，各轮共用 ${loopTokenText(schedule.loopTokenBudget)} 的总预算。`
      : '计划已停用自动执行，本次手动触发仅执行单轮。';
  }
  if (schedule.loopTokenBudget != null && (kind === 'pause' || kind === 'remove')) {
    return operations[kind].note + ' 进行中的抖音循环将在当前轮到达安全边界后停止。若要停止当前执行，请打开任务详情。';
  }
  return operations[kind].note;
}

function ScheduleOperation({ kind, schedule, onUnauthorized, onClose, onDone }: {
  kind: Operation; schedule: Schedule; onUnauthorized: () => void; onClose: () => void; onDone: (message: string, run?: ScheduleRun) => void;
}) {
  const write = useWrite(onUnauthorized);
  const [runKey] = useState(requestId);
  const info = operations[kind];
  const path = schedulePath(schedule.id);
  function submit() {
    void write.perform(async () => {
      if (kind === 'run') {
        const { run } = await request<{ run: ScheduleRun }>(path + '/run', { body: { requestId: runKey, expectedRevision: schedule.revision } });
        const message = run.status === 'skipped' ? '本轮已跳过，详情见执行记录。' :
          run.batch ? `已登记本批次的 ${run.batch.size} 项任务。` :
            run.loopTokenBudget != null ? '已登记本次抖音循环。' : info.done;
        onDone(message, run);
      } else if (kind === 'remove') {
        await request(path + `?revision=${schedule.revision}`, { method: 'DELETE' });
        onDone(info.done);
      } else {
        await request(path + (kind === 'restore' ? '/restore' : '/toggle'), { body: {
          expectedRevision: schedule.revision, ...(kind === 'enable' || kind === 'pause' ? { enabled: kind === 'enable' } : {}),
        } });
        onDone(info.done);
      }
    });
  }
  return <Modal title={info.title} busy={write.busy} onClose={onClose}>
    <div className="panel-body form">
      <p className="quiet remove-warning">「{schedule.title}」{operationNote(kind, schedule)}</p>
      <Alert text={write.error} />
      <div className="resource-actions">
        <button className="btn" type="button" onClick={onClose} disabled={write.busy} data-initial-focus>取消</button>
        <button className={kind === 'remove' ? 'btn resource-danger' : 'btn primary'} type="button" disabled={write.busy} onClick={submit}>
          {write.busy ? '正在提交…' : `确认${info.title}`}
        </button>
      </div>
    </div>
  </Modal>;
}

const runStates = {
  queued: { label: '等待派发', tone: 'neutral' }, dispatching: { label: '派发中', tone: 'active' },
  dispatched: { label: '已派发', tone: 'ok' }, cancelled: { label: '已取消', tone: 'neutral' },
  failed: { label: '派发失败', tone: 'error' }, skipped: { label: '已跳过', tone: 'warn' },
} as const;
const linkedState = { queued: '排队中', running: '运行中', done: '已完成', failed: '失败', cancelled: '已停止', unknown: '结果待确认' } as const;
const bindingRunFailures: Readonly<Record<string, string>> = {
  model_connection_changed: '所绑定的模型连接版本已更新。请在计划中重新选择版本。',
  model_connection_not_found: '所绑定的模型连接已不可用。请在计划中重新选择连接。',
  model_unavailable: '本轮所选模型暂不可用。请检查模型连接或部署默认模型。',
  task_mode_invalid: '所绑定的任务模式已不可用。请在计划中重新选择模式。',
  schedule_loop_checkpoint_required: '抖音循环需要部署管理员先配置任务检查点密钥。',
  schedule_loop_invalid: '请选择明确使用刷抖音模式的单任务计划。',
};

function RunRow({ run, timezone, catalog }: { run: ScheduleRun; timezone: string; catalog: BindingCatalog }) {
  const trigger = `${inZone(run.scheduledAt, timezone)} · ${run.trigger === 'manual' ? '手动执行' : '自动调度'}`;
  const reason = run.failureCode && Object.hasOwn(bindingRunFailures, run.failureCode) ? bindingRunFailures[run.failureCode] : undefined;
  return <li className="resource-row schedule-run-row">
    <div className="resource-summary">
      {run.variant ? <><h3>{run.variant.title}</h3><p>方案 {run.variant.index + 1}{run.batch ? '' : ` · ${trigger}`}</p></> : <h3>{trigger}</h3>}
      {run.status !== 'skipped' || run.taskModeId || run.model ? <p>派发模式 {describeMode(run.taskModeId, catalog)} · 模型 {describeModel(run.model, catalog)}</p> : null}
      {run.status !== 'skipped' && run.loopTokenBudget != null ? <p>抖音循环 · 入队总预算 {loopTokenText(run.loopTokenBudget)}</p> : null}
      {run.taskStatus ? <p>任务 {linkedState[run.taskStatus]}</p> : null}
      {run.failureCode ? <p>{reason ?? <>原因 <code>{run.failureCode}</code></>}</p> : null}
    </div>
    <Tag badge={runStates[run.status]} />
    {run.taskId ? <a className="btn text" href={`#/tasks/${encodeURIComponent(run.taskId)}`}>查看任务</a> : null}
  </li>;
}

function RunHistory({ schedule, provided, catalog, onUnauthorized, onClose }: {
  schedule: Schedule; provided?: ScheduleRun; catalog: BindingCatalog; onUnauthorized: () => void; onClose: () => void;
}) {
  const source = useRead<List<'runs', ScheduleRun>>(schedulePath(schedule.id) + '/runs', onUnauthorized, 6000);
  const observed = source.data?.runs ?? [];
  const items = provided && !observed.some(run => run.id === provided.id) ? [provided, ...observed] : observed;
  const groups = new Map<string, ScheduleRun[]>();
  for (const run of items) {
    const id = run.batch?.id ?? run.id;
    const group = groups.get(id);
    if (group) group.push(run);
    else groups.set(id, [run]);
  }
  return <section className="panel">
    <PanelHeading title="执行记录"><div className="actions">
      <button type="button" className="btn button-icon" aria-label="刷新执行记录" title="刷新执行记录" disabled={source.loading} onClick={source.refresh}>⟳</button>
      <button type="button" className="btn" onClick={onClose}>关闭记录</button>
    </div></PanelHeading>
    <div className="panel-body schedule-history-heading"><h3>{schedule.title}</h3>
      <p className="quiet">计划时区 {schedule.timezone} · 最多显示最近 30 条执行记录</p><Alert text={source.error} />
    </div>
    {items.length ? <ul className="resource-list schedule-run-list">{[...groups.entries()].map(([id, group]) => {
      const [first] = group;
      if (!first.batch) return <RunRow key={id} run={first} timezone={schedule.timezone} catalog={catalog} />;
      const batch = first.batch;
      const rows = [...group].sort((left, right) => (left.variant?.index ?? 0) - (right.variant?.index ?? 0));
      return <li key={id} className="schedule-run-batch">
        <div className="resource-summary schedule-run-batch-heading">
          <h3>批次 · {batch.size} 项任务</h3>
          <p>{inZone(first.scheduledAt, schedule.timezone)} · {first.trigger === 'manual' ? '手动执行' : '自动调度'}
            {rows.length < batch.size ? ` · 显示 ${rows.length} 项` : ''}</p>
        </div>
        <ul className="resource-list">{rows.map(run => <RunRow key={run.id} run={run} timezone={schedule.timezone} catalog={catalog} />)}</ul>
      </li>;
    })}</ul> : <Empty title={source.loading ? '正在加载执行记录…' : source.error ? '暂时无法读取执行记录' : '暂无执行记录'} />}
  </section>;
}

export function Automation({ service, onUnauthorized }: { service: ServiceStatus | null; onUnauthorized: () => void }) {
  const [trash, setTrash] = useState(false);
  const [dialog, setDialog] = useState<ActionChoice>();
  const [history, setHistory] = useState<Schedule>();
  const [recentRun, setRecentRun] = useState<ScheduleRun>();
  const [notice, setNotice] = useState('');
  const polishAttempts = useRef(new Map<string, string>());
  const listing = useRead<List<'schedules', Schedule>>(trash ? schedulesPath + '?deleted=1' : schedulesPath, onUnauthorized, 10_000);
  const deploymentModel = service?.deploymentModelConfigured ?? service?.modelConfigured;
  const modelSettings = service?.modelSettingsConfigured ?? (service?.deploymentModelConfigured === false && service.modelConfigured);
  const modes = useRead<List<'modes', ModeChoice>>('/api/task-modes', onUnauthorized);
  const models = useRead<List<'models', ModelChoice>>(modelSettings ? '/api/models/selectable' : null, onUnauthorized);
  const catalog: BindingCatalog = { deploymentModel, modelSettings, modes: modes.data?.modes.filter(item => Boolean(item.id)), models: models.data?.models };
  const refreshCatalog = () => { modes.refresh(); models.refresh(); };
  const planned = listing.data?.schedules ?? [];
  const close = () => setDialog(undefined);
  function complete(message: string, run?: ScheduleRun) {
    if (run && dialog && dialog.kind !== 'create') { setHistory(dialog.schedule); setRecentRun(run); }
    close();
    setNotice(message);
    listing.refresh();
  }
  function scope(deleted: boolean) {
    if (deleted === trash) return;
    setTrash(deleted);
    setHistory(undefined);
    setRecentRun(undefined);
    setNotice('');
  }
  const editor = dialog && (dialog.kind === 'create' || dialog.kind === 'edit' || dialog.kind === 'copy') ? dialog : undefined;
  const action = dialog && dialog.kind !== 'create' && dialog.kind !== 'edit' && dialog.kind !== 'copy' ? dialog : undefined;
  return <div className="detail">
    <section className="panel">
      <PanelHeading title="计划"><div className="actions">
        <button className="btn button-icon" type="button" title="刷新计划" aria-label="刷新计划" onClick={() => {
          listing.refresh(); refreshCatalog();
        }} disabled={listing.loading}>⟳</button>
        <button className="btn primary" type="button" onClick={() => { setNotice(''); setDialog({ kind: 'create' }); }}>新建计划</button>
      </div></PanelHeading>
      <div className="list-filter"><div className="filterbar" role="group" aria-label="选择计划范围">
        <button type="button" aria-pressed={!trash} onClick={() => scope(false)}>全部计划</button>
        <button type="button" aria-pressed={trash} onClick={() => scope(true)}>回收站</button>
      </div></div>
      {notice || listing.error ? <div className="panel-body resources-feedback"><Alert text={listing.error} />
        {notice ? <p className="quiet" role="status">{notice}</p> : null}
      </div> : null}
      {planned.length ? <ul className="resource-list">{planned.map(schedule => <li className="resource-row schedule-row" key={schedule.id}>
        <div className="resource-summary"><h3>{schedule.title}</h3><p>{describeCadence(schedule.cadence)} · {schedule.timezone}</p>
          {schedule.variants?.length ? <p>{runModes[schedule.rotation ?? 'ordered'].label} · {schedule.variants.length} 套任务方案</p> : null}
          {schedule.loopTokenBudget != null ? <p>抖音循环 · 每次触发总预算 {loopTokenText(schedule.loopTokenBudget)}</p> : null}
          <ScheduleBindingsSummary schedule={schedule} catalog={catalog} />
          {schedule.deletedAt ? <p>移入回收站 {inZone(schedule.deletedAt, schedule.timezone)}</p> :
            schedule.nextRunAt ? <p>下次 {inZone(schedule.nextRunAt, schedule.timezone)}</p> : null}
        </div>
        <Tag badge={schedule.deletedAt ? { label: '已删除', tone: 'neutral' } : schedule.enabled ? { label: '已启用', tone: 'ok' } : { label: '已暂停', tone: 'neutral' }} />
        <div className="actions">
          <button className="btn" type="button" onClick={() => { setRecentRun(undefined); setHistory(schedule); }} aria-label={`查看 ${schedule.title} 的执行记录`}>执行记录</button>
          {schedule.deletedAt ? <button className="btn" type="button" onClick={() => setDialog({ kind: 'restore', schedule })} aria-label={`恢复 ${schedule.title}`}>恢复</button> : <>
            <button className="btn" type="button" onClick={() => setDialog({ kind: 'run', schedule })} aria-label={`立即执行 ${schedule.title}`}>立即执行</button>
            <button className="btn" type="button" onClick={() => setDialog({ kind: 'edit', schedule })} aria-label={`编辑 ${schedule.title}`}>编辑</button>
            <button className="btn" type="button" onClick={() => { setNotice(''); setDialog({ kind: 'copy', schedule }); }}
              aria-label={`复制为新计划 ${schedule.title}`}>复制为新计划</button>
            <button className="btn" type="button" onClick={() => setDialog({ kind: schedule.enabled ? 'pause' : 'enable', schedule })} aria-label={`${schedule.enabled ? '暂停' : '启用'} ${schedule.title}`}>{schedule.enabled ? '暂停' : '启用'}</button>
            <button className="btn danger" type="button" onClick={() => setDialog({ kind: 'remove', schedule })} aria-label={`删除 ${schedule.title}`}>删除</button>
          </>}
        </div>
      </li>)}</ul> : <Empty title={listing.loading ? '正在读取计划…' : listing.error ? '计划暂不可用' : trash ? '回收站为空' : '还没有自动化计划'} />}
    </section>
    {history ? <RunHistory key={history.id + ':' + (recentRun?.id ?? '')} schedule={history} provided={recentRun} catalog={catalog} onUnauthorized={onUnauthorized} onClose={() => { setHistory(undefined); setRecentRun(undefined); }} /> : null}
    {editor ? <ScheduleEditor key={editor.kind === 'create' ? 'create' : editor.kind + ':' + editor.schedule.id} target={editor}
      browserConfigured={service?.browserConfigured} catalog={catalog} catalogError={Boolean(modes.error || models.error)}
      catalogLoading={modes.loading || Boolean(modelSettings && models.loading)} refreshCatalog={refreshCatalog} polishAttempts={polishAttempts.current}
      onUnauthorized={onUnauthorized} onClose={close} onDone={complete} /> : null}
    {action ? <ScheduleOperation kind={action.kind} schedule={action.schedule} onUnauthorized={onUnauthorized} onClose={close} onDone={complete} /> : null}
  </div>;
}
