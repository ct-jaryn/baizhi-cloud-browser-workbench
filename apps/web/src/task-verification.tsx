import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { TaskVerification, ToolVerificationAction, ToolVerificationOutcome } from '../../../packages/contracts/index.js';
import { ApiError, request, taskPath } from './api';
import { Dialog, ErrorBanner, viewError } from './library-controls';
import './task-verification.css';

type DecisionInput = { action: ToolVerificationAction; outcome: ToolVerificationOutcome; note?: string };
type DecisionTarget = { callId: string; revision: number; action: ToolVerificationAction; terminal: boolean };

const outcomeLabels: Record<ToolVerificationOutcome, string> = {
  applied: '观察到原操作已生效', not_applied: '观察到原操作未生效', unresolved: '仍无法核实原操作结果',
};

export function useTaskVerification({ id, enabled, version, onUnauthorized, onChange }: {
  id: string; enabled: boolean; version: string; onUnauthorized: () => void; onChange: () => void;
}) {
  const path = taskPath(id) + '/verification';
  const [generation, refreshGeneration] = useState(0);
  const [source, setSource] = useState<{ path: string; record?: TaskVerification | null; error?: string }>();
  const [accepted, setAccepted] = useState<TaskVerification>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const retry = useRef<{ fingerprint: string; requestId: string } | undefined>(undefined);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void request<{ verification: TaskVerification | null }>(path, { signal: controller.signal }).then(({ verification }) => {
      if (!controller.signal.aborted) setSource({ path, record: verification });
    }).catch(failure => {
      if (controller.signal.aborted) return;
      const error = viewError(failure, onUnauthorized);
      setSource(previous => ({ path, record: previous?.path === path ? previous.record : undefined, error }));
    });
    return () => controller.abort();
  }, [path, enabled, version, generation, onUnauthorized]);
  const current = source?.path === path ? source : undefined;
  const remote = current?.record;
  const record = accepted && (!remote || remote.callId === accepted.callId && (!remote.decision || remote.revision <= accepted.revision)) ? accepted : remote;
  const refresh = () => refreshGeneration(value => value + 1);

  async function decide(target: DecisionTarget, input: DecisionInput) {
    if (inFlight.current) return;
    const body = { expectedRevision: target.revision, expectedCallId: target.callId, ...input };
    const fingerprint = JSON.stringify(body);
    if (retry.current?.fingerprint !== fingerprint) retry.current = { fingerprint, requestId: crypto.randomUUID() };
    inFlight.current = true;
    setBusy(true);
    try {
      const result = await request<{ verification: TaskVerification; replayed: boolean }>(path, {
        body: { ...body, requestId: retry.current.requestId },
      });
      setAccepted(result.verification);
      refresh();
      onChange();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) { refresh(); onChange(); }
      throw error;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return { record, busy, decide, refresh, loading: enabled && !current, readError: current?.error };
}

function DecisionDialog({ target, unavailable, busy, onClose, onSave, onUnauthorized }: {
  target: DecisionTarget; unavailable: boolean; busy: boolean; onClose: () => void;
  onSave: (target: DecisionTarget, input: DecisionInput) => Promise<void>; onUnauthorized: () => void;
}) {
  const [outcome, choose] = useState<ToolVerificationOutcome>();
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const noteId = useId();
  const continuing = target.action === 'continue_read_only';
  const title = continuing ? '确认继续只读整理' : target.terminal ? '保存原操作的核对记录' : '确认按结果未确认结束任务';
  const choices: ToolVerificationOutcome[] = continuing ? ['applied', 'not_applied'] : ['applied', 'not_applied', 'unresolved'];
  const noteRequired = outcome !== undefined && outcome !== 'unresolved';

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!outcome || busy || unavailable) return;
    const value = note.trim();
    if (noteRequired && !value) { setError('请用简短说明记录看到的结果。'); return; }
    setError('');
    try {
      await onSave(target, { action: target.action, outcome, ...(value ? { note: value } : {}) });
      onClose();
    } catch (failure) { setError(viewError(failure, onUnauthorized)); }
  }

  return <Dialog title={title} onClose={onClose} busy={busy}>
    <form className="panel-body form" onSubmit={event => void save(event)}>
      <p className={continuing || target.terminal ? 'quiet' : 'alert'}>{continuing ?
        '模型只会在同一个云浏览器内查看结果和整理报告。原写操作保留为历史记录，后续执行限于只读。' : target.terminal ?
          '为已结束的任务保存人工观察。整项任务的结果保留为未确认。' : '结束原任务并申请释放原云浏览器。整项任务的结果保留为未确认。'}</p>
      <fieldset className="verification-outcomes" disabled={busy || unavailable}>
        <legend>人工观察结果</legend>
        {choices.map((option, index) => <label key={option}>
          <input type="radio" name="verification-outcome" checked={option === outcome} value={option} required
            onChange={() => { choose(option); setError(''); }} data-initial-focus={index === 0 ? true : undefined} />
          {outcomeLabels[option]}
        </label>)}
      </fieldset>
      <div className="field">
        <label htmlFor={noteId}>观察说明{noteRequired ? '（必填）' : '（可选）'}</label>
        <textarea id={noteId} className="verification-note" value={note} onChange={event => setNote(event.target.value)} name="note"
          maxLength={500} required={noteRequired} disabled={busy || unavailable} aria-describedby={`${noteId}-hint`} />
        <small className="field-note" id={`${noteId}-hint`}>{continuing ? '说明会作为管理员观察交给本次任务的模型。' : '说明与本次核对记录一同保存。'}最多 500 字符。</small>
      </div>
      <ErrorBanner message={unavailable ? '原操作状态已变化，请关闭对话框后重新读取。' : error} />
      <div className="resource-actions">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="submit" className={continuing || target.terminal ? 'btn primary' : 'btn resource-danger'} disabled={busy || unavailable || !outcome}>
          {busy ? '正在提交…' : continuing ? '确认继续只读整理' : target.terminal ? '保存记录' : '确认结束任务'}
        </button>
      </div>
    </form>
  </Dialog>;
}

const datetime = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
function dateText(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : datetime.format(date);
}

export function TaskVerificationPanel({ state, waiting, terminal, canView, disabled, onUnauthorized }: {
  state: ReturnType<typeof useTaskVerification>; waiting: boolean; terminal: boolean; canView: boolean; disabled: boolean; onUnauthorized: () => void;
}) {
  const [target, setTarget] = useState<DecisionTarget>();
  const { record, readError, loading, busy } = state;
  if (!waiting && !record) return null;
  const decision = record?.decision;
  const canDecide = (waiting || terminal) && !disabled && !busy && !readError && !decision;
  const canContinue = waiting && !terminal && record?.canContinue;
  const canClose = (waiting || terminal) && record?.canClose;
  function begin(action: ToolVerificationAction) {
    if (record) setTarget({ action, callId: record.callId, revision: record.revision, terminal });
  }
  return <section className="detail-block task-verification" aria-label="核对原操作">
    <div className="actions"><h3>核对原操作</h3>
      <span className={`tag ${decision ? '' : 'warn'}`}>{decision ? '已记录人工核对' : '写操作结果待核实'}</span>
    </div>
    {record ? <dl className="facts verification-facts">
      <div><dt>原操作工具</dt><dd><code>{record.tool}</code></dd></div>
      <div><dt>原调用编号</dt><dd><code>{record.callId}</code></dd></div>
      <div><dt>发起时间</dt><dd>{dateText(record.createdAt)}</dd></div>
    </dl> : null}
    {decision ? <div className="verification-receipt">
      <p className="quiet"><strong>{outcomeLabels[decision.outcome]}</strong></p>
      {decision.note ? <p className="text-block">{decision.note}</p> : null}
      <p className="quiet">管理员 {decision.actorId} · {dateText(decision.decidedAt)}</p>
      <p className="quiet" role="status">{decision.action === 'close' ? (terminal ? '核对记录已保存。' : '已请求结束原任务。浏览器释放进度见下方。') :
        '已授权只读整理。可查看执行动态与任务结果。'}</p>
    </div> : <>
      {!readError && loading ? <p className="quiet" role="status">正在读取原操作记录…</p> : null}
      {waiting && record && !readError ? <p className="quiet">{canView ? '在下方生成云浏览器的只读观看链接，核对原操作在目标页面上的效果。' :
        '当前云会话没有可用的观看入口。可记录已观察到的结果，或按未确认结束任务。'}</p> : null}
      {terminal && canClose ? <p className="quiet">任务已结束。仍可为原操作保存人工核对记录。</p> : null}
      {waiting && record && !readError && !canContinue && canClose ? <p className="quiet">当前会话可结束并保留人工观察记录。</p> : null}
      <div className="actions">
        {canContinue ? <button type="button" className="btn primary" disabled={!canDecide} onClick={() => begin('continue_read_only')}>继续只读整理</button> : null}
        {canClose ? <button type="button" className={terminal ? 'btn primary' : 'btn danger'} disabled={!canDecide} onClick={() => begin('close')}>
          {terminal ? '保存核对记录' : '按未确认结束任务'}</button> : null}
        {waiting || canClose ? <button type="button" className="btn" disabled={busy} onClick={state.refresh}>刷新核对状态</button> : null}
      </div>
    </>}
    <ErrorBanner message={readError} />
    {target ? <DecisionDialog target={target} unavailable={Boolean(disabled || target.terminal !== terminal || readError || decision || !record ||
      record.callId !== target.callId || record.revision !== target.revision ||
      (target.action === 'continue_read_only' ? !canContinue : !canClose))}
      busy={busy} onClose={() => setTarget(undefined)} onSave={state.decide} onUnauthorized={onUnauthorized} /> : null}
  </section>;
}
