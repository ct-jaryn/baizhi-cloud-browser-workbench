import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { MAX_WORKSPACE_MODEL_TOKEN_BUDGET } from '../../../packages/contracts/model-budget';
import type { WorkspaceModelBudget } from '../../../packages/contracts/model-budget';
import { ApiError, request } from './api';
import { useFeature } from './features';
import { Dialog, ErrorBanner, useLibraryRead, viewError } from './library-controls';
import { PanelHeading, timeText } from './task-view';

type BudgetRevision = { revision: number };
type BudgetResponse<Budget> = { budget: Budget };

export type MonthlyBudgetSettings<Budget> = {
  path: string;
  conflictCode: string;
  heading: string;
  label: string;
  limitLabel: string;
  help: string;
  fieldId: string;
  inputMode: 'numeric' | 'decimal';
  pattern: string;
  processingNote: string;
  limit: (budget: Budget) => number | null;
  amountText: (value: number) => string;
  inputText: (value: number) => string;
  parseInput: (value: string) => number | undefined;
  changeLimit: (limit: number | null, expectedRevision: number) => object;
};

export function budgetLimitText<Budget>(settings: MonthlyBudgetSettings<Budget>, limit: number | null) {
  return limit === null ? '无上限' : settings.amountText(limit);
}

export function MonthlyBudgetEditor<Budget extends BudgetRevision>({
  settings, original, current, unavailable, onSaved, onRead, onClose, onUnauthorized, limitNote,
}: {
  settings: MonthlyBudgetSettings<Budget>; original: Budget; current: Budget; unavailable: boolean;
  onSaved: (budget: Budget) => void; onRead: (budget: Budget) => void;
  onClose: () => void; onUnauthorized: () => void;
  limitNote: (limit: number | null | undefined, budget: Budget) => ReactNode;
}) {
  const originalLimit = settings.limit(original);
  const [base, setBase] = useState(original);
  const [unlimited, setUnlimited] = useState(originalLimit === null);
  const [value, setValue] = useState(originalLimit === null ? '' : settings.inputText(originalLimit));
  const [busy, setBusy] = useState<'save' | 'read'>();
  const [readRequired, requireRead] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const inFlight = useRef(false);
  const stale = base.revision !== current.revision;
  const baseLimit = settings.limit(base);
  const limit = unlimited ? null : settings.parseInput(value);
  const limitText = (amount: number | null) => budgetLimitText(settings, amount);
  const blocked = stale || readRequired || unavailable;

  async function update(action: 'save' | 'read', event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (inFlight.current || action === 'save' && (blocked || limit === undefined || limit === baseLimit)) return;
    inFlight.current = true;
    setBusy(action);
    setError('');
    setNotice('');
    try {
      const response = await request<BudgetResponse<Budget>>(settings.path, {
        method: action === 'save' ? 'PATCH' : 'GET',
        body: action === 'save' && limit !== undefined ? settings.changeLimit(limit, base.revision) : undefined,
        signal: AbortSignal.timeout(12_000),
      });
      if (!response?.budget) throw new Error('Missing budget receipt');
      if (action === 'save') { onSaved(response.budget); return; }
      onRead(response.budget);
      setBase(response.budget);
      requireRead(false);
      setNotice(settings.limit(response.budget) === limit ? '当前预算与输入的上限一致。' :
        `已读取当前预算（${limitText(settings.limit(response.budget))}）。输入已保留，请核对后保存。`);
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === settings.conflictCode) {
        requireRead(true);
        setError(`${settings.label}已被修改。请读取最新设置，再核对输入的上限。`);
      } else if (failure instanceof ApiError && failure.status === 403) {
        requireRead(true);
        setError(`只有工作台管理员可以修改${settings.label}。`);
      } else if (action === 'save' && (!(failure instanceof ApiError) || failure.status >= 500 || failure.status < 300 || failure.status === 408)) {
        requireRead(true);
        setError('保存结果待确认。请读取最新设置，核对当前上限。');
      } else setError(viewError(failure, onUnauthorized));
    } finally {
      inFlight.current = false;
      setBusy(undefined);
    }
  }

  return <Dialog title={`修改${settings.heading}`} busy={Boolean(busy)} onClose={onClose}>
    <form className="panel-body form" onSubmit={event => void update('save', event)}>
      <p className="quiet">当前月度上限为 {limitText(settings.limit(current))}。{settings.processingNote}</p>
      <fieldset className="publishing-choices field" disabled={Boolean(busy)}>
        <legend>月度预算</legend>
        <label className="collection-checkbox"><input type="radio" name={`${settings.fieldId}-mode`} checked={unlimited}
          onChange={() => { setUnlimited(true); setNotice(''); }} data-initial-focus />无上限</label>
        <label className="collection-checkbox"><input type="radio" name={`${settings.fieldId}-mode`} checked={!unlimited}
          onChange={() => { setUnlimited(false); setNotice(''); }} />设置月度上限</label>
        {!unlimited ? <div className="field">
          <label htmlFor={settings.fieldId}>{settings.limitLabel}</label>
          <input id={settings.fieldId} type="text" inputMode={settings.inputMode} pattern={settings.pattern} value={value} required
            onChange={event => { setValue(event.target.value); setNotice(''); }} aria-describedby={`${settings.fieldId}-help`} />
          <small className="field-note" id={`${settings.fieldId}-help`}>{settings.help}</small>
        </div> : null}
      </fieldset>
      {limitNote(limit, current)}
      {stale && !error ? <ErrorBanner message={`${settings.label}版本已变化。读取最新设置后再保存。`} /> : null}
      <ErrorBanner message={error} />
      {notice ? <p className="quiet" role="status">{notice}</p> : null}
      <div className="resource-actions">
        {blocked ? <button className="btn" type="button" disabled={Boolean(busy)} onClick={() => void update('read')}>
          {busy === 'read' ? '正在读取…' : '读取最新设置'}</button> : null}
        <button className="btn" type="button" disabled={Boolean(busy)} onClick={onClose}>取消</button>
        <button className="btn primary" type="submit" disabled={Boolean(busy) || blocked || limit === undefined || limit === baseLimit}>
          {busy === 'save' ? '正在保存…' : `保存${settings.label}`}</button>
      </div>
    </form>
  </Dialog>;
}

export function useMonthlyBudget<Budget extends BudgetRevision>(path: string, onUnauthorized: () => void) {
  const [version, setVersion] = useState(0);
  const [receipt, setReceipt] = useState<Budget>();
  const response = useLibraryRead<BudgetResponse<Budget>>(path, version, onUnauthorized);
  const loaded = response?.data?.budget;
  const budget = receipt && (!loaded || receipt.revision > loaded.revision) ? receipt : loaded;

  useEffect(() => {
    const timer = window.setInterval(() => setVersion(previous => previous + 1), 8000);
    return () => window.clearInterval(timer);
  }, []);

  function refresh() {
    setVersion(previous => previous + 1);
  }

  function record(next: Budget) {
    setReceipt(previous => !previous || previous.revision <= next.revision ? next : previous);
    refresh();
  }

  return { budget, error: response?.error, refresh, record };
}

const tokenNumber = new Intl.NumberFormat('zh-CN');
const tokenText = (value: number) => `${tokenNumber.format(value)} Token`;
const processingNote = '已取得额度的请求可以继续发送或完成，并回报用量。';
const modelSettings: MonthlyBudgetSettings<WorkspaceModelBudget> = {
  path: '/api/settings/model-budget',
  conflictCode: 'workspace_model_budget_revision_conflict',
  heading: '模型 Token 预算',
  label: '模型预算',
  limitLabel: '月度 Token 上限',
  help: `填写 0 到 ${tokenNumber.format(MAX_WORKSPACE_MODEL_TOKEN_BUDGET)} 的整数。填 0 会暂停发放额度。`,
  fieldId: 'model-budget-limit',
  inputMode: 'numeric',
  pattern: '[0-9]+',
  processingNote,
  limit: budget => budget.limit,
  amountText: tokenText,
  inputText: String,
  parseInput: value => {
    const parsed = Number(value);
    return /^[0-9]+$/.test(value) && Number.isSafeInteger(parsed) && parsed <= MAX_WORKSPACE_MODEL_TOKEN_BUDGET ? parsed : undefined;
  },
  changeLimit: (limit, expectedRevision) => ({ limit, expectedRevision }),
};
const limitText = (limit: number | null) => budgetLimitText(modelSettings, limit);

export function ModelBudget({ onUnauthorized }: { onUnauthorized: () => void }) {
  // 内部自用形态不展示月度 Token 预算。
  const billing = useFeature('billing');
  if (!billing) return null;
  const [edit, setEdit] = useState<WorkspaceModelBudget>();
  const [notice, setNotice] = useState('');
  const { budget, error, refresh, record } = useMonthlyBudget<WorkspaceModelBudget>(modelSettings.path, onUnauthorized);
  const remaining = budget?.limit != null ? Math.max(0, budget.limit - budget.reportedTokens - budget.reservedTokens) : null;

  return <section className="panel">
    <PanelHeading title="模型 Token 预算"><div className="actions">
      {budget ? <span className="tag">{budget.month}（UTC）</span> : null}
      <button className="btn button-icon" type="button" title="刷新模型预算" aria-label="刷新模型预算" onClick={refresh}>⟳</button>
      {budget && !error ? <button className="btn" type="button" onClick={() => { setEdit(budget); setNotice(''); }}>修改模型预算</button> : null}
    </div></PanelHeading>
    <div className="panel-body form">
      <ErrorBanner message={error} />
      {budget ? <>
        <dl className="facts">
          <div><dt>月度上限</dt><dd>{limitText(budget.limit)}</dd></div>
          <div><dt>剩余额度</dt><dd>{limitText(remaining)}</dd></div>
          <div><dt>模型已回报用量</dt><dd>{tokenText(budget.reportedTokens)}</dd></div>
          <div><dt>估算保留</dt><dd>{tokenText(budget.reservedTokens)}</dd></div>
        </dl>
        {budget.limit === 0 ? <p className="alert">新模型请求已暂停。{processingNote}</p> :
          remaining === 0 ? <p className="alert">当期预算不足，新的模型请求会被拒绝。{processingNote}</p> : null}
        <p className="quiet">估算保留含正在处理和未回报用量的请求。后续回报仍记入原请求所在的 UTC 月。</p>
        {budget.updatedAt ? <p className="quiet">上限更新于 {timeText(budget.updatedAt)}</p> : null}
      </> : !error ? <p className="quiet" role="status">正在读取模型预算…</p> : null}
      {notice ? <p className="quiet" role="status">{notice}</p> : null}
    </div>
    {edit && budget ? <MonthlyBudgetEditor settings={modelSettings} original={edit} current={budget} unavailable={Boolean(error)} onUnauthorized={onUnauthorized}
      limitNote={(limit, current) => limit === 0 ? <p className="alert" role="status">保存后会暂停新模型请求。{processingNote}</p> :
        limit !== undefined && limit !== null && limit <= current.reportedTokens + current.reservedTokens ?
          <p className="alert" role="status">当期已回报用量和估算保留已达到新上限。预算不足时会拒绝新的模型请求。{processingNote}</p> : null}
      onRead={record} onSaved={next => {
        record(next);
        setEdit(undefined);
        setNotice(`模型月度上限已更新为 ${limitText(next.limit)}。`);
      }} onClose={() => setEdit(undefined)} /> : null}
  </section>;
}
