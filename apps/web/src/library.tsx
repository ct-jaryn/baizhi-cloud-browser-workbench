import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { AssetItem, AssetLibrary } from '../../../packages/domain/assets/index.js';
import { useFeature } from './features';
import { ApiError, request } from './api';
import { assetItemPath as assetsPath, assetLibrariesPath as librariesPath, assetLibraryPath as libraryPath, newAssetUploadKey, uploadWorkspaceImage } from './asset-requests';
import { Empty, PanelHeading, timeText } from './task-view';
import { Dialog, Editor, ErrorBanner, useLibraryRead, viewError } from './library-controls';
import type { LibraryProps } from './library-controls';
import { AssetBackupDownload, AssetBackupRestore } from './asset-backup';
import { Knowledge } from './knowledge';
import { ExternalKnowledge } from './external-kb';
import type { KnowledgeMode } from './knowledge';
import './library.css';

const uploadLimit = 8 * 1024 * 1024;
const uploadTypes = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/x-ms-bmp', '', 'application/octet-stream']);
const sizeText = (size: number) => size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(1)} MiB` : `${Math.max(1, Math.ceil(size / 1024))} KiB`;

function Upload({ library, onClose, onDone, onRefresh, onUnauthorized }: LibraryProps & { library: AssetLibrary;
  onClose: () => void; onDone: (count: number) => void; onRefresh: () => void;
}) {
  const [selection, setSelection] = useState<{ file: File; id: string; state: 'pending' | 'done' | 'failed'; error?: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const count = selection.filter(item => item.state === 'done').length;
  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || !selection.length) return;
    inFlight.current = true;
    setBusy(true);
    let complete = 0;
    let errors = 0;
    try {
      for (const item of selection) {
        if (item.state === 'done') { complete++; continue; }
        try {
          if (item.file.size < 1 || item.file.size > uploadLimit || !uploadTypes.has(item.file.type)) {
            throw new ApiError('仅支持 8 MiB 以内的 JPEG、PNG、GIF、WebP 或 BMP 图片。', 400, 'invalid_asset');
          }
          await uploadWorkspaceImage(library.id, item.file, item.id);
          complete++;
          setSelection(previous => previous.map(row => row.id === item.id ? { ...row, state: 'done', error: undefined } : row));
        } catch (failure) {
          const message = viewError(failure, onUnauthorized);
          if (failure instanceof ApiError && failure.status === 401) return;
          errors++;
          setSelection(previous => previous.map(row => row.id === item.id ? { ...row, state: 'failed', error: message } : row));
        }
      }
      if (errors === 0) onDone(complete);
      else onRefresh();
    } finally { inFlight.current = false; setBusy(false); }
  }
  return <Dialog title="上传图片素材" onClose={onClose} busy={busy}>
    <form className="panel-body form" onSubmit={event => void upload(event)}>
      <label className="field"><span>选择图片</span><input type="file" accept="image/jpeg,image/png,image/gif,image/webp,image/bmp,.bmp"
        multiple disabled={busy} onChange={event => {
          const files = Array.from(event.target.files ?? []);
          setSelection(files.map(file => ({ file, id: newAssetUploadKey(), state: 'pending' })));
        }} data-initial-focus /></label>
      <p className="quiet">上传至「{library.name}」。单张图片上限 8 MiB。</p>
      {selection.length ? <ul className="library-upload-list">{selection.map(item => <li key={item.id}>
        <span>{item.file.name}</span><small>{item.state === 'done' ? '已上传' : item.error || '待上传'}</small>
      </li>)}</ul> : null}
      <div className="resource-actions">
        <button className="btn" type="button" onClick={onClose} disabled={busy}>关闭</button>
        <button type="submit" className="btn primary" disabled={busy || !selection.length || count === selection.length}>
          {busy ? `上传中（${count}/${selection.length}）` : selection.some(item => item.state === 'failed') ? '重试未完成项' : '开始上传'}
        </button>
      </div>
    </form>
  </Dialog>;
}

type Action = { kind: 'create' } | { kind: 'upload' | 'restore' | 'delete-library'; library: AssetLibrary } | { kind: 'delete-item'; item: AssetItem };

function Images({ onUnauthorized }: LibraryProps) {
  // 素材恢复属于跨工作区迁移能力，内部形态只导出不恢复。
  const migration = useFeature('migration');
  const [selected, select] = useState<string>();
  const [generation, refresh] = useState(0);
  const [dialog, setDialog] = useState<Action>();
  const [preview, setPreview] = useState<AssetItem>();
  const [notice, setNotice] = useState('');
  const [copied, setCopied] = useState('');
  const libraries = useLibraryRead<{ libraries: AssetLibrary[] }>(librariesPath, generation, onUnauthorized);
  const library = libraries?.data?.libraries.find(item => item.id === selected);
  const files = useLibraryRead<{ items: AssetItem[] }>(library ? libraryPath(library.id) + '/items' : null, generation, onUnauthorized);
  const update = () => refresh(value => value + 1);
  const close = () => setDialog(undefined);
  const done = (message: string) => { setNotice(message); close(); update(); };
  function viewItem(item: AssetItem) { setCopied(''); setPreview(item); }
  async function copy(item: AssetItem) {
    try { await navigator.clipboard.writeText(item.id); setCopied('已复制素材编号。'); }
    catch { setCopied('无法访问剪贴板，可手动复制素材编号。'); }
  }
  return <div className="library-workspace">
    <section className="panel">
      <PanelHeading title="图片素材库"><div className="actions">
        <button className="btn button-icon" type="button" aria-label="刷新素材库" title="刷新素材库" onClick={update}>⟳</button>
        <button className="btn primary" type="button" onClick={() => setDialog({ kind: 'create' })} disabled={Boolean(libraries?.error && !libraries.data)}>新建库</button>
      </div></PanelHeading>
      {libraries?.error || notice ? <div className="panel-body resources-feedback"><ErrorBanner message={libraries?.error} />
        {notice ? <p className="quiet" role="status">{notice}</p> : null}
      </div> : null}
      {libraries?.data?.libraries.length ? <ul className="resource-list">
        {libraries.data.libraries.map(item => <li key={item.id}>
          <button type="button" className="library-row" aria-pressed={selected === item.id} onClick={() => select(item.id)}>
            <span><strong>{item.name}</strong>{item.description ? <small>{item.description}</small> : null}</span>
            <small className="tag">{item.itemCount} 张</small>
          </button>
        </li>)}
      </ul> : <Empty title={libraries?.error ? '素材库暂不可用' : libraries ? '暂无素材库' : '正在查询素材库…'} />}
    </section>
    <section className="panel">
      <PanelHeading title={library?.name || '素材'}>{library ? <div className="actions">
        <button className="btn primary" type="button" onClick={() => setDialog({ kind: 'upload', library })}>上传图片</button>
        {migration ? <button className="btn" type="button" onClick={() => setDialog({ kind: 'restore', library })}>恢复素材</button> : null}
        <button className="btn danger" type="button" onClick={() => setDialog({ kind: 'delete-library', library })}>删除库</button>
      </div> : null}</PanelHeading>
      {files?.error ? <div className="panel-body"><ErrorBanner message={files.error} /></div> : null}
      {library && files?.data?.items.length ? <ul className="asset-grid">{files.data.items.map(item => <li key={item.id} className="asset-card">
        <button className="asset-preview" type="button" onClick={() => viewItem(item)}
          aria-label={`查看素材 ${item.filename}`}>
          <img src={assetsPath(item.id) + '/content'} alt="" loading="lazy" decoding="async" />
        </button>
        <div className="asset-meta"><strong title={item.filename}>{item.filename}</strong><small>{sizeText(item.size)}</small></div>
      </li>)}</ul> : <Empty title={!library ? '选择一个素材库' : files?.error ? '素材暂不可用' : files ? '当前素材库为空' : '正在读取图片…'} />}
    </section>
    {dialog?.kind === 'create' ? <Editor onUnauthorized={onUnauthorized} title="新建图片素材库" action="保存"
      onClose={close} onDone={() => done('已创建素材库。')} submit={async form => {
        const name = String(form.get('name') ?? '').trim();
        if (!name) throw new ApiError('请输入素材库名称。', 400, 'invalid_name');
        const { library } = await request<{ library: AssetLibrary }>(librariesPath, { body: {
          name, description: String(form.get('description') ?? '').trim(),
        } });
        select(library.id);
      }}>
      <label className="field"><span>素材库名称</span><input name="name" maxLength={60} required data-initial-focus /></label>
      <label className="field"><span>用途说明</span><textarea name="description" maxLength={200} /></label>
    </Editor> : null}
    {dialog?.kind === 'upload' ? <Upload library={dialog.library} onUnauthorized={onUnauthorized} onClose={close}
      onDone={count => done(`已上传 ${count} 张图片。`)} onRefresh={update} /> : null}
    {dialog?.kind === 'restore' ? <AssetBackupRestore key={dialog.library.id} library={dialog.library} onUnauthorized={onUnauthorized} onClose={close}
      onRestored={result => {
        select(result.libraryId);
        setNotice('素材恢复已确认。');
        update();
      }} onOpen={item => { close(); viewItem(item); }} /> : null}
    {dialog?.kind === 'delete-library' ? <Editor onUnauthorized={onUnauthorized} title="删除素材库" action="确认删除" onClose={close}
      onDone={() => { select(undefined); done('已删除素材库。'); }} submit={() => request(libraryPath(dialog.library.id), { method: 'DELETE' })}>
      <p className="quiet">删除「{dialog.library.name}」及库内的 {dialog.library.itemCount} 张素材？引用这些素材的任务可能需要重新选择图片。</p>
    </Editor> : null}
    {preview ? <Dialog title={preview.filename} onClose={() => setPreview(undefined)} busy={false}>
      <div className="panel-body form">
        <img className="asset-large" src={assetsPath(preview.id) + '/content'} alt={preview.filename} />
        <p className="quiet">{sizeText(preview.size)} · 上传于 {timeText(preview.createdAt)}</p>
        <label className="field"><span>素材编号</span><input readOnly value={preview.id} className="mono" /></label>
        {copied ? <p role="status" className="quiet">{copied}</p> : null}
        <div className="resource-actions">
          <button className="btn danger" type="button" onClick={() => { setDialog({ kind: 'delete-item', item: preview }); setPreview(undefined); }}>删除素材</button>
          <button className="btn" type="button" onClick={() => void copy(preview)}>复制素材编号</button>
          <a className="btn" href={assetsPath(preview.id) + '/content'} download={preview.filename}>下载</a>
          <AssetBackupDownload key={preview.id} assetId={preview.id} onUnauthorized={onUnauthorized} />
        </div>
      </div>
    </Dialog> : null}
    {dialog?.kind === 'delete-item' ? <Editor key="delete-item" onUnauthorized={onUnauthorized} title="删除素材" action="确认删除"
      onClose={close} onDone={() => done('已删除指定素材。')} submit={() => request(assetsPath(dialog.item.id), { method: 'DELETE' })}>
      <p className="quiet">删除「{dialog.item.filename}」？</p>
    </Editor> : null}
  </div>;
}

export function Library({ onUnauthorized }: LibraryProps) {
  const [view, setView] = useState<'assets' | 'external-kb' | KnowledgeMode>('assets');
  return <div className="detail">
    <nav className="cloud-navigation" aria-label="资料库功能">
      <button type="button" aria-pressed={view === 'assets'} onClick={() => setView('assets')}>图片素材</button>
      <button type="button" aria-pressed={view === 'knowledge'} onClick={() => setView('knowledge')}>知识项目</button>
      <button type="button" aria-pressed={view === 'memory'} onClick={() => setView('memory')}>长期记忆</button>
      <button type="button" aria-pressed={view === 'external-kb'} onClick={() => setView('external-kb')}>外部知识库</button>
    </nav>
    {view === 'assets' ? <Images onUnauthorized={onUnauthorized} /> : view === 'external-kb' ? <ExternalKnowledge onUnauthorized={onUnauthorized} />
      : <Knowledge key={view} mode={view} onUnauthorized={onUnauthorized} />}
  </div>;
}
