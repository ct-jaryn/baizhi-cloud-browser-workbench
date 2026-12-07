import { useCallback, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, request } from './api';
import { Editor, ErrorBanner, useLibraryRead } from './library-controls';
import { Empty, PanelHeading, timeText } from './task-view';
import { KnowledgeAnalysis } from './knowledge-analysis';
import type { AnalysisReceipts } from './knowledge-analysis';
import { KnowledgeWebPreview } from './knowledge-web-preview';
import type { PreviewRequests } from './knowledge-web-preview';
import { MemoryTidy } from './memory-tidy';
import type { MemoryTidyAttempts, MemoryTidyTarget } from './memory-tidy';

type Folder = { id: string; name: string; description: string; itemCount: number; createdAt: string; updatedAt: string };
type Entry = { id: string; title: string; content: string; revision?: number; createdAt: string; updatedAt: string };
type EditorState = { type: 'folder'; folder?: Folder } | { type: 'entry'; folder: Folder; entry?: Entry; openTool?: 'web' | 'analysis' }
  | { type: 'remove-folder'; folder: Folder } | { type: 'remove-entry'; folder: Folder; entry: Entry } | { type: 'import' }
  | { type: 'tidy'; folder: Folder; target: MemoryTidyTarget };

const knowledge = { base: '/api/knowledge', folders: 'projects', entries: 'documents', folderLabel: '项目', itemLabel: '文档', limit: 100_000 } as const;
const memories = { base: '/api/memory', folders: 'groups', entries: 'items', folderLabel: '分组', itemLabel: '记忆', limit: 12_000 } as const;

function readRequired(form: FormData, field: string, label: string) {
  const value = String(form.get(field) ?? '').trim();
  if (!value) throw new ApiError(`请输入${label}。`, 400, 'invalid_input');
  return value;
}

async function readSnapshot(form: FormData) {
  const file = form.get('snapshot');
  if (!(file instanceof File) || !file.size) throw new ApiError('请选择知识项目的 JSON 文件。', 400, 'invalid_import');
  const snapshot: unknown = JSON.parse(await file.text());
  if (!snapshot || typeof snapshot !== 'object' || !('name' in snapshot) || !('documents' in snapshot) || !Array.isArray(snapshot.documents)) {
    throw new ApiError('所选文件缺少知识项目名称或文档。', 400, 'invalid_import');
  }
  return snapshot;
}

function EntryEditor({ entry, label, limit, projectPath, openTool, requests, analyses, onClose, onDone, onUnauthorized, save }: {
  entry?: Entry; label: string; limit: number; projectPath?: string; openTool?: 'web' | 'analysis'; requests: PreviewRequests;
  analyses: AnalysisReceipts;
  onClose: () => void; onDone: () => void; onUnauthorized: () => void; save: (form: FormData) => Promise<void>;
}) {
  const titleId = useId();
  const contentId = useId();
  const [title, setTitle] = useState(entry?.title ?? '');
  const [body, setBody] = useState({ text: entry?.content ?? '', revision: 0 });
  return <Editor onUnauthorized={onUnauthorized} title={`${entry ? '编辑' : '新建'}${label}`}
    action="保存" onClose={onClose} onDone={onDone} submit={save}>
    {projectPath && !entry ? <KnowledgeWebPreview projectPath={projectPath} opening={openTool === 'web'} content={body.text} limit={limit} requests={requests}
      onUnauthorized={onUnauthorized} onApply={source => {
        setTitle(previous => previous.trim() ? previous : (source.title?.trim() || source.origin).slice(0, 160).replace(/[\ud800-\udbff]$/, ''));
        setBody(previous => ({ text: previous.text ? `${previous.text}\n\n${source.text}` : source.text, revision: previous.revision + 1 }));
      }} /> : null}
    <div className="field"><label htmlFor={titleId}>标题</label><input id={titleId} name="title" value={title} onChange={event => setTitle(event.target.value)}
      maxLength={160} required data-initial-focus={openTool === undefined ? true : undefined} /></div>
    <div className="field"><label htmlFor={contentId}>内容</label><textarea id={contentId} name="content" value={body.text} onChange={event => {
      const text = event.target.value;
      setBody(previous => text === previous.text ? previous : { text, revision: previous.revision + 1 });
    }} maxLength={limit} required data-initial-focus={openTool === 'analysis' ? true : undefined} /></div>
    {projectPath ? <KnowledgeAnalysis projectPath={projectPath} scope={`${projectPath}/documents/${entry?.id ?? 'new'}`} receipts={analyses}
      documentRevision={entry?.revision} opening={openTool === 'analysis'} content={body.text} sourceRevision={body.revision}
      limit={limit} onUnauthorized={onUnauthorized} onApply={(text, expectedRevision) => {
        setBody(previous => previous.revision === expectedRevision ? { text, revision: previous.revision + 1 } : previous);
      }} /> : null}
  </Editor>;
}

export type KnowledgeMode = 'knowledge' | 'memory';

export function Knowledge({ mode, onUnauthorized }: {
  mode: KnowledgeMode; onUnauthorized: () => void;
}) {
  const [selected, select] = useState<string>();
  const [reading, read] = useState<string>();
  const [keyword, setKeyword] = useState('');
  const [query, search] = useState('');
  const [edit, setEdit] = useState<EditorState>();
  const [notice, setNotice] = useState('');
  const [generation, refresh] = useState(0);
  const previewRequests = useRef<PreviewRequests>(new Map());
  const analysisReceipts = useRef<AnalysisReceipts>(new Map());
  const tidyAttempts = useRef<MemoryTidyAttempts>(new Map());
  const spec = mode === 'memory' ? memories : knowledge;
  const foldersPath = `${spec.base}/${spec.folders}`;
  const folderPath = (id: string) => `${foldersPath}/${encodeURIComponent(id)}`;
  const entriesPath = (id: string) => `${folderPath(id)}/${spec.entries}`;
  const entryPath = (folderId: string, id: string) => `${entriesPath(folderId)}/${encodeURIComponent(id)}`;
  const folders = useLibraryRead<Partial<Record<typeof spec.folders, Folder[]>>>(foldersPath, generation, onUnauthorized);
  const options = folders?.data?.[spec.folders] ?? [];
  const folder = options.find(item => item.id === selected);
  const entries = useLibraryRead<Partial<Record<typeof spec.entries, Entry[]>>>(folder ? `${entriesPath(folder.id)}${query ? '?' + new URLSearchParams({ q: query }) : ''}` : null, generation, onUnauthorized);
  const list = entries?.data?.[spec.entries] ?? [];
  const readingEntry = useLibraryRead<Record<string, Entry>>(reading && folder ? entryPath(folder.id, reading) : null, generation, onUnauthorized);
  const entryName = mode === 'memory' ? 'item' : 'document';
  const current = readingEntry?.data?.[entryName];
  const update = () => refresh(value => value + 1);
  const close = () => setEdit(undefined);
  const done = (message: string) => { close(); setNotice(message); update(); };
  const memoryChanged = useCallback((status: 'applied' | 'undone') => {
    read(undefined);
    setNotice(status === 'applied' ? '已应用记忆整理。' : '已撤销记忆整理。');
    refresh(value => value + 1);
  }, []);
  const selectFolder = (id?: string) => { select(id); read(undefined); setKeyword(''); search(''); };
  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    read(undefined);
    search(keyword.trim());
  }
  return <div className="library-workspace">
    <section className="panel">
      <PanelHeading title={mode === 'memory' ? '记忆分组' : '知识项目'}><div className="actions">
        <button className="btn button-icon" type="button" aria-label={`刷新${spec.folderLabel}`} title={`刷新${spec.folderLabel}`} onClick={update}>⟳</button>
        {mode === 'knowledge' ? <button className="btn" type="button" onClick={() => setEdit({ type: 'import' })} disabled={Boolean(folders?.error && !folders.data)}>导入</button> : null}
        <button className="btn primary" type="button" onClick={() => setEdit({ type: 'folder' })} disabled={Boolean(folders?.error && !folders.data)}>新建{spec.folderLabel}</button>
      </div></PanelHeading>
      {folders?.error || notice ? <div className="panel-body resources-feedback"><ErrorBanner message={folders?.error} />
        {notice ? <p className="quiet" role="status">{notice}</p> : null}
      </div> : null}
      {options.length ? <ul className="resource-list">{options.map(item => <li key={item.id}>
        <button type="button" className="library-row" aria-pressed={selected === item.id} onClick={() => selectFolder(item.id)}>
          <span><strong>{item.name}</strong>{item.description ? <small>{item.description}</small> : null}</span><small className="tag">{item.itemCount} 条</small>
        </button>
      </li>)}</ul> : <Empty title={folders?.error ? `${spec.folderLabel}暂不可用` : folders ? `暂无${spec.folderLabel}` : '正在读取…'} />}
    </section>
    <section className="panel">
      <PanelHeading title={folder?.name || spec.itemLabel}>{folder ? <div className="actions">
        <button type="button" className="btn primary" onClick={() => setEdit({ type: 'entry', folder })}>新建{spec.itemLabel}</button>
        {mode === 'knowledge' ? <>
          <button type="button" className="btn" onClick={() => setEdit({ type: 'entry', folder, openTool: 'web' })}>网页预览</button>
          <button type="button" className="btn" onClick={() => setEdit({ type: 'entry', folder, openTool: 'analysis' })}>AI 整理</button>
        </> : <>
          <button type="button" className="btn" onClick={() => setEdit({ type: 'tidy', folder, target: { kind: 'group' } })}>整理记忆</button>
          <button type="button" className="btn" onClick={() => setEdit({ type: 'tidy', folder, target: { kind: 'history' } })}>整理记录</button>
        </>}
        <button type="button" className="btn" onClick={() => setEdit({ type: 'folder', folder })}>编辑{spec.folderLabel}</button>
        {mode === 'knowledge' ? <a className="btn" href={`${folderPath(folder.id)}/export`} download>导出</a> : null}
        <button type="button" className="btn danger" onClick={() => setEdit({ type: 'remove-folder', folder })}>删除{spec.folderLabel}</button>
      </div> : null}</PanelHeading>
      {folder ? <form className="library-search" onSubmit={submitSearch} role="search">
        <input type="search" value={keyword} onChange={event => setKeyword(event.target.value)} maxLength={160} aria-label={`搜索${spec.itemLabel}`} placeholder="搜索标题或内容" />
        <button type="submit" className="btn">搜索</button>
        {query ? <button className="btn" type="button" onClick={() => { setKeyword(''); search(''); read(undefined); }}>清除</button> : null}
      </form> : null}
      {entries?.error ? <div className="panel-body"><ErrorBanner message={entries.error} /></div> : null}
      {list.length ? <ul className="resource-list library-entries">{list.map(item => <li key={item.id}>
        <button type="button" className="library-row" aria-pressed={reading === item.id} onClick={() => read(item.id)}>
          <span><strong>{item.title}</strong><small>更新于 {timeText(item.updatedAt)}</small></span><span aria-hidden="true">›</span>
        </button>
      </li>)}</ul> : <Empty title={!folder ? `选择一个${spec.folderLabel}` : entries?.error ? `${spec.itemLabel}暂不可用` : !entries ? '正在读取…' : query ? '未找到匹配结果' : `暂无${spec.itemLabel}`} />}
      {folder && reading ? <section className="library-entry-detail" aria-label={`${spec.itemLabel}详情`}>
        {readingEntry?.error ? <div className="panel-body"><ErrorBanner message={readingEntry.error} /></div> : null}
        {current ? <>
          <PanelHeading title={current.title}><div className="actions">
            <button type="button" className="btn" onClick={() => setEdit({ type: 'entry', folder, entry: current })}>编辑{spec.itemLabel}</button>
            {mode === 'knowledge' ? <button type="button" className="btn" onClick={() => setEdit({ type: 'entry', folder, entry: current, openTool: 'analysis' })}>整理此文档</button> :
              <button type="button" className="btn" onClick={() => setEdit({ type: 'tidy', folder, target: { kind: 'item', id: current.id, title: current.title } })}>优化此条记忆</button>}
            <button type="button" className="btn danger" onClick={() => setEdit({ type: 'remove-entry', folder, entry: current })}>删除{spec.itemLabel}</button>
          </div></PanelHeading>
          <div className="panel-body library-entry-content">{current.content}</div>
        </> : readingEntry?.error ? null : <Empty title="正在读取内容…" />}
      </section> : null}
    </section>
    {edit?.type === 'folder' ? <Editor onUnauthorized={onUnauthorized} title={`${edit.folder ? '编辑' : '新建'}${spec.folderLabel}`}
      action="保存" onClose={close} onDone={() => done(`已保存${spec.folderLabel}。`)} submit={async form => {
        const body = { name: readRequired(form, 'name', `${spec.folderLabel}名称`), description: String(form.get('description') ?? '').trim() };
        if (edit.folder) await request(folderPath(edit.folder.id), { method: 'PATCH', body });
        else {
          const result = await request<Record<string, Folder>>(foldersPath, { body });
          selectFolder(result[mode === 'memory' ? 'group' : 'project'].id);
        }
      }}>
      <label className="field"><span>{spec.folderLabel}名称</span><input name="name" defaultValue={edit.folder?.name} maxLength={80} required data-initial-focus /></label>
      <label className="field"><span>用途说明</span><textarea name="description" defaultValue={edit.folder?.description} maxLength={500} /></label>
    </Editor> : null}
    {edit?.type === 'entry' ? <EntryEditor key={`${edit.folder.id}:${edit.entry?.id ?? 'new'}`} entry={edit.entry} label={spec.itemLabel} limit={spec.limit}
      projectPath={mode === 'knowledge' ? folderPath(edit.folder.id) : undefined} openTool={edit.openTool}
      requests={previewRequests.current} analyses={analysisReceipts.current}
      onUnauthorized={onUnauthorized} onClose={close} onDone={() => done(`已保存${spec.itemLabel}。`)} save={async form => {
        const body = { title: readRequired(form, 'title', '标题'), content: readRequired(form, 'content', '内容') };
        const expectedRevision = edit.entry?.revision;
        const result = edit.entry ? await request<Record<string, Entry>>(entryPath(edit.folder.id, edit.entry.id), {
          method: 'PATCH', body: expectedRevision === undefined ? body : { ...body, expectedRevision },
        })
          : await request<Record<string, Entry>>(entriesPath(edit.folder.id), { body });
        if (!edit.entry) { setKeyword(''); search(''); }
        read(result[entryName].id);
      }} /> : null}
    {edit?.type === 'tidy' ? <MemoryTidy groupPath={folderPath(edit.folder.id)} groupName={edit.folder.name} itemCount={folder?.id === edit.folder.id ? folder.itemCount : edit.folder.itemCount}
      target={edit.target} attempts={tidyAttempts.current} onClose={close} onChanged={memoryChanged} onUnauthorized={onUnauthorized} /> : null}
    {edit?.type === 'remove-folder' ? <Editor onUnauthorized={onUnauthorized} title={`删除${spec.folderLabel}`} action="确认删除"
      onClose={close} onDone={() => { selectFolder(undefined); done(`已删除${spec.folderLabel}。`); }}
      submit={() => request(folderPath(edit.folder.id), { method: 'DELETE' })}>
      <p className="quiet">删除「{edit.folder.name}」及其中的 {edit.folder.itemCount} 条{spec.itemLabel}？</p>
    </Editor> : null}
    {edit?.type === 'remove-entry' ? <Editor onUnauthorized={onUnauthorized} title={`删除${spec.itemLabel}`} action="确认删除"
      onClose={close} onDone={() => { read(undefined); done(`已删除${spec.itemLabel}。`); }}
      submit={() => {
        const path = entryPath(edit.folder.id, edit.entry.id);
        const revision = edit.entry.revision;
        return request(revision === undefined ? path : `${path}?expectedRevision=${revision}`, { method: 'DELETE' });
      }}>
      <p className="quiet">删除「{edit.entry.title}」？</p>
    </Editor> : null}
    {edit?.type === 'import' ? <Editor onUnauthorized={onUnauthorized} title="导入知识项目" action="导入" onClose={close}
      onDone={() => done('已导入知识项目。')} submit={async form => {
        let body;
        try { body = await readSnapshot(form); }
        catch (error) {
          if (error instanceof SyntaxError) throw new ApiError('无法读取此 JSON 文件。', 400, 'invalid_import');
          throw error;
        }
        const { project } = await request<{ project: Folder }>(`${foldersPath}/import`, { body });
        selectFolder(project.id);
      }}>
      <label className="field"><span>项目文件</span><input name="snapshot" type="file" accept=".json,application/json" required data-initial-focus /></label>
      <p className="quiet">选择从资料库导出的 JSON 项目文件。</p>
    </Editor> : null}
  </div>;
}
