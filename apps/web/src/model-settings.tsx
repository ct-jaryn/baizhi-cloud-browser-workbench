import { useRef, useState } from 'react';
import { isModelUnitPrice, normalizeModelCny } from '../../../packages/contracts/model-pricing.js';
import type { ModelPricing } from '../../../packages/contracts/model-pricing.js';
import type { ModelConnection, ModelConnectionInput } from '../../../packages/domain/model-settings/index.js';
import { ApiError, request } from './api';
import { useFeature } from './features';
import { Editor, ErrorBanner, useLibraryRead } from './library-controls';
import type { LibraryProps } from './library-controls';
import { Empty, PanelHeading, Tag, timeText } from './task-view';
import './model-settings.css';

const modelsPath = '/api/models';
const pathFor = (id: string) => modelsPath + '/' + encodeURIComponent(id);
const number = new Intl.NumberFormat('zh-CN');
type Action = { kind: 'create' } | { kind: 'edit' | 'archive' | 'restore' | 'delete' | 'test'; connection: ModelConnection };
type TestResult = { ok: true; latencyMs: number; message: string };

function normalizedEndpoint(value: string) {
  try {
    const url = new URL(value);
    url.pathname = url.pathname.replace(/\/+$/, '');
    if (!url.pathname.endsWith('/chat/completions')) url.pathname = url.pathname.replace(/\/$/, '') + '/chat/completions';
    return url.href;
  } catch { return value; }
}

function pricingUpdate(form: FormData, current?: ModelPricing): ModelPricing | null | undefined {
  const input = String(form.get('inputCnyPerMillion') ?? '').trim();
  const output = String(form.get('outputCnyPerMillion') ?? '').trim();
  if (!input && !output) return current ? null : undefined;
  if (!input || !output) throw new ApiError('请同时填写输入和输出单价，或将两项清空。', 400, 'model_pricing_incomplete');
  if (!isModelUnitPrice(input) || !isModelUnitPrice(output)) {
    throw new ApiError('单价须为 0 到 1,000,000 元，最多六位小数。', 400, 'model_pricing_invalid');
  }
  const pricing = { inputCnyPerMillion: normalizeModelCny(input), outputCnyPerMillion: normalizeModelCny(output) };
  if (current && pricing.inputCnyPerMillion === current.inputCnyPerMillion && pricing.outputCnyPerMillion === current.outputCnyPerMillion) return undefined;
  return pricing;
}

function ModelEditor({ connection, onClose, onSaved, onUnauthorized }: LibraryProps & {
  connection?: ModelConnection; onClose: () => void; onSaved: () => void;
}) {
  const [clearCredential, setClearCredential] = useState(false);
  // 内部形态不维护单价：字段隐藏，保存时也不再写入价格快照。
  const billing = useFeature('billing');
  async function save(form: FormData) {
    const endpoint = String(form.get('endpoint') ?? '').trim();
    const maxContextTokens = Number(form.get('maxContextTokens'));
    const tokenBudget = Number(form.get('tokenBudget'));
    const requestMaxTokens = Number(form.get('requestMaxTokens'));
    const apiKey = String(form.get('apiKey') ?? '').trim();
    const changed = !connection || normalizedEndpoint(endpoint) !== connection.endpoint;
    if (connection?.credentialConfigured && changed && !apiKey && !clearCredential) {
      throw new ApiError('更换模型地址时，请填写新凭据或选择清除已保存的凭据。', 400, 'model_endpoint_credential_required');
    }
    if (requestMaxTokens >= maxContextTokens || requestMaxTokens > tokenBudget) {
      throw new ApiError('单次输出上限须小于上下文上限，且不超过任务总预算。', 400, 'model_connection_invalid');
    }
    const pricing = billing ? pricingUpdate(form, connection?.pricing) : undefined;
    const input: Partial<ModelConnectionInput> = {
      name: String(form.get('name') ?? '').trim(), model: String(form.get('model') ?? '').trim(),
      vision: form.has('vision'), maxContextTokens, tokenBudget, requestMaxTokens,
      ...(changed ? { endpoint } : {}),
      ...(clearCredential ? { apiKey: null } : apiKey ? { apiKey } : {}),
      ...(pricing === undefined ? {} : { pricing }),
    };
    return request(connection ? pathFor(connection.id) : modelsPath, {
      method: connection ? 'PATCH' : 'POST',
      body: connection ? { ...input, expectedRevision: connection.revision } : input,
    });
  }

  return <Editor title={connection ? '编辑模型连接' : '添加模型连接'} action="保存" onClose={onClose} onDone={onSaved}
    onUnauthorized={onUnauthorized} submit={save}>
    <label className="field"><span>连接名称</span><input name="name" defaultValue={connection?.name} maxLength={120} required data-initial-focus /></label>
    <label className="field"><span>模型地址</span><input name="endpoint" type="url" defaultValue={connection?.endpoint} required maxLength={2048}
      placeholder="https://api.example.com/v1" /></label>
    <label className="field"><span>模型名称</span><input name="model" defaultValue={connection?.model} required maxLength={256} /></label>
    <label className="field"><span>API 凭据</span><input name="apiKey" type="password" disabled={clearCredential} maxLength={8192}
      autoComplete="new-password" placeholder={connection?.credentialConfigured ? '留空保留已保存的凭据' : '可稍后填写'} /></label>
    {connection?.credentialConfigured ? <label className="model-settings-checkbox">
      <input type="checkbox" checked={clearCredential} onChange={event => setClearCredential(event.target.checked)} />清除已保存的凭据
    </label> : null}
    <div className="model-settings-limits">
      <label className="field"><span>上下文上限</span><input name="maxContextTokens" type="number" required min={1024} max={1000000}
        defaultValue={connection?.maxContextTokens ?? 128000} step={1} /></label>
      <label className="field"><span>任务总预算</span><input name="tokenBudget" type="number" required min={1000} max={500000}
        defaultValue={connection?.tokenBudget ?? 30000} step={1} /></label>
      <label className="field"><span>单次输出上限</span><input name="requestMaxTokens" type="number" required min={1} max={1600}
        defaultValue={connection?.requestMaxTokens ?? 1600} step={1} /></label>
    </div>
    {billing ? <fieldset className="model-settings-prices">
      <legend>模型单价（元 / 百万 Token）</legend>
      <div className="model-settings-price-fields">
        <label className="field"><span>输入单价</span><input name="inputCnyPerMillion" type="text" inputMode="decimal"
          maxLength={14} defaultValue={connection?.pricing?.inputCnyPerMillion} /></label>
        <label className="field"><span>输出单价</span><input name="outputCnyPerMillion" type="text" inputMode="decimal"
          maxLength={14} defaultValue={connection?.pricing?.outputCnyPerMillion} /></label>
      </div>
      <small className="field-note">{connection?.pricing ? '两项留空后保存可清除单价。' : '选填。输入和输出单价须同时填写。'}</small>
    </fieldset> : null}
    <label className="model-settings-checkbox"><input name="vision" type="checkbox" defaultChecked={connection?.vision ?? false} />支持图片理解</label>
  </Editor>;
}

const confirmations = {
  archive: { title: '归档模型连接', button: '确认归档' },
  restore: { title: '恢复模型连接', button: '确认恢复' },
  delete: { title: '删除模型连接', button: '确认删除' },
  test: { title: '测试模型连接', button: '发送测试请求' },
} as const;

function ConfirmModelAction({ kind, connection, onClose, onDone, onUnauthorized }: LibraryProps & {
  kind: keyof typeof confirmations; connection: ModelConnection; onClose: () => void; onDone: (notice: string) => void;
}) {
  const notice = useRef('');
  const config = confirmations[kind];
  async function submit() {
    const revision = connection.revision;
    const path = pathFor(connection.id);
    if (kind === 'test') {
      const result = await request<TestResult>(path + '/test', { body: { expectedRevision: revision, confirmed: true } });
      notice.current = `「${connection.name}」连接测试通过，耗时 ${number.format(result.latencyMs)} 毫秒。`;
      return;
    }
    if (kind === 'delete') {
      await request(path + '?revision=' + revision, { method: 'DELETE' });
      notice.current = '已删除模型连接。';
      return;
    }
    await request(path + '/archive', { body: { expectedRevision: revision, archived: kind === 'archive' } });
    notice.current = kind === 'archive' ? '已归档模型连接。' : '已恢复模型连接。';
  }
  const message = {
    archive: `归档「${connection.name}」后，任务将无法选用该连接。凭据会保留，以便恢复。`,
    restore: `恢复「${connection.name}」。连接仍须通过地址和凭据检查才能选用。`,
    delete: `永久删除「${connection.name}」及其已保存的凭据？引用该连接的任务可能无法继续。`,
    test: `向「${connection.name}」发送一次简短聊天请求。服务商可能计入模型用量。`,
  }[kind];
  return <Editor title={config.title} action={config.button} onClose={onClose} onDone={() => onDone(notice.current)}
    onUnauthorized={onUnauthorized} submit={submit}>
    <p className="quiet">{message}</p>
  </Editor>;
}

export function ModelSettings({ onUnauthorized, onChanged }: LibraryProps & { onChanged?: () => void }) {
  const billing = useFeature('billing');
  const [version, setVersion] = useState(0);
  const [action, setAction] = useState<Action>();
  const [notice, setNotice] = useState('');
  const result = useLibraryRead<{ models: ModelConnection[] }>(modelsPath, version, onUnauthorized);
  const connections = result?.data?.models ?? [];
  const refresh = () => setVersion(value => value + 1);
  const close = () => setAction(undefined);
  const done = (message: string) => { close(); setNotice(message); refresh(); onChanged?.(); };
  const unavailable = !result?.data || Boolean(result.error);

  return <section className="panel model-settings">
    <PanelHeading title="模型连接"><div className="actions">
      <button type="button" className="btn button-icon" aria-label="刷新模型连接" title="刷新模型连接" onClick={refresh}>⟳</button>
      <button type="button" className="btn primary" disabled={unavailable} onClick={() => setAction({ kind: 'create' })}>添加模型连接</button>
    </div></PanelHeading>
    {result?.error || notice ? <div className="panel-body resources-feedback">
      <ErrorBanner message={result?.error} />
      {notice ? <p className="quiet" role="status">{notice}</p> : null}
    </div> : null}
    {connections.length ? <ul className="resource-list model-settings-list">{connections.map(connection => <li key={connection.id} className="model-settings-row">
      <div className="model-settings-description">
        <div className="model-settings-name"><strong>{connection.name}</strong>
          <Tag badge={connection.archived ? { label: '已归档', tone: 'neutral' } : connection.selectable ? { label: '可选用', tone: 'ok' }
            : { label: connection.credentialConfigured ? '连接不可用' : '待填写凭据', tone: 'warn' }} />
        </div>
        <span>{connection.model} · {connection.vision ? '支持图片理解' : '文本模型'}</span>
        <span className="mono">{connection.endpoint}</span>
        <span>上下文 {number.format(connection.maxContextTokens)} · 总预算 {number.format(connection.tokenBudget)} · 单次输出 {number.format(connection.requestMaxTokens)}</span>
        {billing ? <span>{connection.pricing ? `单价（元 / 百万 Token） · 输入 ${connection.pricing.inputCnyPerMillion} / 输出 ${connection.pricing.outputCnyPerMillion}` :
          '未设置单价'}</span> : null}
        <small>更新于 {timeText(connection.updatedAt)}</small>
      </div>
      <div className="model-settings-actions">
        {!connection.archived ? <button type="button" className="btn" disabled={unavailable || !connection.selectable}
          onClick={() => setAction({ kind: 'test', connection })}>测试连接</button> : null}
        <button type="button" className="btn" disabled={unavailable} onClick={() => setAction({ kind: 'edit', connection })}>编辑</button>
        <button type="button" className="btn" disabled={unavailable}
          onClick={() => setAction({ kind: connection.archived ? 'restore' : 'archive', connection })}>{connection.archived ? '恢复' : '归档'}</button>
        <button type="button" className="btn danger" disabled={unavailable} onClick={() => setAction({ kind: 'delete', connection })}>删除</button>
      </div>
    </li>)}</ul> : <Empty title={result?.error ? '模型连接暂不可用' : result ? '暂无模型连接' : '正在查询模型连接…'} />}
    {action?.kind === 'create' || action?.kind === 'edit' ? <ModelEditor connection={action.kind === 'edit' ? action.connection : undefined}
      onClose={close} onUnauthorized={onUnauthorized} onSaved={() => done(action.kind === 'create' ? '已添加模型连接。' : '已保存模型连接。')} /> : null}
    {action && action.kind !== 'create' && action.kind !== 'edit' ? <ConfirmModelAction kind={action.kind} connection={action.connection}
      onClose={close} onUnauthorized={onUnauthorized} onDone={done} /> : null}
  </section>;
}
