import { useState } from 'react';
import { ApiError, errorText, request } from './api';
import { ErrorBanner, useLibraryRead } from './library-controls';
import { PanelHeading, Tag } from './task-view';

type Source = 'database' | 'environment';

export type BrowserCredentialView = {
  configured: boolean;
  source?: Source;
  revision: number;
  verifiedAt?: string;
  account?: string;
  environmentConfigured: boolean;
  manageable: boolean;
};

const sourceLabel = (credential: BrowserCredentialView) => credential.source === 'database' ? '页面保存'
  : credential.source === 'environment' ? '部署环境变量' : '未配置';

function timeText(value?: string) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { hour12: false });
}

/**
 * 部署级云浏览器凭据。保存后用 `/me` 立即验证，随后 API 与 Worker
 * 在数秒内切换，不需要重启服务；清除会回退到部署环境变量。
 */
export function BrowserCredentialSettings({ onUnauthorized, onChanged }: {
  onUnauthorized: () => void; onChanged?: () => void;
}) {
  const [version, setVersion] = useState(0);
  const result = useLibraryRead<{ credential: BrowserCredentialView }>('/api/settings/browser-credential', version, onUnauthorized);
  const credential = result?.data?.credential;
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState<'save' | 'clear'>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const fail = (failure: unknown) => {
    if (failure instanceof ApiError && failure.status === 401) onUnauthorized();
    else setError(errorText(failure));
  };

  async function save() {
    if (busy || !apiKey.trim()) return;
    setBusy('save');
    setError('');
    setNotice('');
    try {
      await request('/api/settings/browser-credential', { method: 'PUT', body: { apiKey } });
      setApiKey('');
      setNotice('凭据已保存并核对通过。API 与 Worker 会在数秒内使用新凭据，不需要重启。');
      setVersion(value => value + 1);
      onChanged?.();
    } catch (failure) { fail(failure); }
    finally { setBusy(undefined); }
  }

  async function clear() {
    if (busy) return;
    setBusy('clear');
    setError('');
    setNotice('');
    try {
      await request('/api/settings/browser-credential', { method: 'DELETE' });
      setNotice(credential?.environmentConfigured
        ? '已清除页面保存的凭据，将回退到部署环境变量。'
        : '已清除云浏览器凭据，云浏览器功能暂停，直到重新填写凭据。');
      setVersion(value => value + 1);
      onChanged?.();
    } catch (failure) { fail(failure); }
    finally { setBusy(undefined); }
  }

  return <section className="panel">
    <PanelHeading title="云浏览器连接">
      <Tag badge={credential?.configured
        ? { label: `已配置 · ${sourceLabel(credential)}`, tone: 'ok' }
        : result ? { label: '待配置', tone: 'warn' } : { label: '正在读取', tone: 'neutral' }} />
      <button type="button" className="btn button-icon" title="刷新云浏览器凭据" aria-label="刷新云浏览器凭据"
        onClick={() => setVersion(value => value + 1)}>⟳</button>
    </PanelHeading>
    <div className="panel-body form">
      <p className="quiet">百智云 CapyBrowser API Key 用于在本部署创建和控制云浏览器会话。保存前会调用百智云接口核对凭据，
        通过后 API 与 Worker 在数秒内生效，不需要重启服务。</p>
      <ErrorBanner message={result?.error ?? error} />
      {notice ? <p role="status" className="quiet">{notice}</p> : null}
      {credential ? <>
        <dl className="facts">
          <div><dt>当前来源</dt><dd>{sourceLabel(credential)}</dd></div>
          <div><dt>版本</dt><dd>{credential.source === 'database' ? credential.revision : '环境变量'}</dd></div>
          <div><dt>最近核对</dt><dd>{timeText(credential.verifiedAt) || '未通过页面核对'}</dd></div>
          <div><dt>核对账号</dt><dd>{credential.account ?? '未读取'}</dd></div>
        </dl>
        {!credential.manageable ? <p className="alert failure" role="status">
          部署未配置 <code>BROWSER_SETTINGS_SECRET</code>（至少 32 字节），暂时只能通过环境变量
          <code>CAPYBROWSER_API_KEY</code> 配置凭据。配置该密钥后可以在这里直接管理。
        </p> : null}
      </> : null}
      <label className="field"><span>百智云 API Key</span>
        <input type="password" name="browser-api-key" autoComplete="off" spellCheck={false} maxLength={4096}
          value={apiKey} onChange={event => setApiKey(event.target.value)}
          disabled={busy !== undefined || credential?.manageable === false}
          placeholder="粘贴百智云控制台签发的 API Key" aria-describedby="browser-api-key-hint" />
        <small className="field-note" id="browser-api-key-hint">凭据在保存时加密存储，接口和日志不会回显完整 Key。</small></label>
      <div className="actions">
        <button type="button" className="btn primary" disabled={busy !== undefined || !apiKey.trim() || credential?.manageable === false}
          onClick={() => void save()}>{busy === 'save' ? '正在核对并保存…' : '保存并验证'}</button>
        {credential?.source === 'database' ? <button type="button" className="btn danger" disabled={busy !== undefined}
          onClick={() => void clear()}>{busy === 'clear' ? '正在清除…' : '清除页面凭据'}</button> : null}
      </div>
    </div>
  </section>;
}
