import { useEffect, useId, useRef, useState } from 'react';
import type { MemoryTidyChange, MemoryTidyPlan } from '../../../packages/contracts/index.js';
import type { ModelConnection } from '../../../packages/domain/model-settings/index.js';
import { ApiError, request } from './api';
import type { ServiceStatus } from './api';
import { Dialog, ErrorBanner, useLibraryRead, viewError } from './library-controls';
import { timeText } from './task-view';

export type MemoryTidyTarget = { kind: 'group' } | { kind: 'history' } | { kind: 'item'; id: string; title: string };
type Model = Pick<ModelConnection, 'id' | 'revision' | 'name' | 'model'>;
type TidyRequest = { requestId: string; itemIds?: string[]; modelId?: string; modelRevision?: number };
type TidyAttempt = { body: TidyRequest; modelLabel: string };
export type MemoryTidyAttempts = Map<string, TidyAttempt>;
type Receipt = { plan: MemoryTidyPlan };
type Action = 'apply' | 'undo';

const statusText: Record<MemoryTidyPlan['status'], string> = {
  queued: '等待整理', running: '正在整理', preview: '预览待确认', failed: '整理失败', cancelled: '整理已停止',
  unknown: '整理结果未确认', expired: '预览已过期', applied: '已应用', undone: '已撤销',
};
const changeText: Record<MemoryTidyChange['kind'], string> = { add: '新增', update: '更新', merge: '合并', remove: '移除' };
const failureText: Record<string, string> = {
  memory_tidy_empty: '所选范围没有可整理的记忆。',
  memory_tidy_input_invalid: '请选择有效的记忆条目后重新整理。',
  memory_tidy_source_invalid: '原记忆内容无法整理，请检查后重试。',
  memory_tidy_input_too_large: '本次记忆超出模型可处理的长度，请改为优化单条记忆。',
  memory_tidy_output_invalid: '模型返回的整理建议不符合格式，本次没有生成预览。',
  memory_tidy_output_truncated: '模型回复不完整，本次没有生成预览。',
  memory_tidy_model_failed: '模型调用失败，请检查模型连接。',
  memory_tidy_timeout: '等待模型回复超时，可重新生成预览。',
  memory_tidy_unconfirmed: '整理中断，结果未保存。可重新生成预览。',
  memory_tidy_stale: '相关记忆已变化，本次操作未写入。请核对当前内容。',
  memory_tidy_state_changed: '整理状态已变化，请刷新后核对。',
  memory_tidy_expired: '预览已过期，请重新生成。',
  memory_tidy_limit: '整理范围或预览超过上限，可改为优化单条记忆。',
  model_connection_changed: '模型连接已更新，请重新选择。',
  model_connection_stale: '模型连接已更新，请重新选择。',
  model_connection_not_found: '原模型连接已无法使用，请重新选择。',
  model_unavailable: '当前模型不可用，请检查运行配置。',
};
const active = (plan?: MemoryTidyPlan) => plan?.status === 'queued' || plan?.status === 'running';
const modelValue = (model: Model) => `${model.id}:${model.revision}`;
const modelLabel = (model: Model) => `${model.name} · ${model.model}`;
const modelFailure = (code: string) => ['model_connection_changed', 'model_connection_stale', 'model_connection_not_found', 'model_unavailable'].includes(code);
const uncertain = (failure: unknown) => !(failure instanceof ApiError) || failure.status < 400 ||
  failure.status === 408 || failure.status === 429 || failure.status >= 500 && !modelFailure(failure.code);

function failureLabel(code?: string) {
  return code && Object.hasOwn(failureText, code) ? failureText[code] : undefined;
}

function changeSnapshot(label: string, snapshot: MemoryTidyChange['before'], empty: string) {
  return <div><p className="quiet">{label}</p>{snapshot ? <>
    <strong>{snapshot.title}</strong><pre tabIndex={0} aria-label={label + '正文'}>{snapshot.content}</pre>
  </> : <p>{empty}</p>}</div>;
}

function MemoryChanges({ changes, references = [] }: { changes: MemoryTidyChange[]; references?: MemoryTidyPlan['references'] }) {
  const [showReferences, setShowReferences] = useState(false);
  const changed = new Map(changes.map(change => [change.id, change]));
  const originalTitles = new Map(references.map(reference => [reference.id, reference.title]));
  const originalTitle = (id: string) => originalTitles.get(id) || changed.get(id)?.before?.title || id;
  if (!changes.length) return <p className="quiet">本次没有需要修改的记忆。</p>;
  return <>
    <ol className="memory-tidy-changes">{changes.map(change => <li key={change.id}>
      <strong>{changeText[change.kind]}{change.mergeInto ? ` · 并入 ${changed.get(change.mergeInto)?.after?.title || originalTitle(change.mergeInto)}` : ''}</strong>
      {change.kind === 'add' && change.derivedFrom?.length ? <p className="quiet">来源 {change.derivedFrom.map(originalTitle).join('、')}</p> : null}
      <div className="memory-tidy-comparison">
        {changeSnapshot('原记忆', change.before, '此条为新增。')}
        {changeSnapshot('整理建议', change.after, change.kind === 'merge' ? '合并后移除原条目。' : '移除该条目。')}
      </div>
    </li>)}</ol>
    {references.length ? <details className="task-context" onToggle={event => setShowReferences(event.currentTarget.open)}>
      <summary>引用的原记忆（{references.length} 条）</summary>
      {showReferences ? <ol className="memory-tidy-changes">{references.map(reference => <li key={reference.id}>
        <div className="memory-tidy-comparison">{changeSnapshot('原记忆', reference, '')}</div>
      </li>)}</ol> : null}
    </details> : null}
  </>;
}

export function MemoryTidy({ groupPath, groupName, itemCount, target, attempts, onClose, onChanged, onUnauthorized }: {
  groupPath: string; groupName: string; itemCount: number; target: MemoryTidyTarget; attempts: MemoryTidyAttempts;
  onClose: () => void; onChanged: (status: 'applied' | 'undone') => void; onUnauthorized: () => void;
}) {
  const path = groupPath + '/tidy';
  const scopeId = target.kind === 'item' ? target.id : undefined;
  const attemptKey = `${path}/${scopeId ?? 'group'}`;
  const canCreate = target.kind !== 'history';
  const [pending, setPending] = useState(() => canCreate ? attempts.get(attemptKey) : undefined);
  const [showHistory, setShowHistory] = useState(target.kind === 'history');
  const [historyVersion, refreshHistory] = useState(0);
  const history = useLibraryRead<{ plans: MemoryTidyPlan[] }>(path, historyVersion, onUnauthorized);
  const plans = history?.data?.plans ?? [];
  const matchesScope = (plan: MemoryTidyPlan) => scopeId ? plan.itemIds?.length === 1 && plan.itemIds[0] === scopeId : !plan.itemIds?.length;
  const scopedPlans = plans.filter(matchesScope);
  const activeScope = scopedPlans.find(active);
  const [selected, select] = useState<string>();
  const focusedId = selected ?? (target.kind === 'history' ? plans[0]?.id : (activeScope ?? scopedPlans.find(plan => plan.status === 'preview'))?.id);
  const [detail, setDetail] = useState<MemoryTidyPlan>();
  const plan = detail?.id === focusedId ? detail : undefined;
  const metadata = plans.find(record => record.id === focusedId);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [checking, setChecking] = useState(false);
  const [pollPaused, setPollPaused] = useState(false);
  const [detailVersion, refreshDetail] = useState(0);
  const [expiredPreview, setExpiredPreview] = useState<string>();
  const [busy, setBusy] = useState<'create' | Action>();
  const operation = useRef<AbortController>(null);
  const unsettledWrite = useRef<{ id: string; expected: 'applied' | 'undone' }>(null);
  const lastCreated = useRef<string>(null);
  const [confirmation, confirm] = useState<{ id: string; action: Action }>();
  useEffect(() => () => operation.current?.abort(), []);

  const modelId = useId();
  const [configVersion, refreshConfig] = useState(0);
  const service = useLibraryRead<ServiceStatus>(canCreate ? '/api/status' : null, configVersion, onUnauthorized);
  const deployment = service?.data?.deploymentModelConfigured ?? service?.data?.modelConfigured;
  const saved = service?.data?.modelSettingsConfigured ?? (service?.data?.deploymentModelConfigured === false && service.data.modelConfigured);
  const models = useLibraryRead<{ models: Model[] }>(saved ? '/api/models/selectable' : null, configVersion, onUnauthorized);
  const options = models?.data?.models ?? [];
  const [selection, chooseModel] = useState<Model>();
  const model = selection ? options.find(option => modelValue(option) === modelValue(selection)) : undefined;
  const [modelNeedsRefresh, setModelNeedsRefresh] = useState(false);
  const staleModel = Boolean(selection && (!model || modelNeedsRefresh));
  const modelReady = !service?.error && (selection ? Boolean(model && !staleModel && !models?.error) : deployment === true);

  useEffect(() => {
    if (!focusedId || busy) return;
    const id = focusedId;
    const controller = new AbortController();
    const deadline = Date.now() + 90_000;
    let timer: number | undefined;
    let failures = 0;
    function next() {
      if (Date.now() + 2_500 >= deadline) { setPollPaused(true); return; }
      timer = window.setTimeout(() => void load(), 2_500);
    }
    async function load() {
      const remaining = deadline - Date.now();
      if (remaining <= 0) { setPollPaused(true); return; }
      setChecking(true);
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(remaining, 10_000))]);
        const { plan } = await request<Receipt>(`${path}/${encodeURIComponent(id)}`, { signal });
        if (controller.signal.aborted || operation.current) return;
        if (plan.id !== id) throw new Error('Unexpected memory plan');
        select(current => current ?? id);
        setDetail(plan);
        setReadError('');
        failures = 0;
        if (unsettledWrite.current?.id === id && unsettledWrite.current.expected === plan.status) {
          unsettledWrite.current = null;
          setError('');
          onChanged(plan.status);
        }
        if (active(plan)) next();
        else refreshHistory(value => value + 1);
      } catch (failure) {
        if (controller.signal.aborted || operation.current) return;
        setReadError(viewError(failure, onUnauthorized));
        if (++failures < 3 && uncertain(failure)) next();
        else setPollPaused(true);
      } finally {
        if (!controller.signal.aborted) setChecking(false);
      }
    }
    setPollPaused(false);
    setReadError('');
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [busy, detailVersion, focusedId, onChanged, onUnauthorized, path]);

  const detailFailure = plan?.errorCode;
  useEffect(() => {
    if (!focusedId || lastCreated.current !== focusedId || !detailFailure || !modelFailure(detailFailure)) return;
    setModelNeedsRefresh(true);
    refreshConfig(value => value + 1);
  }, [detailFailure, focusedId]);

  const expiresAt = Date.parse(plan?.expiresAt ?? '');
  const expiresId = plan?.status === 'preview' ? plan.id : undefined;
  useEffect(() => {
    if (!expiresId || !Number.isFinite(expiresAt)) return;
    const timer = window.setTimeout(() => setExpiredPreview(expiresId), Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt, expiresId]);
  const expired = Boolean(expiresId && (expiredPreview === expiresId || expiresAt <= Date.now()));
  const activeForScope = active(activeScope?.id === plan?.id ? plan : activeScope) ||
    Boolean(plan && active(plan) && matchesScope(plan));
  const eligibleCount = scopeId ? 1 : itemCount;
  const eligibleCreate = canCreate && !busy && !confirmation && (Boolean(pending) ||
    Boolean(history?.data && !history.error && modelReady && !activeForScope && eligibleCount > 0 && eligibleCount <= 100));
  const eligibleAction = plan && !readError && !busy && !checking && plan.changeCount > 0 && (plan.status === 'preview' && !expired && plan.changes
    ? 'apply' : plan.status === 'applied' ? 'undo' : undefined);

  function explain(failure: unknown) {
    return failure instanceof ApiError && failure.status !== 401 ? failureLabel(failure.code) ?? viewError(failure, onUnauthorized)
      : viewError(failure, onUnauthorized);
  }

  async function create() {
    if (!eligibleCreate || operation.current) return;
    const stored = attempts.get(attemptKey);
    if (stored !== pending) { setPending(stored); return; }
    const attempt = stored ?? {
      body: { requestId: crypto.randomUUID(), ...(scopeId ? { itemIds: [scopeId] } : {}),
        ...(model ? { modelId: model.id, modelRevision: model.revision } : {}) },
      modelLabel: model ? modelLabel(model) : '部署默认模型',
    };
    attempts.set(attemptKey, attempt);
    setPending(attempt);
    const controller = new AbortController();
    operation.current = controller;
    setBusy('create');
    setError('');
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      const { plan } = await request<Receipt>(path, { body: attempt.body, signal });
      if (controller.signal.aborted) return;
      if (!plan?.id) throw new Error('Missing memory plan');
      attempts.delete(attemptKey);
      setPending(undefined);
      lastCreated.current = plan.id;
      select(plan.id);
      setDetail(plan);
      refreshHistory(value => value + 1);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (!uncertain(failure)) { attempts.delete(attemptKey); setPending(undefined); }
      if (failure instanceof ApiError && modelFailure(failure.code)) {
        setModelNeedsRefresh(Boolean(attempt.body.modelId));
        refreshConfig(value => value + 1);
      }
      setError(explain(failure));
    } finally {
      if (!controller.signal.aborted) { operation.current = null; setBusy(undefined); }
    }
  }

  async function write(action: Action) {
    if (!confirmation || !plan || confirmation.id !== plan.id || confirmation.action !== action || eligibleAction !== action || operation.current) return;
    if (action === 'apply' && expiresAt <= Date.now()) return;
    const controller = new AbortController();
    const expected = action === 'apply' ? 'applied' : 'undone';
    operation.current = controller;
    unsettledWrite.current = null;
    setBusy(action);
    confirm(undefined);
    setError('');
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      const { plan: updated } = await request<Receipt>(`${path}/${encodeURIComponent(plan.id)}/${action}`, { body: { confirmed: true }, signal });
      if (controller.signal.aborted) return;
      if (updated?.id !== plan.id || updated.status !== expected) throw new Error('Unexpected memory action receipt');
      setDetail(updated);
      onChanged(expected);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (uncertain(failure)) {
        unsettledWrite.current = { id: plan.id, expected };
        setError('本次操作回执未确认。请核对以下整理状态。');
      } else setError(explain(failure));
    } finally {
      if (!controller.signal.aborted) {
        operation.current = null;
        refreshHistory(value => value + 1);
        refreshDetail(value => value + 1);
        setBusy(undefined);
      }
    }
  }

  const title = target.kind === 'history' ? '整理记录' : target.kind === 'item' ? '优化单条记忆' : '整理记忆';
  const shownStatus = expired ? 'expired' : (plan ?? metadata)?.status;
  const currentPlans = plans.map(record => record.id === plan?.id ? plan : record);
  return <Dialog title={title} onClose={onClose} busy={Boolean(busy)}>
    <div className="panel-body memory-tidy">
      <p className="quiet">分组「{groupName}」{target.kind === 'item' ? ` · ${target.title}` : ''}</p>
      {canCreate ? <section className="memory-tidy-section" aria-label="生成整理预览">
        <p className="quiet">{scopeId ? '发送这条记忆到所选模型，生成优化建议。' : `发送当前分组的 ${itemCount} 条记忆到所选模型，生成整理预览。`}</p>
        <div className="field"><label htmlFor={modelId}>整理模型</label>
          <select id={modelId} className="btn" value={staleModel ? 'stale' : selection ? modelValue(selection) : ''}
            disabled={Boolean(busy || pending || confirmation || activeForScope)}
            onChange={event => { chooseModel(options.find(option => modelValue(option) === event.target.value)); setModelNeedsRefresh(false); }}>
            <option value="" disabled={!deployment}>{deployment ? '使用部署默认模型' : '选择已保存的模型连接'}</option>
            {staleModel ? <option value="stale" disabled>{selection?.name}（请重新选择）</option> : null}
            {options.map(option => <option key={modelValue(option)} value={modelValue(option)}>{modelLabel(option)}</option>)}
          </select>
        </div>
        {staleModel ? <p className="quiet">所选模型连接已变化，请重新选择。</p> : null}
        {service?.error || models?.error ? <p className="quiet">模型配置暂时无法读取。 <button className="btn text" type="button" onClick={() => refreshConfig(value => value + 1)}>重新读取配置</button></p>
          : !service ? <p className="quiet">正在读取模型配置…</p> : !deployment && !options.length ? <p className="quiet">
            {saved && !models ? '正在读取已保存的模型连接…' : <>请先添加可用的模型连接。 <a href="#/status" target="_blank" rel="noopener noreferrer">查看运行配置</a></>}
          </p> : null}
        {eligibleCount > 100 ? <p className="quiet">每次最多整理 100 条记忆。可从记忆详情优化单条。</p> : null}
        {!eligibleCount ? <p className="quiet">该分组没有可整理的记忆。</p> : null}
        {pending && !busy ? <p className="quiet">上次提交尚未确认。重试使用原范围及原模型（{pending.modelLabel}）。</p> : null}
        <div className="actions"><button type="button" className="btn primary" disabled={!eligibleCreate} onClick={() => void create()}>
          {busy === 'create' ? '正在提交…' : pending ? '重试原整理请求' : activeForScope ? '原整理进行中' : scopedPlans.length ? '重新生成预览' : '发送并生成预览'}
        </button></div>
      </section> : null}
      <ErrorBanner message={error} />
      <section className="memory-tidy-section" aria-label="整理记录">
        <div className="actions">
          {canCreate ? <button type="button" className="btn" aria-expanded={showHistory} onClick={() => setShowHistory(value => !value)}>
            {showHistory ? '收起整理记录' : '查看整理记录'}
          </button> : null}
          <button type="button" className="btn text" disabled={Boolean(busy || confirmation)}
            onClick={() => { refreshHistory(value => value + 1); refreshDetail(value => value + 1); }}>刷新整理记录</button>
        </div>
        <ErrorBanner message={history?.error} />
        {showHistory ? currentPlans.length ? <ul className="resource-list memory-tidy-history">{currentPlans.map(record => <li key={record.id}>
          <button type="button" className="library-row" aria-pressed={record.id === focusedId} disabled={Boolean(busy || confirmation)}
            onClick={() => { select(record.id); setError(''); }}>
            <span><strong>{record.itemIds?.length ? '指定记忆' : '整组记忆'} · {statusText[record.id === focusedId && expired ? 'expired' : record.status]}</strong>
              <small>{timeText(record.createdAt)} · {record.scopeSize} 条 · {record.changeCount} 项变更</small></span>
          </button>
        </li>)}</ul> : <p className="quiet">{history ? '暂无整理记录。' : '正在读取整理记录…'}</p> : null}
      </section>
      {focusedId ? <section className="memory-tidy-section" aria-label="整理详情">
        <div className="actions">
          <strong role="status">{shownStatus ? statusText[shownStatus] : '正在读取整理详情…'}</strong>
          {active(plan ?? metadata) || readError ? <button type="button" className="btn text" disabled={Boolean(checking || busy || confirmation)}
            onClick={() => refreshDetail(value => value + 1)}>刷新整理状态</button> : null}
        </div>
        <ErrorBanner message={readError} />
        {pollPaused && active(plan ?? metadata) ? <p className="quiet">已暂停自动查询，可刷新整理状态。</p> : null}
        {plan?.errorCode && shownStatus !== 'expired' ? <p className="quiet">{failureLabel(plan.errorCode) || <>处理结果 <code>{plan.errorCode}</code></>}</p> : null}
        {plan ? <p className="quiet">{plan.scopeSize} 条记忆 · {plan.changeCount} 项变更
          {shownStatus === 'preview' ? ` · 预览有效至 ${timeText(plan.expiresAt)}` : ''}
          {plan.appliedAt ? ` · 应用于 ${timeText(plan.appliedAt)}` : ''}
          {plan.undoneAt ? ` · 撤销于 ${timeText(plan.undoneAt)}` : ''}
        </p> : null}
        {plan?.changes && shownStatus !== 'expired' ? <MemoryChanges key={plan.id} changes={plan.changes} references={plan.references} /> : null}
        {eligibleAction && !confirmation ? <div className="actions"><button type="button" className="btn"
          onClick={() => { setError(''); confirm({ id: plan.id, action: eligibleAction }); }}>
          {eligibleAction === 'apply' ? '应用这份预览…' : '撤销本次整理…'}
        </button></div> : null}
        {confirmation ? <section className="memory-tidy-confirm" aria-label="确认变更">
          <strong>{confirmation.action === 'apply' ? '确认应用整理预览？' : '确认撤销本次整理？'}</strong>
          <p>{confirmation.action === 'apply' ? '将按预览更新这组记忆。相关条目已变化时，本次应用会停止。'
            : '将恢复本次整理涉及的条目。相关条目已有新修改时，本次撤销会停止。'}</p>
          <div className="actions">
            <button type="button" className="btn" onClick={() => confirm(undefined)}>取消确认</button>
            <button type="button" className="btn primary" disabled={eligibleAction !== confirmation.action || plan?.id !== confirmation.id}
              onClick={() => void write(confirmation.action)}>{confirmation.action === 'apply' ? '确认应用' : '确认撤销'}</button>
          </div>
        </section> : null}
      </section> : null}
    </div>
  </Dialog>;
}
