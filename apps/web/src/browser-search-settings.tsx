import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, errorText, request } from './api';
import type { LibraryProps } from './library-controls';
import { ErrorBanner, viewError } from './library-controls';
import { Empty, PanelHeading, timeText } from './task-view';
import './browser-search-settings.css';

const path = '/api/settings/browser-search';
type SearchEngine = 'bing' | 'baidu';
type SearchSettings = { enabled: boolean; engine: SearchEngine; revision: number; updatedAt: string | null };
type SearchResponse = { search: SearchSettings };
type SearchDraft = Pick<SearchSettings, 'enabled' | 'engine'>;

const defaultDraft: SearchDraft = { enabled: false, engine: 'bing' };
const engineLabel: Record<SearchEngine, string> = { bing: 'Bing', baidu: '百度' };
const matches = (draft: SearchDraft, search: SearchSettings) => draft.enabled === search.enabled && draft.engine === search.engine;

function storedSearchLabel(search: SearchSettings) {
  return `${search.enabled ? '已启用' : '已关闭'} · ${engineLabel[search.engine]}`;
}

export function BrowserSearchSettings({ onUnauthorized }: LibraryProps) {
  const [search, setSearch] = useState<SearchSettings>();
  const [draft, setDraft] = useState<SearchDraft>(defaultDraft);
  const [reading, setReading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [requiresRead, setRequiresRead] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const searchRef = useRef<SearchSettings | undefined>(undefined);
  const draftRef = useRef<SearchDraft>(defaultDraft);
  const draftVersion = useRef(0);
  const readController = useRef<AbortController | null>(null);
  const saveController = useRef<AbortController | null>(null);
  const readVersion = useRef(0);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  const readingRef = useRef(true);

  const readLatest = useCallback(async () => {
    if (inFlight.current) return;
    readController.current?.abort();
    const controller = new AbortController();
    readController.current = controller;
    const version = ++readVersion.current;
    const previous = searchRef.current;
    const draftVersionAtStart = draftVersion.current;
    readingRef.current = true;
    setReading(true);
    setError('');
    setNotice('');
    try {
      const { search: latest } = await request<SearchResponse>(path, { signal: controller.signal });
      if (controller.signal.aborted || version !== readVersion.current || !mounted.current) return;
      const preserveDraft = Boolean(previous && (!matches(draftRef.current, previous) || draftVersion.current !== draftVersionAtStart));
      searchRef.current = latest;
      setSearch(latest);
      setRequiresRead(false);
      if (!preserveDraft) {
        const latestDraft = { enabled: latest.enabled, engine: latest.engine };
        draftRef.current = latestDraft;
        setDraft(latestDraft);
      }
      else setNotice(matches(draftRef.current, latest)
        ? `已读取最新设置（${storedSearchLabel(latest)}）。当前草稿与服务器一致。`
        : `已读取最新设置（${storedSearchLabel(latest)}）；你的草稿已保留，核对后可再次保存。`);
    } catch (failure) {
      if (controller.signal.aborted || version !== readVersion.current || !mounted.current) return;
      if (failure instanceof ApiError && failure.status === 401) onUnauthorized();
      else setError(errorText(failure));
    } finally {
      if (version === readVersion.current && mounted.current) {
        if (!controller.signal.aborted) {
          readingRef.current = false;
          setReading(false);
        }
        if (readController.current === controller) readController.current = null;
      }
    }
  }, [onUnauthorized]);

  useEffect(() => {
    mounted.current = true;
    void readLatest();
    return () => {
      mounted.current = false;
      readVersion.current++;
      readController.current?.abort();
      saveController.current?.abort();
    };
  }, [readLatest]);

  function edit(patch: Partial<SearchDraft>) {
    const next = { ...draftRef.current, ...patch };
    draftVersion.current++;
    draftRef.current = next;
    setDraft(next);
    setNotice('');
  }

  async function save() {
    const current = searchRef.current;
    const value = draftRef.current;
    if (!current || requiresRead || inFlight.current || readingRef.current || matches(value, current)) return;
    inFlight.current = true;
    const controller = new AbortController();
    saveController.current = controller;
    const timeout = AbortSignal.timeout(12_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const { search: updated } = await request<SearchResponse>(path, {
        method: 'PATCH', body: { ...value, expectedRevision: current.revision }, signal,
      });
      if (controller.signal.aborted || !mounted.current) return;
      searchRef.current = updated;
      setSearch(updated);
      const updatedDraft = { enabled: updated.enabled, engine: updated.engine };
      draftRef.current = updatedDraft;
      setDraft(updatedDraft);
      setRequiresRead(false);
      setNotice('联网搜索设置已保存。');
    } catch (failure) {
      if (controller.signal.aborted || !mounted.current) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onUnauthorized();
      } else if (failure instanceof ApiError && failure.status === 409) {
        setRequiresRead(true);
        setError('联网搜索设置已被其他操作修改。请读取最新设置，核对后再保存；当前编辑已保留。');
      } else if (timeout.aborted || !(failure instanceof ApiError) || failure.status >= 500 || failure.status === 408) {
        setRequiresRead(true);
        setError('保存结果待确认。请读取最新设置，核对当前状态后再决定是否保存；当前编辑已保留。');
      } else setError(viewError(failure, onUnauthorized));
    } finally {
      inFlight.current = false;
      if (mounted.current) setSaving(false);
      if (saveController.current === controller) saveController.current = null;
    }
  }

  const dirty = Boolean(search && !matches(draft, search));
  const canSave = Boolean(search && dirty && !requiresRead && !reading && !saving);
  return <section className="panel browser-search-settings">
    <PanelHeading title="联网搜索"><button type="button" className="btn button-icon" aria-label="刷新联网搜索设置" title="刷新联网搜索设置"
      disabled={reading || saving} onClick={() => void readLatest()}>⟳</button></PanelHeading>
    {error || notice ? <div className="panel-body browser-search-feedback">
      <ErrorBanner message={error} />
      {notice ? <p className="quiet" role="status">{notice}</p> : null}
    </div> : null}
    {search ? <form className="panel-body form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label className="browser-search-toggle">
        <input type="checkbox" checked={draft.enabled} disabled={saving}
          onChange={event => edit({ enabled: event.target.checked })} />
        <span><strong>启用联网搜索</strong><small>任务可使用搜索结果补充公开信息。</small></span>
      </label>
      <label className="field" htmlFor="browser-search-engine"><span>搜索引擎</span>
        <select id="browser-search-engine" className="btn" value={draft.engine} disabled={saving}
          onChange={event => edit({ engine: event.target.value as SearchEngine })}>
          <option value="bing">Bing</option>
          <option value="baidu">百度</option>
        </select>
      </label>
      <p className="quiet browser-search-guidance">搜索词会经任务的云浏览器发送给所选引擎。每个任务最多尝试两次，遇到验证码会停止自动搜索。</p>
      <p className="field-note">设置版本 {search.revision}{search.updatedAt ? ` · 更新于 ${timeText(search.updatedAt)}` : ''}</p>
      {requiresRead && !error ? <p className="field-note" role={reading ? 'status' : 'alert'}>
        {reading ? '正在读取最新设置；当前草稿会保留。' : '请先读取服务器当前设置，读取时会保留你的草稿。'}
      </p> : null}
      <div className="resource-actions">
        {requiresRead ? <button type="button" className="btn" disabled={reading || saving} onClick={() => void readLatest()}>
          {reading ? '正在读取…' : '读取最新设置'}</button> : null}
        <button type="submit" className="btn primary" disabled={!canSave}>{saving ? '正在保存…' : '保存设置'}</button>
      </div>
    </form> : <Empty title={reading ? '正在读取联网搜索设置…' : error ? '联网搜索设置暂不可用' : '联网搜索设置尚未载入'} />}
  </section>;
}
