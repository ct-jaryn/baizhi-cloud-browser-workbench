import { useEffect, useId, useRef, useState } from 'react';
import type { KnowledgeWebPreview as Preview } from '../../../packages/contracts/index.js';
import { ApiError, request } from './api';
import { ErrorBanner, viewError } from './library-controls';

type PreviewResponse = { preview: Preview; created?: boolean };
export type PreviewRequests = Map<string, { url: string; requestId: string }>;

const pollMs = 2500;
const pollLimit = 36;
const pollWindowMs = 90_000;
const readTimeoutMs = 10_000;
const stateLabel: Record<Preview['status'], string> = {
  queued: '等待读取', running: '正在读取网页', ready: '预览已就绪', failed: '网页读取失败', cancelled: '预览已停止', unknown: '读取结果待核对',
  expired: '预览已过期',
};
const browserLabel: Record<NonNullable<Preview['browser']>['status'], string> = {
  starting: '浏览器正在启动', ready: '浏览器运行中', stopping: '浏览器正在释放', release_pending: '浏览器释放待确认', released: '浏览器已释放', failed: '浏览器启动失败',
};
const running = (preview?: Preview) => preview?.status === 'queued' || preview?.status === 'running';
const cleaning = (preview: Preview) => Boolean(preview.browser && ['starting', 'ready', 'stopping', 'release_pending'].includes(preview.browser.status));
const readToken = (projectPath: string) => 'jaryn:knowledge-web-preview:' + projectPath;

function rememberedPreview(projectPath: string) {
  try {
    const stored = window.sessionStorage.getItem(readToken(projectPath));
    if (stored && /^[A-Za-z0-9_-]{1,160}$/.test(stored)) return stored;
  } catch { /* The current editor works without browser storage. */ }
  return undefined;
}

function rememberPreview(projectPath: string, id?: string) {
  try {
    if (id) window.sessionStorage.setItem(readToken(projectPath), id);
    else window.sessionStorage.removeItem(readToken(projectPath));
  } catch { /* The current editor works without browser storage. */ }
}

function previewError(failure: unknown, onUnauthorized: () => void) {
  if (failure instanceof ApiError && failure.code === 'knowledge_web_unavailable') {
    return '当前部署尚未启用网页预览。请检查云浏览器与受信任的出口配置。';
  }
  return viewError(failure, onUnauthorized);
}

export function KnowledgeWebPreview({ projectPath, opening, requests, content, limit, onApply, onUnauthorized }: {
  projectPath: string; opening: boolean; requests: PreviewRequests; content: string; limit: number;
  onApply: (source: { title?: string; origin: string; text: string }) => void; onUnauthorized: () => void;
}) {
  const path = projectPath + '/web-previews';
  const urlId = useId();
  const [url, setUrl] = useState('');
  const [previewId, setPreviewId] = useState(() => rememberedPreview(projectPath));
  const [preview, setPreview] = useState<Preview>();
  const [creating, setCreating] = useState(false);
  const [checking, setChecking] = useState(false);
  const [applied, setApplied] = useState<string>();
  const [expiredPreview, setExpiredPreview] = useState<string>();
  const [budgetReached, setBudgetReached] = useState(false);
  const [generation, refresh] = useState(0);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const openSection = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (opening && openSection.current) openSection.current.open = true;
  }, [opening]);

  useEffect(() => {
    if (!previewId || creating) return;
    const target = path + '/' + encodeURIComponent(previewId);
    const controller = new AbortController();
    const pollingDeadline = Date.now() + pollWindowMs;
    let timer: number | undefined;
    let count = 0;
    let failures = 0;
    function next() {
      if (count >= pollLimit || Date.now() + pollMs >= pollingDeadline) { setBudgetReached(true); return; }
      timer = window.setTimeout(() => void poll(), pollMs);
    }
    async function poll() {
      const timeLeft = pollingDeadline - Date.now();
      if (timeLeft <= 0) { setBudgetReached(true); return; }
      count++;
      setChecking(true);
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(timeLeft, readTimeoutMs))]);
        const { preview: record } = await request<PreviewResponse>(target, { signal });
        if (controller.signal.aborted) return;
        failures = 0;
        setError('');
        setPreview(record);
        if (running(record) || cleaning(record)) next();
      } catch (failure) {
        if (controller.signal.aborted) return;
        const isMissing = failure instanceof ApiError && [403, 404, 410].includes(failure.status);
        if (isMissing) {
          rememberPreview(projectPath);
          setPreviewId(undefined);
          setPreview(undefined);
          setError('上次网页预览已不可用，可重新读取原网址。');
        } else {
          setError(previewError(failure, onUnauthorized));
          if (++failures < 3 && (!(failure instanceof ApiError) || failure.status >= 500 && failure.code !== 'knowledge_web_unavailable')) next();
        }
      } finally {
        if (!controller.signal.aborted) setChecking(false);
      }
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [path, projectPath, previewId, generation, creating, onUnauthorized]);

  useEffect(() => {
    if (!preview || preview.status !== 'ready') return;
    const deadline = Date.parse(preview.expiresAt);
    if (!Number.isFinite(deadline)) return;
    const timer = window.setTimeout(() => setExpiredPreview(preview.id), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [preview]);

  const restoring = Boolean(previewId && !preview && !error);

  async function create() {
    if (inFlight.current || checking || restoring || running(preview)) return;
    const address = url.trim();
    const input = URL.parse(address);
    if (!input || /[\x00-\x20\x7f\\]/.test(address) || input.protocol !== 'https:' || input.username || input.password || input.port || input.href.length > 2048) {
      setError('请输入公开网站的 HTTPS 网页地址。');
      return;
    }
    let pending = requests.get(projectPath);
    if (!pending || pending.url !== input.href) {
      pending = { url: input.href, requestId: crypto.randomUUID() };
      requests.set(projectPath, pending);
    }
    inFlight.current = true;
    setCreating(true);
    setError('');
    setBudgetReached(false);
    try {
      const { preview: record } = await request<PreviewResponse>(path, { body: pending, signal: AbortSignal.timeout(15_000) });
      if (requests.get(projectPath) === pending) requests.delete(projectPath);
      rememberPreview(projectPath, record.id);
      setPreviewId(record.id);
      setPreview(record);
      refresh(value => value + 1);
    } catch (failure) { setError(previewError(failure, onUnauthorized)); }
    finally { inFlight.current = false; setCreating(false); }
  }

  const expiresAt = preview ? Date.parse(preview.expiresAt) : NaN;
  const expired = Boolean(preview && (preview.status === 'expired' || expiredPreview === preview.id || expiresAt <= Date.now()));
  const ready = preview?.status === 'ready' && !expired;
  const availableText = ready ? preview?.text : undefined;
  const tooLarge = Boolean(availableText && content.length + (content ? 2 : 0) + availableText.length > limit);
  const appliedCurrent = Boolean(preview && applied === preview.id);
  return <details className="knowledge-web-preview" ref={openSection}>
    <summary>从网页读取预览</summary>
    <div className="knowledge-web-controls">
      <p className="quiet">云浏览器只读预览公开网页，选用内容后可在编辑器检查并保存。</p>
      <div className="field"><label htmlFor={urlId}>公开网页网址（HTTPS）</label><div className="knowledge-web-address">
        <input id={urlId} inputMode="url" autoComplete="off" spellCheck={false} data-initial-focus={opening ? true : undefined}
          placeholder="https://example.com/article" maxLength={2048} value={url} disabled={creating || running(preview)}
          onChange={event => setUrl(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void create(); } }} />
        <button type="button" className="btn" disabled={!url.trim() || creating || checking || restoring || running(preview)} onClick={() => void create()}>
          {creating ? '正在创建…' : '读取网页'}
        </button>
      </div></div>
      <ErrorBanner message={error} />
      {previewId || preview ? <div className="actions" aria-label="网页预览状态">
        <span className={`tag ${ready ? 'ok' : ''}`} role="status">{preview ? stateLabel[expired ? 'expired' : preview.status] : '正在读取原预览…'}</span>
        <button type="button" className="btn text" disabled={checking || creating} onClick={() => { setBudgetReached(false); refresh(value => value + 1); }}>刷新预览状态</button>
        {preview?.taskId ? <a href={`#/tasks/${encodeURIComponent(preview.taskId)}`} target="_blank" rel="noopener noreferrer">查看预览任务</a> : null}
      </div> : null}
      {budgetReached ? <p className="quiet" role="status">已暂停自动查询。可刷新预览状态，或打开原任务核对进度。</p> : null}
      {preview ? <div className="knowledge-web-result">
        <p className="quiet">来源 {preview.sourceOrigin} · {preview.browser ? browserLabel[preview.browser.status] : '尚无浏览器回执'}</p>
        {ready && Number.isFinite(expiresAt) ? <p className="quiet">预览有效至 <time dateTime={preview.expiresAt}>{new Date(expiresAt).toLocaleString('zh-CN')}</time></p> : null}
        {preview.errorCode ? <p className="quiet">处理结果 <code>{preview.errorCode}</code></p> : null}
        {ready ? <>
          {preview.title ? <h3>{preview.title}</h3> : null}
          {preview.truncated ? <p className="alert">网页内容较长，此预览只包含读取到的部分。</p> : null}
          {availableText ? <><pre tabIndex={0} aria-label="网页预览正文">{availableText}</pre>
            <div className="actions">
              <button className="btn" type="button" disabled={appliedCurrent || tooLarge || creating} onClick={() => {
                if (tooLarge || appliedCurrent) return;
                onApply({ text: availableText, title: preview.title, origin: preview.sourceOrigin });
                setApplied(preview.id);
              }}>{content ? '追加到新文档' : '填入新文档'}</button>
              {appliedCurrent ? <p className="quiet" role="status">已填入编辑器。请检查后保存文档。</p> : null}
            </div>
            {tooLarge && !appliedCurrent ? <p className="quiet">当前正文加入预览后会超过文档长度上限，请先调整正文。</p> : null}
          </> : <p className="quiet">这次预览暂无可用正文。</p>}
        </> : null}
      </div> : null}
    </div>
  </details>;
}
