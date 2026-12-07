import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { readyBeforeSessionDeadline } from '../../../packages/contracts/browser-runs.js';
import type { HumanControlView } from '../../../packages/browser/human-control.js';
import type { HandoffAction, HandoffOperation, HandoffRead, HandoffReceipt } from '../../../packages/domain/task-execution/handoff.js';
import { ApiError, errorText, request } from './api';

type Human = Omit<HumanControlView, 'sessionId'>;
type Observation = Pick<HandoffRead, 'available' | 'revision' | 'operation'> & { human: Human | null; closing?: boolean };
type Grant = { url: string; expiresAt?: number };
export type HandoffGate = { revision: number; busy: boolean; resumeBlocked: boolean; mutationPending: boolean };

const provider = 'https://capybrowser.app.baizhi.cloud';
const labels: Record<Human['status'], string> = {
  none: '当前没有人工处理', waiting: '等待进入人工处理', in_progress: '人工操作中', completed: '已交还',
  cancelled: '已取消', expired: '已到期', revoked: '已结束人工处理', unknown: '当前控制状态待核对',
};
const actionLabel: Record<HandoffAction, string> = {
  begin: '发起人工接管', reissue: '重新签发接管链接', cancel: '取消等待接管', revoke: '结束人工接管',
};
const actionText: Record<HandoffOperation['status'], string> = {
  pending: '操作处理中，请查询最新状态。', applied: '操作已确认。', rejected: '操作未通过，请查询当前状态。',
  unknown: '操作结果待确认，请查询当前状态。',
};

function uncertain(operation?: HandoffOperation | null) {
  return operation?.status === 'pending' || operation?.status === 'unknown';
}

function blocksResume(observation: Observation) {
  const human = observation.human;
  return observation.operation?.status === 'pending' || !human || !readyBeforeSessionDeadline(human) ||
    ['waiting', 'in_progress', 'unknown'].includes(human.status) ||
    ['human_action_pending', 'human', 'unknown'].includes(human.controlState);
}

function actionsFor(observation: Observation | undefined, allowed: boolean, locallyClosing: boolean): HandoffAction[] {
  const human = observation?.human;
  const now = Date.now();
  if (!allowed || !observation?.available || observation.revision === null || !human || observation.operation?.status === 'pending' ||
      !readyBeforeSessionDeadline(human, now)) return [];
  const closing = locallyClosing || observation.closing;
  if (human.status === 'waiting' && human.controlState === 'human_action_pending' && human.expiresAt !== null && human.expiresAt > now) return closing ? ['cancel'] : ['reissue', 'cancel'];
  if (human.status === 'in_progress' && human.controlState === 'human' && human.expiresAt !== null && human.expiresAt > now) return ['revoke'];
  if (!closing && !uncertain(observation.operation) && ['none', 'completed', 'cancelled', 'expired', 'revoked'].includes(human.status) && ['agent', 'none'].includes(human.controlState)) return ['begin'];
  return [];
}

function signedGrant(receipt: HandoffReceipt & { expiresAt?: number }): Grant | undefined {
  const raw = receipt.url;
  const url = raw && !/[\u0000-\u0020\u007f\\]/.test(raw) && URL.parse(raw);
  if (!url || url.origin !== provider || url.username || url.password) return undefined;
  const expiry = receipt.expiresAt ?? receipt.operation.expiresAt;
  if (expiry !== undefined && (!Number.isFinite(expiry) || expiry <= Date.now())) return undefined;
  return { url: raw, expiresAt: expiry };
}

export function BrowserHandoff({ path, revision, allowed, disabled, closing, checkOnOpen = false, onGate, onUnauthorized }: {
  path: string; revision: number; allowed: boolean; disabled: boolean; closing: boolean; checkOnOpen?: boolean; onGate: (gate: HandoffGate) => void; onUnauthorized: () => void;
}) {
  const [observation, setObservation] = useState<Observation>();
  const [operation, setOperation] = useState<HandoffOperation>();
  const [grant, setGrant] = useState<Grant>();
  const [busy, setBusy] = useState<HandoffAction | 'read'>();
  const [confirm, setConfirm] = useState(false);
  const [requiresRead, setRequiresRead] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const pending = useRef(false);
  const latest = useRef({ busy: false, resumeBlocked: checkOnOpen, mutationPending: false });
  const retry = useRef<{ payload: string; requestId: string } | undefined>(undefined);

  function updateGate(resumeBlocked: boolean, busy: boolean, mutationPending = latest.current.mutationPending) {
    const next = { busy, resumeBlocked, mutationPending };
    latest.current = next;
    onGate({ ...next, revision });
  }

  useEffect(() => {
    if (!grant || grant.expiresAt === undefined) return;
    const timer = window.setTimeout(() => setGrant(current => current === grant ? undefined : current), Math.max(0, grant.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [grant]);

  const onSessionExpiry = useEffectEvent(() => {
    setGrant(undefined);
    setConfirm(false);
    setRequiresRead(true);
    setNotice('原会话运行期限已到，请查询最新状态。');
    updateGate(true, latest.current.busy);
  });
  const sessionExpiresAt = observation?.human?.sessionExpiresAt;
  useEffect(() => {
    if (sessionExpiresAt === null || sessionExpiresAt === undefined) return;
    const remaining = sessionExpiresAt - Date.now();
    if (remaining <= 0) { onSessionExpiry(); return; }
    if (remaining >= 2 ** 31) return;
    const timer = window.setTimeout(onSessionExpiry, remaining);
    return () => window.clearTimeout(timer);
  }, [sessionExpiresAt]);

  async function run(kind: HandoffAction | 'read', work: () => Promise<void>) {
    if (pending.current || kind !== 'read' && disabled) return;
    pending.current = true;
    setBusy(kind);
    setError('');
    setNotice('');
    updateGate(latest.current.resumeBlocked || kind !== 'read', true, latest.current.mutationPending || kind !== 'read');
    try { await work(); }
    catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) onUnauthorized();
      else {
        setError(errorText(failure));
        setRequiresRead(true);
        setConfirm(false);
        if (kind !== 'read') updateGate(true, true, true);
        else if (checkOnOpen) updateGate(true, true);
      }
    } finally {
      pending.current = false;
      setBusy(undefined);
      updateGate(latest.current.resumeBlocked, false);
    }
  }

  function read() {
    return run('read', async () => {
      const response = await request<Observation>(path);
      setObservation(response);
      setOperation(response.operation ?? undefined);
      setRequiresRead(false);
      setConfirm(false);
      if (response.human?.status !== 'waiting' || uncertain(response.operation)) setGrant(undefined);
      else if (response.human.expiresAt !== null) {
        const expiresAt = response.human.expiresAt;
        setGrant(current => current && (!current.expiresAt || current.expiresAt === expiresAt) ? { ...current, expiresAt } : undefined);
      }
      updateGate(blocksResume(response), true, response.operation?.status === 'pending');
    });
  }

  const readOnOpen = useEffectEvent(read);
  useEffect(() => {
    if (checkOnOpen) void readOnOpen();
  }, [checkOnOpen]);

  function mutate(action: HandoffAction) {
    const human = observation?.human;
    if (!observation || !human || !actionsFor(observation, allowed && !requiresRead && observation.revision === revision, closing).includes(action) ||
        action === 'revoke' && !confirm) return;
    return run(action, async () => {
      setConfirm(false);
      setGrant(undefined);
      const input = {
        action, expectedRevision: observation.revision, expectedStatus: human.status,
        ...(action !== 'begin' && human.expiresAt !== null ? { expectedExpiresAt: human.expiresAt } : {}),
        ...(action === 'revoke' ? { userRequested: true } : {}),
      };
      const payload = JSON.stringify(input);
      if (retry.current?.payload !== payload) retry.current = { payload, requestId: crypto.randomUUID() };
      const receipt = await request<HandoffReceipt & { expiresAt?: number }>(path, { body: { ...input, requestId: retry.current.requestId } });
      const minted = (action === 'begin' || action === 'reissue') && receipt.operation.status === 'applied' ? signedGrant(receipt) : undefined;
      setOperation(receipt.operation);
      setGrant(minted);
      setRequiresRead(true);
      updateGate(true, true, receipt.operation.status === 'pending');
      if ((action === 'begin' || action === 'reissue') && receipt.operation.status === 'applied' && !minted) {
        setNotice('请查询最新状态，如需进入可重新签发链接。');
      }
      retry.current = undefined;
    });
  }

  const permitted = actionsFor(observation, allowed && !requiresRead && observation?.revision === revision, closing);
  const human = requiresRead ? undefined : observation?.human;
  return <div className="detail-block">
    <h3>人工接管</h3>
    {human ? <p className="quiet" role="status">{labels[human.status]}
      {human.sessionStatus === 'ready' && human.sessionExpiresAt === null ? ' · 原会话运行期限待核对' : null}
      {human.expiresAt && human.expiryKind ? ` · ${human.expiryKind === 'enter_before' ? '进入期限' : '操作期限'} ${new Date(human.expiresAt).toLocaleString('zh-CN')}` : null}</p> :
      allowed ? <p className="quiet">查询当前会话状态后可发起人工接管。</p> : <p className="quiet">任务暂停后可发起人工接管。</p>}
    {operation ? <p className="quiet" role="status">{actionLabel[operation.action]} · {actionText[operation.status]}</p> : null}
    {notice ? <p className="quiet" role="status">{notice}</p> : null}
    {error ? <p className="alert failure" role="alert">{error}</p> : null}
    <div className="actions">
      <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void read()}>{busy === 'read' ? '查询中…' : '查询人工接管状态'}</button>
      {grant && allowed && !disabled && !closing && !observation?.closing && (!grant.expiresAt || grant.expiresAt > Date.now()) ? <a className="btn primary" href={grant.url} target="_blank" rel="noreferrer"
        onClick={() => { setGrant(undefined); setNotice('进入后请在百智云交还操作，再查询状态。'); }}>打开一次性接管链接</a> : null}
      {permitted.map(action => <button key={action} type="button" className={action === 'revoke' ? 'btn danger' : 'btn'} disabled={Boolean(busy) || disabled || confirm}
        onClick={() => action === 'revoke' ? setConfirm(true) : void mutate(action)}>{busy === action ? '处理中…' : actionLabel[action]}</button>)}
    </div>
    {grant?.expiresAt ? <p className="quiet">一次性链接进入期限 {new Date(grant.expiresAt).toLocaleString('zh-CN')}</p> : null}
    {confirm && permitted.includes('revoke') ? <div className="detail-block">
      <p className="alert">确认结束当前人工操作会断开正在使用的接管会话。</p>
      <div className="actions">
        <button className="btn" type="button" onClick={() => setConfirm(false)}>返回</button>
        <button className="btn danger" type="button" disabled={Boolean(busy) || disabled} onClick={() => void mutate('revoke')}>确认结束人工接管</button>
      </div>
    </div> : null}
  </div>;
}
