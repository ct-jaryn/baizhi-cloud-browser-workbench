import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { BROWSER_DEPLOYMENT_LIMIT } from '../../../packages/contracts/browser-capacity';
import type { WorkspaceBrowserCapacityView } from '../../../packages/contracts/browser-capacity';
import { WORKER_RUNTIME_FRESH_SECONDS } from '../../../packages/contracts/worker-runtime';
import type { BrowserWorkerRuntime } from '../../../packages/contracts/worker-runtime';
import { ApiError, request } from './api';
import type { ServiceStatus } from './api';
import { Dialog, ErrorBanner, useLibraryRead, viewError } from './library-controls';
import { PanelHeading, timeText } from './task-view';
import './capacity-settings.css';

const path = '/api/settings/browser-capacity';
const runtimePath = '/api/settings/browser-runtime';
const runtimeFreshMs = WORKER_RUNTIME_FRESH_SECONDS * 1000;
const admissionNote = '现有浏览器会话继续运行和释放。达到工作区上限时，新会话排队，等用量低于上限后再调度。';
type Capacity = WorkspaceBrowserCapacityView;
type CapacityResponse = { capacity: Capacity };

function CapacityEditor({ original, current, onUnauthorized, onRefresh, onSaved, onClose }: {
  original: Capacity; current: Capacity; onUnauthorized: () => void; onRefresh: (capacity: Capacity) => void;
  onSaved: (capacity: Capacity) => void; onClose: () => void;
}) {
  const [base, setBase] = useState(original);
  const [value, setValue] = useState(String(original.limit));
  const [busy, setBusy] = useState<'save' | 'read'>();
  const [readRequired, requireRead] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const inFlight = useRef(false);
  const stale = current.revision !== base.revision;
  const maximum = Math.min(current.deploymentLimit, BROWSER_DEPLOYMENT_LIMIT);
  const nextLimit = Number(value);
  const valid = Number.isInteger(nextLimit) && nextLimit >= 1 && nextLimit <= maximum;
  const blocked = stale || readRequired || !current.canEdit || !base.canEdit;

  async function update(action: 'save' | 'read', event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (inFlight.current || action === 'save' && (blocked || !valid || nextLimit === base.limit)) return;
    inFlight.current = true;
    setBusy(action);
    setError('');
    setNotice('');
    try {
      const { capacity } = await request<CapacityResponse>(path, {
        method: action === 'save' ? 'PATCH' : 'GET',
        body: action === 'save' ? { limit: nextLimit, expectedRevision: base.revision } : undefined,
        signal: AbortSignal.timeout(12_000),
      });
      if (action === 'save') { onSaved(capacity); return; }
      onRefresh(capacity);
      setBase(capacity);
      requireRead(false);
      setNotice(capacity.limit === nextLimit ? `当前上限已是 ${capacity.limit}，与输入的上限一致。` :
        `已载入当前上限 ${capacity.limit}。输入的上限已保留，请核对后保存。`);
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'workspace_capacity_revision_conflict') {
        requireRead(true);
        setError('并发上限已被修改。请读取最新设置，再确认是否保存输入的上限。');
      } else if (failure instanceof ApiError && failure.status === 403) {
        requireRead(true);
        setError('只有工作台管理员可以修改并发上限。');
      } else if (action === 'save' && (!(failure instanceof ApiError) || failure.status >= 500 || failure.status === 408)) {
        requireRead(true);
        setError('保存结果待确认。请读取最新设置，核对当前上限。');
      } else setError(viewError(failure, onUnauthorized));
    } finally {
      inFlight.current = false;
      setBusy(undefined);
    }
  }

  return <Dialog title="修改工作区并发上限" busy={Boolean(busy)} onClose={onClose}>
    <form className="panel-body form" onSubmit={event => void update('save', event)}>
      <p className="quiet">当前上限 {current.limit} 个会话，已占 {current.used} 个名额。</p>
      <div className="field"><label htmlFor="workspace-capacity-limit">工作区并发上限</label>
        <input id="workspace-capacity-limit" type="number" required min={1} max={maximum} step={1} value={value} disabled={Boolean(busy)}
          onChange={event => { setValue(event.target.value); setNotice(''); }} aria-describedby="workspace-capacity-limit-help" data-initial-focus />
        <small className="field-note" id="workspace-capacity-limit-help">填写 1–{maximum} 的整数。当前使用中的会话会继续运行。</small>
      </div>
      {valid && nextLimit < current.used ? <p className="alert" role="status">新上限低于当前用量。{admissionNote}</p> : null}
      {stale && !error ? <ErrorBanner message="并发上限已更新。读取最新设置后再保存。" /> : null}
      <ErrorBanner message={error} />
      {notice ? <p className="quiet" role="status">{notice}</p> : null}
      <div className="resource-actions">
        {blocked ? <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void update('read')}>
          {busy === 'read' ? '正在读取…' : '读取最新设置'}</button> : null}
        <button type="button" className="btn" disabled={Boolean(busy)} onClick={onClose}>取消</button>
        <button type="submit" className="btn primary" disabled={Boolean(busy) || blocked || !valid || nextLimit === base.limit}>
          {busy === 'save' ? '正在保存…' : '保存上限'}</button>
      </div>
    </form>
  </Dialog>;
}

function WorkerRuntime({ revision, onUnauthorized }: { revision: number; onUnauthorized: () => void }) {
  const [snapshot, setSnapshot] = useState<{ runtime: BrowserWorkerRuntime; expiresAt: number }>();
  const [error, setError] = useState('');
  const [expiredAt, setExpiredAt] = useState<number>();

  useEffect(() => {
    let pending: AbortController | undefined;
    function refresh() {
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)]);
      void request<{ runtime: BrowserWorkerRuntime }>(runtimePath, { signal }).then(({ runtime }) => {
        if (controller.signal.aborted) return;
        if (!Number.isFinite(Date.parse(runtime?.observedAt))) throw new Error('invalid_worker_runtime');
        setSnapshot({ runtime, expiresAt: performance.now() + runtimeFreshMs });
        setError('');
      }).catch(failure => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401) { onUnauthorized(); return; }
        setError('暂时无法读取 Worker 运行状态。请刷新并发设置重试。');
      });
    }
    refresh();
    const timer = window.setInterval(refresh, 8_000);
    return () => { window.clearInterval(timer); pending?.abort(); };
  }, [revision, onUnauthorized]);

  const expiresAt = snapshot?.expiresAt;
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = window.setTimeout(() => setExpiredAt(expiresAt), Math.max(0, expiresAt - performance.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  const expired = expiresAt !== undefined && (expiresAt === expiredAt || expiresAt <= performance.now());
  const runtime = error || expired ? undefined : snapshot?.runtime;
  const lastHeartbeatAt = runtime?.lastHeartbeatAt;

  return <section className="worker-runtime" aria-label="Worker 运行状态">
    <h3>Worker 运行状态</h3>
    {runtime ? <>
      <dl className="capacity-facts">
        <div><dt>近期上报 Worker 数</dt><dd>{runtime.onlineWorkers}</dd></div>
        <div><dt>可接浏览器任务的 Worker 数</dt><dd>{runtime.acceptingBrowserWorkers}</dd></div>
        <div><dt>估算接单额度 / 在线 Worker 配置总额</dt>
          <dd>{runtime.availableBrowserConnections} / {runtime.browserConnectionLimit}</dd>
          <small className="field-note">取自 Worker 上报。云会话仍受百智云、工作区上限和预算约束。</small></div>
        <div><dt>本工作区等待浏览器名额</dt><dd>{runtime.workspaceWaitingForCapacity}</dd></div>
        <div><dt>本工作区释放待确认</dt><dd>{runtime.workspaceReleasePending}</dd>
          <small className="field-note">这些会话仍占用浏览器名额。</small></div>
      </dl>
      {!lastHeartbeatAt ? <p className="quiet">尚未收到 Worker 上报。</p> : <p className="quiet">
        {runtime.onlineWorkers === 0 ? '当前没有有效的 Worker 心跳。' : ''}
        最近上报于 <time dateTime={lastHeartbeatAt} title={lastHeartbeatAt}>{timeText(lastHeartbeatAt, runtime.onlineWorkers > 0)}</time>。
      </p>}
      <p className="quiet">核对于 <time dateTime={runtime.observedAt}>{timeText(runtime.observedAt, true)}</time>。</p>
    </> : error ? <ErrorBanner message={error} /> : <p className="quiet" role="status">{expired
      ? 'Worker 状态快照已过期，正在等待最新结果。' : '正在读取 Worker 运行状态…'}</p>}
  </section>;
}

export function CapacitySettings({ service, onUnauthorized, onChanged }: {
  service: ServiceStatus | null; onUnauthorized: () => void; onChanged: () => void;
}) {
  const [revision, refresh] = useState(0);
  const [receipt, setReceipt] = useState<Capacity>();
  const [edit, setEdit] = useState<Capacity>();
  const [notice, setNotice] = useState('');
  const response = useLibraryRead<CapacityResponse>(path, revision, onUnauthorized);
  const loaded = response?.data?.capacity;
  const live = service?.workspaceCapacity;
  const saved = receipt && (!loaded || receipt.revision > loaded.revision) ? receipt : loaded;
  const capacity = live && (!saved || live.revision >= saved.revision) ? live : saved;
  const canEdit = Boolean(saved?.canEdit && live?.canEdit !== false && !response?.error);

  function refreshed(next: Capacity) {
    setReceipt(previous => !previous || previous.revision <= next.revision ? next : previous);
    onChanged();
  }

  return <section className="panel">
    <PanelHeading title="云浏览器并发"><div className="actions">
      <button type="button" className="btn button-icon" title="刷新并发设置" aria-label="刷新并发设置" onClick={() => {
        refresh(value => value + 1);
        onChanged();
      }}>⟳</button>
      {canEdit && capacity ? <button type="button" className="btn" onClick={() => { setNotice(''); setEdit(capacity); }}>修改工作区上限</button> : null}
    </div></PanelHeading>
    <div className="panel-body form">
      <dl className="capacity-facts">
        <div><dt>工作区并发</dt><dd>{capacity ? `${capacity.used} / ${capacity.limit}` : '待读取'}</dd>
          {capacity ? <progress aria-label="工作区浏览器名额占用" value={Math.min(capacity.used, capacity.limit)} max={capacity.limit} /> : null}</div>
        <div><dt>部署并发</dt><dd>{capacity ? `${capacity.deploymentUsed} / ${capacity.deploymentLimit}` :
          service ? `${service.capacity.used} / ${service.capacity.limit}` : `最多 ${BROWSER_DEPLOYMENT_LIMIT}`}</dd></div>
        <div><dt>百智云并发配置上限</dt><dd>{capacity?.providerLimit != null ? `${capacity.providerLimit} 个` :
          capacity ? '未配置' : '待读取'}</dd>
          <small className="field-note">当前部署对百智云会话使用的并发上限。</small></div>
      </dl>
      <p className={capacity && capacity.used > capacity.limit ? 'alert' : 'quiet'}>{admissionNote}</p>
      {capacity?.updatedAt ? <p className="quiet">上限更新于 {timeText(capacity.updatedAt)}</p> : null}
      <ErrorBanner message={response?.error} />
      {notice ? <p className="quiet" role="status">{notice}</p> : null}
      <WorkerRuntime revision={revision} onUnauthorized={onUnauthorized} />
    </div>
    {edit && capacity ? <CapacityEditor original={edit} current={{ ...capacity, canEdit }} onUnauthorized={onUnauthorized} onRefresh={refreshed}
      onSaved={next => { refreshed(next); setEdit(undefined); setNotice(`工作区并发上限已更新为 ${next.limit} 个会话。`); }}
      onClose={() => setEdit(undefined)} /> : null}
  </section>;
}
