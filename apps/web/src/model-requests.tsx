import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  MODEL_REQUEST_PAGE_SIZE, modelRequestOutcomes, modelRequestReasons, modelRequestSources,
} from '../../../packages/contracts/model-requests.js';
import type {
  ModelRequestOutcome, ModelRequestPage, ModelRequestSource, ModelRequestUsage,
} from '../../../packages/contracts/model-requests.js';
import type { ModelCostSummary } from '../../../packages/contracts/model-pricing.js';
import { ApiError, request } from './api';
import { useFeature } from './features';
import { ErrorBanner, useLibraryRead } from './library-controls';
import { Empty, PanelHeading, Tag, taskHref, timeText } from './task-view';
import './model-requests.css';

const sources: Record<ModelRequestSource, string> = {
  agent: '智能任务', collection: '数据采集', goal_polish: '目标润色', knowledge_analysis: '知识整理',
  memory_tidy: '记忆整理', publication_writing: '发布写作', connection_test: '连接测试',
};
const outcomes = {
  pending: { label: '等待结束回执', tone: 'neutral' },
  completed: { label: '已完成', tone: 'ok' },
  incomplete: { label: '响应未完成', tone: 'warn' },
  failed: { label: '失败', tone: 'error' },
  rate_limited: { label: '模型限流', tone: 'warn' },
  unconfirmed: { label: '结果待确认', tone: 'warn' },
  not_sent: { label: '未发送', tone: 'neutral' },
} as const satisfies Record<ModelRequestOutcome, { label: string; tone: string }>;
const number = new Intl.NumberFormat('zh-CN');

type Filters = { source: ModelRequestSource | ''; outcome: ModelRequestOutcome | ''; model: string };
const emptyFilters: Filters = { source: '', outcome: '', model: '' };
type ReadResult = { path: string; version: number; page?: ModelRequestPage; error?: string };

function tokenBreakdown(usage: ModelRequestUsage) {
  return [usage.inputTokens === undefined ? '' : `输入 ${number.format(usage.inputTokens)}`,
    usage.outputTokens === undefined ? '' : `输出 ${number.format(usage.outputTokens)}`].filter(Boolean).join(' / ');
}

function ModelCostEstimate({ onUnauthorized }: { onUnauthorized: () => void }) {
  const result = useLibraryRead<ModelCostSummary>('/api/settings/model-cost', 0, onUnauthorized);
  const cost = result?.data;
  if (!result) return <p className="quiet" role="status">正在读取本月模型成本估算…</p>;
  if (!cost || result.error) return <ErrorBanner message="暂时无法读取本月模型成本估算。" />;
  return <dl className="facts" aria-label="本月模型成本估算">
    <div><dt>{cost.month}（UTC）成本估算</dt>
      <dd>{cost.estimatedRequests > 0 ? `¥${cost.estimatedCostCny}` : '暂无可估算成本'}</dd></div>
    <div><dt>已估算 / 有单价快照</dt><dd>{number.format(cost.estimatedRequests)} / {number.format(cost.configuredRequests)} 次</dd></div>
  </dl>;
}

export function ModelRequests({ onUnauthorized }: { onUnauthorized: () => void }) {
  // 成本估算与单价属于商业化能力；内部形态只保留调用次数和 Token 用量。
  const billing = useFeature('billing');
  const [draft, setDraft] = useState(emptyFilters);
  const [filters, setFilters] = useState(emptyFilters);
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]);
  const [version, setVersion] = useState(0);
  const [costVersion, setCostVersion] = useState(0);
  const [result, setResult] = useState<ReadResult>();
  const before = cursors.at(-1);
  const query = new URLSearchParams({ limit: String(MODEL_REQUEST_PAGE_SIZE),
    ...(filters.source ? { source: filters.source } : {}), ...(filters.outcome ? { outcome: filters.outcome } : {}),
    ...(filters.model ? { model: filters.model } : {}), ...(before ? { before } : {}) });
  const path = '/api/settings/model-requests?' + query;
  const current = result?.path === path && result.version === version ? result : undefined;
  const page = current?.page;
  const loading = current === undefined;

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    void request<ModelRequestPage>(path, { signal }).then(page => {
      if (!controller.signal.aborted) {
        if (!Array.isArray(page?.requests)) throw new Error('Invalid model-request page');
        setResult({ path, version, page });
      }
    }).catch(failure => {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) { onUnauthorized(); return; }
      setResult({ path, version, error: failure instanceof ApiError && failure.status === 403
        ? '当前账号无权查看模型调用记录。' : '读取模型调用记录失败，请刷新重试。' });
    });
    return () => controller.abort();
  }, [path, version, onUnauthorized]);

  function apply(next: Filters) {
    const normalized = { ...next, model: next.model.trim() };
    setDraft(normalized);
    setFilters(normalized);
    setCursors([undefined]);
    setVersion(value => value + 1);
  }

  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    apply(draft);
  }

  return <section className="panel">
    <PanelHeading title="模型调用记录">
      <button type="button" className="btn button-icon" title="刷新模型调用记录" aria-label="刷新模型调用记录"
        disabled={loading} onClick={() => { setVersion(value => value + 1); setCostVersion(value => value + 1); }}>⟳</button>
    </PanelHeading>
    <div className="panel-body form">
      {billing ? <ModelCostEstimate key={costVersion} onUnauthorized={onUnauthorized} /> : null}
      <form className="model-request-filters" role="search" aria-label="筛选模型调用记录" onSubmit={filter}>
        <div className="field"><label htmlFor="model-request-source">调用来源</label>
          <select id="model-request-source" value={draft.source} onChange={event =>
            setDraft({ ...draft, source: event.target.value as Filters['source'] })}>
            <option value="">全部来源</option>
            {modelRequestSources.map(source => <option key={source} value={source}>{sources[source]}</option>)}
          </select></div>
        <div className="field"><label htmlFor="model-request-outcome">调用结果</label>
          <select id="model-request-outcome" value={draft.outcome} onChange={event =>
            setDraft({ ...draft, outcome: event.target.value as Filters['outcome'] })}>
            <option value="">全部结果</option>
            {modelRequestOutcomes.map(outcome => <option key={outcome} value={outcome}>{outcomes[outcome].label}</option>)}
          </select></div>
        <div className="field"><label htmlFor="model-request-model">模型名（完全匹配）</label>
          <input id="model-request-model" type="search" maxLength={1024} value={draft.model}
            onChange={event => setDraft({ ...draft, model: event.target.value })} /></div>
        <div className="actions model-request-actions">
          <button type="submit" className="btn">筛选</button>
          <button type="button" className="btn" disabled={!Object.values(draft).some(Boolean) && !Object.values(filters).some(Boolean)}
            onClick={() => apply(emptyFilters)}>清除筛选</button>
        </div>
      </form>
      <ErrorBanner message={current?.error} />
      {loading ? <p className="quiet" role="status">正在读取模型调用记录…</p> : page?.requests.length ?
        <div className="model-request-table" role="region" aria-label="模型调用记录表格" tabIndex={0}>
          <table aria-label="模型调用记录">
            <thead><tr><th scope="col">时间</th><th scope="col">来源</th><th scope="col">模型与连接</th>
              <th scope="col">结果</th><th scope="col">耗时</th><th scope="col">供应商报告 Token</th>
              <th scope="col">估算保留 Token</th>{billing ? <th scope="col">成本估算</th> : null}</tr></thead>
            <tbody>{page.requests.map(entry => {
              const breakdown = entry.usage ? tokenBreakdown(entry.usage) : '';
              const reason = entry.reason && Object.hasOwn(modelRequestReasons, entry.reason) ? modelRequestReasons[entry.reason] : '';
              return <tr key={entry.id}>
                <td><time dateTime={entry.createdAt} title={entry.createdAt}>{timeText(entry.createdAt)}</time></td>
                <td>{sources[entry.source]}{entry.taskId ? <a href={taskHref(entry.taskId)}>查看原任务</a> : null}</td>
                <td>{entry.model}{entry.connection ? <small>{entry.connection.name || '工作区连接'} · 版本 {entry.connection.revision}</small> : null}</td>
                <td><Tag badge={outcomes[entry.outcome]} />{reason ? <small>{reason}</small> : null}
                  {entry.httpStatus === undefined ? null : <small>HTTP {entry.httpStatus}</small>}</td>
                <td>{entry.durationMs === undefined ? '—' : `${number.format(entry.durationMs)} ms`}</td>
                <td>{entry.usage ? number.format(entry.usage.totalTokens) : '未回报'}{breakdown ? <small>{breakdown}</small> : null}</td>
                <td>{number.format(entry.reservedTokens)}<small>初始估算 {number.format(entry.estimatedTokens)}</small></td>
                {billing ? <td><span>{entry.estimatedCostCny !== undefined ? `¥${entry.estimatedCostCny}` : !entry.pricing ? '无单价快照' :
                  entry.usage?.inputTokens === undefined || entry.usage.outputTokens === undefined ? '缺少分类 Token' : '暂无估算'}</span>
                  {entry.pricing ? <small>快照单价（元 / 百万 Token）<br />输入 {entry.pricing.inputCnyPerMillion} / 输出 {entry.pricing.outputCnyPerMillion}</small> : null}</td> : null}
              </tr>;
            })}</tbody>
          </table>
        </div> : page ? <Empty title={Object.values(filters).some(Boolean) ? '没有符合条件的模型调用记录' : '暂无模型调用记录'} /> : null}
      {page || cursors.length > 1 ? <div className="form-footer">
        <span className="field-note">第 {cursors.length} 页</span>
        <div className="actions">
          <button type="button" className="btn" disabled={loading || cursors.length === 1}
            onClick={() => setCursors(previous => previous.slice(0, -1))}>上一页</button>
          <button type="button" className="btn" disabled={!page?.nextBefore || page.nextBefore === before}
            onClick={() => { if (page?.nextBefore) setCursors(previous => [...previous, page.nextBefore]); }}>下一页</button>
        </div>
      </div> : null}
    </div>
  </section>;
}
