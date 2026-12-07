import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { CollectionRecord, CollectionRun, CollectionTask, Dataset, Field, FieldType, Schema, WritePolicy } from '../../../packages/domain/collection/index.js';
import { ApiError, errorText, request } from './api';
import { Empty, PanelHeading, Tag, timeText } from './task-view';
import './collection.css';

const root = '/api/collection';
const endpoint = (resource: string, id?: string) => `${root}/${resource}${id ? '/' + encodeURIComponent(id) : ''}`;
const fieldPattern = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const types = ['string', 'number', 'boolean', 'datetime', 'array<string>'] as const;
const typeLabel: Record<FieldType, string> = { string: '文本', number: '数字', boolean: '布尔', datetime: '日期时间', 'array<string>': '文本列表' };
const entries = (text: string) => [...new Set(text.split(/\r?\n/).map(item => item.trim()).filter(Boolean))];
const generatedKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
const policies: Record<WritePolicy, string> = { upsert: '写入或更新', insert_only: '仅写入新记录', append: '追加每条记录' };

function failureText(error: unknown, unauthorized: () => void) {
  if (error instanceof ApiError && error.status === 401) { unauthorized(); return ''; }
  return errorText(error);
}

function useCollectionRead<T>(path: string | null, unauthorized: () => void, interval = 0) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string }>();
  const pending = useRef<AbortController | null>(null);
  const load = useCallback(() => {
    if (!path) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    void request<T>(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setResult({ path, data });
    }).catch(error => {
      if (controller.signal.aborted) return;
      const message = failureText(error, unauthorized);
      setResult(previous => ({ path, data: previous?.path === path ? previous.data : undefined, error: message }));
    });
  }, [path, unauthorized]);
  useEffect(() => {
    load();
    const timer = interval ? window.setInterval(load, interval) : null;
    return () => { if (timer !== null) clearInterval(timer); pending.current?.abort(); };
  }, [load, interval]);
  return { data: result?.path === path ? result?.data : undefined, error: result?.path === path ? result?.error : undefined, loading: Boolean(path && result?.path !== path), load };
}

function ErrorNote({ error }: { error?: string }) {
  return error ? <p className="alert failure" role="alert">{error}</p> : null;
}

function Editor({ title, unauthorized, onClose, onDone, save, children, action = '保存' }: {
  title: string; unauthorized: () => void; onClose: () => void; onDone: () => void;
  save: (data: FormData) => Promise<unknown>; children: ReactNode; action?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ref = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const trigger = document.activeElement;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => { dialog.close(); if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true }); };
  }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const data = new FormData(event.currentTarget);
    pending.current = true;
    setBusy(true);
    setError('');
    try { await save(data); onDone(); }
    catch (failure) { setError(failureText(failure, unauthorized)); }
    finally { pending.current = false; setBusy(false); }
  }
  return <dialog className="resource-dialog collection-dialog" ref={ref} aria-labelledby="collection-dialog-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <header className="panel-heading"><h2 id="collection-dialog-title">{title}</h2>
      <button className="btn button-icon" type="button" onClick={onClose} disabled={busy} aria-label="关闭对话框">×</button></header>
    <form className="panel-body form" onSubmit={event => void submit(event)}>
      <fieldset className="resource-fields" disabled={busy}>{children}</fieldset>
      <ErrorNote error={error} />
      <div className="resource-actions"><button className="btn" type="button" onClick={onClose} disabled={busy}>取消</button>
        <button className="btn primary" type="submit" disabled={busy}>{busy ? '处理中…' : action}</button></div>
    </form>
  </dialog>;
}

type EditorHandlers = { unauthorized: () => void; onClose: () => void; onDone: () => void };
type Page = { hasMore: boolean; nextOffset: number; total?: number };
const pageSize = 25;
function reject(message: string): never { throw new ApiError(message, 400, 'invalid_input'); }
const val = (data: FormData, name: string) => String(data.get(name) ?? '').trim();

function DatasetEditor({ dataset, ...handlers }: EditorHandlers & { dataset?: Dataset }) {
  return <Editor {...handlers} title={dataset ? '编辑数据集' : '新建数据集'} save={async data => {
    const name = val(data, 'name'), description = val(data, 'description');
    if (!name) reject('请输入数据集名称。');
    if (dataset) return request(endpoint('datasets', dataset.datasetId), { method: 'PATCH', body: { name, description, expectedRevision: dataset.revision } });
    const dedupeFields = val(data, 'dedupe').split(/[,，、\s]+/).filter(Boolean);
    if (dedupeFields.length < 1 || dedupeFields.length > 3 || new Set(dedupeFields).size !== dedupeFields.length || !dedupeFields.every(name => fieldPattern.test(name))) {
      reject('请填写 1 至 3 个不同的去重字段。字段键以英文字母开头，可包含数字和下划线。');
    }
    return request(endpoint('datasets'), { body: { name, description, dedupeFields } });
  }}>
    <label className="field"><span>数据集名称</span><input name="name" defaultValue={dataset?.name} maxLength={180} required data-initial-focus /></label>
    <label className="field"><span>用途说明</span><textarea name="description" defaultValue={dataset?.description} maxLength={2000} /></label>
    {dataset ? <p className="quiet">去重字段 {dataset.dedupeFields.join('、')}</p> :
      <label className="field"><span id="collection-dedupe-label">去重字段</span><input name="dedupe" aria-labelledby="collection-dedupe-label" placeholder="例如 item_id, channel" required />
        <small>可组合 1 至 3 个字段。建立字段版本时须包含这些键。</small></label>}
  </Editor>;
}

function SchemaEditor({ dataset, current, ...handlers }: EditorHandlers & { dataset: Dataset; current?: Schema }) {
  const [rows, setRows] = useState(() => (current?.fields ?? dataset.dedupeFields.map(name => ({ name, type: 'string' as const })))
    .map((field, key) => ({ key, field: field as Field })));
  const next = useRef(rows.length);
  function update(key: number, patch: Partial<Field>) {
    setRows(items => items.map(item => item.key === key ? { ...item, field: { ...item.field, ...patch } } : item));
  }
  return <Editor {...handlers} title="新建字段版本" save={async () => {
    const fields = rows.map(({ field }) => ({ ...field, name: field.name.trim(), ...(field.label !== undefined ? { label: field.label.trim() || field.name.trim() } : {}) }));
    const names = new Set(fields.map(field => field.name));
    if (!fields.length || names.size !== fields.length || !fields.every(field => fieldPattern.test(field.name))) reject('字段键须有效且互不重复。');
    if (dataset.dedupeFields.some(name => !names.has(name))) reject('字段版本须包含数据集的全部去重字段。');
    return request(endpoint('datasets', dataset.datasetId) + '/schemas', { body: { fields, expectedVersion: dataset.currentSchemaVersion } });
  }}>
    {rows.map(({ key, field }) => <div className="collection-schema-row" key={key}>
      <div className="resource-form-row">
        <label className="field"><span>字段键</span><input value={field.name} maxLength={64} pattern="[A-Za-z][A-Za-z0-9_]{0,63}" required onChange={event => update(key, { name: event.target.value })} /></label>
        <label className="field"><span>字段名称</span><input value={field.label ?? ''} maxLength={120} onChange={event => update(key, { label: event.target.value })} /></label>
      </div>
      <div className="collection-schema-controls">
        <label className="field"><span id={`collection-type-${key}`}>数据类型</span><select aria-labelledby={`collection-type-${key}`} value={field.type}
          onChange={event => update(key, { type: event.target.value as FieldType, maxLength: undefined, maxItems: undefined, minimum: undefined, maximum: undefined })}>
          {types.map(type => <option key={type} value={type}>{typeLabel[type]}</option>)}
        </select></label>
        <label className="collection-checkbox"><input type="checkbox" checked={field.required === true} onChange={event => update(key, { required: event.target.checked })} /> 必填</label>
        <button className="btn danger" type="button" onClick={() => setRows(items => items.filter(item => item.key !== key))}
          disabled={rows.length < 2} aria-label={`移除字段 ${field.name || key + 1}`}>移除</button>
      </div>
    </div>)}
    <button type="button" className="btn" onClick={() => {
      const key = next.current++;
      setRows(items => [...items, { key, field: { name: '', type: 'string' } }]);
    }} disabled={rows.length >= 50}>添加字段</button>
  </Editor>;
}

function TaskEditor({ task, datasetList, ...handlers }: EditorHandlers & { task?: CollectionTask; datasetList: Dataset[] }) {
  return <Editor {...handlers} title={task ? '编辑采集任务' : '新建采集任务'} save={async data => {
    const name = val(data, 'name'), entryUrls = entries(val(data, 'urls')), allowedHosts = entries(val(data, 'hosts'));
    if (!name || !entryUrls.length || entryUrls.length > 100) reject('请填写任务名称及 1 到 100 条入口网址。');
    for (const item of entryUrls) {
      const url = URL.parse(item);
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) reject('入口须为公开网页的 HTTP 或 HTTPS 地址。');
    }
    const body = { name, entryUrls, ...(allowedHosts.length ? { allowedHosts } : task ? { allowedHosts: [...new Set(entryUrls.map(url => new URL(url).host))] } : {}),
      instructions: val(data, 'instructions'), writePolicy: val(data, 'policy'), enabled: data.get('enabled') === 'on', maxRecordsPerRun: Number(data.get('maxRecords')) };
    if (task) return request(endpoint('tasks', task.taskId), { method: 'PATCH', body: { ...body, expectedRevision: task.revision } });
    const datasetId = val(data, 'dataset');
    if (!datasetId) reject('请先为数据集配置字段版本。');
    return request(endpoint('tasks'), { body: { ...body, datasetId } });
  }}>
    <label className="field"><span>任务名称</span><input name="name" defaultValue={task?.name} maxLength={180} required data-initial-focus /></label>
    {task ? <p className="quiet">数据集 {datasetList.find(item => item.datasetId === task.datasetId)?.name ?? task.datasetId} · 字段 v{task.schemaVersion}</p> :
      <label className="field"><span id="collection-dataset-label">数据集</span><select name="dataset" aria-labelledby="collection-dataset-label" defaultValue="" required>
        <option value="" disabled>选择已有字段版本的数据集</option>{datasetList.filter(item => item.currentSchemaVersion > 0)
          .map(item => <option key={item.datasetId} value={item.datasetId}>{item.name} · v{item.currentSchemaVersion}</option>)}
      </select></label>}
    <label className="field"><span>入口网址</span><textarea name="urls" defaultValue={task?.entryUrls.join('\n')} placeholder="每行一个公开网址" required /></label>
    <label className="field"><span>允许的主机</span><textarea name="hosts" defaultValue={task?.allowedHosts.join('\n')} placeholder="每行一个主机，留空使用入口网址中的主机" /></label>
    <label className="field"><span>采集指令</span><textarea name="instructions" defaultValue={task?.instructions} maxLength={12_000} /></label>
    <div className="resource-form-row">
      <label className="field"><span id="collection-policy-label">写入策略</span><select name="policy" aria-labelledby="collection-policy-label" defaultValue={task?.writePolicy ?? 'upsert'}>
        {Object.entries(policies).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      <label className="field"><span>每批最多记录</span><input type="number" name="maxRecords" min={1} max={10_000} step={1} defaultValue={task?.maxRecordsPerRun ?? 1000} required /></label>
    </div>
    <label className="collection-checkbox"><input name="enabled" type="checkbox" defaultChecked={task?.enabled ?? true} /> 允许启动</label>
  </Editor>;
}

function DatasetView({ dataset, unauthorized, onSchema }: { dataset: Dataset; unauthorized: () => void; onSchema: (current?: Schema) => void }) {
  const [offset, setOffset] = useState(0);
  const [remove, setRemove] = useState<CollectionRecord>();
  const [notice, setNotice] = useState('');
  const path = endpoint('datasets', dataset.datasetId);
  const schemas = useCollectionRead<{ schemas: Schema[] }>(path + '/schemas?v=' + dataset.currentSchemaVersion, unauthorized);
  const result = useCollectionRead<Page & { items: CollectionRecord[] }>(dataset.currentSchemaVersion ?
    `${path}/records?limit=${pageSize}&offset=${offset}&v=${dataset.currentSchemaVersion}` : null, unauthorized);
  const current = schemas.data?.schemas.find(schema => schema.version === dataset.currentSchemaVersion);
  const fields = current?.fields ?? [];
  const rows = result.data?.items ?? [];
  const hasRecords = Boolean(result.data && (result.data.hasMore || rows.length || offset > 0));
  return <section className="panel">
    <PanelHeading title={dataset.name}><div className="actions">
      <button className="btn" type="button" onClick={() => onSchema(current)} disabled={dataset.currentSchemaVersion > 0 && !current}>新建字段版本</button>
      {dataset.currentSchemaVersion > 0 ? <a className="btn" href={path + '/export'} download>导出 CSV</a> : null}
    </div></PanelHeading>
    <div className="panel-body">
      <p className="quiet">去重字段 {dataset.dedupeFields.join('、')} {current ? ` · 当前字段 v${current.version}` : ''}</p>
      <ErrorNote error={schemas.error || result.error} />
      {notice ? <p className="quiet" role="status">{notice}</p> : null}
      {fields.length ? <ul className="collection-field-tags" aria-label="当前字段">
        {fields.map(field => <li className="tag" key={field.name}>{field.label || field.name} · {typeLabel[field.type]}{field.required ? ' · 必填' : ''}</li>)}
      </ul> : null}
      {rows.length ? <div className="collection-grid" tabIndex={0} role="region" aria-label="采集记录表格">
        <table><thead><tr>{fields.map(field => <th scope="col" key={field.name}>{field.label || field.name}</th>)}<th scope="col">来源</th><th scope="col">采集时间</th><th scope="col">操作</th></tr></thead>
          <tbody>{rows.map(row => <tr key={row.recordId}>{fields.map(field => <td key={field.name}>{Array.isArray(row.data[field.name]) ?
            (row.data[field.name] as string[]).join('、') : row.data[field.name] == null ? '—' : String(row.data[field.name])}</td>)}
            <td>{row.sourceUrl}</td><td>{timeText(row.createdAt)}</td>
            <td><button className="btn danger" type="button" onClick={() => setRemove(row)}>删除记录</button></td></tr>)}</tbody>
        </table>
      </div> : <p className="quiet">{dataset.currentSchemaVersion === 0 ? '添加字段版本后可查看采集记录。' :
        result.loading ? '正在读取记录…' : !result.error ? '当前没有采集记录。' : null}</p>}
      {hasRecords ? <Paging offset={offset} page={result.data} onChange={setOffset} /> : null}
    </div>
    {remove ? <Editor title="删除采集记录" action="确认删除" unauthorized={unauthorized} onClose={() => setRemove(undefined)}
      save={() => request(path + '/records', { method: 'DELETE', body: { recordId: remove.recordId } })}
      onDone={() => { setRemove(undefined); setNotice('已删除指定记录。'); result.load(); }}>
      <p className="quiet">删除来源为「{remove.sourceUrl}」的这一条采集记录？</p>
    </Editor> : null}
  </section>;
}

function Paging({ page, offset, onChange }: { page?: Page; offset: number; onChange: (offset: number) => void }) {
  if (!page) return null;
  return <div className="collection-pages">
    <span>{offset + 1}–{Math.max(offset + 1, page.nextOffset)}{page.total !== undefined ? ` / ${page.total}` : ''} 条</span>
    <button className="btn" type="button" disabled={offset === 0} onClick={() => onChange(Math.max(0, offset - pageSize))}>上一页</button>
    <button className="btn" type="button" disabled={!page.hasMore} onClick={() => onChange(page.nextOffset)}>下一页</button>
  </div>;
}

const runTone = {
  pending: { label: '待执行', tone: 'neutral' }, running: { label: '采集中', tone: 'active' }, stopping: { label: '停止中', tone: 'warn' },
  completed: { label: '已完成', tone: 'ok' }, partial: { label: '部分完成', tone: 'warn' }, failed: { label: '失败', tone: 'error' },
  recoverable: { label: '可恢复', tone: 'warn' }, stopped: { label: '已停止', tone: 'neutral' },
} as const;
const sourceLabels = { pending: '待执行', dispatching: '派发中', running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止' };
const historyBadge = { label: '只读历史', tone: 'neutral' } as const;

function Runs({ runs, tasks, onAction }: { runs: CollectionRun[]; tasks: CollectionTask[]; onAction: (run: CollectionRun, action: 'stop' | 'resume') => void }) {
  return <ul className="resource-list">{runs.map(run => {
    const task = tasks.find(item => item.taskId === run.taskId);
    const historyOnly = run.historyOnly || task?.historyOnly;
    return <li className="collection-run" key={run.runId}>
      <div className="resource-row">
        <div className="resource-summary"><h3>{task?.name ?? '采集批次'} <span className="quiet">· 字段 v{run.schemaVersion}</span></h3>
          <p>{timeText(run.createdAt)} · 来源 {run.counts.processedSources}/{run.sourceRuns.length} · 新增 {run.counts.inserted} · 更新 {run.counts.updated} · 重复 {run.counts.duplicates} · 无效 {run.counts.invalid} · 错误 {run.counts.errors}</p>
          {historyOnly ? <p>从业务快照恢复，可查看原有结果和来源记录。</p> : null}</div>
        <Tag badge={runTone[run.status]} />
        {historyOnly ? <Tag badge={historyBadge} /> : <div className="actions">
          {run.status === 'running' || run.status === 'pending' ? <button className="btn danger" type="button" onClick={() => onAction(run, 'stop')}>停止采集</button> :
            ['partial', 'failed', 'recoverable', 'stopped'].includes(run.status) ? <button className="btn" type="button" onClick={() => onAction(run, 'resume')}>恢复本批次</button> : null}
        </div>}
      </div>
      {run.sourceRuns.length ? <details className="collection-sources"><summary>查看来源与执行记录</summary>
        <ul>{run.sourceRuns.map(source => <li key={source.sourceIndex}>
          <span>{source.sourceUrl} · {sourceLabels[source.status]}{source.failureCode ? ` · ${source.failureCode}` : ''}</span>
          {source.agentRunId ? <a href={`#/tasks/${encodeURIComponent(source.agentRunId)}`}>查看任务</a> : null}
        </li>)}</ul></details> : null}
    </li>;
  })}</ul>;
}

type Dialog = { kind: 'dataset'; dataset?: Dataset } | { kind: 'schema'; dataset: Dataset; schema?: Schema } |
  { kind: 'task'; task?: CollectionTask } | { kind: 'start'; task: CollectionTask; key: string } |
  { kind: 'stop' | 'resume'; run: CollectionRun };
const tabs = [{ id: 'datasets', label: '数据集' }, { id: 'tasks', label: '采集任务' }, { id: 'runs', label: '采集批次' }] as const;

export function Collection({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [view, setView] = useState<(typeof tabs)[number]['id']>('datasets');
  const [datasetId, setDatasetId] = useState<string>();
  const [dialog, setDialog] = useState<Dialog>();
  const [notice, setNotice] = useState('');
  const [offset, setOffset] = useState(0);
  const [historyTask, selectHistoryTask] = useState<Pick<CollectionTask, 'taskId' | 'name'>>();
  const datasets = useCollectionRead<{ datasets: Dataset[] }>(endpoint('datasets'), onUnauthorized);
  const tasks = useCollectionRead<{ tasks: CollectionTask[] }>(view === 'datasets' ? null : endpoint('tasks'), onUnauthorized);
  const batchQuery = new URLSearchParams({ limit: String(pageSize), offset: String(offset), ...(historyTask ? { taskId: historyTask.taskId } : {}) });
  const batches = useCollectionRead<Page & { data: CollectionRun[] }>(
    view === 'runs' ? endpoint('runs') + '?' + batchQuery : null, onUnauthorized, 6000);
  const datasetList = datasets.data?.datasets ?? [], taskList = tasks.data?.tasks ?? [], runList = batches.data?.data ?? [];
  const focus = datasetList.find(item => item.datasetId === datasetId);
  const listing = view === 'datasets' ? datasets : view === 'tasks' ? tasks : batches;
  function close() { setDialog(undefined); }
  function done(message: string) { close(); setNotice(message); datasets.load(); tasks.load(); batches.load(); }
  function viewRuns(task?: Pick<CollectionTask, 'taskId' | 'name'>) {
    selectHistoryTask(task);
    setOffset(0);
    setNotice('');
    setView('runs');
  }
  const handlers = { unauthorized: onUnauthorized, onClose: close };
  return <div className="detail">
    <nav className="cloud-navigation" aria-label="数据采集功能">{tabs.map(tab => <button type="button" key={tab.id} aria-pressed={view === tab.id}
      onClick={() => { if (tab.id === 'runs' && historyTask) viewRuns(); else { setView(tab.id); setNotice(''); } }}>{tab.label}</button>)}</nav>
    <section className="panel">
      <PanelHeading title={tabs.find(tab => tab.id === view)!.label}><div className="actions">
        <button className="btn button-icon" type="button" aria-label="刷新列表" title="刷新列表" onClick={listing.load}>⟳</button>
        {view === 'datasets' ? <button className="btn primary" type="button" onClick={() => setDialog({ kind: 'dataset' })}>新建数据集</button> :
          view === 'tasks' ? <button className="btn primary" type="button" onClick={() => setDialog({ kind: 'task' })}>新建采集任务</button> : null}
      </div></PanelHeading>
      {listing.error || notice ? <div className="panel-body resources-feedback"><ErrorNote error={listing.error} />{notice ? <p role="status" className="quiet">{notice}</p> : null}</div> : null}
      {view === 'datasets' ? datasetList.length ? <ul className="resource-list">
        {datasetList.map(item => <li className="resource-row collection-row" key={item.datasetId}>
          <div className="resource-summary"><h3>{item.name}</h3><p>{item.description || `去重字段 ${item.dedupeFields.join('、')}`}</p></div>
          <Tag badge={item.currentSchemaVersion ? { label: `字段 v${item.currentSchemaVersion}`, tone: 'ok' } : { label: '待配置字段', tone: 'warn' }} />
          <div className="actions"><button className="btn" type="button" onClick={() => setDatasetId(item.datasetId)} aria-label={`查看数据集 ${item.name}`}>字段与记录</button>
            <button className="btn" type="button" onClick={() => setDialog({ kind: 'dataset', dataset: item })} aria-label={`编辑数据集 ${item.name}`}>编辑</button></div>
        </li>)}
      </ul> : <Empty title={listing.loading ? '正在读取数据集…' : '暂无数据集'} /> : null}
      {view === 'tasks' ? taskList.length ? <ul className="resource-list">
        {taskList.map(item => <li className="resource-row collection-row" key={item.taskId}>
          <div className="resource-summary"><h3>{item.name}</h3><p>{datasetList.find(dataset => dataset.datasetId === item.datasetId)?.name || '数据集'} · 字段 v{item.schemaVersion}{item.historyOnly ? '' : ` · ${item.entryUrls.length} 个入口`}</p>
            {item.historyOnly ? <p>如需再次采集，请新建任务并选择此数据集。</p> : null}</div>
          <Tag badge={item.historyOnly ? historyBadge : item.enabled ? { label: '可启动', tone: 'ok' } : { label: '已停用', tone: 'neutral' }} />
          <div className="actions">{item.historyOnly ? <button className="btn" type="button" onClick={() => viewRuns(item)}
            aria-label={`查看历史批次 ${item.name}`}>查看历史批次</button> : <>
            <button className="btn" type="button" onClick={() => setDialog({ kind: 'task', task: item })} aria-label={`编辑采集任务 ${item.name}`}>编辑</button>
            <button className="btn primary" type="button" disabled={!item.enabled} onClick={() => setDialog({ kind: 'start', task: item, key: generatedKey() })}
              aria-label={`启动采集 ${item.name}`}>启动</button></>}</div>
        </li>)}
      </ul> : <Empty title={listing.loading ? '正在读取采集任务…' : '暂无采集任务'} /> : null}
      {view === 'runs' ? <>
        {historyTask ? <div className="panel-body actions"><p className="quiet">{historyTask.name}的历史批次</p>
          <button className="btn text" type="button" onClick={() => viewRuns()}>查看全部批次</button></div> : null}
        {runList.length ? <Runs runs={runList} tasks={taskList} onAction={(run, kind) => setDialog({ kind, run })} /> :
          <Empty title={listing.loading ? '正在读取批次…' : '暂无采集批次'} />}
        {batches.data?.hasMore || offset > 0 ? <div className="panel-body">
          <Paging offset={offset} page={batches.data} onChange={setOffset} />
        </div> : null}
      </> : null}
    </section>
    {view === 'datasets' && focus ? <DatasetView key={focus.datasetId} dataset={focus} unauthorized={onUnauthorized}
      onSchema={schema => setDialog({ kind: 'schema', dataset: focus, schema })} /> : null}
    {dialog?.kind === 'dataset' ? <DatasetEditor {...handlers} dataset={dialog.dataset} onDone={() => done('已保存数据集。')} /> : null}
    {dialog?.kind === 'schema' ? <SchemaEditor {...handlers} dataset={dialog.dataset} current={dialog.schema} onDone={() => done('已保存新字段版本。')} /> : null}
    {dialog?.kind === 'task' ? <TaskEditor {...handlers} task={dialog.task} datasetList={datasetList} onDone={() => done('已保存采集任务配置。')} /> : null}
    {dialog?.kind === 'start' ? <Editor {...handlers} title="启动采集批次" action="确认启动" save={() => request(endpoint('tasks', dialog.task.taskId) + '/run',
      { body: { idempotencyKey: dialog.key } })} onDone={() => { viewRuns(); done('已请求启动新批次。'); }}>
      <p className="quiet">启动「{dialog.task.name}」，采集配置中的 {dialog.task.entryUrls.length} 个入口。</p>
    </Editor> : null}
    {dialog?.kind === 'stop' || dialog?.kind === 'resume' ? <Editor {...handlers} title={dialog.kind === 'stop' ? '停止采集批次' : '恢复采集批次'}
      action={dialog.kind === 'stop' ? '确认停止' : '确认恢复'} save={() => request(endpoint('runs', dialog.run.runId) + '/' + dialog.kind, { body: {} })}
      onDone={() => done(dialog.kind === 'stop' ? '已提交停止请求。' : '已提交原批次恢复请求。')}>
      <p className="quiet">{dialog.kind === 'stop' ? '已入库的数据保留。后续来源停止派发。' : '沿用原字段版本，恢复已停止或失败的来源。'}</p>
    </Editor> : null}
  </div>;
}
