import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { CONNECTION_TASK_STATUSES } from '../../../packages/contracts/access-history.js';
import type { AccessRequest, AccessScope, ConnectionTaskHistory, ConnectionTaskListStatus } from '../../../packages/contracts/access-history.js';
import { useFeature } from './features';
import { ApiError, errorText, request } from './api';
import { BrowserFacts, Empty, PanelHeading, Tag, taskHref, taskStates, timeText } from './task-view';
import { ErrorBanner, useLibraryRead } from './library-controls';

type Key = { keyId: string; label: string; scope?: AccessScope; createdAt: string; revokedAt?: string };
type CreatedKey = Key & { apiKey: string };
type Action = { kind: 'approve' | 'reject' | 'revoke-connection'; item: AccessRequest } | { kind: 'revoke-key'; item: Key };
type DialogState = Action | { kind: 'create' } | { kind: 'secret'; created: CreatedKey } | { kind: 'tasks'; item: AccessRequest };

const keyPath = '/api/mcp/keys';
const requestsPath = '/api/agent/requests';
const scopeLabels = { browser: '浏览器操作', browser_observer: '浏览器运维（只读）' } satisfies Record<AccessScope, string>;
const statusBadges = {
  pending: { label: '待确认', tone: 'warn' },
  approved: { label: '已批准', tone: 'ok' },
  rejected: { label: '已拒绝', tone: 'neutral' },
  expired: { label: '已过期', tone: 'neutral' },
  revoked: { label: '已撤销', tone: 'neutral' },
} as const;

const detail = (base: string, id: string) => `${base}/${encodeURIComponent(id)}`;
const tabs = [
  { id: 'pending', label: '待确认' },
  { id: 'approved', label: '已批准' },
  { id: 'history', label: '历史' },
] as const;

function AccessDialog({ title, busy = false, onClose, children }: {
  title: string; busy?: boolean; onClose: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const modal = ref.current;
    if (!modal) return;
    const trigger = document.activeElement;
    modal.showModal();
    modal.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => {
      modal.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={ref} className="resource-dialog" aria-labelledby="access-dialog-title" onCancel={event => {
    event.preventDefault();
    if (!busy) onClose();
  }}>
    <header className="panel-heading">
      <h2 id="access-dialog-title">{title}</h2>
      <button type="button" className="btn button-icon" aria-label="关闭对话框" onClick={onClose} disabled={busy}>×</button>
    </header>
    {children}
  </dialog>;
}

function RequestList({ requests, keys, loading, onAction, onTasks }: {
  requests: AccessRequest[]; keys: Key[]; loading: boolean; onAction: (action: Action) => void;
  onTasks: (item: AccessRequest) => void;
}) {
  const [tab, setTab] = useState<(typeof tabs)[number]['id']>('pending');
  const labels = new Map(keys.map(key => [key.keyId, key.label]));
  const pending = requests.filter(item => item.status === 'pending').length;
  const items = requests.filter(item => tab === 'history' ? !['pending', 'approved'].includes(item.status) : item.status === tab);
  return <section className="panel">
    <PanelHeading title="接入申请与授权">
      <div className="filterbar" role="group" aria-label="筛选外部接入身份">
        {tabs.map(view => <button type="button" key={view.id} aria-pressed={view.id === tab} onClick={() => setTab(view.id)}>
          {view.label}{view.id === 'pending' && pending ? ` ${pending}` : ''}
        </button>)}
      </div>
    </PanelHeading>
    {items.length ? <ul className="resource-list">
      {items.map(item => <li key={item.requestId} className="resource-row">
        <div className="resource-summary">
          <h3>{item.name}</h3>
          <p>{labels.get(item.keyId) || '接入密钥'} · {scopeLabels[item.scope ?? 'browser']} · 申请于 {timeText(item.createdAt)}
            {item.lastSeenAt ? ` · 最近使用 ${timeText(item.lastSeenAt)}` : ''}
          </p>
          {item.scope === 'browser_observer' && item.status === 'approved' ? <p>只读 MCP 地址 <code>{window.location.origin}/mcp/admin</code></p> : null}
          {item.status === 'pending' || item.status === 'approved' ? <p>有效期至 {timeText(item.expiresAt)}</p> :
            item.revokedAt || item.decidedAt ? <p>处理于 {timeText(item.revokedAt ?? item.decidedAt)}</p> : null}
        </div>
        <Tag badge={statusBadges[item.status]} />
        <div className="actions">
          {item.wasApproved && item.scope !== 'browser_observer' ? <button className="btn" type="button" onClick={() => onTasks(item)}
            aria-label={`查看任务 ${item.name}`}>查看任务</button> : null}
          {item.status === 'pending' ? <>
            <button className="btn" type="button" onClick={() => onAction({ kind: 'approve', item })} aria-label={`批准 ${item.name}`}>批准</button>
            <button className="btn danger" type="button" onClick={() => onAction({ kind: 'reject', item })} aria-label={`拒绝 ${item.name}`}>拒绝</button>
          </> : item.status === 'approved' ? <button className="btn danger" type="button" onClick={() => onAction({ kind: 'revoke-connection', item })}
            aria-label={`撤销身份 ${item.name}`}>撤销身份</button> : null}
        </div>
      </li>)}
    </ul> : <Empty title={loading ? '正在读取接入申请…' : tab === 'pending' ? '没有待确认的申请' :
        tab === 'approved' ? '没有已批准的身份' : '没有历史申请'} />}
  </section>;
}

function ConnectionTasks({ item, onClose, onUnauthorized }: {
  item: AccessRequest;
  onClose: () => void;
  onUnauthorized: () => void;
}) {
  const [status, setStatus] = useState<ConnectionTaskListStatus>('all');
  const [cursors, setCursors] = useState<string[]>([]);
  const [revision, refresh] = useState(0);
  const before = cursors.at(-1);
  const params = new URLSearchParams({ status });
  if (before) params.set('before', before);
  const path = `${detail(requestsPath, item.requestId)}/tasks?${params}`;
  const result = useLibraryRead<ConnectionTaskHistory>(path, revision, onUnauthorized);
  const data = result?.data;
  const connection = data?.connection ?? item;
  const nextCursor = data?.nextCursor;

  return <AccessDialog title={`${item.name}的任务`} onClose={onClose}>
    <div className="panel-body form">
      <div className="form-footer">
        <Tag badge={statusBadges[connection.status]} />
        <button className="btn" type="button" onClick={() => refresh(value => value + 1)}>刷新任务</button>
      </div>
      <label className="field">
        <span>任务状态</span>
        <select value={status} data-initial-focus onChange={event => {
          const selected = CONNECTION_TASK_STATUSES.find(value => value === event.target.value);
          if (selected) {
            setStatus(selected);
            setCursors([]);
          }
        }}>
          {CONNECTION_TASK_STATUSES.map(value => <option key={value} value={value}>
            {value === 'all' ? '全部状态' : taskStates[value].label}
          </option>)}
        </select>
      </label>
      <ErrorBanner message={result?.error} />
      {data?.tasks.length ? <ul className="resource-list connection-task-list">
        {data.tasks.map(task => <li key={task.id} className="cloud-card">
          <header>
            <h3><a href={taskHref(task.id)} target="_blank" rel="noopener noreferrer"
              aria-label={`查看 ${task.title} 的详情（新标签页）`}>{task.title}<span aria-hidden="true"> ↗</span></a></h3>
            <Tag badge={taskStates[task.status]} />
          </header>
          <p className="quiet">{task.mode === 'external' ? '浏览器任务' : '智能任务'}
            {task.attempt ? ` · 第 ${task.attempt} 轮` : ''} · 登记于 {timeText(task.createdAt)}</p>
          {task.browser ? <BrowserFacts browser={task.browser} /> : <p className="quiet">暂无浏览器运行记录</p>}
        </li>)}
      </ul> : !result?.error ? <Empty title={result ? '没有符合条件的任务' : '正在读取接入任务…'} /> : null}
      {cursors.length || nextCursor ? <nav className="form-footer" aria-label="接入任务分页">
        <div className="actions">
          <button type="button" className="btn" disabled={!cursors.length}
            onClick={() => setCursors(previous => previous.slice(0, -1))}>上一页</button>
          <button type="button" className="btn" disabled={!nextCursor || Boolean(result?.error)}
            onClick={() => { if (nextCursor) setCursors(previous => [...previous, nextCursor]); }}>下一页</button>
        </div>
        <span className="quiet">第 {cursors.length + 1} 页</span>
      </nav> : null}
    </div>
  </AccessDialog>;
}

function KeyList({ keys, loading, onCreate, onAction }: {
  keys: Key[]; loading: boolean; onCreate: () => void; onAction: (action: Action) => void;
}) {
  return <section className="panel">
    <PanelHeading title="申请密钥"><button type="button" className="btn primary" onClick={onCreate}>创建申请密钥</button></PanelHeading>
    {keys.length ? <ul className="resource-list">
      {keys.map(item => <li key={item.keyId} className="resource-row">
        <div className="resource-summary"><h3>{item.label}</h3>
          <p>{scopeLabels[item.scope ?? 'browser']} · 创建于 {timeText(item.createdAt)}{item.revokedAt ? ` · 撤销于 ${timeText(item.revokedAt)}` : ''}</p>
        </div>
        <Tag badge={item.revokedAt ? statusBadges.revoked : { label: '可申请', tone: 'ok' }} />
        <div className="actions">{!item.revokedAt ? <button className="btn danger" type="button" aria-label={`撤销密钥 ${item.label}`}
          onClick={() => onAction({ kind: 'revoke-key', item })}>撤销密钥</button> : null}</div>
      </li>)}
    </ul> : <Empty title={loading ? '正在读取申请密钥…' : '暂无申请密钥'}>
      {loading ? null : '创建后，将密钥交给需要申请接入的助手。'}
    </Empty>}
  </section>;
}

function OnceShown({ created, onClose }: { created: CreatedKey; onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [visible, setVisible] = useState(false);
  const [copyResult, setCopyResult] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(created.apiKey);
      setCopyResult('已复制申请密钥。');
    } catch {
      setVisible(true);
      setCopyResult('无法访问剪贴板，已选中密钥，请手动复制。');
      window.requestAnimationFrame(() => { input.current?.focus(); input.current?.select(); });
    }
  }

  return <AccessDialog title="保存申请密钥" onClose={onClose}>
    <div className="panel-body form">
      <p className="alert">「{created.label}」的完整密钥只在本次创建后可查看。复制后交给要接入的助手。</p>
      {created.scope === 'browser_observer' ? <p className="quiet">助手用此密钥提交接入申请。批准后，用返回的接入令牌连接 <code>{window.location.origin}/mcp/admin</code>，查询本工作区的浏览器容量、调度和运行记录。</p> : null}
      <label className="field"><span>申请密钥</span><input ref={input} aria-label="新建申请密钥" className="mono" type={visible ? 'text' : 'password'} value={created.apiKey} readOnly autoComplete="off" spellCheck={false} /></label>
      {copyResult ? <p className="quiet" role="status">{copyResult}</p> : null}
      <div className="resource-actions">
        <button type="button" className="btn" onClick={() => setVisible(value => !value)}>{visible ? '隐藏密钥' : '显示密钥'}</button>
        <button type="button" className="btn" data-initial-focus onClick={() => void copy()}>复制密钥</button>
        <button type="button" className="btn primary" onClick={onClose}>完成</button>
      </div>
    </div>
  </AccessDialog>;
}

function actionMessage(action: Action) {
  switch (action.kind) {
    case 'approve': return { title: '批准接入', label: action.item.name, done: '已批准助手接入。',
      note: action.item.scope === 'browser_observer' ? '批准后，助手可通过 /mcp/admin 读取本工作区的浏览器容量、调度和运行记录。' :
        '批准后，助手可用其接入令牌调用授权的浏览器操作工具。' };
    case 'reject': return { title: '拒绝申请', label: action.item.name, note: '拒绝后，这条申请的接入令牌将失效。', done: '已拒绝此接入申请。' };
    case 'revoke-connection': return { title: '撤销身份', label: action.item.name, note: '这位助手的接入令牌将失效。同一密钥下的其他身份仍可使用。', done: '已撤销此接入身份。' };
    case 'revoke-key': return { title: '撤销申请密钥', label: action.item.label, note: '此密钥下的所有待确认申请和已批准身份会一起撤销。', done: '已撤销密钥及其授权。' };
  }
}

export function AccessManagement({ onUnauthorized }: { onUnauthorized: () => void }) {
  // 内部自用形态不提供申请密钥与审批；MCP 使用部署环境中的固定接入令牌。
  const onboarding = useFeature('onboarding');
  if (!onboarding) return null;
  const [keys, setKeys] = useState<Key[]>([]);
  const [requests, setRequests] = useState<AccessRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState('');
  const [notice, setNotice] = useState('');
  const [dialog, setDialog] = useState<DialogState>();
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const reading = useRef<AbortController | null>(null);

  const refresh = useCallback(() => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const { signal } = controller;
    setLoading(true);
    setReadError('');
    void Promise.all([
      request<{ keys: Key[] }>(keyPath, { signal }),
      request<{ requests: AccessRequest[] }>(requestsPath, { signal }),
    ]).then(([keyList, requestList]) => {
      if (signal.aborted) return;
      setKeys(keyList.keys);
      setRequests(requestList.requests);
    }).catch(error => {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onUnauthorized();
      else setReadError(errorText(error));
    }).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
  }, [onUnauthorized]);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 10_000);
    return () => { window.clearInterval(timer); reading.current?.abort(); };
  }, [refresh]);

  function open(next: DialogState) {
    setActionError('');
    setNotice('');
    setDialog(next);
  }

  async function action(run: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setActionError('');
    try { await run(); }
    catch (error) {
      if (error instanceof ApiError && error.status === 401) onUnauthorized();
      else {
        setActionError(errorText(error));
        if (error instanceof ApiError && error.status === 404) refresh();
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const label = String(form.get('label') ?? '').trim();
    const scope = form.get('scope');
    if (!label) { setActionError('请填写密钥名称。'); return; }
    if (scope !== 'browser' && scope !== 'browser_observer') { setActionError('请选择接入范围。'); return; }
    void action(async () => {
      const created = await request<CreatedKey>(keyPath, { body: { label, ...(scope === 'browser_observer' ? { scope } : {}) } });
      if (typeof created.apiKey !== 'string' || !created.apiKey) {
        setDialog(undefined);
        setNotice('创建回执没有返回密钥，请先查看现有申请密钥。');
      } else setDialog({ kind: 'secret', created });
      refresh();
    });
  }

  function confirm(choice: Action) {
    void action(async () => {
      if (choice.kind === 'revoke-key') await request(detail(keyPath, choice.item.keyId), { method: 'DELETE' });
      else if (choice.kind === 'revoke-connection') await request(detail('/api/agent/approved', choice.item.requestId), { method: 'DELETE' });
      else await request(detail(requestsPath, choice.item.requestId), { body: { approve: choice.kind === 'approve' } });
      setDialog(undefined);
      setNotice(actionMessage(choice).done);
      refresh();
    });
  }

  const close = () => setDialog(undefined);
  const choice = dialog && dialog.kind !== 'create' && dialog.kind !== 'secret' && dialog.kind !== 'tasks' ? dialog : undefined;
  const explanation = choice && actionMessage(choice);
  return <div className="detail">
    <section className="panel">
      <PanelHeading title="外部助手管理"><button className="btn" type="button" onClick={refresh} disabled={loading}>
        {loading ? '正在刷新…' : '刷新接入状态'}
      </button></PanelHeading>
      <div className="panel-body">
        <p className="quiet">为助手创建申请密钥。助手提交申请后，在下方核对名称并批准接入。</p>
        {readError ? <p className="alert failure" role="alert">{readError}</p> : null}
        {notice ? <p className="quiet" role="status">{notice}</p> : null}
      </div>
    </section>
    <RequestList requests={requests} keys={keys} loading={loading} onAction={open}
      onTasks={item => open({ kind: 'tasks', item })} />
    <KeyList keys={keys} loading={loading} onCreate={() => open({ kind: 'create' })} onAction={open} />
    {dialog?.kind === 'create' ? <AccessDialog title="创建申请密钥" busy={busy} onClose={close}>
      <form className="panel-body form" onSubmit={create}>
        <label className="field"><span>密钥名称</span><input name="label" required maxLength={120} placeholder="例如 运营助手" data-initial-focus disabled={busy} /></label>
        <label className="field"><span>接入范围</span><select name="scope" defaultValue="browser" disabled={busy}>
          <option value="browser">{scopeLabels.browser}</option>
          <option value="browser_observer">{scopeLabels.browser_observer}</option>
        </select></label>
        <p className="quiet">创建成功后将显示一次完整密钥。</p>
        {actionError ? <p className="alert failure" role="alert">{actionError}</p> : null}
        <div className="resource-actions">
          <button className="btn" type="button" onClick={close} disabled={busy}>取消</button>
          <button className="btn primary" type="submit" disabled={busy}>{busy ? '正在创建…' : '创建密钥'}</button>
        </div>
      </form>
    </AccessDialog> : dialog?.kind === 'secret' ? <OnceShown created={dialog.created} onClose={close} /> : null}
    {dialog?.kind === 'tasks' ? <ConnectionTasks key={dialog.item.requestId} item={dialog.item}
      onClose={close} onUnauthorized={onUnauthorized} /> : null}
    {choice && explanation ? <AccessDialog title={explanation.title} busy={busy} onClose={close}>
      <div className="panel-body form">
        <p className="quiet">「{explanation.label}」{explanation.note}</p>
        {actionError ? <p className="alert failure" role="alert">{actionError}</p> : null}
        <div className="resource-actions">
          <button className="btn" type="button" onClick={close} disabled={busy} data-initial-focus>取消</button>
          <button className={choice.kind === 'approve' ? 'btn primary' : 'btn resource-danger'} type="button" disabled={busy}
            onClick={() => confirm(choice)}>{busy ? '正在处理…' : `确认${explanation.title}`}</button>
        </div>
      </div>
    </AccessDialog> : null}
  </div>;
}
