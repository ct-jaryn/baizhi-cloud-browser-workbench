import { useEffect, useRef, useState } from 'react';
import type { ExternalKbItem, ExternalKbSource, ExternalKbSourceInput, ExternalKbSync, MediaKind } from '../../../packages/domain/external-kb/index.js';
import { ApiError, request } from './api';
import { Dialog, Editor, ErrorBanner, useLibraryRead, viewError } from './library-controls';
import type { LibraryProps } from './library-controls';
import { Empty, PanelHeading, Tag, timeText } from './task-view';
import './external-kb.css';

const base = '/api/external-kb';
const sourcesPath = base + '/sources';
const sourcePath = (id: string) => sourcesPath + '/' + encodeURIComponent(id);
const itemPath = (id: string) => base + '/items/' + encodeURIComponent(id);
const pageSize = 24;
const kindLabel: Record<MediaKind, string> = { image: '图片', video: '视频' };
const mediaKinds: MediaKind[] = ['image', 'video'];

type SourceEdit = { kind: 'create' } | { kind: 'edit' | 'remove-source'; source: ExternalKbSource };
type Action = SourceEdit | { kind: 'remove-item'; item: ExternalKbItem };
type SyncCounts = Omit<Extract<ExternalKbSync, { status: 'succeeded' }>, 'at' | 'status'>;
type AuthMode = 'keep' | 'replace' | 'clear';

function syncCounts(result: SyncCounts) {
  return `新增 ${result.added}、更新 ${result.updated}、移除 ${result.removed}、跳过 ${result.skipped}、截断 ${result.truncated}`;
}

function sizeText(size: number | null) {
  if (size === null) return '大小未知';
  if (size < 1024) return size + ' B';
  return size >= 1048576 ? `${(size / 1048576).toFixed(1)} MiB` : `${Math.round(size / 1024)} KiB`;
}

function SourceEditor({ source, onClose, onSaved, onUnauthorized }: LibraryProps & {
  source?: ExternalKbSource; onClose: () => void; onSaved: (source: ExternalKbSource) => void;
}) {
  const [authMode, setAuthMode] = useState<AuthMode>('keep');
  const saved = useRef<ExternalKbSource | undefined>(undefined);
  async function save(form: FormData) {
    const name = String(form.get('name') ?? '').trim();
    const indexUrl = String(form.get('indexUrl') ?? '').trim();
    const mediaTypes = mediaKinds.filter(kind => form.getAll('mediaTypes').includes(kind));
    if (!name || !indexUrl || !mediaTypes.length) throw new ApiError('请填写名称和索引地址，至少选择一种媒体。', 400, 'invalid_args');
    const input: Partial<ExternalKbSourceInput> = { name, mediaTypes };
    if (!source || indexUrl !== source.indexUrl) input.indexUrl = indexUrl;
    if (authMode === 'replace') {
      const header = String(form.get('authHeader') ?? '').trim(), value = String(form.get('authValue') ?? '');
      if (!header || !value.trim()) throw new ApiError('请填写认证请求头和认证值。', 400, 'invalid_args');
      input.auth = { header, value };
    } else if (authMode === 'clear') input.auth = null;
    const result = await request<{ source: ExternalKbSource }>(source ? sourcePath(source.id) : sourcesPath, {
      method: source ? 'PATCH' : 'POST', body: input,
    });
    // The editor calls onDone before a React render. Return through the
    // ref so the newly created source can be selected immediately.
    saved.current = result.source;
  }
  return <Editor title={source ? '编辑来源' : '添加外部来源'} action="保存" onClose={onClose}
    onDone={() => { if (saved.current) onSaved(saved.current); }} onUnauthorized={onUnauthorized} submit={save}>
    <label className="field"><span>来源名称</span><input name="name" defaultValue={source?.name} required maxLength={80} data-initial-focus /></label>
    <label className="field"><span>索引地址</span><input name="indexUrl" type="url" defaultValue={source?.indexUrl} required maxLength={2048}
      placeholder="https://media.example.com/index.json" />
      {source ? <small className="quiet">已保存地址的查询参数隐藏。保留当前显示内容会沿用原地址。</small> : null}
    </label>
    <fieldset className="external-kb-kinds"><legend>媒体类别</legend>
      {mediaKinds.map(kind => <label key={kind}><input type="checkbox" name="mediaTypes" value={kind}
        defaultChecked={source?.mediaTypes.includes(kind) ?? true} />{kindLabel[kind]}</label>)}
    </fieldset>
    <label className="field"><span>来源认证</span><select value={authMode} onChange={event => setAuthMode(event.target.value as AuthMode)}>
      <option value="keep">{source?.authConfigured ? '沿用已保存的认证' : '无需认证'}</option>
      <option value="replace">{source?.authConfigured ? '更换认证' : '设置认证'}</option>
      {source?.authConfigured ? <option value="clear">清除认证</option> : null}
    </select></label>
    {authMode === 'replace' ? <>
      <label className="field"><span>认证请求头</span><input name="authHeader" placeholder="Authorization 或 X-API-Key"
        required maxLength={60} autoComplete="off" /></label>
      <label className="field"><span>认证值</span><input name="authValue" type="password" required maxLength={8192}
        autoComplete="new-password" /></label>
      <small className="quiet">认证仅支持 HTTPS 来源，已保存的认证值不会回显。</small>
    </> : null}
  </Editor>;
}

function downloadFilename(response: Response, fallback: string) {
  const encoded = response.headers.get('content-disposition')?.match(/(?:^|;\s*)filename\*=UTF-8''([^;]+)$/i)?.[1];
  try { if (encoded) return decodeURIComponent(encoded); } catch { /* Use the catalog filename. */ }
  return fallback;
}

function MediaDetail({ item, onClose, onRemove, onDownload, onUnauthorized }: LibraryProps & {
  item: ExternalKbItem; onClose: () => void; onRemove: () => void; onDownload: () => void;
}) {
  const inFlight = useRef<AbortController | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => () => inFlight.current?.abort(), []);
  async function download() {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setPending(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch(itemPath(item.id) + '/content', { credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new ApiError(result?.error?.message ?? `下载未完成（${response.status}）`, response.status, result?.error?.code ?? '');
      }
      const blob = await response.blob();
      if (!blob.size || !/^(image|video)\//.test(blob.type)) throw new ApiError('服务器未返回可下载的媒体。', 415, 'invalid_media');
      const object = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = object;
      anchor.download = downloadFilename(response, item.filename);
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(object), 1000);
      setNotice('已交给浏览器下载。');
      onDownload();
    } catch (failure) {
      if (!controller.signal.aborted) setError(viewError(failure, onUnauthorized));
    } finally {
      inFlight.current = undefined;
      if (!controller.signal.aborted) setPending(false);
    }
  }
  return <Dialog title={item.title} onClose={onClose} busy={false}>
    <div className="panel-body form">
      <dl className="external-kb-details">
        <dt>文件名</dt><dd>{item.filename}</dd>
        <dt>类别</dt><dd>{kindLabel[item.kind]}{item.mime ? ` · ${item.mime}` : ''}</dd>
        <dt>大小</dt><dd>{sizeText(item.size)}</dd>
        {item.tags.length ? <><dt>标签</dt><dd>{item.tags.join('、')}</dd></> : null}
      </dl>
      {item.description ? <p className="external-kb-description">{item.description}</p> : null}
      <ErrorBanner message={error} />
      {notice ? <p className="quiet" role="status">{notice}</p> : null}
      <div className="resource-actions">
        <button type="button" className="btn danger" disabled={pending} onClick={onRemove}>删除条目</button>
        <button type="button" className="btn primary" disabled={pending} onClick={() => void download()}>{pending ? '下载中…' : '下载原文件'}</button>
      </div>
    </div>
  </Dialog>;
}

export function ExternalKnowledge({ onUnauthorized }: LibraryProps) {
  const [sourceId, setSourceId] = useState('');
  const [sourceVersion, refreshSources] = useState(0);
  const [mediaVersion, refreshMedia] = useState(0);
  const [kind, setKind] = useState<MediaKind | ''>('');
  const [searchDraft, setSearchDraft] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [action, setAction] = useState<Action>();
  const [item, setItem] = useState<ExternalKbItem>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [syncing, setSyncing] = useState('');
  const syncFlight = useRef(false);

  const sourceResult = useLibraryRead<{ sources: ExternalKbSource[] }>(sourcesPath, sourceVersion, onUnauthorized);
  const sources = sourceResult?.data?.sources ?? [];
  const source = sources.find(row => row.id === sourceId);
  const params = new URLSearchParams({ limit: String(pageSize + 1), offset: String(page * pageSize) });
  if (source) params.set('sourceId', source.id);
  if (kind) params.set('kind', kind);
  if (query) params.set('q', query);
  const mediaResult = useLibraryRead<{ items: ExternalKbItem[] }>(sources.length ? base + '/items?' + params : null,
    mediaVersion, onUnauthorized);
  const media = mediaResult?.data?.items ?? [];
  const refreshItems = () => refreshMedia(value => value + 1);
  const refresh = () => { refreshSources(value => value + 1); refreshItems(); };
  const closeAction = () => setAction(undefined);
  const finish = (message: string) => { closeAction(); setError(''); setNotice(message); refresh(); };
  const selectSource = (id: string) => { setSourceId(id); setPage(0); };

  async function sync(target: ExternalKbSource) {
    if (syncFlight.current) return;
    syncFlight.current = true;
    setSyncing(target.id);
    setError('');
    setNotice('');
    try {
      const result = await request<SyncCounts>(sourcePath(target.id) + '/sync', { method: 'POST' });
      if (sourceId === target.id) setPage(0);
      setNotice(`「${target.name}」同步完成，${syncCounts(result)}。`);
    } catch (failure) { setError(viewError(failure, onUnauthorized)); }
    finally { syncFlight.current = false; setSyncing(''); refresh(); }
  }

  return <div className="library-workspace external-kb">
    <section className="panel">
      <PanelHeading title="外部来源"><div className="actions">
        <button className="btn button-icon" type="button" aria-label="刷新外部知识库" title="刷新外部知识库" onClick={refresh}>⟳</button>
        <button className="btn primary" type="button" disabled={!sourceResult?.data || Boolean(sourceResult.error)} onClick={() => setAction({ kind: 'create' })}>添加来源</button>
      </div></PanelHeading>
      {sourceResult?.error ? <div className="panel-body"><ErrorBanner message={sourceResult.error} /></div> : null}
      {sources.length ? <ul className="resource-list">
        <li><button type="button" className="library-row" aria-pressed={!source} onClick={() => selectSource('')}>
          <span><strong>全部来源</strong><small>{sources.length} 个来源</small></span>
        </button></li>
        {sources.map(row => <li key={row.id}>
          <button type="button" className="library-row" aria-pressed={source?.id === row.id} onClick={() => selectSource(row.id)}>
            <span><strong>{row.name}</strong><small>{row.lastSync ? `${row.lastSync.status === 'succeeded' ? '已同步' : '同步失败'} · ${timeText(row.lastSync.at)}` : '尚未同步'}</small></span>
            <small className="tag">{row.itemCount} 项</small>
          </button>
        </li>)}
      </ul> : <Empty title={sourceResult?.error ? '外部知识库暂不可用' : sourceResult ? '暂无外部来源' : '正在查询来源…'} />}
    </section>

    <section className="panel">
      <PanelHeading title={source?.name ?? '外部媒体'}>{source ? <div className="actions">
        <button className="btn primary" type="button" disabled={Boolean(syncing)} onClick={() => void sync(source)}>{syncing === source.id ? '正在同步…' : '同步索引'}</button>
        <button className="btn" type="button" disabled={syncing === source.id} onClick={() => setAction({ kind: 'edit', source })}>编辑来源</button>
        <button className="btn danger" type="button" disabled={syncing === source.id} onClick={() => setAction({ kind: 'remove-source', source })}>删除来源</button>
      </div> : null}</PanelHeading>
      {source ? <div className="external-kb-source-summary">
        <span className="mono">{source.indexUrl}</span>
        <span>{source.mediaTypes.map(type => kindLabel[type]).join('、')} · {source.authConfigured ? '已配置认证' : '无需认证'}</span>
        {source.lastSync?.status === 'succeeded' ? <span>上次同步 · {syncCounts(source.lastSync)}</span> : null}
        {source.lastSync?.status === 'failed' ? <span>上次同步失败。可重新同步并查看错误详情。</span> : null}
      </div> : null}
      {error || mediaResult?.error || notice ? <div className="panel-body resources-feedback">
        <ErrorBanner message={error || mediaResult?.error} />
        {notice ? <p className="quiet" role="status">{notice}</p> : null}
      </div> : null}
      {sources.length ? <form className="library-search external-kb-filters" onSubmit={event => {
        event.preventDefault(); setQuery(searchDraft.trim()); setPage(0);
      }}>
        <input type="search" aria-label="搜索媒体标题、说明和标签" placeholder="搜索标题、说明和标签" maxLength={160}
          value={searchDraft} onChange={event => setSearchDraft(event.target.value)} />
        <select aria-label="媒体类别筛选" value={kind} onChange={event => { setKind(event.target.value as MediaKind | ''); setPage(0); }}>
          <option value="">所有类别</option>{mediaKinds.map(value => <option key={value} value={value}>{kindLabel[value]}</option>)}
        </select>
        <button className="btn" type="submit">搜索</button>
        {query || kind ? <button className="btn" type="button" onClick={() => { setSearchDraft(''); setQuery(''); setKind(''); setPage(0); }}>清空筛选</button> : null}
      </form> : null}
      {media.length ? <ul className="resource-list external-kb-items">{media.slice(0, pageSize).map(row => <li key={row.id}>
        <button className="library-row" type="button" onClick={() => setItem(row)} aria-label={`查看媒体 ${row.title}`}>
          <span><strong>{row.title}</strong><small>{kindLabel[row.kind]} · {sizeText(row.size)}{source ? '' : ` · ${sources.find(value => value.id === row.sourceId)?.name ?? '来源'}`}</small></span>
          <Tag badge={{ tone: row.cached ? 'ok' : 'neutral', label: row.cached ? '已缓存' : '按需获取' }} />
        </button>
      </li>)}</ul> : <Empty title={sourceResult?.error && !sourceResult.data ? '外部媒体暂不可用' : !sourceResult?.data ? '正在查询来源…' :
        !sources.length ? '添加来源后同步媒体' : mediaResult?.error ? '外部媒体暂不可用' : !mediaResult ? '正在读取媒体…' :
        query || kind ? '没有符合筛选条件的媒体' : source?.lastSync === null ? '同步索引后显示媒体' : '暂无媒体条目'} />}
      {page > 0 || media.length > pageSize ? <nav className="external-kb-pages" aria-label="外部媒体分页">
        <button className="btn" type="button" disabled={page === 0} onClick={() => setPage(value => value - 1)}>上一页</button>
        <span className="quiet">第 {page + 1} 页</span>
        <button className="btn" type="button" disabled={media.length <= pageSize} onClick={() => setPage(value => value + 1)}>下一页</button>
      </nav> : null}
    </section>

    {action?.kind === 'create' || action?.kind === 'edit' ?
      <SourceEditor key={action.kind === 'create' ? 'create' : action.source.id} source={action.kind === 'edit' ? action.source : undefined}
        onClose={closeAction} onUnauthorized={onUnauthorized} onSaved={value => { selectSource(value.id); finish(action.kind === 'create' ? '已添加来源。' : '已保存来源。'); }} />
      : null}
    {action?.kind === 'remove-source' ? <Editor title="删除外部来源" action="确认删除" onClose={closeAction} onUnauthorized={onUnauthorized}
      onDone={() => { if (sourceId === action.source.id) selectSource(''); finish('已删除来源。'); }}
      submit={() => request(sourcePath(action.source.id), { method: 'DELETE' })}>
      <p className="quiet">删除「{action.source.name}」及其索引中的 {action.source.itemCount} 个条目？</p>
    </Editor> : null}
    {action?.kind === 'remove-item' ? <Editor title="删除媒体条目" action="确认删除" onClose={closeAction} onUnauthorized={onUnauthorized}
      onDone={() => { if (media.length <= 1 && page > 0) setPage(value => value - 1); finish('已删除媒体条目。'); }}
      submit={() => request(itemPath(action.item.id), { method: 'DELETE' })}>
      <p className="quiet">删除「{action.item.title}」的当前索引记录？如果来源仍包含此条目，后续同步会重新收录。</p>
    </Editor> : null}
    {item ? <MediaDetail item={item} onClose={() => setItem(undefined)} onUnauthorized={onUnauthorized} onDownload={refreshItems}
      onRemove={() => { setAction({ kind: 'remove-item', item }); setItem(undefined); }} /> : null}
  </div>;
}
