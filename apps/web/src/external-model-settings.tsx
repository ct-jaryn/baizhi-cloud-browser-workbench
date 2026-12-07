import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { DelegatedModelSelection, WorkspaceExternalModelSettings } from '../../../packages/contracts/external-model.js';
import { ApiError, errorText, request } from './api';
import { useFeature } from './features';
import type { ServiceStatus } from './api';
import type { LibraryProps } from './library-controls';
import { Dialog, ErrorBanner } from './library-controls';
import { Empty, PanelHeading, timeText } from './task-view';

const path = '/api/settings/external-model';
type ExternalModelResponse = { externalModel: WorkspaceExternalModelSettings };
type ModelChoice = DelegatedModelSelection & { name: string; model: string };
type ModelCatalog = { deploymentConfigured: boolean; models: ModelChoice[] };
type ModelSettingsPatch = { enabled: boolean; model?: DelegatedModelSelection | null };

const deploymentOption = 'deployment';
const modelOption = (model: DelegatedModelSelection | null) => model ? `${model.id}:${model.revision}` : deploymentOption;
const modelLabel = (model: ModelChoice) => `${model.name} · ${model.model} · 第 ${model.revision} 版`;

async function readModelCatalog(signal: AbortSignal): Promise<ModelCatalog> {
  const service = await request<ServiceStatus>('/api/status', { signal });
  const deploymentConfigured = service.deploymentModelConfigured ?? service.modelConfigured;
  const settingsConfigured = service.modelSettingsConfigured ?? (service.deploymentModelConfigured === false && service.modelConfigured);
  if (!settingsConfigured) return { deploymentConfigured, models: [] };
  const result = await request<{ models: ModelChoice[] }>('/api/models/selectable', { signal });
  if (!Array.isArray(result.models)) throw new Error('Missing selectable models');
  return { deploymentConfigured, models: result.models };
}

export function ExternalModelSettings({ onUnauthorized }: LibraryProps) {
  // 内部自用形态不开启外部模型委托。
  const onboarding = useFeature('onboarding');
  if (!onboarding) return null;
  const [settings, setSettings] = useState<WorkspaceExternalModelSettings>();
  const [catalog, setCatalog] = useState<ModelCatalog>();
  const [catalogError, setCatalogError] = useState('');
  const [selection, setSelection] = useState<DelegatedModelSelection | null>();
  const [reading, setReading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [requiresRead, setRequiresRead] = useState(false);
  const [confirmation, setConfirmation] = useState<{ patch: ModelSettingsPatch; label: string }>();
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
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
    readingRef.current = true;
    setReading(true);
    setError('');
    setNotice('');
    setCatalog(undefined);
    setCatalogError('');
    try {
      const [settingsRead, modelRead] = await Promise.allSettled([
        request<ExternalModelResponse>(path, { signal: controller.signal }),
        readModelCatalog(AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)])),
      ]);
      if (controller.signal.aborted || version !== readVersion.current || !mounted.current) return;
      if (settingsRead.status === 'rejected') throw settingsRead.reason;
      const result = settingsRead.value;
      if (!result?.externalModel) throw new Error('Missing external model settings');
      setSettings(result.externalModel);
      setSelection(undefined);
      setRequiresRead(false);
      setNotice('已读取服务器当前设置。');
      if (modelRead.status === 'fulfilled') setCatalog(modelRead.value);
      else if (modelRead.reason instanceof ApiError && modelRead.reason.status === 401) onUnauthorized();
      else setCatalogError('无法读取可选模型及部署默认状态。请刷新后核对。');
    } catch (failure) {
      if (controller.signal.aborted || version !== readVersion.current || !mounted.current) return;
      if (failure instanceof ApiError && failure.status === 401) onUnauthorized();
      else if (failure instanceof ApiError && failure.status === 403) setError('只有工作台管理员可以查看外部模型委托设置。');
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

  function openConfirmation(patch: ModelSettingsPatch, label: string) {
    setConfirmed(false);
    setConfirmation({ patch, label });
  }

  function requireLatest(message: string) {
    setRequiresRead(true);
    setConfirmation(undefined);
    setConfirmed(false);
    setError(message);
  }

  async function save(patch: ModelSettingsPatch, event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const current = settings;
    const { enabled } = patch;
    if (!current || inFlight.current || readingRef.current || requiresRead || enabled && !confirmed) return;
    inFlight.current = true;
    readController.current?.abort();
    const controller = new AbortController();
    saveController.current = controller;
    const timeout = AbortSignal.timeout(12_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await request<ExternalModelResponse>(path, {
        method: 'PATCH', body: { ...patch, expectedRevision: current.revision }, signal,
      });
      if (controller.signal.aborted || !mounted.current) return;
      if (!result?.externalModel) throw new Error('Missing external model settings');
      setSettings(result.externalModel);
      setSelection(undefined);
      setRequiresRead(false);
      setConfirmation(undefined);
      setConfirmed(false);
      setNotice(enabled === current.enabled ? '委托模型已保存。' : enabled ? '外部模型委托已启用。' : '外部模型委托已关闭。');
    } catch (failure) {
      if (controller.signal.aborted || !mounted.current) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onUnauthorized();
      } else if (failure instanceof ApiError && failure.code === 'workspace_external_model_changed') {
        requireLatest('外部模型委托设置已被其他操作修改。请读取最新设置后，再确认是否更改。');
      } else if (failure instanceof ApiError && (failure.code === 'model_connection_changed' || failure.code === 'model_connection_not_found' ||
          failure.code === 'model_unavailable')) {
        requireLatest('委托模型已变化或当前不可用。请读取最新设置后重新选择。');
      } else if (failure instanceof ApiError && failure.status === 403) {
        requireLatest('只有工作台管理员可以修改外部模型委托设置。请读取最新设置后确认当前状态。');
      } else if (timeout.aborted || !(failure instanceof ApiError) || failure.status >= 500 || failure.status === 408) {
        requireLatest('保存结果待确认。请读取最新设置核对当前状态，再决定是否更改。');
      } else setError(errorText(failure));
    } finally {
      inFlight.current = false;
      if (mounted.current) setSaving(false);
      if (saveController.current === controller) saveController.current = null;
    }
  }

  const busy = reading || saving;
  const bound = settings?.model ?? null;
  const selected = selection === undefined ? bound : selection;
  const boundChoice = bound && catalog?.models.find(model => modelOption(model) === modelOption(bound));
  const currentVersion = bound && catalog?.models.find(model => model.id === bound.id);
  const selectedChoice = selected && catalog?.models.find(model => modelOption(model) === modelOption(selected));
  const canSaveModel = Boolean(catalog && (selected === null || selectedChoice));
  const selectedLabel = selectedChoice ? modelLabel(selectedChoice) : '部署默认模型';
  const modelChanged = modelOption(selected) !== modelOption(bound);
  const modelPatch = modelChanged ? { model: selected } : {};
  const controlsDisabled = busy || requiresRead;
  const confirmAction = settings?.enabled ? '更换委托模型' : '启用外部模型委托';
  return <section className="panel">
    <PanelHeading title="外部模型委托"><button type="button" className="btn button-icon" title="刷新外部模型委托设置"
      aria-label="刷新外部模型委托设置" disabled={busy} onClick={() => void readLatest()}>⟳</button></PanelHeading>
    {error || catalogError || notice ? <div className="panel-body">
      <ErrorBanner message={error} />
      <ErrorBanner message={catalogError} />
      {notice ? <p className="quiet" role="status">{notice}</p> : null}
    </div> : null}
    {settings ? <div className="panel-body form">
      <p className="quiet" role="status">当前状态：<strong>{settings.enabled ? '已启用' : '已关闭'}</strong></p>
      <p className="quiet">{settings.enabled
        ? '已获准的外部接入可以新建使用工作台模型的智能任务。关闭后不再接受新的模型委托；已接收的任务仍可通过现有任务取消入口停止。'
        : '关闭时不会接受新的模型委托。已接收的任务仍按原任务状态运行，可通过现有任务取消入口停止。'}</p>
      <label className="field"><span>委托模型</span>
        <select value={modelOption(selected)} disabled={controlsDisabled || !catalog}
          onChange={event => {
            const value = event.target.value;
            const model = catalog?.models.find(item => modelOption(item) === value);
            if (value === deploymentOption) setSelection(null);
            else if (model) setSelection({ id: model.id, revision: model.revision });
          }}>
          <option value={deploymentOption}>部署默认模型{catalog?.deploymentConfigured === false ? '（未配置）' : ''}</option>
          {bound && !boundChoice ? <option value={modelOption(bound)} disabled>已绑定工作区模型 · 第 {bound.revision} 版</option> : null}
          {catalog?.models.map(model => <option key={modelOption(model)} value={modelOption(model)}>{modelLabel(model)}</option>)}
        </select>
      </label>
      {bound && catalog && !boundChoice ? <p className="alert" role="status">{currentVersion
        ? `已绑定 ${currentVersion.name} 第 ${bound.revision} 版。当前可用的是第 ${currentVersion.revision} 版，请在列表中重新选择并保存。`
        : `已绑定的工作区模型第 ${bound.revision} 版当前不可用。请选择可用模型，或恢复为部署默认模型。`}</p> : null}
      {catalog && selected === null && !catalog.deploymentConfigured ? <p className="field-note">部署默认模型尚未配置。</p> : null}
      <p className="field-note">设置版本 {settings.revision}{settings.updatedAt ? ` · 更新于 ${timeText(settings.updatedAt)}` : ''}</p>
      {requiresRead ? <p className="field-note" role={reading ? 'status' : 'alert'}>
        {reading ? '正在读取最新设置。' : '请读取服务器当前设置后再更改。'}
      </p> : null}
      <div className="resource-actions">
        {requiresRead ? <button type="button" className="btn" disabled={busy} onClick={() => void readLatest()}>
          {reading ? '正在读取…' : '读取最新设置'}</button> : null}
        {settings.enabled
          ? <button type="button" className="btn" disabled={controlsDisabled} onClick={() => void save({ enabled: false })}>关闭新模型委托</button>
          : <button type="button" className="btn primary" disabled={controlsDisabled || !canSaveModel}
            onClick={() => openConfirmation({ enabled: true, ...modelPatch }, selectedLabel)}>启用模型委托</button>}
        {modelChanged ? <button type="button" className="btn" disabled={controlsDisabled || !canSaveModel}
          onClick={() => settings.enabled ? openConfirmation({ enabled: true, ...modelPatch }, selectedLabel) : void save({ enabled: false, ...modelPatch })}>保存委托模型</button> : null}
      </div>
    </div> : <div className="panel-body"><Empty title={reading ? '正在读取外部模型委托设置…' : error ? '外部模型委托设置暂不可用' : '外部模型委托设置尚未载入'} />
      {!reading ? <div className="resource-actions"><button type="button" className="btn" onClick={() => void readLatest()}>重新读取</button></div> : null}
    </div>}
    {confirmation ? <Dialog title={confirmAction} onClose={() => { if (!saving) setConfirmation(undefined); }} busy={saving}>
      <form className="panel-body form" onSubmit={event => void save(confirmation.patch, event)}>
        <p className="quiet">新接收的外部智能任务将使用 <strong>{confirmation.label}</strong>。只有已获准的外部接入可以委托智能任务。</p>
        {selected === null && !catalog?.deploymentConfigured ? <p className="alert">部署默认模型尚未配置，配置完成后才能接收新的委托。</p> : null}
        <label className="collection-checkbox"><input type="checkbox" checked={confirmed} disabled={saving}
          onChange={event => setConfirmed(event.target.checked)} data-initial-focus />{settings?.enabled
            ? '我确认将上述模型用于新接收的外部智能任务。'
            : '我确认允许已获准的外部接入委托上述模型执行智能任务。'}</label>
        <ErrorBanner message={error} />
        <div className="resource-actions">
          <button type="button" className="btn" disabled={saving} onClick={() => setConfirmation(undefined)}>取消</button>
          <button type="submit" className="btn primary" disabled={saving || !confirmed}>{saving ? '正在保存…' : settings?.enabled ? '确认更换' : '确认启用'}</button>
        </div>
      </form>
    </Dialog> : null}
  </section>;
}
