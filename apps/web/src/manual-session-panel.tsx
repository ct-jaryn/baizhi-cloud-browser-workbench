import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, errorText, request } from './api';

type Grant = { grantId: string; url: string; expiresAt?: string };
type Frame = { image: { mimeType: string; data: string }; tab?: { tabId?: number; url?: string; title?: string } };
type ManualResult = { image?: Frame['image']; pending?: boolean; message?: string; tab?: Frame['tab'] };

const timeText = (value?: string) => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleTimeString('zh-CN', { hour12: false }) : '';
};
const quickKeys = ['Enter', 'Tab', 'Backspace', 'Escape'] as const;

/**
 * 手动会话的接管面板。
 *
 * 百智云观看页声明 frame-ancestors 'none'，不能直接 iframe 嵌入，所以这里用
 * 「CDP 画面 + 坐标点击 + 键盘输入」把接管操作嵌进工作台：画面来自 Worker 的
 * manual_frame 工具，输入走 manual_input，两者都只在该手动会话任务内可用。
 */
export function ManualSessionPanel({ taskId, onUnauthorized, onChanged }: {
  taskId: string; onUnauthorized: () => void; onChanged?: () => void;
}) {
  const [grant, setGrant] = useState<Grant>();
  const [busy, setBusy] = useState<'takeover' | 'frame' | 'input' | 'open' | 'end'>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [url, setUrl] = useState('');
  const [frame, setFrame] = useState<Frame>();
  const [frameAt, setFrameAt] = useState(0);
  const [text, setText] = useState('');
  const [live, setLive] = useState(false);
  const [navPending, setNavPending] = useState(false);
  const pending = useRef(false);
  const lastScroll = useRef(0);
  const blank = !frame?.tab?.url || frame.tab.url === 'about:blank';

  const fail = (failure: unknown) => {
    if (failure instanceof ApiError && failure.status === 401) onUnauthorized();
    else setError(errorText(failure));
  };

  const capture = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    try {
      const result = await request<ManualResult>(`/api/browser/manual-sessions/${encodeURIComponent(taskId)}/frame`, { method: 'POST' });
      if (result.pending) { setNotice(result.message ?? '画面还在生成，稍后自动重试。'); return; }
      if (result.image) {
        setFrame({ image: result.image, tab: result.tab });
        setFrameAt(Date.now());
        setNotice('');
      }
    } catch (failure) { fail(failure); }
    finally { pending.current = false; }
  }, [taskId, onUnauthorized]);

  // 内嵌模式按 1.2 秒轮询画面；关闭后停止。
  useEffect(() => {
    if (!live) return;
    void capture();
    const timer = window.setInterval(() => void capture(), 1200);
    return () => window.clearInterval(timer);
  }, [live, capture]);

  async function sendInput(body: Record<string, unknown>) {
    try {
      await request(`/api/browser/manual-sessions/${encodeURIComponent(taskId)}/input`, { method: 'POST', body });
      window.setTimeout(() => void capture(), 260);
    } catch (failure) { fail(failure); }
  }

  function onSurfaceClick(event: React.MouseEvent<HTMLImageElement>) {
    if (!frame) return;
    const box = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - box.left) / box.width;
    const y = (event.clientY - box.top) / box.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    void sendInput({ kind: 'click', x, y });
  }

  function onSurfaceWheel(event: React.WheelEvent<HTMLImageElement>) {
    if (!frame) return;
    const now = Date.now();
    if (now - lastScroll.current < 280) return;
    lastScroll.current = now;
    const box = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - box.left) / box.width;
    const y = (event.clientY - box.top) / box.height;
    void sendInput({ kind: 'scroll', x, y, deltaY: Math.max(-1200, Math.min(1200, event.deltaY)) });
  }

  async function takeover() {
    if (busy) return;
    setBusy('takeover');
    setError('');
    try {
      const result = await request<{ grant: Grant }>(`/api/tasks/${encodeURIComponent(taskId)}/browser/view`, {
        body: { scope: 'view_takeover', requestId: `manual-takeover-${Date.now().toString(36)}` },
      });
      setGrant(result.grant);
      const opened = window.open(result.grant.url, 'jaryn-manual-takeover', 'popup=yes,width=1440,height=960');
      setNotice(opened ? '已打开百智云接管窗口，可在里面确认接管并操作。' : '弹窗被拦截，请点下方「打开接管链接」。');
    } catch (failure) { fail(failure); }
    finally { setBusy(undefined); }
  }

  async function sendText() {
    const value = text.trim();
    if (!value || busy) return;
    setBusy('input');
    setError('');
    try { await request(`/api/browser/manual-sessions/${encodeURIComponent(taskId)}/input`, { method: 'POST', body: { kind: 'text', text: value } });
      setText('');
      setNotice('已输入文字');
      window.setTimeout(() => void capture(), 300);
    } catch (failure) { fail(failure); }
    finally { setBusy(undefined); }
  }

  async function openAddress() {
    if (busy) return;
    const address = url.trim();
    if (!/^https:\/\/\S+$/i.test(address)) { setError('请输入以 https:// 开头的网址。'); return; }
    setBusy('open');
    setError('');
    setNotice('');
    try {
      await request(`/api/browser/manual-sessions/${encodeURIComponent(taskId)}/open`, { method: 'POST', body: { url: address } });
      setNavPending(true);
      window.setTimeout(() => setNavPending(false), 15000);
      setNotice('已派发导航，页面加载完成后画面会自动刷新。');
      if (live) window.setTimeout(() => void capture(), 6000);
    } catch (failure) { fail(failure); }
    finally { setBusy(undefined); }
  }

  async function end() {
    if (busy) return;
    setBusy('end');
    setError('');
    try {
      await request(`/api/browser/manual-sessions/${encodeURIComponent(taskId)}/end`, { method: 'POST' });
      setNotice('已请求结束会话，等待释放回执。');
      onChanged?.();
    } catch (failure) { fail(failure); }
    finally { setBusy(undefined); }
  }

  return <section className="detail-block manual-session-panel" aria-labelledby="manual-session-title">
    <h3 id="manual-session-title">接管与登录</h3>
    <p className="quiet">画面与输入通过云浏览器控制通道转发，直接在本页面操作：点画面聚焦输入框，再发送文字或按键。
      登录后正常结束会话，浏览器空间（Profile）会保存登录状态，下次用同一空间打开即可复用。</p>

    <div className="actions">
      <button type="button" className={live ? 'btn' : 'btn primary'} onClick={() => setLive(value => !value)}>
        {live ? '停止内嵌画面' : '开始内嵌接管'}</button>
      <button type="button" className="btn" disabled={busy !== undefined} onClick={() => void capture()}>
        {busy === 'frame' ? '正在抓取…' : '刷新画面'}</button>
      <button type="button" className="btn" disabled={busy !== undefined} onClick={() => void takeover()}>
        {busy === 'takeover' ? '正在生成…' : '百智云接管窗口'}</button>
      <button type="button" className="btn danger" disabled={busy !== undefined} onClick={() => void end()}>
        {busy === 'end' ? '正在结束…' : '结束会话'}</button>
    </div>

    <div className="field"><label htmlFor="manual-session-address">在会话中打开网址（登录页）</label>
      <div className="manual-session-address">
        <input id="manual-session-address" value={url} onChange={event => setUrl(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void openAddress(); } }}
          placeholder="https://example.com/login" maxLength={2048} spellCheck={false} inputMode="url" />
        <button type="button" className="btn primary" disabled={busy !== undefined || navPending || !url.trim()} onClick={() => void openAddress()}>
          {busy === 'open' ? '正在打开…' : navPending ? '导航中…' : '打开网址'}</button>
      </div>
      {!live && blank ? <small className="field-note">会话是空白页，先在这里填登录地址再点「打开网址」。</small> : null}
    </div>

    {live ? <div className="manual-session-surface"
      onKeyDown={event => {
        const key = event.key === ' ' ? 'Space' : event.key;
        if ((quickKeys as readonly string[]).includes(key) || key.startsWith('Arrow') || key === 'Space') {
          event.preventDefault();
          void sendInput({ kind: 'key', key: key === 'Esc' ? 'Escape' : key });
        }
      }} tabIndex={0} role="application" aria-label="手动会话远程画面">
      {frame ? <img src={`data:${frame.image.mimeType};base64,${frame.image.data}`} alt="手动会话实时画面"
        onClick={onSurfaceClick} onWheel={onSurfaceWheel} draggable={false} /> : <p className="quiet" role="status">正在读取画面…</p>}
      {frame && blank ? <div className="manual-session-blank" role="status">
        <strong>当前是空白页</strong>
        <span>先在上方「在会话中打开网址」填登录地址并点「打开网址」，画面会自动刷新。</span>
      </div> : null}
      <p className="quiet">{frame ? `${frame.tab?.title || '未命名页面'} · ${frame.tab?.url ?? ''}` : ''}
        {frameAt ? ` · 更新于 ${timeText(new Date(frameAt).toISOString())}` : ''}</p>
    </div> : null}

    {live ? <div className="manual-session-input">
      <label className="field"><span>发送文字（先点画面里的输入框）</span>
        <div className="manual-session-address">
          <input value={text} onChange={event => setText(event.target.value)} maxLength={4000}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void sendText(); } }}
            placeholder="输入账号、密码或验证码文本" />
          <button type="button" className="btn" disabled={busy !== undefined || !text.trim()} onClick={() => void sendText()}>发送文字</button>
        </div>
      </label>
      <div className="actions">{quickKeys.map(key => <button key={key} type="button" className="btn"
        disabled={busy !== undefined} onClick={() => void sendInput({ kind: 'key', key })}>{key}</button>)}</div>
    </div> : null}

    {grant ? <p className="quiet" role="status">接管链接有效期至 {timeText(grant.expiresAt) || '会话到期'}：
      <a className="btn" href={grant.url} target="_blank" rel="noreferrer">打开接管链接</a></p> : null}
    {notice ? <p className="quiet" role="status">{notice}</p> : null}
    {error ? <p className="alert failure" role="alert">{error}</p> : null}
  </section>;
}
