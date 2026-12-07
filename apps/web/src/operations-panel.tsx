import { browserPointLimitText } from './browser-budget';
import { useFeature } from './features';
import { useEffect, useRef, useState } from 'react';
import { isMediumSiteIssue, mediumSiteIssueLabels } from '../../../packages/contracts/publishing-settings.js';
import { ApiError, errorText, request } from './api';
import { LibraryBackup } from './library-backup';
import { Empty, PanelHeading, timeText } from './task-view';

const sources = {
  access: '外部接入', publishing: '发布', task: '任务', automation: '自动化', collection: '采集', operations: '运维',
};
type Source = keyof typeof sources;
type Entry = { id: string; source: Source; action: string; actorId?: string; entityId?: string; createdAt: string; detail?: Record<string, unknown> };
type Section = 'schedules' | 'collectionConfig' | 'collectionData';
type Preview = { eligible: boolean; digest: string; counts: Record<string, number>; skipped: string[]; blockers: string[] };
type ImportResult = { counts: Record<string, number>; alreadyApplied: boolean };

const sectionLabels: Record<Section, string> = {
  schedules: '自动化计划', collectionConfig: '采集配置及字段版本', collectionData: '采集记录、批次及停止任务历史',
};
const captions: Record<string, string> = { schedules: '自动化计划', collectionDatasets: '数据集', collectionSchemas: '字段版本', collectionTasks: '采集配置',
  collectionRuns: '历史批次', collectionRecords: '采集记录', collectionHistoryTasks: '历史采集任务' };
const configBlockers: Record<string, string> = {
  backup_collection_config_required: '恢复采集记录需同时选中采集配置。',
  backup_collection_data_invalid: '快照中的采集记录或批次无法验证。',
  backup_collection_config_not_pristine: '之前恢复的采集配置已变化，无法向该副本追加历史。',
  backup_has_redactions: '所选快照含脱敏字段，无法按原内容恢复。',
};
const skippedNotes: Record<string, string> = {
  collection_history_tasks_inactive: '历史采集任务仅保留记录，保持停用。',
  collection_recoverable_runs_stopped: '仍可恢复的历史批次导入后为已停止。',
  collection_tasks_require_browser_rebind: '采集配置需要重新绑定浏览器。',
};

function countLabel(values: Record<string, number>) {
  return Object.entries(values).map(([key, count]) => `${captions[key] ?? key} ${count}`).join(' · ');
}

function auditAction(action: string) {
  switch (action) {
    case 'browser.search.updated': return '更新工作区联网搜索设置';
    case 'browser.capacity.updated': return '调整工作区浏览器并发上限';
    case 'browser.budget.updated': return '调整工作区百智云积分预算';
    case 'model.budget.updated': return '调整工作区模型 Token 预算';
    default: return action;
  }
}

function auditDescription(entry: Entry) {
  const { previousLimit, limit, code } = entry.detail ?? {};
  const tokenLimit = (value: unknown) => typeof value === 'number' ? value.toLocaleString('zh-CN') : '无上限';
  const capacity = entry.action === 'browser.capacity.updated' && typeof previousLimit === 'number' && typeof limit === 'number'
    ? `会话上限 ${previousLimit} → ${limit}` : null;
  const budget = entry.action === 'model.budget.updated' ? `月度 Token 上限 ${tokenLimit(previousLimit)} → ${tokenLimit(limit)}` : null;
  const pointLimit = (value: unknown) => browserPointLimitText(typeof value === 'number' ? value : null);
  const points = entry.action === 'browser.budget.updated' ? `月度积分上限 ${pointLimit(previousLimit)} → ${pointLimit(limit)}` : null;
  const issue = isMediumSiteIssue(code) ? mediumSiteIssueLabels[code] : null;
  return [capacity, budget, points, issue, entry.actorId, entry.entityId].filter(Boolean).join(' · ');
}

export function OperationsPanel({ onUnauthorized }: { onUnauthorized: () => void }) {
  // 内部自用形态保留导出与审计，隐藏跨工作区恢复。
  const migration = useFeature('migration');
  const [source, setSource] = useState<Source | ''>('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [auditError, setAuditError] = useState('');
  const [busyAudit, setBusyAudit] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [document, setDocument] = useState<object>();
  const [sections, setSections] = useState<Section[]>([]);
  const [preview, setPreview] = useState<Preview>();
  const [result, setResult] = useState<ImportResult>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const importKey = useRef('');

  function capture(error: unknown, setter: (message: string) => void) {
    if (error instanceof ApiError && error.status === 401) onUnauthorized();
    else setter(errorText(error));
  }

  useEffect(() => {
    const controller = new AbortController();
    setBusyAudit(true);
    setAuditError('');
    setEntries([]);
    setCursor(undefined);
    const query = new URLSearchParams({ limit: '30', ...(source ? { source } : {}) });
    void request<{ items: Entry[]; nextCursor?: string }>('/api/operations/audit?' + query, { signal: controller.signal })
      .then(({ items, nextCursor }) => { if (!controller.signal.aborted) { setEntries(items); setCursor(nextCursor); } })
      .catch(error => { if (!controller.signal.aborted) capture(error, setAuditError); })
      .finally(() => { if (!controller.signal.aborted) setBusyAudit(false); });
    return () => controller.abort();
  }, [source, onUnauthorized]);

  async function more() {
    if (!cursor || busyAudit) return;
    const originalSource = source;
    setBusyAudit(true);
    try {
      const query = new URLSearchParams({ before: cursor, limit: '30', ...(source ? { source } : {}) });
      const { items, nextCursor } = await request<{ items: Entry[]; nextCursor?: string }>('/api/operations/audit?' + query);
      if (source === originalSource) { setEntries(previous => [...previous, ...items]); setCursor(nextCursor); }
    } catch (error) { capture(error, setAuditError); }
    finally { setBusyAudit(false); }
  }

  function resetPreview() {
    setPreview(undefined);
    setResult(undefined);
    setDocument(undefined);
    setConfirmed(false);
    setError('');
    importKey.current = '';
  }

  async function inspect() {
    if (!file || !sections.length || busy) return;
    setBusy(true);
    resetPreview();
    try {
      if (file.size > 16 * 1024 * 1024) { setError('请选择 16 MiB 以内的业务快照。'); return; }
      let value: unknown;
      try { value = JSON.parse(await file.text()); }
      catch { setError('请选择有效的业务快照 JSON。'); return; }
      if (!value || typeof value !== 'object' || Array.isArray(value)) { setError('业务快照须为 JSON 对象。'); return; }
      const output = await request<Preview>('/api/operations/backup/config-preview', { body: { backup: value, sections } });
      setPreview(output);
      setDocument(value);
    } catch (error) { capture(error, setError); }
    finally { setBusy(false); }
  }

  async function apply() {
    if (!preview?.eligible || !confirmed || !document || busy) return;
    setBusy(true);
    setError('');
    try {
      importKey.current ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
      setResult(await request<ImportResult>('/api/operations/backup/config-apply', { body: {
        backup: document, sections, confirm: true, expectedDigest: preview.digest, requestId: importKey.current,
      } }));
      setConfirmed(false);
    } catch (error) { capture(error, setError); }
    finally { setBusy(false); }
  }

  return <>
    <section className="panel">
      <PanelHeading title="审计记录" />
      <div className="panel-body form">
        <div className="field"><label htmlFor="audit-source">记录来源</label>
          <select id="audit-source" disabled={busyAudit} value={source} onChange={event => setSource(event.target.value as Source | '')}>
            <option value="">全部</option>{Object.entries(sources).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></div>
        {auditError ? <p role="alert" className="alert failure">{auditError}</p> : null}
        {entries.length ? <ol className="event-list" aria-label="审计事件">
          {entries.map(entry => <li key={entry.id}><span className="dot" aria-hidden="true" /><span className="event-label">{sources[entry.source]} · {auditAction(entry.action)}</span>
            <small>{timeText(entry.createdAt)}</small><p>{auditDescription(entry)}</p></li>)}
        </ol> : <Empty title={busyAudit ? '正在读取审计记录' : '没有匹配的审计记录'} />}
        {cursor ? <button className="btn" type="button" onClick={() => void more()} disabled={busyAudit}>加载更早记录</button> : null}
      </div>
    </section>
    <section className="panel">
      <PanelHeading title="业务快照"><a className="btn" href="/api/operations/backup">下载快照</a></PanelHeading>
      {migration ? <div className="panel-body form">
        <p className="quiet">可从快照导入自动化、采集配置和采集历史。导入的运行配置初始为停用。</p>
        <div className="field"><label htmlFor="operations-file">业务快照文件</label>
          <input id="operations-file" type="file" accept=".json,application/json" disabled={busy} onChange={event => {
            setFile(event.target.files?.[0] ?? null);
            resetPreview();
          }} /></div>
        <fieldset className="field"><legend>选择导入范围</legend>
          {(['schedules', 'collectionConfig', 'collectionData'] as const).map(section => <label key={section}>
            <input type="checkbox" checked={sections.includes(section)} disabled={busy || section === 'collectionData' && !sections.includes('collectionConfig')} onChange={event => {
              const checked = event.target.checked;
              setSections(previous => checked ? [...previous, section] : previous.filter(item =>
                item !== section && (section !== 'collectionConfig' || item !== 'collectionData')));
              resetPreview();
            }} /> {sectionLabels[section]}
          </label>)}
          <p className="quiet">恢复采集历史时，需同时选中采集配置。</p>
        </fieldset>
        <div className="actions"><button className="btn" type="button" disabled={!file || !sections.length || busy} onClick={() => void inspect()}>预检配置</button></div>
        {preview ? <div className="detail-block" role="status"><h3>{preview.eligible ? '可导入配置' : '本次配置不满足导入条件'}</h3>
          <p>{countLabel(preview.counts)}</p>
          {preview.skipped.length ? <p className="quiet">{preview.skipped.map(code => skippedNotes[code] ?? '部分记录须重新配对或已归档。').join(' ')}</p> : null}
          {preview.blockers.length ? <p className="quiet">{preview.blockers.map(code => configBlockers[code] ?? code).join('、')}</p> : null}
        </div> : null}
        {preview?.eligible && !result ? <div className="actions">
          <label><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} /> 确认在当前工作区导入为停用配置</label>
          <button className="btn primary" type="button" disabled={busy || !confirmed} onClick={() => void apply()}>导入配置</button>
        </div> : null}
        {result ? <p role="status">{result.alreadyApplied ? '已返回原导入回执' : sections.includes('collectionData') ? '业务快照已恢复' : '配置已导入'} · {countLabel(result.counts)}</p> : null}
        {error ? <p className="alert failure" role="alert">{error}</p> : null}
      </div> : <div className="panel-body"><p className="quiet">快照用于整套部署迁移，下载后可在空部署恢复；当前形态不提供跨工作区导入。</p></div>}
    </section>
    <LibraryBackup onUnauthorized={onUnauthorized} allowRestore={migration} />
  </>;
}
