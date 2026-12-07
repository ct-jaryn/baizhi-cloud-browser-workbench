import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { EgressOperation, EgressRead, EgressReceipt, EgressSelection, EgressSnapshot, EgressSwitchInput } from '../../../packages/domain/task-execution/egress.js';
import { ApiError, request } from './api';
import { Dialog, ErrorBanner, useLibraryRead, viewError } from './library-controls';

type Selection = Omit<EgressSelection, 'version'> & { version?: number };
type Choice = { id: string; name: string; additionalFeeCentipoints?: number };
type LegacyRead = { egress?: { lineId?: string; status?: string; version?: number; additionalFeeCentipoints?: number } | null };
export type EgressGate = { revision: number; busy: boolean; mutationPending: boolean; unconfirmed: boolean };
export type EgressControl = { revision: number; allowed: boolean; disabled: boolean; checkOnOpen?: boolean; onGate: (gate: EgressGate) => void };

const operationLabels: Record<EgressOperation['status'], string> = {
  pending: '正在切换出口', unknown: '切换结果待核对', applied: '出口切换已确认', rejected: '出口切换未完成',
};
const snapshotLabels: Record<EgressSnapshot['status'], string> = {
  confirmed: '线路已确认', unknown: '当前线路待核对', ended: '云会话已结束', unsupported: '当前云会话未开放运行中切换',
};
const providerBusy = (snapshot?: EgressSnapshot | null) => snapshot?.operation && ['preparing', 'switching', 'unknown'].includes(snapshot.operation.status);
const uncertain = (operation?: EgressOperation | null) => operation?.status === 'pending' || operation?.status === 'unknown';
const points = (value: number) => (value / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' 点';

function lastSelection(previous: Selection | undefined, snapshot: EgressSnapshot | null, operation: EgressOperation | null) {
  if (uncertain(operation) || providerBusy(snapshot)) return previous ?? operation?.previous ?? snapshot?.lastConfirmed ?? undefined;
  return snapshot?.lastConfirmed ?? operation?.confirmed ?? operation?.previous ?? previous;
}

export function BrowserEgress({ path, control, onUnauthorized }: { path: string; control?: EgressControl; onUnauthorized: () => void }) {
  const [source, setSource] = useState<EgressRead>();
  const [lastConfirmed, setLastConfirmed] = useState<Selection>();
  const [operation, setOperation] = useState<EgressOperation | null>(null);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState<'read' | 'switch'>();
  const [error, setError] = useState('');
  const [requiresRead, setRequiresRead] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [choiceOpen, openChoices] = useState(false);
  const [target, setTarget] = useState('');
  const [catalogVersion, refreshCatalog] = useState(0);
  const inFlight = useRef(false);
  const gate = useRef({ busy: false, mutationPending: false, unconfirmed: false });
  const lines = useLibraryRead<{ lines: (Choice & { available?: boolean })[] }>(choiceOpen ? '/api/browser/egress' : null, catalogVersion, onUnauthorized);
  const proxies = useLibraryRead<{ proxies: (Choice & { status?: string })[] }>(choiceOpen ? '/api/browser/proxies' : null, catalogVersion, onUnauthorized);
  const choices: Choice[] = [
    ...(!lines?.error ? (lines?.data?.lines ?? []).filter(line => line.available === true) : []),
    ...(!proxies?.error ? (proxies?.data?.proxies ?? []).filter(proxy => proxy.status === 'ok' || proxy.status === 'ready').map(proxy => ({ id: proxy.id, name: `${proxy.name}（自有代理）` })) : []),
  ].filter((choice, index, all) => choice.id !== lastConfirmed?.lineId && all.findIndex(item => item.id === choice.id) === index);
  const selected = choices.find(choice => choice.id === target);
  const canSwitch = Boolean(control?.allowed && !control.disabled && !requiresRead && source?.available && source.revision === control.revision &&
    source.egress?.sessionStatus === 'ready' && source.egress.status === 'confirmed' && source.egress.lastConfirmed && !providerBusy(source.egress) && !uncertain(operation));

  function onGate(next: Partial<typeof gate.current>) {
    gate.current = { ...gate.current, ...next };
    if (next.unconfirmed !== undefined) setUnconfirmed(next.unconfirmed);
    if (control) control.onGate({ revision: control.revision, ...gate.current });
  }

  async function perform(kind: 'read' | 'switch', work: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(kind);
    setError('');
    onGate({ busy: true, ...(kind === 'switch' ? { mutationPending: true } : {}) });
    try { await work(); }
    catch (failure) {
      setError(viewError(failure, onUnauthorized));
      if (kind === 'switch') {
        const pending = !(failure instanceof ApiError && failure.status >= 400 && failure.status < 500) || failure.code === 'task_egress_pending';
        setLabel('请读取当前线路，核对原切换结果。');
        onGate({ mutationPending: pending, unconfirmed: true });
      } else if (control) {
        setRequiresRead(true);
        if (control.checkOnOpen) onGate({ unconfirmed: true });
      }
    } finally {
      inFlight.current = false;
      setBusy(undefined);
      onGate({ busy: false });
    }
  }

  function read() {
    return perform('read', async () => {
      const result = await request<EgressRead | LegacyRead>(path);
      if ('available' in result) {
        const { egress, operation } = result;
        setSource(result);
        setOperation(operation);
        setLastConfirmed(previous => lastSelection(previous, egress, operation));
        setLabel(egress ? snapshotLabels[egress.status] : '当前线路待核对');
        setRequiresRead(false);
        const unresolvedRead = gate.current.unconfirmed && !operation && (!egress || egress.status === 'unknown');
        onGate({ mutationPending: operation?.status === 'pending' || (unresolvedRead && gate.current.mutationPending),
          unconfirmed: unresolvedRead || uncertain(operation) || Boolean(providerBusy(egress)) });
      } else {
        const current = result.egress;
        setSource(undefined);
        setOperation(null);
        setLabel(current?.lineId ? '线路已确认' : '当前线路待核对');
        setLastConfirmed(current?.lineId ? { lineId: current.lineId, version: current.version, additionalFeeCentipoints: current.additionalFeeCentipoints ?? null } : undefined);
        onGate({ mutationPending: false, unconfirmed: false });
      }
    });
  }

  const checkOnOpen = control?.checkOnOpen;
  const readOnOpen = useEffectEvent(read);
  useEffect(() => {
    if (checkOnOpen) void readOnOpen();
  }, [checkOnOpen]);

  function switchEgress(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const original = source?.egress?.lastConfirmed;
    if (!canSwitch || !original || !control || !selected || inFlight.current) return;
    const input: EgressSwitchInput = {
      requestId: crypto.randomUUID(), expectedRevision: control.revision, expectedVersion: original.version, egressLineId: selected.id,
    };
    setRequiresRead(true);
    openChoices(false);
    setOperation(null);
    setLabel('正在核对线路切换。');
    void perform('switch', async () => {
      const result = await request<EgressReceipt>(path, { body: input });
      setOperation(result.operation);
      setLastConfirmed(previous => lastSelection(previous, result.egress, result.operation));
      const unresolved = uncertain(result.operation) || Boolean(providerBusy(result.egress));
      setLabel(unresolved ? '请读取当前线路，核对切换结果。' : '再次切换前请读取当前线路。');
      onGate({ mutationPending: result.operation.status === 'pending', unconfirmed: unresolved });
    });
  }

  const waiting = busy === 'switch' || unconfirmed;
  const historical = waiting || Boolean(error) || source?.egress?.status === 'unknown' || Boolean(source && !source.egress);
  return <div className="detail-block">
    <div className="actions">
      <button className="btn" type="button" onClick={() => void read()} disabled={Boolean(busy)}>{busy === 'read' ? '读取中…' : '查看出口线路'}</button>
      {canSwitch ? <button className="btn" type="button" disabled={Boolean(busy)} onClick={() => { setTarget(''); openChoices(true); }}>切换出口线路</button> : null}
    </div>
    {lastConfirmed ? <p className="quiet" role="status">{historical ? '上次确认线路' : '当前确认线路'} {lastConfirmed.lineId}
      {lastConfirmed.version !== undefined ? ` · 版本 ${lastConfirmed.version}` : ''}
      {lastConfirmed.additionalFeeCentipoints === null ? ' · 附加费待确认' : ` · 附加费 ${points(lastConfirmed.additionalFeeCentipoints)}`}</p> : null}
    {operation ? <p className="quiet" role="status">{operationLabels[operation.status]} · 目标 {operation.targetLineId}
      {operation.status === 'rejected' && operation.failureCode === 'workspace_browser_budget_egress_unpriced'
        ? ' · 工作区已启用积分预算，切换出口需要确认无附加费。'
        : operation.failureCode ? <> · <code>{operation.failureCode}</code></> : null}</p> : null}
    {label ? <p className="quiet">{label}</p> : null}
    {source && control?.allowed && !canSwitch && !waiting && !requiresRead ? <p className="quiet">当前会话暂时无法切换。请查询最新的线路和接管状态。</p> : null}
    <ErrorBanner message={error} />
    {choiceOpen ? <Dialog title="切换当前云浏览器出口" onClose={() => openChoices(false)} busy={false}>
      <form className="panel-body form" onSubmit={switchEgress}>
        <p className="alert">切换出口可能中断当前页面连接、上传或下载。</p>
        <p className="quiet">原线路 {lastConfirmed?.lineId} · 版本 {lastConfirmed?.version}</p>
        <div className="field"><label htmlFor="browser-egress-target">目标出口线路</label>
          <select id="browser-egress-target" value={target} onChange={event => setTarget(event.target.value)} required data-initial-focus>
            <option value="" disabled>选择线路</option>{choices.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
          </select>
        </div>
        {!lines || !proxies ? <p className="quiet">正在读取可用线路…</p> : null}
        {lines?.error || proxies?.error ? <div className="actions"><p className="quiet">部分线路目录暂时无法读取。</p>
          <button className="btn" type="button" onClick={() => refreshCatalog(value => value + 1)}>重新读取线路目录</button></div> : null}
        {lines && proxies && !choices.length ? <p className="quiet">暂无其他可用线路。</p> : null}
        {selected ? <p className="quiet">{selected.additionalFeeCentipoints === undefined ? '当前目录无附加费报价' : `目录附加费报价 ${points(selected.additionalFeeCentipoints)}`}，实际以账单为准。</p> : null}
        <div className="resource-actions">
          <button className="btn" type="button" onClick={() => openChoices(false)}>取消</button>
          <button className="btn primary" type="submit" disabled={!selected || !canSwitch || Boolean(busy)}>确认切换</button>
        </div>
      </form>
    </Dialog> : null}
  </div>;
}
