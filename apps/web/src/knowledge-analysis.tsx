import { useEffect, useId, useRef, useState } from 'react';
import type { KnowledgeAnalysis as Analysis } from '../../../packages/contracts/index.js';
import type { ModelConnection } from '../../../packages/domain/model-settings/index.js';
import { ApiError, request } from './api';
import type { ServiceStatus } from './api';
import { ErrorBanner, useLibraryRead, viewError } from './library-controls';

type ModelOption = Pick<ModelConnection, 'id' | 'revision' | 'name' | 'model'>;
type AnalysisRequest = { requestId: string; text: string; modelId?: string; modelRevision?: number };
type Attempt = { body: AnalysisRequest; sourceRevision: number; editor: symbol; documentRevision?: number; modelLabel: string };
type Receipt = { attempt: Attempt; analysis?: Analysis };
export type AnalysisReceipts = Map<string, Receipt>;
type AnalysisResponse = { analysis: Analysis };

const inputLimit = 50_000;
const statusText: Record<Analysis['status'], string> = {
  queued: '等待整理', running: '正在整理', ready: '整理预览已就绪', failed: '整理失败',
  cancelled: '整理已停止', unknown: '整理结果未确认', expired: '整理预览已过期',
};
const failureText: Record<string, string> = {
  knowledge_analysis_input_too_large: '所选模型无法处理这段正文的长度。请缩短正文或选择其他模型。',
  knowledge_analysis_output_invalid: '模型未返回包含三个必需章节的 Markdown。可重新整理。',
  knowledge_analysis_output_truncated: '模型回复超出长度限制，本次没有完整预览。请缩短正文或选择其他模型。',
  knowledge_analysis_timeout: '等待模型回复超时。可重新整理。',
  knowledge_analysis_model_failed: '模型调用失败。请检查模型连接后重新整理。',
  knowledge_analysis_unconfirmed: '整理中断，生成结果未保存。可重新整理当前正文。',
  knowledge_analysis_expired: '整理预览已过期。可重新整理当前正文。',
  model_connection_stale: '模型连接版本已变化，请重新选用连接。',
  model_connection_changed: '模型连接版本已变化，请重新选用连接。',
  model_connection_not_found: '原模型连接已无法使用，请重新选用连接。',
  model_unavailable: '当前模型不可用，请检查运行配置或选择其他连接。',
};
const running = (analysis?: Analysis) => analysis?.status === 'queued' || analysis?.status === 'running';
const modelValue = (model: ModelOption) => `${model.id}:${model.revision}`;
const modelLabel = (model: ModelOption) => `${model.name} · ${model.model}`;
const modelError = (code: string) => ['model_connection_stale', 'model_connection_changed', 'model_connection_not_found', 'model_unavailable'].includes(code);

function uncertainReceipt(error: unknown) {
  return !(error instanceof ApiError) || error.status < 400 || error.status === 408 || error.status === 429 || error.status >= 500 && !modelError(error.code);
}

export function KnowledgeAnalysis({ projectPath, scope, receipts, documentRevision, opening, content, sourceRevision, limit, onApply, onUnauthorized }: {
  projectPath: string; scope: string; receipts: AnalysisReceipts; documentRevision?: number;
  opening: boolean; content: string; sourceRevision: number; limit: number;
  onApply: (text: string, expectedRevision: number) => void; onUnauthorized: () => void;
}) {
  const path = projectPath + '/analyses';
  const modelId = useId();
  const modelNoticeId = useId();
  const [editor] = useState(() => Symbol());
  const [receipt, setReceipt] = useState(() => receipts.get(scope));
  const [opened, setOpened] = useState(opening || Boolean(receipt && (!receipt.analysis || running(receipt.analysis))));
  const [loadModels, setLoadModels] = useState(opened);
  const [settingsVersion, refreshSettings] = useState(0);
  const [model, setModel] = useState<ModelOption>();
  const [reselectModel, setReselectModel] = useState(false);
  const status = useLibraryRead<ServiceStatus>(loadModels ? '/api/status' : null, settingsVersion, onUnauthorized);
  const service = status?.data;
  const deploymentModel = service?.deploymentModelConfigured ?? service?.modelConfigured;
  const modelSettings = service?.modelSettingsConfigured ?? (service?.deploymentModelConfigured === false && service.modelConfigured);
  const models = useLibraryRead<{ models: ModelOption[] }>(modelSettings ? '/api/models/selectable' : null, settingsVersion, onUnauthorized);
  const options = models?.data?.models ?? [];
  const choice = model ? options.find(option => modelValue(option) === modelValue(model)) : undefined;
  const staleChoice = Boolean(model && (!choice || reselectModel));
  const modelReady = !status?.error && (model ? Boolean(choice && !staleChoice && !models?.error) : deploymentModel === true);

  const [sending, setSending] = useState(false);
  const [checking, setChecking] = useState(false);
  const [pollPaused, setPollPaused] = useState(false);
  const [pollVersion, refreshPoll] = useState(0);
  const [expiredId, setExpiredId] = useState<string>();
  const [appliedId, setAppliedId] = useState<string>();
  const [error, setError] = useState('');
  const submission = useRef<AbortController>(null);
  useEffect(() => () => submission.current?.abort(), []);

  const analysis = receipt?.analysis;
  const pendingReceipt = analysis ? undefined : receipt?.attempt;
  const pollingId = running(analysis) ? analysis?.id : undefined;
  useEffect(() => {
    if (!pollingId) return;
    const id = pollingId;
    const initial = receipts.get(scope);
    if (!initial || initial.analysis?.id !== id) return;
    let current = initial;
    const target = path + '/' + encodeURIComponent(id);
    const controller = new AbortController();
    const deadline = Date.now() + 90_000;
    let timer: number | undefined;
    let errors = 0;
    function update(analysis: Analysis) {
      if (receipts.get(scope) !== current) return false;
      current = { ...current, analysis };
      receipts.set(scope, current);
      setReceipt(current);
      return true;
    }
    function schedule() {
      if (Date.now() + 2_500 >= deadline) { setPollPaused(true); return; }
      timer = window.setTimeout(() => void read(), 2_500);
    }
    async function read() {
      const remaining = deadline - Date.now();
      if (remaining <= 0) { setPollPaused(true); return; }
      setChecking(true);
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(remaining, 10_000))]);
        const { analysis } = await request<AnalysisResponse>(target, { signal });
        if (controller.signal.aborted) return;
        if (analysis.id !== id) throw new Error('Unexpected analysis');
        errors = 0;
        setError('');
        if (update(analysis) && running(analysis)) schedule();
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && [404, 410].includes(failure.status) && current.analysis) {
          update({ ...current.analysis, status: 'expired', text: undefined });
          return;
        }
        setError(viewError(failure, onUnauthorized));
        if (++errors < 3 && uncertainReceipt(failure)) schedule();
        else setPollPaused(true);
      } finally {
        if (!controller.signal.aborted) setChecking(false);
      }
    }
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [onUnauthorized, path, pollingId, pollVersion, receipts, scope]);

  const expiresAt = analysis?.expiresAt ? Date.parse(analysis.expiresAt) : NaN;
  const analysisId = analysis?.id;
  const failureCode = analysis?.errorCode;
  useEffect(() => {
    if (!failureCode || !modelError(failureCode)) return;
    setReselectModel(true);
    refreshSettings(version => version + 1);
  }, [analysisId, failureCode]);
  useEffect(() => {
    if (!analysisId || !Number.isFinite(expiresAt)) return;
    const timer = window.setTimeout(() => setExpiredId(analysisId), Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [analysisId, expiresAt]);

  const expired = Boolean(analysis && (analysis.status === 'expired' || expiredId === analysis.id || expiresAt <= Date.now()));
  const currentStatus = expired ? 'expired' : analysis?.status;
  const output = currentStatus === 'ready' ? analysis?.text : undefined;
  const applied = Boolean(analysis && appliedId === analysis.id);
  const original = receipt?.attempt;
  const sourceChanged = Boolean(original && (original.body.text !== content || original.documentRevision !== documentRevision ||
    original.editor === editor && original.sourceRevision !== sourceRevision));
  const usableSource = content.trim().length > 0 && content.length <= inputLimit;
  const eligible = !sending && !running(analysis) && (Boolean(pendingReceipt) || usableSource && modelReady);

  async function send() {
    if (!eligible || submission.current) return;
    const current = receipts.get(scope);
    if (receipt !== current) { setReceipt(current); return; }
    const attempt = pendingReceipt ?? {
      body: { requestId: crypto.randomUUID(), text: content, ...(choice ? { modelId: choice.id, modelRevision: choice.revision } : {}) },
      editor, documentRevision, sourceRevision, modelLabel: choice ? modelLabel(choice) : '部署默认模型',
    };
    const controller = new AbortController();
    submission.current = controller;
    const sent = { attempt };
    receipts.set(scope, sent);
    setReceipt(sent);
    setSending(true);
    setError('');
    setPollPaused(false);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      const { analysis } = await request<AnalysisResponse>(path, { body: attempt.body, signal });
      if (controller.signal.aborted || receipts.get(scope) !== sent) return;
      if (!analysis?.id) throw new Error('Missing analysis receipt');
      const confirmed = { attempt, analysis };
      receipts.set(scope, confirmed);
      setReceipt(confirmed);
    } catch (failure) {
      if (controller.signal.aborted || receipts.get(scope) !== sent) return;
      if (!uncertainReceipt(failure)) {
        receipts.delete(scope);
        setReceipt(undefined);
      }
      setError(failure instanceof ApiError && Object.hasOwn(failureText, failure.code) ? failureText[failure.code] : viewError(failure, onUnauthorized));
      if (failure instanceof ApiError && modelError(failure.code)) {
        setReselectModel(Boolean(attempt.body.modelId));
        refreshSettings(version => version + 1);
      }
    } finally {
      if (!controller.signal.aborted) {
        submission.current = null;
        setSending(false);
      }
    }
  }

  const modelNotice = status?.error ? '暂时无法读取模型配置。' : !service ? '正在读取模型配置…' :
    staleChoice ? '已选模型连接不可用或已更新，请重新选择。' : models?.error ? '暂时无法读取已保存的模型连接。' :
      modelSettings && !models ? '正在读取已保存的模型连接…' : !deploymentModel && options.length ? '请选择本次整理使用的模型连接。' :
        !deploymentModel ? '请先在运行配置中添加可用的模型连接。' : '';
  const resultFailure = failureCode && Object.hasOwn(failureText, failureCode) ? failureText[failureCode] : '';
  return <details className="knowledge-analysis" open={opened} onToggle={event => {
    setOpened(event.currentTarget.open);
    if (event.currentTarget.open) setLoadModels(true);
  }}>
    <summary>AI 整理</summary>
    <div className="knowledge-analysis-controls">
      <p className="quiet">发送当前正文到所选模型，生成包含「摘要」「关键要点」「详细内容」的 Markdown 预览。</p>
      <div className="field">
        <label htmlFor={modelId}>整理模型</label>
        <select id={modelId} className="btn" value={staleChoice ? 'stale' : model ? modelValue(model) : ''} disabled={sending || Boolean(pendingReceipt) || running(analysis)}
          aria-describedby={modelNotice ? modelNoticeId : undefined}
          onChange={event => { setModel(options.find(option => modelValue(option) === event.target.value)); setReselectModel(false); }}>
          <option value="" disabled={!deploymentModel}>{deploymentModel ? '使用部署默认模型' : '选择已保存的模型连接'}</option>
          {staleChoice ? <option value="stale" disabled>{model?.name}（请重新选择）</option> : null}
          {options.map(option => <option key={modelValue(option)} value={modelValue(option)}>{modelLabel(option)}</option>)}
        </select>
      </div>
      {modelNotice ? <p className="quiet" id={modelNoticeId}>{modelNotice}
        {status?.error || models?.error ? <> <button type="button" className="btn text" onClick={() => refreshSettings(version => version + 1)}>重新读取配置</button></> : null}
        {service && !deploymentModel && !options.length ? <> <a href="#/status" target="_blank" rel="noopener noreferrer">查看运行配置</a></> : null}
      </p> : null}
      {pendingReceipt && !sending ? <p className="quiet">上次请求尚未确认。重试将使用原正文和原模型（{pendingReceipt.modelLabel}）。</p> : null}
      {sending || running(analysis) ? <p className="quiet">关闭后，可在此页重新打开同一编辑器查看整理状态。</p> : null}
      <div className="actions">
        <button className="btn" type="button" disabled={!eligible} onClick={() => void send()}>
          {sending ? '正在提交…' : pendingReceipt ? '重试原整理请求' : analysis ? '重新发送正文并整理' : '发送正文并整理'}
        </button>
        {running(analysis) ? <button className="btn text" type="button" disabled={checking} onClick={() => {
          setPollPaused(false);
          refreshPoll(version => version + 1);
        }}>刷新整理状态</button> : null}
        {usableSource && !pendingReceipt ? <span className="quiet">{content.length.toLocaleString('zh-CN')} 字符</span> : null}
      </div>
      {!content.trim() && !pendingReceipt ? <p className="quiet">请先填写或导入正文。</p> : null}
      {content.length > inputLimit && !pendingReceipt ? <p className="quiet">当前正文超过 50,000 字符，请缩短后再整理。</p> : null}
      <ErrorBanner message={error} />
      {currentStatus ? <p role="status" className="quiet">{statusText[currentStatus]}</p> : null}
      {pollPaused && running(analysis) ? <p className="quiet">已暂停自动查询，可点击「刷新整理状态」。</p> : null}
      {currentStatus && currentStatus !== 'expired' && failureCode ? <p className="quiet">{resultFailure || <>处理结果 <code>{failureCode}</code></>}</p> : null}
      {output ? <>
        <pre tabIndex={0} aria-label="AI 整理 Markdown 预览">{output}</pre>
        {applied ? <p role="status" className="quiet">整理结果已替换草稿正文，请检查后保存。</p> :
          sourceChanged ? <p className="quiet">文档或正文已修改，原整理结果无法应用到当前草稿。可重新整理当前正文。</p> : null}
        {output.length > limit ? <p className="quiet">整理结果超过文档长度上限。</p> : null}
        <div className="actions"><button className="btn" type="button" disabled={sourceChanged || applied || output.length > limit}
          onClick={() => {
            if (!analysis || sourceChanged || applied || expiresAt <= Date.now() || output.length > limit) return;
            onApply(output, sourceRevision);
            setAppliedId(analysis.id);
          }}>替换草稿正文</button></div>
      </> : null}
      {currentStatus === 'ready' && !output ? <p className="quiet">本次整理未返回可用正文。</p> : null}
    </div>
  </details>;
}
