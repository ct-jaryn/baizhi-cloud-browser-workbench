import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ApiError, errorText, request } from './api';
import { Empty, PanelHeading, Tag } from './task-view';
import './cloud-management.css';

type Profile = { id: string; name: string; status?: string; timezone?: string; egressLineId?: string; currentVersion?: number };
type Protocol = 'http' | 'https' | 'socks5';
type Proxy = { id: string; name: string; protocol: Protocol; host: string; port: number; status?: string; hasAuth?: boolean };
type ProxyTest = { ok?: boolean; status?: string; message?: string; latencyMs?: number };
type Egress = { id: string; name: string; description?: string; available?: boolean; additionalFeeCentipoints?: number; pricingVersion?: string };
type Pricing = { startCentipoints?: number; runtimeCentipointsPerMinute?: number; pricingVersion?: string };
type AdminProps = { onUnauthorized: () => void };

const paths = {
  profiles: '/api/browser/profiles',
  proxies: '/api/browser/proxies',
  egress: '/api/browser/egress',
  pricing: '/api/browser/pricing',
};
const resourcePath = (base: string, id: string) => `${base}/${encodeURIComponent(id)}`;
const points = (amount: number | undefined) => typeof amount === 'number' && Number.isFinite(amount) && amount >= 0
  ? `${(amount / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} 积分` : '暂无报价';

function reportError(error: unknown, onUnauthorized: () => void) {
  if (error instanceof ApiError && error.status === 401) {
    onUnauthorized();
    return '';
  }
  return errorText(error);
}

function useResource<T>(path: string | null, onUnauthorized: () => void) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(Boolean(path));
  const pending = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    if (!path) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError('');
    void request<T>(path, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(failure => {
      if (!controller.signal.aborted) setError(reportError(failure, onUnauthorized));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
  }, [path, onUnauthorized]);

  useEffect(() => {
    refresh();
    return () => pending.current?.abort();
  }, [refresh]);
  return { data, error, loading, refresh };
}

function useAction(onUnauthorized: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);

  async function perform(action: () => Promise<void>) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError(reportError(failure, onUnauthorized)); }
    finally {
      active.current = false;
      setBusy(false);
    }
  }
  return { busy, error, setError, perform };
}

function ErrorNote({ text }: { text: string }) {
  return text ? <p className="alert failure" role="alert">{text}</p> : null;
}

function Refresh({ onRefresh, loading }: { onRefresh: () => void; loading: boolean }) {
  return <button className="btn button-icon" aria-label="刷新资源列表" title="刷新资源列表" type="button" disabled={loading} onClick={onRefresh}>⟳</button>;
}

function ResourceDialog({ title, children, onClose, busy }: { title: string; children: ReactNode; onClose: () => void; busy: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    const trigger = document.activeElement;
    if (!modal.open) modal.showModal();
    modal.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => {
      if (modal.open) modal.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  return <dialog className="resource-dialog" ref={dialog} aria-labelledby="resource-dialog-title" onCancel={event => {
    event.preventDefault();
    if (!busy) onClose();
  }}>
    <header className="panel-heading">
      <h2 id="resource-dialog-title">{title}</h2>
      <button type="button" className="btn button-icon" aria-label="关闭对话框" disabled={busy} onClick={onClose}>×</button>
    </header>
    {children}
  </dialog>;
}

function ConfirmDelete({ name, kind, path, onClose, onDone, onUnauthorized }: AdminProps & {
  name: string; kind: '浏览器空间' | '代理'; path: string; onClose: () => void; onDone: () => void;
}) {
  const { busy, error, perform } = useAction(onUnauthorized);
  return <ResourceDialog title={`删除${kind}`} onClose={onClose} busy={busy}>
    <div className="panel-body form">
      <p className="quiet remove-warning">确定删除「{name}」？{kind === '浏览器空间' ? '该空间关联的登录状态与快照也将删除。' : '引用此代理的空间需要先更换出口。'}</p>
      <ErrorNote text={error} />
      <div className="resource-actions">
        <button type="button" className="btn" disabled={busy} onClick={onClose} data-initial-focus>取消</button>
        <button type="button" className="btn resource-danger" disabled={busy} onClick={() => void perform(async () => {
          await request(path, { method: 'DELETE' });
          onDone();
        })}>{busy ? '正在提交…' : '确认删除'}</button>
      </div>
    </div>
  </ResourceDialog>;
}

const profileStatus = {
  ready: { label: '可用', tone: 'ok' },
  in_use: { label: '使用中', tone: 'active' },
  recovery_required: { label: '待恢复', tone: 'warn' },
  deleting: { label: '删除中', tone: 'warn' },
} as const;

function ProfileForm({ profile, onClose, onDone, onUnauthorized }: AdminProps & {
  profile?: Profile; onClose: () => void; onDone: (message: string) => void;
}) {
  const { busy, error, setError, perform } = useAction(onUnauthorized);
  const lines = useResource<{ lines: Egress[] }>(profile ? paths.egress : null, onUnauthorized);
  const proxies = useResource<{ proxies: Proxy[] }>(profile ? paths.proxies : null, onUnauthorized);
  const preferred = profile?.egressLineId || 'default';
  const [egressLineId, setEgressLineId] = useState(preferred);
  const choices = [
    { id: 'default', name: '默认云出口' },
    ...(lines.data?.lines ?? []).filter(line => line.id !== 'default' && line.available === true),
    ...(proxies.data?.proxies ?? []).map(item => ({ id: item.id, name: `${item.name}（自有代理）` })),
  ];

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const timezone = String(form.get('timezone') ?? '').trim();
    if (!name) { setError('请输入空间名称。'); return; }
    void perform(async () => {
      if (profile) {
        const body = {
          ...(name !== profile.name ? { name } : {}),
          ...(timezone !== (profile.timezone ?? '') ? { timezone } : {}),
          ...(egressLineId !== preferred ? { egressLineId } : {}),
        };
        if (!Object.keys(body).length) { onClose(); return; }
        await request(resourcePath(paths.profiles, profile.id), { method: 'PATCH', body });
        onDone('已保存浏览器空间。');
      } else {
        await request(paths.profiles, { body: { name, ...(timezone ? { timezone } : {}) } });
        onDone('已创建浏览器空间。');
      }
    });
  }

  return <ResourceDialog title={profile ? '编辑浏览器空间' : '新建浏览器空间'} onClose={onClose} busy={busy}>
    <form className="panel-body form" onSubmit={submit}>
      <fieldset className="resource-fields" disabled={busy}>
        <label className="field"><span>空间名称</span><input name="name" defaultValue={profile?.name} maxLength={128} required data-initial-focus /></label>
        <label className="field"><span>时区</span><input name="timezone" defaultValue={profile?.timezone} list="cloud-timezones" maxLength={80} placeholder="继承环境时区" />
          <small className="field-note">可填写 IANA 时区，如 Asia/Shanghai。留空继承环境时区，下次启动时生效。</small></label>
        <datalist id="cloud-timezones">{['UTC', 'Asia/Shanghai', 'Asia/Hong_Kong', 'Asia/Tokyo', 'Europe/London', 'America/New_York', 'America/Los_Angeles'].map(zone => <option key={zone} value={zone} />)}</datalist>
        {profile ? <label className="field"><span>下次启动的网络出口</span>
          <select name="egress" value={egressLineId} onChange={event => setEgressLineId(event.target.value)}>
            {!choices.some(choice => choice.id === egressLineId) ? <option value={egressLineId}>当前设置 · {egressLineId}</option> : null}
            {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
          </select>
          {lines.error || proxies.error ? <small className="field-note" role="status">部分出口选项暂不可用，已保留当前设置。</small> : null}
        </label> : null}
      </fieldset>
      <ErrorNote text={error} />
      <div className="resource-actions">
        <button className="btn" type="button" disabled={busy} onClick={onClose}>取消</button>
        <button className="btn primary" type="submit" disabled={busy}>{busy ? '正在保存…' : '保存空间'}</button>
      </div>
    </form>
  </ResourceDialog>;
}

function ProfileManager({ onUnauthorized }: AdminProps) {
  const resource = useResource<{ profiles: Profile[] }>(paths.profiles, onUnauthorized);
  const [editor, setEditor] = useState<Profile | 'new'>();
  const [remove, setRemove] = useState<Profile>();
  const [notice, setNotice] = useState('');
  const items = resource.data?.profiles ?? [];
  function done(message: string) {
    setEditor(undefined);
    setRemove(undefined);
    setNotice(message);
    resource.refresh();
  }
  return <section className="panel">
    <PanelHeading title="浏览器空间"><div className="actions">
      <Refresh onRefresh={resource.refresh} loading={resource.loading} />
      <button className="btn primary" type="button" onClick={() => { setNotice(''); setEditor('new'); }}>新建空间</button>
    </div></PanelHeading>
    {resource.error || notice ? <div className="panel-body resources-feedback">
      <ErrorNote text={resource.error} />{notice ? <p className="quiet" role="status">{notice}</p> : null}
    </div> : null}
    {items.length ? <ul className="resource-list">
      {items.map(item => {
        const status = item.status && Object.hasOwn(profileStatus, item.status) ? profileStatus[item.status as keyof typeof profileStatus] : undefined;
        return <li className="resource-row" key={item.id}>
          <div className="resource-summary"><h3>{item.name}</h3><p>{item.timezone || '继承环境时区'} · {item.egressLineId && item.egressLineId !== 'default' ? item.egressLineId : '默认云出口'}{item.currentVersion ? ` · 快照 v${item.currentVersion}` : ''}</p></div>
          <Tag badge={status ?? { label: '状态未知', tone: 'neutral' }} />
          <div className="actions">
            <button className="btn" type="button" disabled={item.status === 'deleting'} onClick={() => { setNotice(''); setEditor(item); }} aria-label={`编辑空间 ${item.name}`}>编辑</button>
            <button className="btn danger" type="button" disabled={item.status === 'deleting' || item.status === 'in_use'} onClick={() => { setNotice(''); setRemove(item); }} aria-label={`删除空间 ${item.name}`}>删除</button>
          </div>
        </li>;
      })}
    </ul> : <Empty title={resource.loading ? '正在查询浏览器空间…' : resource.error ? '浏览器空间暂不可用' : '暂无浏览器空间'}>
      {!resource.loading && !resource.error ? '需要下次复用登录状态时，可新建浏览器空间。' : null}
    </Empty>}
    {editor ? <ProfileForm profile={editor === 'new' ? undefined : editor} onClose={() => setEditor(undefined)} onDone={done} onUnauthorized={onUnauthorized} /> : null}
    {remove ? <ConfirmDelete name={remove.name} kind="浏览器空间" path={resourcePath(paths.profiles, remove.id)} onClose={() => setRemove(undefined)}
      onDone={() => done('已提交删除。请以空间列表的最新状态为准。')} onUnauthorized={onUnauthorized} /> : null}
  </section>;
}

const proxyStatuses = {
  ok: { label: '连接通过', tone: 'ok' },
  untested: { label: '未测试', tone: 'neutral' },
  auth_failed: { label: '鉴权失败', tone: 'error' },
  timeout: { label: '测试超时', tone: 'warn' },
  unreachable: { label: '连接不可达', tone: 'error' },
  failed: { label: '测试失败', tone: 'error' },
} as const;
type ProxyAuth = 'preserve' | 'replace' | 'clear';

function proxyTestText(test: ProxyTest) {
  const observed = test.status && Object.hasOwn(proxyStatuses, test.status) ? proxyStatuses[test.status as keyof typeof proxyStatuses] : undefined;
  const label = observed?.label || (test.ok === true ? '连接通过' : test.ok === false ? '测试失败' : '测试结果待确认');
  return { label, detail: typeof test.latencyMs === 'number' ? ` · ${test.latencyMs} 毫秒` : '' };
}

function TestResult({ result }: { result: ProxyTest }) {
  const test = proxyTestText(result);
  return <p className="quiet" role="status">{test.label}{test.detail}{result.message ? ` · ${result.message}` : ''}</p>;
}

function ProxyForm({ proxy, onClose, onDone, onUnauthorized }: AdminProps & { proxy?: Proxy; onClose: () => void; onDone: (message: string) => void }) {
  const { busy, error, setError, perform } = useAction(onUnauthorized);
  const [auth, setAuth] = useState<ProxyAuth>('preserve');
  const [test, setTest] = useState<ProxyTest>();
  const formRef = useRef<HTMLFormElement>(null);

  function submit(kind: 'save' | 'test', form: HTMLFormElement) {
    if (!form.reportValidity()) return;
    const fields = new FormData(form);
    const name = String(fields.get('name') ?? '').trim();
    const host = String(fields.get('host') ?? '');
    if (!name || /[\s/@?#]/.test(host)) {
      setError('请填写代理名称及独立的主机名或公网 IP。');
      return;
    }
    const body = {
      name, host, protocol: fields.get('protocol') as Protocol, port: Number(fields.get('port')),
      ...(proxy || auth !== 'preserve' ? { authAction: auth } : {}),
      ...(auth === 'replace' ? { username: String(fields.get('username')), password: String(fields.get('password')) } : {}),
    };
    setTest(undefined);
    void perform(async () => {
      if (kind === 'test') {
        const path = proxy ? `${resourcePath(paths.proxies, proxy.id)}/test-draft` : `${paths.proxies}/test`;
        const { test } = await request<{ test: ProxyTest }>(path, { body });
        setTest(test);
      } else {
        await request(proxy ? resourcePath(paths.proxies, proxy.id) : paths.proxies, { method: proxy ? 'PATCH' : 'POST', body });
        onDone('已保存代理配置。');
      }
    });
  }

  return <ResourceDialog title={proxy ? '编辑代理' : '新建代理'} onClose={onClose} busy={busy}>
    <form className="panel-body form" ref={formRef} onChange={() => { setTest(undefined); setError(''); }} onSubmit={event => {
      event.preventDefault();
      submit('save', event.currentTarget);
    }}>
      <fieldset className="resource-fields" disabled={busy}>
        <label className="field"><span>代理名称</span><input name="name" defaultValue={proxy?.name} maxLength={60} required data-initial-focus /></label>
        <div className="resource-form-row">
          <label className="field"><span>协议</span><select name="protocol" defaultValue={proxy?.protocol || 'https'}>
            <option value="http">HTTP</option><option value="https">HTTPS</option><option value="socks5">SOCKS5</option>
          </select></label>
          <label className="field"><span>端口</span><input name="port" type="number" min={1} max={65535} step={1} defaultValue={proxy?.port} required /></label>
        </div>
        <label className="field"><span>主机名或公网 IP</span>
          <input name="host" defaultValue={proxy?.host} maxLength={255} placeholder="proxy.example.com" autoComplete="off" spellCheck={false} required />
        </label>
        <label className="field"><span>鉴权设置</span><select name="authAction" value={auth} onChange={event => setAuth(event.target.value as ProxyAuth)}>
          <option value="preserve">{proxy ? '保留现有鉴权' : '无需鉴权'}</option>
          <option value="replace">{proxy ? '更换账号和密码' : '设置账号和密码'}</option>
          {proxy ? <option value="clear">清除鉴权</option> : null}
        </select></label>
        {auth === 'replace' ? <div className="resource-form-row">
          <label className="field"><span>代理账号</span><input name="username" autoComplete="off" maxLength={255} spellCheck={false} required /></label>
          <label className="field"><span>代理密码</span><input type="password" name="password" autoComplete="new-password" maxLength={255} required /></label>
        </div> : null}
      </fieldset>
      <ErrorNote text={error} />
      {test ? <TestResult result={test} /> : null}
      <div className="resource-actions">
        <button className="btn resource-form-test" type="button" disabled={busy} onClick={() => { if (formRef.current) submit('test', formRef.current); }}>测试草稿</button>
        <button className="btn" type="button" disabled={busy} onClick={onClose}>取消</button>
        <button className="btn primary" type="submit" disabled={busy}>{busy ? '正在处理…' : '保存代理'}</button>
      </div>
    </form>
  </ResourceDialog>;
}

function ProxyManager({ onUnauthorized }: AdminProps) {
  const resource = useResource<{ proxies: Proxy[] }>(paths.proxies, onUnauthorized);
  const action = useAction(onUnauthorized);
  const [editor, setEditor] = useState<Proxy | 'new'>();
  const [remove, setRemove] = useState<Proxy>();
  const [notice, setNotice] = useState('');
  const items = resource.data?.proxies ?? [];
  function done(message: string) {
    setEditor(undefined);
    setRemove(undefined);
    setNotice(message);
    resource.refresh();
  }
  return <section className="panel">
    <PanelHeading title="自有代理"><div className="actions">
      <Refresh onRefresh={resource.refresh} loading={resource.loading} />
      <button className="btn primary" type="button" onClick={() => { setNotice(''); setEditor('new'); }}>新建代理</button>
    </div></PanelHeading>
    {resource.error || action.error || notice ? <div className="panel-body resources-feedback">
      <ErrorNote text={resource.error || action.error} />{notice ? <p className="quiet" role="status">{notice}</p> : null}
    </div> : null}
    {items.length ? <ul className="resource-list">
      {items.map(item => {
        const status = item.status && Object.hasOwn(proxyStatuses, item.status) ? proxyStatuses[item.status as keyof typeof proxyStatuses] : undefined;
        return <li className="resource-row" key={item.id}>
          <div className="resource-summary"><h3>{item.name}</h3><p>{item.protocol.toUpperCase()} · {item.host}:{item.port}{item.hasAuth === true ? ' · 已设置鉴权' : item.hasAuth === false ? ' · 无需鉴权' : ''}</p></div>
          <Tag badge={status ?? { label: '状态未知', tone: 'neutral' }} />
          <div className="actions">
            <button className="btn" type="button" disabled={action.busy} aria-label={`测试代理 ${item.name}`} onClick={() => {
              setNotice(`正在测试「${item.name}」…`);
              void action.perform(async () => {
                try {
                  const { test } = await request<{ test: ProxyTest }>(`${resourcePath(paths.proxies, item.id)}/test`, { body: {} });
                  const result = proxyTestText(test);
                  setNotice(`「${item.name}」${result.label}${result.detail}`);
                  resource.refresh();
                } catch (failure) {
                  setNotice('');
                  throw failure;
                }
              });
            }}>测试</button>
            <button className="btn" type="button" disabled={action.busy} aria-label={`编辑代理 ${item.name}`} onClick={() => { setNotice(''); setEditor(item); }}>编辑</button>
            <button className="btn danger" type="button" disabled={action.busy} aria-label={`删除代理 ${item.name}`} onClick={() => { setNotice(''); setRemove(item); }}>删除</button>
          </div>
        </li>;
      })}
    </ul> : <Empty title={resource.loading ? '正在查询自有代理…' : resource.error ? '代理列表暂不可用' : '暂无自有代理'}>
      {!resource.loading && !resource.error ? '添加 HTTP、HTTPS 或 SOCKS5 代理后，可将其选作浏览器空间的网络出口。' : null}
    </Empty>}
    {editor ? <ProxyForm proxy={editor === 'new' ? undefined : editor} onClose={() => setEditor(undefined)} onDone={done} onUnauthorized={onUnauthorized} /> : null}
    {remove ? <ConfirmDelete name={remove.name} kind="代理" path={resourcePath(paths.proxies, remove.id)} onClose={() => setRemove(undefined)}
      onDone={() => done('已提交删除。请以代理列表的最新状态为准。')} onUnauthorized={onUnauthorized} /> : null}
  </section>;
}

function EgressCatalog({ onUnauthorized }: AdminProps) {
  const resource = useResource<{ lines: Egress[] }>(paths.egress, onUnauthorized);
  return <section className="panel">
    <PanelHeading title="出口线路"><Refresh onRefresh={resource.refresh} loading={resource.loading} /></PanelHeading>
    {resource.error ? <div className="panel-body"><ErrorNote text={resource.error} /></div> : null}
    {resource.data?.lines.length ? <ul className="resource-list">
      {resource.data.lines.map(line => <li className="resource-row egress-row" key={line.id}>
        <div className="resource-summary"><h3>{line.name}</h3><p>{line.description || line.id}</p>
          {line.additionalFeeCentipoints !== undefined ? <p>线路附加费 {points(line.additionalFeeCentipoints)}</p> : null}
        </div>
        <Tag badge={line.available === true ? { label: '可选', tone: 'ok' } :
          line.available === false ? { label: '暂不可选', tone: 'warn' } : { label: '可用性未知', tone: 'neutral' }} />
      </li>)}
    </ul> : <Empty title={resource.loading ? '正在查询线路…' : resource.error ? '线路目录暂不可用' : '暂无线路报价'} />}
  </section>;
}

function RunPricing({ onUnauthorized }: AdminProps) {
  const resource = useResource<{ pricing: Pricing }>(paths.pricing, onUnauthorized);
  const data = resource.data?.pricing;
  return <section className="panel">
    <PanelHeading title="运行定价"><div className="actions">
      {data?.pricingVersion ? <span className="tag">价格版本 {data.pricingVersion}</span> : null}
      <Refresh onRefresh={resource.refresh} loading={resource.loading} />
    </div></PanelHeading>
    <div className="panel-body">
      <ErrorNote text={resource.error} />
      {data ? <>
        <dl className="facts pricing-facts">
          <div><dt>每次成功启动</dt><dd>{points(data.startCentipoints)}</dd></div>
          <div><dt>运行每分钟</dt><dd>{points(data.runtimeCentipointsPerMinute)}</dd></div>
        </dl>
        <p className="quiet">价格来自百智云。线路附加费单列，任务实际费用以百智云的结算回执为准。</p>
      </> : !resource.error ? <p className="quiet" role="status">正在查询当前价格…</p> : null}
    </div>
  </section>;
}

type ManualTask = { id: string; status: string; createdAt: string; purpose?: string;
  browser?: { status: string; expiresAt?: string } };

function ManualSession({ onUnauthorized }: AdminProps) {
  const profiles = useResource<{ profiles: Profile[] }>(paths.profiles, onUnauthorized);
  const egress = useResource<{ lines: Egress[] }>(paths.egress, onUnauthorized);
  const sessions = useResource<{ sessions: ManualTask[] }>('/api/browser/manual-sessions', onUnauthorized);
  const [opening, setOpening] = useState<string>();
  const [sessionUrl, setSessionUrl] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<{ taskId: string; data: string; mimeType: string; at: number }>();
  const [shooting, setShooting] = useState<string>();
  const [url, setUrl] = useState('');
  const [profileId, setProfileId] = useState('');
  const [egressLineId, setEgressLineId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<{ id: string; viewPath: string }>();
  const [ending, setEnding] = useState(false);
  const key = useRef('');
  const open = async () => {
    if (busy) return;
    const address = url.trim();
    if (address && !/^https:\/\/\S+$/i.test(address)) { setError('入口网址需要以 https:// 开头。'); return; }
    setBusy(true);
    setError('');
    try {
      key.current ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
      const result = await request<{ task: { id: string }; created: boolean; viewPath: string }>('/api/browser/manual-sessions', {
        body: { idempotencyKey: key.current, ...(address ? { url: address } : {}),
          ...(profileId ? { profileId } : {}), ...(egressLineId ? { egressLineId } : {}) },
      });
      key.current = '';
      setCreated({ id: result.task.id, viewPath: result.viewPath });
    } catch (failure) { setError(reportError(failure, onUnauthorized)); }
    finally { setBusy(false); }
  };
  const openPage = async (taskId: string) => {
    const address = (sessionUrl[taskId] ?? '').trim();
    if (opening) return;
    if (!/^https:\/\/\S+$/i.test(address)) { setError('请输入以 https:// 开头的网址。'); return; }
    setOpening(taskId);
    setError('');
    try {
      await request(`/api/browser/manual-sessions/${encodeURIComponent(taskId)}/open`, { method: 'POST', body: { url: address } });
      sessions.refresh();
    } catch (failure) { setError(reportError(failure, onUnauthorized)); }
    finally { setOpening(undefined); }
  };

  // 百智云观看页禁止被 iframe 嵌入（frame-ancestors 'none'），所以接管窗口单独开，
  // 页面内用截图预览当前画面。
  const takeover = async (taskId: string) => {
    try {
      const result = await request<{ grant: { url: string } }>(`/api/tasks/${encodeURIComponent(taskId)}/browser/view`, {
        body: { scope: 'view_takeover', requestId: `manual-takeover-${Date.now().toString(36)}` },
      });
      window.open(result.grant.url, 'jaryn-manual-session', 'popup=yes,width=1440,height=960');
    } catch (failure) { setError(reportError(failure, onUnauthorized)); }
  };

  const shoot = async (taskId: string) => {
    if (shooting) return;
    setShooting(taskId);
    setError('');
    try {
      const result = await request<{ image: { mimeType: string; data: string } }>(
        `/api/browser/manual-sessions/${encodeURIComponent(taskId)}/screenshot`, { method: 'POST' });
      setPreview({ taskId, data: result.image.data, mimeType: result.image.mimeType, at: Date.now() });
    } catch (failure) { setError(reportError(failure, onUnauthorized)); }
    finally { setShooting(undefined); }
  };

  const end = async () => {
    if (!created || ending) return;
    setEnding(true);
    setError('');
    try {
      await request(`/api/browser/manual-sessions/${encodeURIComponent(created.id)}/end`, { method: 'POST' });
      setCreated(undefined);
    } catch (failure) { setError(reportError(failure, onUnauthorized)); }
    finally { setEnding(false); }
  };
  return <section className="panel">
    <PanelHeading title="手动会话"><span className="tag">管理员</span></PanelHeading>
    <div className="panel-body form">
      <p className="quiet">手动打开一个云浏览器，再由你在百智云里观看或接管。会话占用工作区并发名额并计入积分预算，
        在部署配置的最长运行时间（默认 900 秒）后自动结束；也可以随时手动结束。</p>
      <label className="field"><span>入口网址（选填）</span>
        <input value={url} onChange={event => setUrl(event.target.value)} placeholder="https://example.com/login"
          maxLength={2048} inputMode="url" spellCheck={false} aria-describedby="manual-session-url-hint" />
        <small className="field-note" id="manual-session-url-hint">留空则只准备一个空白云浏览器会话；也可以随后在下方列表里「打开网址」。</small></label>
      <div className="resource-form-row">
        <label className="field"><span>浏览器空间（保存登录态需要）</span>
          <select value={profileId} onChange={event => setProfileId(event.target.value)}>
            <option value="">不指定（登录态不会保存）</option>
            {profiles.data?.profiles.filter(item => item.status !== 'deleted').map(item =>
              <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
        <label className="field"><span>出口线路（选填）</span>
          <select value={egressLineId} onChange={event => setEgressLineId(event.target.value)}>
            <option value="">使用浏览器空间默认线路</option>
            {egress.data?.lines.filter(item => item.available !== false).map(item =>
              <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
      </div>
      <ErrorNote text={error} />
      {created ? <div className="detail-block" role="status">
        <p>已创建手动会话 <span className="mono">{created.id}</span>。在会话详情里生成观看或可接管链接，
          结束后点「结束会话」或按原任务停止。</p>
        <div className="actions"><a className="btn" href={created.viewPath}>打开会话详情</a>
          <button type="button" className="btn danger" disabled={ending} onClick={() => void end()}>
            {ending ? '正在结束…' : '结束会话'}</button></div>
      </div> : null}
      <div className="actions"><button type="button" className="btn primary" disabled={busy} onClick={() => void open()}>
        {busy ? '正在打开…' : '打开手动会话'}</button></div>
    </div>
    <div className="panel-body form">
      <div className="panel-heading compact"><h3>正在运行的手动会话</h3><Refresh onRefresh={sessions.refresh} loading={sessions.loading} /></div>
      <ErrorNote text={sessions.error} />
      {sessions.data?.sessions.length ? <ul className="resource-list">{sessions.data.sessions.map(task => <li className="resource-row" key={task.id}>
        <div className="resource-summary">
          <h3>{task.browser?.status === 'ready' ? '会话就绪' : task.browser?.status ?? task.status}</h3>
          <p className="mono">{task.id}</p>
          <p className="quiet">{task.browser?.expiresAt ? `到期 ${new Date(task.browser.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })}` : '等待会话就绪'}</p>
        </div>
        <div className="actions">
          <input aria-label="在会话中打开的网址" placeholder="https://example.com/login" maxLength={2048} spellCheck={false}
            value={sessionUrl[task.id] ?? ''}
            onChange={event => setSessionUrl(previous => ({ ...previous, [task.id]: event.target.value }))} />
          <button type="button" className="btn" disabled={opening === task.id} onClick={() => void openPage(task.id)}>
            {opening === task.id ? '正在打开…' : '打开网址'}</button>
          <button type="button" className="btn" onClick={() => void takeover(task.id)}>打开接管窗口</button>
          <button type="button" className="btn" disabled={shooting === task.id} onClick={() => void shoot(task.id)}>
            {shooting === task.id ? '正在抓取…' : '刷新画面'}</button>
          <a className="btn" href={`#/tasks/${task.id}`}>会话详情</a>
        </div>
      </li>)}</ul> : <Empty title={sessions.loading ? '正在读取手动会话…' : '当前没有运行中的手动会话'} />}
      {preview ? <figure className="manual-session-preview">
        <figcaption className="quiet">画面预览 · {new Date(preview.at).toLocaleTimeString('zh-CN', { hour12: false })}。
          百智云观看页不允许被嵌入式打开，接管操作请用「打开接管窗口」。</figcaption>
        <img src={`data:${preview.mimeType};base64,${preview.data}`} alt="手动会话画面预览" />
      </figure> : null}
      <p className="quiet">登录状态需要浏览器空间保存：创建会话时请选择浏览器空间，登录后正常结束会话，供应商会在收尾时尝试保存该空间。</p>
    </div>
  </section>;
}

const cloudSections = [
  { id: 'runs', label: '浏览器运行' }, { id: 'manual', label: '手动会话' }, { id: 'profiles', label: '浏览器空间' },
  { id: 'proxies', label: '自有代理' }, { id: 'egress', label: '出口线路' }, { id: 'pricing', label: '运行定价' },
] as const;

export function CloudManagement({ children, browserConfigured, onUnauthorized }: AdminProps & {
  children: ReactNode; browserConfigured?: boolean;
}) {
  const [section, setSection] = useState<(typeof cloudSections)[number]['id']>('runs');
  return <div className="cloud-management">
    <nav className="cloud-navigation" aria-label="云浏览器功能">
      {cloudSections.map(item => <button key={item.id} type="button" aria-pressed={section === item.id} onClick={() => setSection(item.id)}>{item.label}</button>)}
    </nav>
    {section === 'runs' ? children : browserConfigured === false ? <section className="panel">
      <Empty title="云浏览器还未配置"><a href="#/status">查看运行配置</a></Empty>
    </section> : section === 'manual' ? <ManualSession onUnauthorized={onUnauthorized} /> :
      section === 'profiles' ? <ProfileManager onUnauthorized={onUnauthorized} /> :
      section === 'proxies' ? <ProxyManager onUnauthorized={onUnauthorized} /> :
      section === 'egress' ? <EgressCatalog onUnauthorized={onUnauthorized} /> : <RunPricing onUnauthorized={onUnauthorized} />}
  </div>;
}
