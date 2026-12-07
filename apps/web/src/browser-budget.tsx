import { useState } from 'react';
import { MAX_WORKSPACE_BROWSER_CENTIPOINTS } from '../../../packages/contracts/browser-budget';
import type { WorkspaceBrowserBudget } from '../../../packages/contracts/browser-budget';
import { useFeature } from './features';
import { ErrorBanner } from './library-controls';
import { budgetLimitText, MonthlyBudgetEditor, useMonthlyBudget } from './model-budget';
import type { MonthlyBudgetSettings } from './model-budget';
import { PanelHeading, timeText } from './task-view';

const pointNumber = new Intl.NumberFormat('zh-CN');
function pointAmountText(centipoints: number) {
  const amount = BigInt(centipoints);
  const fraction = String(amount % 100n).padStart(2, '0').replace(/0+$/, '');
  return `${pointNumber.format(amount / 100n)}${fraction ? '.' + fraction : ''} 积分`;
}
const pointInputPattern = '[0-9]+([.][0-9]{1,2})?';
const pointInputFormat = /^([0-9]+)(?:\.([0-9]{1,2}))?$/;
const processingNote = '已取得额度的请求和已有会话可以继续启动、运行或收尾。';

const browserSettings: MonthlyBudgetSettings<WorkspaceBrowserBudget> = {
  path: '/api/settings/browser-budget',
  conflictCode: 'workspace_browser_budget_revision_conflict',
  heading: '百智云积分预算',
  label: '积分预算',
  limitLabel: '月度积分上限',
  help: `填写 0 到 ${pointAmountText(MAX_WORKSPACE_BROWSER_CENTIPOINTS)}，最多两位小数。填 0 会暂停发放新会话额度。`,
  fieldId: 'browser-budget-limit',
  inputMode: 'decimal',
  pattern: pointInputPattern,
  processingNote,
  limit: budget => budget.limitCentipoints,
  amountText: pointAmountText,
  inputText: value => String(value / 100),
  parseInput: value => {
    const parts = pointInputFormat.exec(value);
    if (!parts) return undefined;
    const [, whole, fraction = ''] = parts;
    const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
    return Number.isSafeInteger(cents) && cents <= MAX_WORKSPACE_BROWSER_CENTIPOINTS ? cents : undefined;
  },
  changeLimit: (limitCentipoints, expectedRevision) => ({ limitCentipoints, expectedRevision }),
};

export function browserPointLimitText(value: number | null) {
  return budgetLimitText(browserSettings, value);
}

function budgetWarning(budget: WorkspaceBrowserBudget, limit = budget.limitCentipoints) {
  if (limit === 0) return '本工作区暂停发放新会话额度。';
  if (limit === null) return '';
  if (budget.unpricedRuns > 0) return '当期还有费用待确认的无估价会话，新会话将被拦截。';
  if (limit <= budget.settledCentipoints + budget.reservedCentipoints) return '当期预算不足，新的会话创建会被拒绝。';
  return '';
}

export function BrowserBudget({ onUnauthorized }: { onUnauthorized: () => void }) {
  // 内部自用形态不展示积分预算（见 packages/contracts/edition.ts）。
  const billing = useFeature('billing');
  if (!billing) return null;
  const [edit, setEdit] = useState<WorkspaceBrowserBudget>();
  const [notice, setNotice] = useState('');
  const { budget, error, refresh, record } = useMonthlyBudget<WorkspaceBrowserBudget>(browserSettings.path, onUnauthorized);
  const remaining = budget?.limitCentipoints != null
    ? Math.max(0, budget.limitCentipoints - budget.settledCentipoints - budget.reservedCentipoints) : null;
  const warning = budget ? budgetWarning(budget) : '';

  return <section className="panel">
    <PanelHeading title={browserSettings.heading}><div className="actions">
      {budget ? <span className="tag">{budget.month}（UTC）</span> : null}
      <button className="btn button-icon" type="button" title="刷新积分预算" aria-label="刷新积分预算" onClick={refresh}>⟳</button>
      {budget && !error ? <button className="btn" type="button" onClick={() => { setEdit(budget); setNotice(''); }}>修改积分预算</button> : null}
    </div></PanelHeading>
    <div className="panel-body form">
      <ErrorBanner message={error} />
      {budget ? <>
        <dl className="facts">
          <div><dt>月度上限</dt><dd>{browserPointLimitText(budget.limitCentipoints)}</dd></div>
          <div><dt>按已知费用计算的余额</dt><dd>{browserPointLimitText(remaining)}</dd></div>
          <div><dt>供应商已确认扣费</dt><dd>{pointAmountText(budget.settledCentipoints)}</dd></div>
          <div><dt>估算保留</dt><dd>{pointAmountText(budget.reservedCentipoints)}</dd></div>
          <div><dt>费用依据待确认的会话</dt><dd>{budget.unpricedRuns.toLocaleString('zh-CN')} 个</dd></div>
        </dl>
        {warning ? <p className="alert" role="status">{warning}{processingNote}</p> : null}
        <p className="quiet">积分计入发起原启动请求的 UTC 月，晚到的回执也记在原月。会话释放和计费结算各自确认，实际扣费以百智云的最终账单为准。</p>
        <p className="quiet">启用预算上限时，创建新会话需有可核验的价格。切换运行中的会话出口时，只能选择已确认无附加费的出口。</p>
        {budget.updatedAt ? <p className="quiet">上限更新于 {timeText(budget.updatedAt)}</p> : null}
      </> : !error ? <p className="quiet" role="status">正在读取积分预算…</p> : null}
      {notice ? <p className="quiet" role="status">{notice}</p> : null}
    </div>
    {edit && budget ? <MonthlyBudgetEditor settings={browserSettings} original={edit} current={budget} unavailable={Boolean(error)}
      onUnauthorized={onUnauthorized} limitNote={(limit, current) => {
        const message = limit === undefined ? '' : budgetWarning(current, limit);
        return message ? <p className="alert" role="status">{message}</p> : null;
      }} onRead={record} onSaved={next => {
        record(next);
        setEdit(undefined);
        setNotice(`百智云月度积分上限已更新为 ${browserPointLimitText(next.limitCentipoints)}。`);
      }} onClose={() => setEdit(undefined)} /> : null}
  </section>;
}
