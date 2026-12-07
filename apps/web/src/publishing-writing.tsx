import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { snapshotWritingPreset } from '../../../packages/domain/publishing/writing-presets';
import type { WritingPresetSnapshot } from '../../../packages/domain/publishing/writing-presets';
import { ApiError, request } from './api';
import type { ServiceStatus } from './api';
import { Dialog, ErrorBanner, useLibraryRead, viewError } from './library-controls';
import { defaultWritingPreset, presetValue, writingPresetErrors, writingPresetsPath } from './publishing-presets';
import type { PresetLibrary } from './publishing-presets';
import { Empty, PanelHeading, Tag, timeText } from './task-view';

type Account = { id: string; displayName: string; platformId: string; profileId: string; platformAccountId: string; archived: boolean; revision: number };
type Model = { id: string; revision: number; name: string; model: string };
type Schedule = { timezone: string; start: string | null; end: string | null; dailyCap: number };
type AutoPublish = { tags: string[]; expectedAccountRevision: number; confirmed: true };
type Settings = {
  accountId: string; label: string; brief: string; topics: string[]; limit: number | null; intervalMinutes: number;
  dailySchedule: Schedule; wordMin: number; wordMax: number; tokenBudget: number; model?: { id: string; revision: number } | null;
};
type Plan = Settings & {
  id: string; status: 'active' | 'paused' | 'stopped' | 'completed' | 'blocked'; revision: number;
  nextRunAt: string | null; sequence: number; lastError: string | null; createdAt: string; updatedAt: string;
  autoPublish?: AutoPublish | null; nextPublishAt?: string | null; writingPreset?: WritingPresetSnapshot | null;
};
type Publication = {
  taskId: string | null; submissionId: string | null;
  status: 'waiting' | 'queued' | 'running' | 'submitted' | 'published' | 'rejected' | 'unknown' | 'failed' | 'cancelled';
  browserStatus: string | null; errorCode: string | null;
};
type WritingRun = {
  id: string; sequence: number; topic: string | null; taskId: string; draftId: string | null; title: string | null;
  status: 'queued' | 'running' | 'ready' | 'failed' | 'cancelled' | 'unknown'; errorCode: string | null; createdAt: string;
  publication?: Publication | null;
};
type Detail = { plan: Plan; runs: WritingRun[] };
type NewPlan = Settings & { confirmed: true; autoPublish?: AutoPublish; preset: { id: string; revision: number } | null };
type Command = 'pause' | 'resume' | 'stop';
type Write = <T>(path: string, input: object, method?: 'POST' | 'PATCH', signal?: AbortSignal) => Promise<T>;

const root = '/api/publishing/writing-plans';
const planPath = (id: string) => `${root}/${encodeURIComponent(id)}`;
const modelValue = (model: Model) => `${model.id}:${model.revision}`;
const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const supported = { csdn: 'CSDN', toutiao: '今日头条', juejin: '掘金' } as const;
const platformLabel = (id: string) => Object.hasOwn(supported, id) ? supported[id as keyof typeof supported] : id;
const badges = {
  active: { label: '已启用', tone: 'active' }, paused: { label: '已暂停', tone: 'warn' }, stopped: { label: '已停止', tone: 'neutral' },
  completed: { label: '计划已完成', tone: 'ok' }, blocked: { label: '待处理', tone: 'warn' },
} as const;
const runBadges = {
  queued: { label: '等待写作', tone: 'neutral' }, running: { label: '正在写作', tone: 'active' }, ready: { label: '草稿已保存', tone: 'ok' },
  failed: { label: '写作失败', tone: 'error' }, cancelled: { label: '已停止', tone: 'neutral' }, unknown: { label: '结果待确认', tone: 'warn' },
} as const;
const publicationBadges = {
  waiting: { label: '等待发布', tone: 'neutral' }, queued: { label: '发布已入队', tone: 'neutral' }, running: { label: '正在提交', tone: 'active' },
  submitted: { label: '平台已受理', tone: 'ok' }, published: { label: '已发布', tone: 'ok' }, rejected: { label: '平台未通过', tone: 'error' },
  unknown: { label: '发布结果待核对', tone: 'warn' }, failed: { label: '发布失败', tone: 'error' }, cancelled: { label: '发布已停止', tone: 'neutral' },
} as const;
const browserLabels: Record<string, string> = {
  starting: '浏览器启动中', ready: '浏览器就绪', stopping: '浏览器释放中', release_pending: '浏览器释放待确认',
  released: '浏览器已释放', failed: '浏览器启动失败',
};
const errors: Record<string, string> = {
  ...writingPresetErrors,
  model_unavailable: '写作模型暂不可用。请检查运行配置。',
  model_connection_changed: '原模型版本已变化。请核对模型配置后再处理计划。',
  model_connection_stale: '原模型版本已变化。请核对模型配置后再处理计划。',
  model_connection_not_found: '原模型已不可用。请核对运行配置。',
  publishing_writing_duplicate: '生成标题或正文重复，已保留原草稿。',
  publishing_writing_unconfirmed: '上次写作的结果未确认，请先查看原任务和草稿列表。',
  publishing_writing_account_unavailable: '发布账号已停用或不可用，请检查账号绑定。',
  publishing_writing_output_invalid: '模型返回的内容未符合标题、正文或目标字数要求。',
  publishing_writing_output_truncated: '模型返回的正文不完整，请查看原任务。',
  publishing_writing_timeout: '写作请求超时，请查看原任务。',
  publishing_writing_model_failed: '模型请求失败，请检查模型状态。',
  publishing_writing_input_too_large: '本次输入超过模型可用的上下文。',
  publishing_writing_settings_invalid: '请核对目标字数、指定选题与计划篇数。',
  publishing_writing_changed: '写作计划已变化。请刷新并核对当前状态。',
  cloud_browser_unavailable: 'CSDN 自动发布需要已配置的云浏览器。',
  publishing_revision_changed: '发布账号版本已变化。请刷新账号，重新确认授权。',
  publishing_writing_account_changed: '授权时的发布账号版本已变化。请在「发布账号」核对原绑定。',
  publishing_writing_draft_changed: '生成稿件版本已变化，请打开原稿核对。',
  publishing_writing_publish_unknown: '发布结果待核对。请在原稿中核验原提交。',
  publishing_writing_publish_rejected: '平台未接受本篇，请查看原提交回执。',
  publishing_writing_publish_unbound: '无法关联这篇稿件的原提交记录，请打开原稿核对。',
  publishing_writing_publish_unreviewed: '请先在原稿处理结果待核对的提交，再继续本计划。',
};
const describeError = (code?: string | null) => code ? (Object.hasOwn(errors, code) ? errors[code] : '请查看原任务，核对写作结果与配置。') : undefined;
const commands = {
  pause: { title: '暂停写作计划', text: '暂停后暂缓创建下一篇。已入队的写作仍可开始并完成。' },
  resume: { title: '继续写作计划', text: '按原计划和写作进度继续。已保存的草稿保留。' },
  stop: { title: '停止写作计划', text: '停止后结束计划，并请求取消当前写作。已经保存的草稿供继续编辑。' },
} as const;
const field = (form: FormData, name: string) => String(form.get(name) ?? '').trim();
const pendingRun = (run: WritingRun) => run.status === 'queued' || run.status === 'running' ||
  Boolean(run.publication && (run.publication.status === 'queued' || run.publication.status === 'running' ||
  ['starting', 'ready', 'stopping', 'release_pending'].includes(run.publication.browserStatus ?? '')));

function inZone(timestamp: string, timezone: string) {
  return new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' }).format(new Date(timestamp));
}

function usePlanDetail(id: string | undefined, version: number, onUnauthorized: () => void) {
  const [result, setResult] = useState<{ id: string; detail?: Detail; error?: string }>();
  useEffect(() => {
    if (!id) return;
    const selected = id;
    const controller = new AbortController();
    let timer: number | undefined;
    async function load() {
      try {
        const detail = await request<Detail>(planPath(selected), { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]) });
        if (controller.signal.aborted) return;
        setResult({ id: selected, detail });
        if (detail.plan.status === 'active' || detail.runs.some(pendingRun)) timer = window.setTimeout(() => void load(), 5000);
      } catch (error) {
        if (controller.signal.aborted) return;
        const message = viewError(error, onUnauthorized);
        setResult(previous => ({ id: selected, detail: previous?.id === selected ? previous.detail : undefined, error: message }));
        if (!(error instanceof ApiError) || error.status >= 500 || error.status === 408) timer = window.setTimeout(() => void load(), 10_000);
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [id, version, onUnauthorized]);
  return result?.id === id ? result : undefined;
}

function useWrite(onUnauthorized: () => void) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const [error, setError] = useState('');
  async function run(send: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try { await send(); }
    catch (failure) {
      const known = failure instanceof ApiError && Object.hasOwn(errors, failure.code) ? errors[failure.code] : undefined;
      const uncertain = !known && (!(failure instanceof ApiError) || failure.status < 300 || failure.status >= 500 || failure.status === 408);
      setRetry(uncertain);
      setError(uncertain ? '回执未确认。可重试原请求核对结果。' : known || viewError(failure, onUnauthorized));
    } finally { pending.current = false; setBusy(false); }
  }
  return { run, busy, retry, error, setError };
}

function readNumber(form: FormData, name: string, min: number, max: number, label: string) {
  const raw = field(form, name), value = Number(raw);
  if (!raw || !Number.isInteger(value) || value < min || value > max) throw new Error(`${label}须为 ${min}–${max} 的整数。`);
  return value;
}

function readSchedule(form: FormData): Schedule {
  const zone = field(form, 'timezone');
  let timezone: string;
  try {
    if (!zone || /^[+-]/.test(zone) || zone.length > 80) throw new Error();
    timezone = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch { throw new Error('请输入有效的 IANA 时区，例如 Asia/Shanghai。'); }
  const start = field(form, 'start'), end = field(form, 'end');
  if (Boolean(start) !== Boolean(end) || (start && ![start, end].every(value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value)))) {
    throw new Error('请同时填写时段开始和结束，或将两项留空。');
  }
  return { timezone, start: start === end ? null : start, end: end === start ? null : end,
    dailyCap: readNumber(form, 'dailyCap', 1, 100, '每日篇数上限') };
}

function NewWritingPlan({ accounts, onUnauthorized, onClose, onDone, write }: {
  accounts: Account[]; onUnauthorized: () => void; onClose: () => void; onDone: (result: { plan: Plan; created: boolean }) => void; write: Write;
}) {
  const [configuration, refresh] = useState(0);
  const service = useLibraryRead<ServiceStatus>('/api/status', configuration, onUnauthorized);
  const deployment = service?.data?.deploymentModelConfigured ?? service?.data?.modelConfigured;
  const saved = service?.data?.modelSettingsConfigured ?? (service?.data?.deploymentModelConfigured === false && service.data.modelConfigured);
  const models = useLibraryRead<{ models: Model[] }>(saved ? '/api/models/selectable' : null, configuration, onUnauthorized);
  const [selection, chooseModel] = useState('');
  const [accountId, chooseAccount] = useState('');
  const [presetChoice, choosePreset] = useState('default');
  const [wordRange, setWordRange] = useState({ min: '500', max: '1200' });
  const [continuous, setContinuous] = useState(false);
  const [limitInput, setLimitInput] = useState('1');
  const [writeConsent, setWriteConsent] = useState('');
  const [publishRevision, setPublishRevision] = useState<number>();
  const [publishConsent, setPublishConsent] = useState('');
  const model = models?.data?.models.find(item => modelValue(item) === selection);
  const modelError = service?.error || (selection ? models?.error : undefined);
  const eligible = accounts.filter(account => !account.archived && account.platformAccountId && account.profileId && Object.hasOwn(supported, account.platformId));
  const account = eligible.find(item => item.id === accountId);
  const presets = useLibraryRead<PresetLibrary>(account ? writingPresetsPath : null, configuration, onUnauthorized);
  const presetLibrary = presets?.data;
  const availablePresets = presetLibrary?.rules.filter(rule => rule.platformId === account?.platformId && rule.enabled) ?? [];
  const defaultPreset = account && presetLibrary ? defaultWritingPreset(presetLibrary, account) : undefined;
  const chosenPreset = presetChoice === 'default' ? defaultPreset?.rule : availablePresets.find(rule => presetValue(rule) === presetChoice);
  const stalePreset = presetChoice !== 'default' && presetChoice !== 'none' && !chosenPreset;
  const presetReady = presetChoice === 'none' || Boolean(presetLibrary && !presets?.error && !stalePreset);
  const canAutoPublish = account?.platformId === 'csdn' && account.revision > 0 && service?.data?.browserConfigured === true && !service.error;
  const autoPublish = publishRevision !== undefined;
  const publishAvailable = canAutoPublish && publishRevision === account?.revision;
  const consentScope = JSON.stringify([account?.id, account?.revision, selection,
    chosenPreset ? presetValue(chosenPreset) : null, presetReady]);
  const confirmed = writeConsent === consentScope;
  const publishConfirmed = publishConsent === consentScope;
  const confirm = (value: boolean) => setWriteConsent(value ? consentScope : '');
  const confirmPublish = (value: boolean) => setPublishConsent(value ? consentScope : '');
  const attempt = useRef<NewPlan>(null);
  const action = useWrite(onUnauthorized);
  const modelReady = !modelError && (selection ? Boolean(model) : Boolean(deployment));
  function send(input: NewPlan) {
    void action.run(async () => onDone(await write<{ plan: Plan; created: boolean }>(root, input, 'POST', AbortSignal.timeout(30_000))));
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (action.retry && attempt.current) { send(attempt.current); return; }
    const form = new FormData(event.currentTarget);
    if (!modelReady || action.busy) return;
    try {
      const label = field(form, 'label'), brief = field(form, 'brief');
      if (!account) throw new Error('请选择仍可使用的发布账号。');
      if (!presetReady) throw new Error('请核对写作预设版本，或明确选择不使用预设。');
      if (!label || !brief || brief.length > 4000) throw new Error('请填写计划名称和 1–4000 字符的写作要求。');
      if (form.get('consent') !== 'on') throw new Error('请确认发送写作内容给所选模型。');
      const topics = field(form, 'topics').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (topics.length > 100 || topics.some(topic => topic.length > 1000) || topics.join('\n').length > 20_000) {
        throw new Error('选题最多 100 条，每条最多 1000 字符，总长度最多 20000 字符。');
      }
      const limit = continuous ? null : readNumber(form, 'limit', 1, 100, '计划篇数');
      if (limit !== null && topics.length > limit) throw new Error('指定选题数须小于或等于计划篇数。');
      const wordMin = readNumber(form, 'wordMin', 20, 12000, '目标最少字数');
      const wordMax = readNumber(form, 'wordMax', 20, 12000, '目标最多字数');
      if (wordMin > wordMax) throw new Error('目标最少字数须小于或等于最多字数。');
      const input: NewPlan = { accountId, label, brief, topics, limit, wordMin, wordMax, confirmed: true,
        intervalMinutes: readNumber(form, 'intervalMinutes', 1, 10080, '写作间隔'),
        tokenBudget: readNumber(form, 'tokenBudget', 1000, 30000, '单篇 Token 上限'), dailySchedule: readSchedule(form),
        preset: chosenPreset ? { id: chosenPreset.id, revision: chosenPreset.revision } : null,
        ...(model ? { model: { id: model.id, revision: model.revision } } : {}) };
      if (publishRevision !== undefined) {
        if (!publishAvailable) throw new Error('请核对云浏览器配置和当前发布账号版本，再确认自动发布。');
        if (form.get('publish-consent') !== 'on') throw new Error('请单独确认授权 CSDN 自动发布。');
        const tags = field(form, 'publish-tags').split(/\r?\n/).map(tag => tag.trim()).filter(Boolean);
        if (tags.length < 1 || tags.length > 5 || new Set(tags).size !== tags.length || tags.some(tag => tag.length > 32 || /[\u0000-\u001f\u007f]/.test(tag))) {
          throw new Error('请填写 1–5 个不同的 CSDN 标签，每个最多 32 字符。');
        }
        input.autoPublish = { tags, expectedAccountRevision: publishRevision, confirmed: true };
      }
      attempt.current = input;
      send(input);
    } catch (error) { action.setError(error instanceof Error ? error.message : '请核对写作设置。'); }
  }
  return <Dialog title="新建写作计划" busy={action.busy} onClose={onClose}>
    <form className="panel-body form writing-plan-form" onSubmit={submit} onChange={event => {
      if (!(event.target instanceof HTMLInputElement && ['consent', 'publish-consent'].includes(event.target.name))) {
        confirm(false); confirmPublish(false);
      }
      action.setError('');
    }}>
      <fieldset className="resource-fields" disabled={action.busy || action.retry}>
        <div className="resource-form-row">
          <label className="field"><span>计划名称</span><input name="label" maxLength={180} required data-initial-focus /></label>
          <label className="field"><span>保存到发布账号</span><select name="accountId" required value={accountId}
            onChange={event => { chooseAccount(event.target.value); choosePreset('default'); setPublishRevision(undefined); }}>
            <option value="" disabled>选择已绑定账号</option>{eligible.map(account => <option key={account.id} value={account.id}>
              {account.displayName} · {platformLabel(account.platformId)}</option>)}
          </select></label>
        </div>
        {account ? <div className="field">
          <label htmlFor="writing-plan-preset">写作预设</label>
          <select id="writing-plan-preset" value={presetChoice} onChange={event => choosePreset(event.target.value)}>
            <option value="default">{defaultPreset ? `${defaultPreset.source} · ${defaultPreset.rule.name} · 第 ${defaultPreset.rule.revision} 版` :
              presetLibrary ? '当前账号和平台未设默认预设' : '读取账号与平台默认预设'}</option>
            <option value="none">不使用预设</option>
            {stalePreset ? <option value={presetChoice} disabled>所选版本待重新选择</option> : null}
            {availablePresets.map(rule => <option key={presetValue(rule)} value={presetValue(rule)}>{rule.name} · 第 {rule.revision} 版</option>)}
          </select>
          {!presets ? <small className="field-note" role="status">正在读取可用预设…</small> : null}
          <ErrorBanner message={presets?.error || (stalePreset ? '原预设已更新或停用。请核对当前版本后重新选择。' : undefined)} />
          {chosenPreset ? <>
            <details className="writing-preset-guidance"><summary>查看将固定的指导语（第 {chosenPreset.revision} 版）</summary>
              <pre className="publishing-body">{snapshotWritingPreset(chosenPreset).guidance}</pre></details>
            <div className="actions"><button className="btn" type="button" onClick={() => {
              setWordRange({ min: String(chosenPreset.wordMin), max: String(chosenPreset.wordMax) });
              confirm(false); confirmPublish(false); action.setError('');
            }}>采用建议字数 {chosenPreset.wordMin}–{chosenPreset.wordMax}</button></div>
          </> : null}
        </div> : null}
        <label className="field"><span>写作要求</span><textarea name="brief" maxLength={4000} required rows={4} /></label>
        <div className="field"><label htmlFor="writing-topics">指定选题（选填）</label>
          <textarea id="writing-topics" name="topics" maxLength={20_000} aria-describedby="writing-topics-hint" rows={3} />
          <small id="writing-topics-hint" className="field-note">每行一个，按顺序使用。用完后，模型会根据写作要求和近期标题拟定新选题。</small>
        </div>
        <div className="resource-form-row">
          <label className="field"><span>写作方式</span><select value={continuous ? 'continuous' : 'limited'} onChange={event => setContinuous(event.target.value === 'continuous')}>
            <option value="limited">指定篇数</option><option value="continuous">持续写作</option>
          </select></label>
          {continuous ? <p className="quiet">持续按每日上限生成草稿，可随时暂停或停止。</p> :
            <label className="field"><span>计划篇数</span><input name="limit" type="number" min={1} max={100} step={1} value={limitInput}
              onChange={event => setLimitInput(event.target.value)} required /></label>}
          <label className="field"><span>写作间隔（分钟）</span><input name="intervalMinutes" type="number" min={1} max={10080} step={1} defaultValue={60} required /></label>
          <label className="field"><span>每日篇数上限</span><input name="dailyCap" type="number" min={1} max={100} step={1} defaultValue={1} required /></label>
          <label className="field"><span>时段开始</span><input name="start" type="time" aria-describedby="writing-window-hint" /></label>
          <label className="field"><span>时段结束</span><input name="end" type="time" aria-describedby="writing-window-hint" /></label>
          <label className="field"><span>每日时区</span><input name="timezone" defaultValue={localTimeZone} maxLength={80} required spellCheck={false} /></label>
          <label className="field"><span>单篇 Token 上限</span><input name="tokenBudget" type="number" min={1000} max={30000} step={1} defaultValue={8000} required /></label>
          <label className="field"><span>目标最少字数</span><input name="wordMin" type="number" min={20} max={12000} step={1} value={wordRange.min}
            onChange={event => setWordRange(previous => ({ ...previous, min: event.target.value }))} required /></label>
          <label className="field"><span>目标最多字数</span><input name="wordMax" type="number" min={20} max={12000} step={1} value={wordRange.max}
            onChange={event => setWordRange(previous => ({ ...previous, max: event.target.value }))} required /></label>
        </div>
        <small id="writing-window-hint" className="field-note">起止留空或相同表示全天，结束早于开始表示跨午夜。每日篇数按所选时区的自然日计算。</small>
        <div className="field"><label htmlFor="writing-model">写作模型</label>
          <select id="writing-model" value={selection} onChange={event => chooseModel(event.target.value)} required={!deployment}>
            <option value="" disabled={!deployment}>{deployment ? '使用部署默认模型' : '选择已保存的模型连接'}</option>
            {selection && !model ? <option value={selection} disabled>所选模型版本待确认</option> : null}
            {models?.data?.models.map(item => <option key={modelValue(item)} value={modelValue(item)}>{item.name} · {item.model} · 版本 {item.revision}</option>)}
          </select>
          {!service || Boolean(saved && !models) ? <small className="field-note" role="status">正在读取可选模型…</small> : null}
          {service?.data && !deployment && (!saved || models?.data?.models.length === 0) ?
            <small className="field-note">请在「运行配置」启用部署默认模型或添加可用模型连接。</small> : null}
          <div className="actions"><button className="btn" type="button"
            onClick={() => { refresh(value => value + 1); confirm(false); confirmPublish(false); action.setError(''); }}>刷新配置</button></div>
          <ErrorBanner message={service?.error || models?.error} />
        </div>
        <label className="collection-checkbox publication-authorize"><input name="consent" type="checkbox" checked={confirmed} required
          onChange={event => confirm(event.target.checked)} />我同意将写作要求、指定选题、近期标题{chosenPreset ? '和所选版本的预设指导语' : ''}发送给所选模型。</label>
        {account?.platformId === 'csdn' ? <fieldset className="publishing-choices publication-batch-timing">
          <legend>生成后的发布方式</legend>
          <label className="collection-checkbox publication-authorize"><input type="checkbox" checked={autoPublish} disabled={!canAutoPublish && !autoPublish}
            onChange={event => setPublishRevision(event.target.checked ? account.revision : undefined)} />启用 CSDN 自动发布</label>
          {!canAutoPublish ? <p className="quiet">{service ? '启用自动发布需要配置云浏览器。' : '正在检查云浏览器配置…'}</p> : null}
          {autoPublish ? <>
            {canAutoPublish && !publishAvailable ? <ErrorBanner message="账号版本已变化。请重新勾选自动发布并核对授权。" /> : null}
            <div className="field"><label htmlFor="writing-publish-tags">CSDN 标签</label>
              <textarea id="writing-publish-tags" name="publish-tags" required rows={2} aria-describedby="writing-publish-tags-note" />
              <small className="field-note" id="writing-publish-tags-note">每行一个，填写 1–5 个不同标签，每个最多 32 字符。这些标签用于本计划的每篇稿件。</small></div>
            <p className="quiet">草稿保存后按相同的时区、时段和每日篇数上限安排提交。平台已受理或发布且浏览器已释放后，才开始计算下一篇的间隔。</p>
            <label className="collection-checkbox publication-authorize"><input type="checkbox" name="publish-consent" checked={publishConfirmed} required
              onChange={event => confirmPublish(event.target.checked)} />我授权用「{account.displayName}」（CSDN 账号 {account.platformAccountId}）
              {continuous ? '按上述限制持续自动提交本计划生成的稿件，直到暂停或停止。' : `自动提交本计划生成的稿件，最多 ${limitInput || '所填'} 篇。失败稿件不会自动补足。`}
              提交到平台后无法在工作台撤回。</label>
          </> : <p className="quiet">默认保存可编辑草稿。需要发布时，在原稿中逐篇授权。</p>}
        </fieldset> : <p className="quiet">生成结果保存为可编辑草稿，发布须在原稿中逐篇授权。</p>}
      </fieldset>
      <ErrorBanner message={action.error} />
      <div className="resource-actions">
        <button className="btn" type="button" onClick={onClose} disabled={action.busy}>取消</button>
        <button className={autoPublish ? 'btn resource-danger' : 'btn primary'} type="submit"
          disabled={action.busy || !action.retry && (!account || !modelReady || !presetReady || autoPublish && !publishAvailable)}>
          {action.busy ? '正在提交…' : action.retry ? '重试原请求' : autoPublish ? '确认授权并创建计划' : '确认并创建写作计划'}
        </button>
      </div>
    </form>
  </Dialog>;
}

function ControlWritingPlan({ plan, command, current, write, onClose, onDone, onUnauthorized }: {
  plan: Plan; command: Command; current: Plan; write: Write; onClose: () => void; onDone: (result: { plan: Plan }) => void; onUnauthorized: () => void;
}) {
  const action = useWrite(onUnauthorized);
  const changed = current.revision !== plan.revision;
  return <Dialog title={commands[command].title} busy={action.busy} onClose={onClose}>
    <div className="panel-body form">
      <p>{plan.label}</p>
      <p className="quiet">{plan.autoPublish && command === 'pause' ? '暂停后暂缓启动下一步。已入队的写作和提交仍可收尾。' :
        plan.autoPublish && command === 'stop' ? '停止将请求取消当前写作和未完成的原提交。已保存的草稿会保留，已派发的提交按原回执核对。' : commands[command].text}</p>
      {command === 'resume' && plan.lastError === 'publishing_writing_publish_unknown' ? <p className="quiet">请先核对原稿的发布结果。继续后会查看原提交状态。</p> : null}
      {changed && !action.retry ? <ErrorBanner message="计划已变化，请关闭对话框并核对当前状态。" /> : null}
      <ErrorBanner message={action.error} />
      <div className="resource-actions">
        <button className="btn" type="button" onClick={onClose} disabled={action.busy} data-initial-focus>取消</button>
        <button className={command === 'stop' ? 'btn resource-danger' : 'btn primary'} type="button" disabled={action.busy || changed && !action.retry}
          onClick={() => void action.run(async () => onDone(await write<{ plan: Plan }>(planPath(plan.id), {
            action: command, expectedRevision: plan.revision,
          }, 'PATCH', AbortSignal.timeout(30_000))))}>
          {action.busy ? '正在提交…' : action.retry ? '重试原请求' : `确认${commands[command].title}`}
        </button>
      </div>
    </div>
  </Dialog>;
}

function RunRow({ run, planId, onOpenDraft }: { run: WritingRun; planId: string; onOpenDraft: (draftId: string, planId: string) => void }) {
  const { draftId, publication } = run;
  const browserStatus = publication?.browserStatus;
  const release = browserStatus && Object.hasOwn(browserLabels, browserStatus) ? browserLabels[browserStatus] : undefined;
  return <li className="resource-row publishing-row">
    <div className="resource-summary"><h3>{run.title || run.topic || `第 ${run.sequence} 篇`}</h3><p>第 {run.sequence} 篇 · {timeText(run.createdAt)}</p>
      {run.errorCode ? <p>{describeError(run.errorCode)}</p> : null}
      {publication ? <>
        <div className="publication-attempt-actions"><Tag badge={publicationBadges[publication.status]} />
          {release ? <span className="quiet">{release}</span> : null}</div>
        {publication.errorCode ? <p>{describeError(publication.errorCode)}</p> : null}
        {publication.status === 'unknown' && publication.errorCode !== 'publishing_writing_publish_unknown' ?
          <p>先在原稿核对本次提交，再决定是否继续计划。</p> : null}
      </> : null}
    </div>
    <Tag badge={runBadges[run.status]} />
    <div className="actions">
      {draftId ? <button type="button" className="btn" onClick={() => onOpenDraft(draftId, planId)}>
        {publication?.status === 'unknown' ? '打开原稿核对' : '打开草稿'}</button> : null}
      {run.taskId ? <a className="btn text" href={`#/tasks/${encodeURIComponent(run.taskId)}`}>查看写作任务</a> : null}
      {publication?.taskId ? <a className="btn text" href={`#/tasks/${encodeURIComponent(publication.taskId)}`}>查看原发布任务</a> : null}
    </div>
  </li>;
}

export function PublishingWriting({ accounts, accountsLoading, accountsError, selectedId, onSelect, onOpenDraft, onUnauthorized, write }: {
  accounts: Account[]; accountsLoading: boolean; accountsError?: string; selectedId?: string; onSelect: (id: string) => void;
  onOpenDraft: (draftId: string, planId: string) => void; onUnauthorized: () => void; write: Write;
}) {
  const [version, refresh] = useState(0);
  const [creation, create] = useState(false);
  const [control, setControl] = useState<{ plan: Plan; command: Command }>();
  const [notice, setNotice] = useState('');
  const list = useLibraryRead<{ plans: Plan[] }>(root, version, onUnauthorized);
  const detail = usePlanDetail(selectedId, version, onUnauthorized);
  const plans = list?.data?.plans ?? [];
  const plan = detail?.detail?.plan;
  const runs = detail?.detail?.runs ?? [];
  const hasAccount = accounts.some(account => !account.archived && account.platformAccountId && account.profileId && Object.hasOwn(supported, account.platformId));
  const accountLabel = (accountId: string) => {
    const account = accounts.find(item => item.id === accountId);
    return account ? `${account.displayName} · ${platformLabel(account.platformId)}` : '原发布账号';
  };
  function updated(id: string, message: string) {
    create(false); setControl(undefined); onSelect(id); setNotice(message); refresh(value => value + 1);
  }
  return <>
    <section className="panel">
      <PanelHeading title="写作计划"><div className="actions">
        <button className="btn button-icon" type="button" aria-label="刷新写作计划" title="刷新写作计划" onClick={() => refresh(value => value + 1)}>⟳</button>
        <button className="btn primary" type="button" disabled={!hasAccount} onClick={() => create(true)}>新建写作计划</button>
      </div></PanelHeading>
      <div className="panel-body form">
        <p className="quiet">模型按计划生成草稿并保存到所选账号。默认逐稿授权发布，CSDN 可单独授权自动发布。</p>
        {!hasAccount && !accountsLoading && !accountsError ? <p className="quiet">先绑定并启用 CSDN、今日头条或掘金发布账号。</p> : null}
        <ErrorBanner message={list?.error || accountsError} />
        {notice ? <p className="quiet" role="status">{notice}</p> : null}
      </div>
      {plans.length ? <ul className="resource-list">{plans.map(row => {
        const current = plan?.id === row.id ? plan : row;
        return <li className="resource-row publishing-row" key={row.id}>
          <div className="resource-summary"><h3>{row.label}</h3><p>{accountLabel(row.accountId)} · {row.limit === null ? '持续写作' : `计划 ${row.limit} 篇`}
            {row.autoPublish ? ' · 自动发布' : ''}</p></div>
          <Tag badge={badges[current.status]} /><div className="actions"><button className="btn" type="button" aria-pressed={selectedId === row.id}
            onClick={() => { onSelect(row.id); setNotice(''); }}>查看写作记录</button></div>
        </li>;
      })}</ul> : list?.error ? null : <Empty title={list ? '暂无写作计划' : '正在读取写作计划…'} />}
    </section>
    {selectedId ? <section className="panel">
      <PanelHeading title={plan?.label || '写作记录'}>{plan ? <Tag badge={badges[plan.status]} /> : null}</PanelHeading>
      <div className="panel-body form">
        <ErrorBanner message={detail?.error} />
        {!detail ? <p className="quiet" role="status">正在读取写作记录…</p> : null}
        {plan ? <>
          <dl className="publication-intent-facts">
            <div><dt>保存到</dt><dd>{accountLabel(plan.accountId)}</dd></div>
            <div><dt>写作进度</dt><dd>{plan.sequence} 篇已安排{plan.limit === null ? ' · 持续生成' : ` / 计划 ${plan.limit} 篇`}</dd></div>
            <div><dt>每日时段</dt><dd>{plan.dailySchedule.start && plan.dailySchedule.end ? `${plan.dailySchedule.start}–${plan.dailySchedule.end}${plan.dailySchedule.end < plan.dailySchedule.start ? '（跨午夜）' : ''}` : '全天'}
              <small>{plan.dailySchedule.timezone} · 每日最多 {plan.dailySchedule.dailyCap} 篇</small></dd></div>
            <div><dt>写作设置</dt><dd>间隔 {plan.intervalMinutes} 分钟 · 目标 {plan.wordMin}–{plan.wordMax} 字<small>单篇最多 {plan.tokenBudget} Token</small></dd></div>
            <div><dt>写作预设</dt><dd>{plan.writingPreset ? <>{plan.writingPreset.name} · 第 {plan.writingPreset.revision} 版
              <small>{platformLabel(plan.writingPreset.platformId)} · 已固定版本</small></> : '未使用预设'}</dd></div>
            <div><dt>模型</dt><dd>{plan.model ? `已绑定模型连接 · 版本 ${plan.model.revision}` : '部署默认模型'}</dd></div>
            <div><dt>发布方式</dt><dd>{plan.autoPublish ? <>CSDN 自动发布<small>标签 {plan.autoPublish.tags.join('、')} · 授权账号版本 {plan.autoPublish.expectedAccountRevision}</small></> :
              '逐稿授权'}</dd></div>
            {plan.nextRunAt && plan.status === 'active' ? <div><dt>下篇可开始</dt><dd><time dateTime={plan.nextRunAt}>{inZone(plan.nextRunAt, plan.dailySchedule.timezone)}</time></dd></div> : null}
            {plan.nextPublishAt && plan.status === 'active' ? <div><dt>下次可提交</dt><dd><time dateTime={plan.nextPublishAt}>{inZone(plan.nextPublishAt, plan.dailySchedule.timezone)}</time></dd></div> : null}
          </dl>
          {plan.lastError ? <p className="alert" role="status">{describeError(plan.lastError)}</p> : null}
          <div className="actions">
            {(plan.status === 'active' ? ['pause', 'stop'] as const : plan.status === 'paused' || plan.status === 'blocked' ? ['resume', 'stop'] as const : []).map(command =>
              <button key={command} type="button" className={command === 'stop' ? 'btn danger' : 'btn'} disabled={Boolean(detail?.error)}
                onClick={() => setControl({ plan, command })}>{commands[command].title}</button>)}
          </div>
          <details className="publishing-options"><summary>查看写作要求{plan.topics.length ? `与 ${plan.topics.length} 条指定选题` : ''}</summary>
            <p className="text-block publishing-body">{plan.brief}</p>
            {plan.topics.length ? <ol className="publishing-receipts writing-plan-topics">{plan.topics.map((topic, index) => <li key={index}>{topic}</li>)}</ol> : null}
          </details>
          {plan.writingPreset ? <details className="publishing-options writing-preset-guidance"><summary>查看已固定的预设指导语</summary>
            <pre className="publishing-body">{plan.writingPreset.guidance}</pre></details> : null}
          {runs.length ? <ul className="resource-list" aria-label="写作执行记录">{runs.map(run =>
            <RunRow key={run.id} run={run} planId={plan.id} onOpenDraft={onOpenDraft} />)}</ul> : <p className="quiet">暂无写作记录。</p>}
        </> : null}
      </div>
    </section> : null}
    {creation ? <NewWritingPlan accounts={accounts} onUnauthorized={onUnauthorized} write={write} onClose={() => create(false)}
      onDone={({ plan: createdPlan, created }) => updated(createdPlan.id, created ? '已创建写作计划。' : '已找到原写作计划。')} /> : null}
    {control && plan ? <ControlWritingPlan plan={control.plan} command={control.command} current={plan} write={write} onUnauthorized={onUnauthorized}
      onClose={() => setControl(undefined)} onDone={result => updated(result.plan.id, '已更新写作计划状态。')} /> : null}
  </>;
}
