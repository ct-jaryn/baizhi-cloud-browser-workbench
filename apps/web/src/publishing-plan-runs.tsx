import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { mediumSiteIssueLabels } from '../../../packages/contracts/publishing-settings.js';
import type { PublicationDraft } from '../../../packages/domain/publishing/index.js';
import type { DraftState, PlanStatus } from '../../../packages/domain/publishing/store/store.js';
import { ApiError, request } from './api';
import { Dialog, ErrorBanner, useLibraryRead, viewError } from './library-controls';
import { PublicationImages } from './publishing';
import { PublicationAssets } from './publishing-dayu-assets';
import { Empty, PanelHeading, Tag, timeText } from './task-view';

type RunStatus = 'scheduled' | 'running' | 'paused' | 'stopping' | 'stopped' | 'completed' | 'blocked' | 'expired';
type ItemStatus = 'pending' | 'active' | 'completed' | 'blocked' | 'skipped';
type Command = 'pause' | 'resume' | 'stop';
type Platform = 'csdn' | 'weibo' | 'cnblogs' | 'toutiao' | 'juejin' | 'medium' | 'baijiahao' | 'dayu' | 'bilibili';
type Plan = { id: string; accountId: string; label: string; draftIds: string[]; status: PlanStatus; revision: number };
type Account = { id: string; platformId: string; platformAccountId: string; displayName: string; archived: boolean; profileId: string; revision: number };
type DailySchedule = { timezone: string; start: string | null; end: string | null; dailyCap: number };
export type PlanBatchDraft = { id: string; accountId: string; content: PublicationDraft; revision: number; state: DraftState; updatedAt: string };
type Run = {
  id: string; planId: string; accountId: string; platformId: Platform; planRevision: number; revision: number; status: RunStatus;
  createdAt: string; updatedAt: string; scheduledAt?: string | null; minIntervalMinutes: number; nextDispatchAt?: string | null;
  dailySchedule?: DailySchedule | null; waitReason?: 'daily_window' | 'daily_cap' | 'medium_cooldown' | null;
  items: Array<{
    id: string; position: number; draftId: string; draftRevision: number; title: string; status: ItemStatus;
    taskId?: string | null; submissionId?: string | null; submissionState?: string | null;
    browserStatus?: string | null; failureCode?: string | null; tags?: string[] | null;
  }>;
};
type Write = <T>(path: string, input: object, method?: 'POST' | 'PATCH', signal?: AbortSignal) => Promise<T>;
type Receipt = { run: Run; created?: boolean };
type StartInput = { expectedRevision: number; confirmed: true; scheduledAt?: string; minIntervalMinutes: number; dailySchedule?: DailySchedule;
  items: Array<{ draftId: string; expectedRevision: number; tags?: string[] }> };
export type DraftRunContext = Pick<Run, 'id' | 'status' | 'items'>;

const planRunsPath = (id: string) => `/api/publishing/plans/${encodeURIComponent(id)}/runs`;
const runPath = (id: string) => `/api/publishing/plan-runs/${encodeURIComponent(id)}`;
const taskPath = (id: string) => `#/tasks/${encodeURIComponent(id)}`;
const platformNames = { csdn: 'CSDN', weibo: '微博', cnblogs: '博客园', toutiao: '今日头条', juejin: '掘金', medium: 'Medium',
  baijiahao: '百家号', dayu: '大鱼号', bilibili: 'B 站专栏' } as const;
const runBadges = {
  scheduled: { label: '等待预约', tone: 'neutral' }, expired: { label: '预约已过期', tone: 'warn' },
  running: { label: '执行中', tone: 'active' }, paused: { label: '已暂停', tone: 'warn' }, stopping: { label: '正在停止', tone: 'warn' },
  stopped: { label: '已停止', tone: 'neutral' }, completed: { label: '批次已完成', tone: 'ok' }, blocked: { label: '批次受阻', tone: 'error' },
} as const;
const itemBadges = {
  pending: { label: '等待轮到', tone: 'neutral' }, active: { label: '当前稿件', tone: 'active' }, completed: { label: '受理已确认', tone: 'ok' },
  blocked: { label: '待核对', tone: 'warn' }, skipped: { label: '已跳过', tone: 'neutral' },
} as const;
const submissionLabels: Record<string, string> = {
  authorized: '已授权', dispatching: '提交中', submitted: '平台已受理', published: '已发布', rejected: '平台未通过',
  revoked: '授权已撤销', unknown: '提交结果待核验',
};
const browserLabels: Record<string, string> = {
  starting: '浏览器启动中', ready: '浏览器就绪', stopping: '浏览器释放中', release_pending: '浏览器释放待确认',
  released: '浏览器已释放', failed: '浏览器启动失败',
};
const failureLabels: Record<string, string> = {
  publishing_plan_account_busy: '此账号仍有一批稿件正在处理。',
  publishing_medium_cooldown: 'Medium 原账号正在等待发布频率限制解除。',
  publishing_plan_revision_changed: '计划版本已变化，请刷新后重新核对。',
  publishing_plan_member_changed: '稿件版本或计划成员已变化，请打开原稿核对。',
  publishing_plan_inactive: '当前计划或账号已不可用，请核对配置。',
  publishing_plan_settings_invalid: '请核对本批次的稿件与平台设置。',
  publishing_plan_unsupported: '此计划目前无法执行，请核对平台和稿件。',
  publishing_plan_item_failed: '当前稿件执行失败，请查看原任务原因。',
  publishing_plan_item_unknown: '原提交结果待核验，请打开原稿核对。',
  ...mediumSiteIssueLabels,
  publishing_plan_item_rejected: '原稿件未获平台通过，请查看原回执。',
  publishing_duplicate_body: '此账号已有相同正文的提交记录，请核对原回执。',
  publishing_plan_revision_conflict: '批次状态已变化，请刷新后重新核对。',
  publishing_plan_schedule_expired: '此批次已错过预约时间。请重新核对稿件并确认新批次。',
  publishing_plan_schedule_invalid: '预约须提前 1 分钟至 30 天，请选择新的时间。',
  publishing_plan_daily_schedule_invalid: '请核对每日时区、时段起止和篇数上限。',
  publishing_plan_appointment_outside_window: '预约时间不在每日时窗内，请调整预约时间或时窗。',
  publishing_revision_changed: '稿件版本已变化，请打开原稿核对。',
  publishing_target_unbound: '账号或浏览器空间已失效，请核对账号。',
  publishing_preparation_unavailable: '原准备任务已变化，请打开原稿核对。',
  publishing_preparation_busy: '原账号空间已有准备，请检查当前稿件与任务。',
  publishing_driver_unsupported: '平台或稿件条件已变化，请打开原稿核对。',
  invalid_asset_selection: '稿件素材不符合平台要求，请核对格式、大小和顺序。',
  asset_batch_too_large: '所选配图总大小超过限制，请调整原稿的素材。',
  asset_not_found: '原稿部分素材已不可用，请在工作区重新选择。',
  submission_preflight_failed: '请打开原稿和原准备任务，核对稿件、配图顺序及发布设置。',
  cloud_browser_unavailable: '云浏览器暂不可用，请核对部署配置。',
  task_handoff_unavailable: '此平台需要受控人工接管，请核对部署配置。',
};
const operations = {
  pause: { label: '暂停批次', help: '暂停后暂缓启动下一篇。已授权的稿件可继续执行，未授权的稿件在继续批次后逐篇确认。' },
  resume: { label: '继续批次', help: '继续后沿用本批次已确认的稿件版本和顺序。' },
  stop: { label: '停止批次', help: '停止会取消未开始的稿件，并请求结束当前任务及释放浏览器。已提交到平台的稿件仍需核对原回执。' },
} as const;
const ownLabel = (labels: Record<string, string>, value?: string | null) => value && Object.hasOwn(labels, value) ? labels[value] : undefined;
const unsettled = (run: Run) => ['scheduled', 'running', 'paused', 'stopping'].includes(run.status);
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status < 300 || error.status === 408 || error.status >= 500;
const minuteMs = 60_000;
const maxScheduleDelayMs = 30 * 24 * 60 * minuteMs;
const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const scheduleTimeOptions = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  hourCycle: 'h23', timeZoneName: 'longOffset' } as const;
const localSchedule = new Intl.DateTimeFormat('zh-CN', scheduleTimeOptions);
const timeWithZone = (timestamp: string | Date, timezone?: string) =>
  (timezone ? new Intl.DateTimeFormat('zh-CN', { ...scheduleTimeOptions, timeZone: timezone }) : localSchedule).format(new Date(timestamp));
const waitLabels = { daily_window: '等待每日启动时段', daily_cap: '已达今天的启动篇数上限',
  medium_cooldown: '等待 Medium 账号发布频率限制解除' } as const;

function runBadge(run: Run): typeof runBadges[RunStatus] | { label: string; tone: 'neutral' } {
  if (run.status === 'scheduled' && !run.scheduledAt) return { label: '等待启动', tone: 'neutral' };
  return runBadges[run.status];
}

function windowText(schedule: DailySchedule) {
  if (!schedule.start || !schedule.end || schedule.start === schedule.end) return '全天';
  return `${schedule.start}–${schedule.end}${schedule.end < schedule.start ? '（次日结束）' : ''}`;
}

function dailyTimeZone(value: string) {
  if (!value || value.length > 80 || /^[+-]/.test(value)) return undefined;
  try { return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone; }
  catch { return undefined; }
}

function readDailySchedule(form: FormData): DailySchedule {
  const timezone = dailyTimeZone(String(form.get('daily-timezone') ?? '').trim());
  const start = String(form.get('daily-start') ?? '');
  const end = String(form.get('daily-end') ?? '');
  const dailyCap = Number(form.get('daily-cap'));
  if (!timezone) throw new Error('请输入有效的 IANA 时区，例如 Asia/Shanghai。');
  if (Boolean(start) !== Boolean(end) || (start && ![start, end].every(value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value)))) {
    throw new Error('请同时填写开始和结束时间。两项都留空表示全天。');
  }
  if (!Number.isInteger(dailyCap) || dailyCap < 1 || dailyCap > 100) throw new Error('每日启动上限须为 1–100 篇。');
  return { timezone, start: start === end ? null : start, end: start === end ? null : end, dailyCap };
}

function appointmentInWindow(appointment: Date, { timezone, start, end }: DailySchedule) {
  if (!start || !end) return true;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(appointment);
  const minute = `${parts.find(part => part.type === 'hour')?.value}:${parts.find(part => part.type === 'minute')?.value}`;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

function parseLocalTime(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  const [year, month, day, hour, minute] = value.split(/[-T:]/).map(Number);
  if (year !== date.getFullYear() || month !== date.getMonth() + 1 || day !== date.getDate() ||
      hour !== date.getHours() || minute !== date.getMinutes()) return undefined;
  return date;
}

function useRun(id: string | undefined, version: number, onUnauthorized: () => void) {
  const [result, setResult] = useState<{ id: string; run?: Run; error?: string }>();
  useEffect(() => {
    if (!id) return;
    const runId = id;
    const controller = new AbortController();
    let timer: number | undefined;
    async function poll() {
      try {
        const { run } = await request<{ run: Run }>(runPath(runId), { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]) });
        if (controller.signal.aborted) return;
        setResult({ id: runId, run });
        if (unsettled(run)) timer = window.setTimeout(() => void poll(), 4500);
      } catch (error) {
        if (controller.signal.aborted) return;
        const message = viewError(error, onUnauthorized);
        setResult(previous => ({ id: runId, run: previous?.id === runId ? previous.run : undefined, error: message }));
        if (!(error instanceof ApiError) || error.status >= 500 || error.status === 408) timer = window.setTimeout(() => void poll(), 9000);
      }
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [id, version, onUnauthorized]);
  return result?.id === id ? result : undefined;
}

function useWrite(onUnauthorized: () => void) {
  const writing = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(false);
  async function perform(action: () => Promise<void>) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) {
      const known = failure instanceof ApiError ? ownLabel(failureLabels, failure.code) : undefined;
      const retryable = !known && uncertain(failure);
      setRetry(retryable);
      setError(retryable ? '操作回执待确认。可重试原请求核对结果。' : known || viewError(failure, onUnauthorized));
    } finally { setBusy(false); writing.current = false; }
  }
  return { perform, busy, error, retry, setError };
}

function DraftBody({ body }: { body: string }) {
  const [open, setOpen] = useState(false);
  return <details className="publishing-options" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>查看本版正文</summary>
    {open ? <p className="text-block publishing-body publication-intent-body">{body}</p> : null}
  </details>;
}

function StartBatch({ plan, account, platform, write, onClose, revisionCurrent, blockDraft, onStarted, onUnauthorized }: {
  plan: Plan; account: Account; platform: Platform; write: Write; revisionCurrent: boolean; onClose: () => void;
  blockDraft: (draft: PlanBatchDraft) => string; onStarted: (result: Receipt) => void; onUnauthorized: () => void;
}) {
  const [preview, setPreview] = useState<{ drafts?: PlanBatchDraft[]; error?: string }>();
  const [reload, setReload] = useState(0);
  const [timing, setTiming] = useState<'now' | 'scheduled'>('now');
  const [localTime, setLocalTime] = useState('');
  const [daily, setDaily] = useState(false);
  const [zoneInput, setZoneInput] = useState(localTimeZone);
  const [confirmed, setConfirmed] = useState(false);
  const attempted = useRef<StartInput>(null);
  const action = useWrite(onUnauthorized);
  const requiresTags = platform === 'csdn';
  const weibo = platform === 'weibo';
  const cnblogs = platform === 'cnblogs';
  const medium = platform === 'medium';
  const showFrozenCover = platform === 'baijiahao' || platform === 'dayu' || platform === 'bilibili';
  const showFrozenPublicationAssets = showFrozenCover || medium;
  const direct = requiresTags || weibo || cnblogs;
  const settingsToConfirm = weibo ? '正文和配图' : cnblogs ? '标题、Markdown 原文和配图顺序' : requiresTags ? '标签' :
    showFrozenPublicationAssets && platform === 'dayu' ? '原稿、横版和竖版封面、正文配图顺序' :
      showFrozenPublicationAssets && platform === 'baijiahao' ? '原稿、百家号封面设置顺序（可补充至 3 张）和正文配图顺序' :
      showFrozenPublicationAssets ? '原稿、封面和正文配图顺序' : '原稿';
  const appointment = parseLocalTime(localTime);
  const windowZone = daily && timing === 'scheduled' && appointment ? dailyTimeZone(zoneInput.trim()) : undefined;
  useEffect(() => {
    const controller = new AbortController();
    setPreview(undefined);
    setConfirmed(false);
    async function load() {
      const drafts: PlanBatchDraft[] = [];
      for (let offset = 0; offset < plan.draftIds.length; offset += 8) {
        const group = await Promise.all(plan.draftIds.slice(offset, offset + 8).map(async id => {
          const result = await request<{ draft: PlanBatchDraft }>(`/api/publishing/drafts/${encodeURIComponent(id)}`, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
          });
          if (result.draft?.id !== id || result.draft.accountId !== account.id) throw new ApiError('部分计划稿件无法在原账号中核对。', 409, 'publishing_plan_draft_unavailable');
          return result.draft;
        }));
        drafts.push(...group);
      }
      if (!controller.signal.aborted) setPreview({ drafts });
    }
    void load().catch(failure => { if (!controller.signal.aborted) setPreview({ error: viewError(failure, onUnauthorized) }); });
    return () => controller.abort();
  }, [account.id, onUnauthorized, plan, reload]);
  const drafts = preview?.drafts;
  const blocked = drafts?.map(blockDraft) ?? [];
  const canBegin = revisionCurrent && Boolean(drafts?.length) && !blocked.some(Boolean);
  function send(input: StartInput) {
    void action.perform(async () => onStarted(await write<Receipt>(planRunsPath(plan.id), input, 'POST', AbortSignal.timeout(30_000))));
  }
  function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (action.retry && attempted.current) { send(attempted.current); return; }
    if (!canBegin || !drafts || action.busy) return;
    const form = new FormData(event.currentTarget);
    if (form.get('confirm-start') !== 'on') { action.setError('请确认稿件清单、版本与启动设置。'); return; }
    if (timing === 'scheduled') {
      const delay = appointment ? appointment.getTime() - Date.now() : 0;
      if (!appointment || delay < minuteMs || delay > maxScheduleDelayMs) {
        action.setError('请选择有效的本机时间，预约须提前 1 分钟至 30 天。'); return;
      }
    }
    const minIntervalMinutes = Number(form.get('minIntervalMinutes'));
    if (!Number.isSafeInteger(minIntervalMinutes) || minIntervalMinutes < 0 || minIntervalMinutes > 1440) {
      action.setError('最小间隔须为 0–1440 的分钟整数。'); return;
    }
    let dailySchedule: DailySchedule | undefined;
    if (daily) {
      try { dailySchedule = readDailySchedule(form); }
      catch (error) { action.setError(error instanceof Error ? error.message : failureLabels.publishing_plan_daily_schedule_invalid); return; }
      if (timing === 'scheduled' && appointment && !appointmentInWindow(appointment, dailySchedule)) {
        action.setError(failureLabels.publishing_plan_appointment_outside_window); return;
      }
    }
    const items: StartInput['items'] = [];
    for (const draft of drafts) {
      const item = { draftId: draft.id, expectedRevision: draft.revision };
      if (!requiresTags) { items.push(item); continue; }
      const tags = String(form.get(`tags-${draft.id}`) ?? '').split(/\r?\n/).map(tag => tag.trim()).filter(Boolean);
      if (!tags.length || tags.length > 5 || tags.some(tag => tag.length > 32 || /[\u0000-\u001f\u007f]/.test(tag)) || new Set(tags).size !== tags.length) {
        action.setError(`「${draft.content.title}」需要 1–5 个不同的标签，每个最多 32 字符。`);
        return;
      }
      items.push({ ...item, tags });
    }
    const input = { expectedRevision: plan.revision, confirmed: true as const, items, minIntervalMinutes,
      ...(timing === 'scheduled' && appointment ? { scheduledAt: appointment.toISOString() } : {}),
      ...(dailySchedule ? { dailySchedule } : {}) };
    attempted.current = input;
    send(input);
  }
  return <Dialog title="确认启动稿件批次" busy={action.busy} onClose={onClose}>
    <form className="panel-body form" onSubmit={start} onChange={event => {
      if (!(event.target instanceof HTMLInputElement && event.target.name === 'confirm-start')) setConfirmed(false);
      action.setError('');
    }}>
      <dl className="publication-intent-facts">
        <div><dt>计划</dt><dd>{plan.label} · 第 {plan.revision} 版</dd></div>
        <div><dt>发布账号</dt><dd>{account.displayName} · {platformNames[platform]}<small>{account.platformAccountId}</small></dd></div>
      </dl>
      <p className="quiet">{direct ? `本次确认授权工作台按顺序向 ${platformNames[platform]} 提交以下全部稿件的所列版本。提交到平台后无法在工作台撤回。` :
        `本批次按顺序为${platformNames[platform]}稿件创建准备任务。每篇仍需打开原稿，核对并授权提交。`}</p>
      {weibo ? <p className="quiet">普通微博发送每稿的纯文本正文与选定配图。稿件标题仅供工作区管理使用。</p> : null}
      {cnblogs ? <p className="quiet">请先将博客园后台的默认编辑器设为 Markdown。任务会用此账号按所列版本一次提交每篇随笔，保留原文，并将上传后的配图链接按选定顺序追加到正文末尾。</p> : null}
      {medium ? <p className="quiet">有配图的稿件按本版顺序逐张插入原图，再打开 Publish 设置并交还浏览器。</p> : null}
      {!revisionCurrent && !action.retry ? <ErrorBanner message="计划或账号已变化。请关闭此窗口，刷新后重新核对。" /> : null}
      {preview?.error ? <><ErrorBanner message={preview.error} /><div className="actions"><button type="button" className="btn" onClick={() => setReload(value => value + 1)}>重试读取稿件</button></div></> : null}
      {!preview ? <p className="quiet" role="status">正在逐篇核对稿件版本…</p> : null}
      <fieldset className="resource-fields" disabled={action.busy || action.retry}>
        <fieldset className="publishing-choices publication-batch-timing">
          <legend>启动时间</legend>
          <div className="actions">
            <label className="collection-checkbox"><input type="radio" name="timing" checked={timing === 'now'}
              onChange={() => setTiming('now')} />立即开始</label>
            <label className="collection-checkbox"><input type="radio" name="timing" checked={timing === 'scheduled'}
              onChange={() => setTiming('scheduled')} />预约启动</label>
          </div>
          {timing === 'scheduled' ? <div className="field">
            <label htmlFor="publication-batch-time">本机日期与时间（{localTimeZone}）</label>
            <input id="publication-batch-time" type="datetime-local" value={localTime} required aria-describedby="publication-batch-time-note"
              onChange={event => setLocalTime(event.target.value)} />
            <small className="field-note" id="publication-batch-time-note">{appointment ? `${timeWithZone(appointment)}。` : ''}提前 1 分钟至 30 天预约一次。到预约时间 10 分钟后仍未启动，批次将过期。</small>
          </div> : null}
          <div className="field"><label htmlFor="publication-batch-interval">逐稿最小间隔（分钟）</label>
            <input id="publication-batch-interval" name="minIntervalMinutes" type="number" min={0} max={1440} step={1} defaultValue={0} required
              aria-describedby="publication-batch-interval-note" />
            <small className="field-note" id="publication-batch-interval-note">可填 0–1440。上一稿确认受理并释放浏览器后开始计时。填 0 表示不额外等待。</small>
          </div>
        </fieldset>
        <fieldset className="publishing-choices publication-batch-timing publication-daily-schedule">
          <legend>每日启动安排</legend>
          <label className="collection-checkbox"><input type="checkbox" checked={daily} onChange={event => setDaily(event.target.checked)} />启用每日时段和篇数上限</label>
          <fieldset className="publication-daily-fields" hidden={!daily} disabled={!daily} aria-label="每日时段与上限">
            <div className="resource-form-row">
              <label className="field"><span>每日时区</span><input name="daily-timezone" value={zoneInput} onChange={event => setZoneInput(event.target.value)}
                maxLength={80} placeholder="Asia/Shanghai" required spellCheck={false} /></label>
              <label className="field"><span>每日启动上限（篇）</span><input name="daily-cap" type="number" min={1} max={100} step={1} defaultValue={1} required /></label>
              <label className="field"><span>每天时段开始</span><input name="daily-start" type="time" step={60} aria-describedby="publication-daily-window-note" /></label>
              <label className="field"><span>每天时段结束</span><input name="daily-end" type="time" step={60} aria-describedby="publication-daily-window-note" /></label>
            </div>
            <small className="field-note" id="publication-daily-window-note">起止留空或相同表示全天。结束早于开始时，时段到次日结束。可在开始时刻启动，结束时刻起停止启动新稿。</small>
            <p className="quiet">新稿任务入队时计数，按所选时区的自然日零点重置。已入队的稿件可跨时段执行和收尾。</p>
            {appointment && windowZone ? <p className="quiet">每日时区的预约时间为 {timeWithZone(appointment, windowZone)}。</p> : null}
          </fieldset>
        </fieldset>
        {drafts ? <ol className="publication-batch-items">{drafts.map((draft, index) => <li key={draft.id}>
          <strong>{draft.content.title || '无标题稿件'}</strong> <span className="quiet">· 第 {draft.revision} 版</span>
          <DraftBody body={draft.content.body} />
          {(weibo || cnblogs) && draft.content.imageRefs?.length ? <details><summary>查看 {draft.content.imageRefs.length} 张配图{cnblogs ? '（按提交顺序）' : ''}</summary>
            <PublicationImages refs={draft.content.imageRefs} /></details> : null}
          {showFrozenPublicationAssets && (medium ? draft.content.imageRefs?.length : draft.content.coverRef || draft.content.imageRefs?.length || draft.content.baijiahaoAdditionalCoverRefs?.length) ? <details>
            <summary>{medium ? `查看 ${draft.content.imageRefs?.length} 张正文配图（按插入顺序）` :
              platform === 'dayu' ? '查看封面与正文配图（横版 1–3 张、可选竖版，按序）' :
              platform === 'baijiahao' ? `查看百家号封面与正文配图（${draft.content.baijiahaoAdditionalCoverRefs ? '封面 1–3 张' : '必选封面'}，按序）` : '查看封面与正文配图（按原稿顺序）'}</summary>
            <PublicationAssets platformId={platform} coverRef={draft.content.coverRef}
              dayuCover={draft.content.dayuCover} baijiahaoAdditionalCoverRefs={draft.content.baijiahaoAdditionalCoverRefs}
              imageRefs={draft.content.imageRefs} />
          </details> : showFrozenCover && draft.content.coverRef ? <details><summary>查看封面</summary>
            <PublicationImages refs={[draft.content.coverRef]} cover /></details> : null}
          {blocked[index] ? <p className="alert failure">{blocked[index]}</p> : null}
          {requiresTags && !blocked[index] ? <div className="field"><label htmlFor={`batch-tags-${draft.id}`}>{draft.content.title}的 CSDN 标签</label>
            <textarea id={`batch-tags-${draft.id}`} name={`tags-${draft.id}`} rows={2} required placeholder="每行一个，最多 5 个" /></div> : null}
        </li>)}</ol> : null}
        {canBegin ? <label className="collection-checkbox publication-authorize"><input type="checkbox" name="confirm-start" required
          checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
          {direct ? `我已核对账号、顺序、版本、${settingsToConfirm}与启动设置，并授权提交清单中的全部稿件。` :
            medium ? '我已核对账号、稿件版本、正文配图顺序和启动设置，按顺序准备所列稿件。' :
            showFrozenPublicationAssets && platform === 'dayu' ? `我已核对账号、顺序、版本、原稿、一张或三张横版封面、可选竖版封面、正文配图顺序和启动设置，按顺序准备所列稿件。` :
              showFrozenPublicationAssets && platform === 'baijiahao' ? '我已核对账号、顺序、版本、原稿、百家号封面设置顺序（可补充至 3 张）、正文配图顺序和启动设置，按顺序准备所列稿件。' :
              showFrozenPublicationAssets ? '我已核对账号、顺序、版本、原稿、封面、正文配图顺序和启动设置，按顺序准备所列稿件。' :
              '我确认所列稿件、版本与启动设置，按顺序准备。'}
        </label> : null}
      </fieldset>
      <ErrorBanner message={action.error} />
      <div className="resource-actions">
        <button type="button" className="btn" onClick={onClose} disabled={action.busy} data-initial-focus>取消</button>
        <button type="submit" className={direct ? 'btn resource-danger' : 'btn primary'} disabled={action.busy || !action.retry && !canBegin}>
          {action.busy ? '正在提交…' : action.retry ? '重试原请求' : timing === 'scheduled' ?
            (direct ? '确认授权并预约批次' : '确认预约准备批次') : direct ? '确认授权并启动批次' : '确认启动准备批次'}
        </button>
      </div>
    </form>
  </Dialog>;
}

function ControlBatch({ command, original, current, write, onClose, onDone, onUnauthorized }: {
  command: Command; original: Run; current?: Run; write: Write; onClose: () => void;
  onDone: (result: Receipt) => void; onUnauthorized: () => void;
}) {
  const action = useWrite(onUnauthorized);
  const { label, help } = operations[command];
  const changed = !current || current.revision !== original.revision;
  const send = () => void action.perform(async () => onDone(await write<Receipt>(runPath(original.id), {
    expectedRevision: original.revision, action: command,
  }, 'PATCH', AbortSignal.timeout(30_000))));
  return <Dialog title={label} busy={action.busy} onClose={onClose}>
    <div className="panel-body form">
      <p className="quiet">{help}</p>
      {command === 'resume' && original.dailySchedule ? <p className="quiet">下一稿仍须满足每日时段和篇数上限。</p> : null}
      {command === 'resume' && original.scheduledAt && original.items.every(item => item.status === 'pending') ?
        <p className="quiet">恢复后沿用预约时间。若到预约时间 10 分钟后仍未启动，请重新确认新批次。</p> : null}
      {changed && !action.retry ? <ErrorBanner message="批次状态已变化。请关闭窗口，核对此批次的最新状态。" /> : null}
      <ErrorBanner message={action.error} />
      <div className="resource-actions">
        <button type="button" className="btn" onClick={onClose} disabled={action.busy} data-initial-focus>取消</button>
        <button type="button" className={command === 'stop' ? 'btn resource-danger' : 'btn primary'} onClick={send}
          disabled={action.busy || changed && !action.retry}>
          {action.busy ? '正在提交…' : action.retry ? '重试原请求' : `确认${label}`}
        </button>
      </div>
    </div>
  </Dialog>;
}

export function PublishingPlanRuns({ plan, account, available, selectedRunId, version, onUnauthorized, onSelectRun, onOpenDraft, blockDraft, write }: {
  plan: Plan; account?: Account; available: boolean; selectedRunId?: string; version: number; onUnauthorized: () => void;
  onSelectRun: (id: string) => void; onOpenDraft: (draftId: string, runId: string) => void;
  blockDraft: (draft: PlanBatchDraft) => string; write: Write;
}) {
  const [refresh, setRefresh] = useState(0);
  const [start, setStart] = useState<{ plan: Plan; account: Account; platform: Platform }>();
  const [command, setCommand] = useState<{ command: Command; run: Run }>();
  const [notice, setNotice] = useState('');
  const history = useLibraryRead<{ runs: Run[] }>(planRunsPath(plan.id), refresh + version, onUnauthorized);
  const runs = history?.data?.runs ?? [];
  const runId = selectedRunId ?? runs[0]?.id;
  const selected = useRun(runId, refresh + version, onUnauthorized);
  const run = selected?.run;
  const platform = account && Object.hasOwn(platformNames, account.platformId) ? account.platformId as Platform : undefined;
  const busyRun = runs.some(item => unsettled(run?.id === item.id ? run : item)) || Boolean(run && unsettled(run));
  const canStart = available && Boolean(platform && account && !account.archived && account.profileId && account.platformAccountId) &&
    plan.status !== 'archived' && plan.draftIds.length > 0 && plan.draftIds.length <= 100;
  function changed(message: string, receipt: Receipt) {
    setStart(undefined);
    setCommand(undefined);
    onSelectRun(receipt.run.id);
    setNotice(message);
    setRefresh(previous => previous + 1);
  }
  return <section className="panel">
    <PanelHeading title={`${plan.label} · 执行批次`}><div className="actions">
      <button className="btn button-icon" type="button" aria-label="刷新执行批次" title="刷新执行批次" onClick={() => setRefresh(value => value + 1)}>⟳</button>
      {canStart && account && platform ? <button className="btn primary" type="button" disabled={!history?.data || Boolean(history.error) || busyRun}
        onClick={() => setStart({ plan, account, platform })}>启动批次</button> : null}
    </div></PanelHeading>
    <div className="panel-body form">
      {notice ? <p className="quiet" role="status">{notice}</p> : null}
      {history?.error ? <ErrorBanner message={history.error} /> : null}
      {plan.status === 'archived' ? <p className="quiet">此计划已归档，可查看已有批次。</p> : !platform ? <p className="quiet">此平台的计划可保存稿件清单。</p> : null}
      {busyRun ? <p className="quiet">请先处理当前预约或未结束的批次。</p> : null}
      {runs.length ? <ul className="resource-list" aria-label="批次记录">{runs.map(item => {
        const latest = item.id === run?.id ? run : item;
        return <li key={item.id} className="resource-row publishing-platform">
          <div className="resource-summary"><h3>{item.scheduledAt ? `预约 ${timeWithZone(item.scheduledAt, item.dailySchedule?.timezone)}` : timeText(item.createdAt)}</h3>
            <p>计划第 {item.planRevision} 版 · {item.items.length} 篇稿件{item.dailySchedule ? ' · 每日时段' : ''}</p></div>
          <div className="actions"><Tag badge={runBadge(latest)} /><button className="btn" type="button" aria-pressed={item.id === runId}
            onClick={() => { onSelectRun(item.id); setNotice(''); }}>查看批次</button></div>
        </li>;
      })}</ul> : history?.error ? null : <Empty title={history ? '还没有执行批次' : '正在读取执行批次…'} />}
      {runId ? <div className="detail-block publication-batch-detail">
        {selected?.error ? <ErrorBanner message={selected.error} /> : null}
        {!selected ? <p className="quiet" role="status">正在读取批次详情…</p> : null}
        {run ? <>
          <div className="actions"><h3>批次详情</h3><Tag badge={runBadge(run)} /></div>
          <p className="quiet" role="status">计划第 {run.planRevision} 版 · {run.items.filter(item => item.status === 'completed').length} / {run.items.length} 篇确认受理</p>
          <dl className="publication-intent-facts">
            <div><dt>启动安排</dt><dd>{run.scheduledAt ? <time dateTime={run.scheduledAt}>{timeWithZone(run.scheduledAt, run.dailySchedule?.timezone)}</time> :
              run.dailySchedule ? '符合每日安排时开始' : '立即开始'}</dd></div>
            <div><dt>逐稿最小间隔</dt><dd>{run.minIntervalMinutes || 0} 分钟</dd></div>
            {run.dailySchedule ? <>
              <div><dt>每日启动时段</dt><dd>{windowText(run.dailySchedule)}<small>{run.dailySchedule.timezone}</small></dd></div>
              <div><dt>每日启动上限</dt><dd>{run.dailySchedule.dailyCap} 篇<small>按当地自然日计算</small></dd></div>
            </> : null}
            {run.nextDispatchAt && (run.status === 'running' || (run.status === 'scheduled' && (!run.scheduledAt || run.waitReason))) ?
              <div><dt>{run.waitReason === 'medium_cooldown' ? '账号冷却截止' : '下次可开始'}</dt><dd><time dateTime={run.nextDispatchAt}>{timeWithZone(run.nextDispatchAt, run.dailySchedule?.timezone)}</time></dd></div> : null}
          </dl>
          {run.waitReason && (run.status === 'running' || run.status === 'scheduled') ? <p className="quiet" role="status">{run.waitReason === 'medium_cooldown' && run.nextDispatchAt && Date.parse(run.nextDispatchAt) <= Date.now()
            ? '账号冷却已结束，等待调度检查。' : waitLabels[run.waitReason] + '。'}</p> : null}
          {run.status === 'expired' ? <p className="quiet">错过预约时间，批次已过期。请重新确认后创建新批次。</p> : null}
          {run.status === 'blocked' ? <p className="quiet">请打开原稿和任务核对原因。核对后可用仍可提交的草稿组成新批次。</p> : null}
          <div className="actions">
            {(run.status === 'running' || run.status === 'scheduled' ? ['pause', 'stop'] as const : run.status === 'paused' ? ['resume', 'stop'] as const : []).map(kind =>
              <button key={kind} className={kind === 'stop' ? 'btn danger' : 'btn'} type="button" disabled={!available || Boolean(selected?.error)}
                onClick={() => setCommand({ command: kind, run })}>{operations[kind].label}</button>)}
          </div>
          <ol className="publication-batch-items">{[...run.items].sort((left, right) => left.position - right.position).map(item => <li key={item.id}>
            <div className="actions"><strong>{item.title || '无标题稿件'}</strong><Tag badge={itemBadges[item.status]} /></div>
            <p className="quiet">稿件第 {item.draftRevision} 版{[
              ownLabel(submissionLabels, item.submissionState), ownLabel(browserLabels, item.browserStatus),
            ].filter(Boolean).map(label => ` · ${label}`).join('')}</p>
            {item.tags?.length ? <p className="quiet">标签 {item.tags.join('、')}</p> : null}
            {item.failureCode ? <p className="quiet">{ownLabel(failureLabels, item.failureCode) || '请在原稿或执行任务中核对本项结果。'}</p> : null}
            {(run.platformId === 'toutiao' || run.platformId === 'juejin' || run.platformId === 'medium' || run.platformId === 'baijiahao' ||
              run.platformId === 'dayu' || run.platformId === 'bilibili') && item.status === 'active' ?
              <p className="quiet">准备就绪后，从原稿详情接管同一会话，再逐篇决定是否授权。</p> : null}
            <div className="publication-attempt-actions">
              <button className="btn" type="button" onClick={() => onOpenDraft(item.draftId, run.id)}>打开原稿</button>
              {item.taskId ? <a href={taskPath(item.taskId)}>查看执行任务</a> : null}
            </div>
          </li>)}</ol>
        </> : null}
      </div> : null}
    </div>
    {start ? <StartBatch plan={start.plan} account={start.account} platform={start.platform} write={write}
      revisionCurrent={available && plan.revision === start.plan.revision && account?.revision === start.account.revision && !account.archived}
      blockDraft={blockDraft} onUnauthorized={onUnauthorized}
      onClose={() => setStart(undefined)} onStarted={receipt => changed(receipt.created === false ? '已找到原批次。' : receipt.run.scheduledAt ? '已登记一次性预约批次。' :
        receipt.run.dailySchedule ? '已登记批次，将按每日安排启动。' : '已登记执行批次。', receipt)} /> : null}
    {command ? <ControlBatch command={command.command} original={command.run} current={run} write={write} onUnauthorized={onUnauthorized}
      onClose={() => setCommand(undefined)} onDone={receipt => changed(receipt.run.status === 'expired' ? '预约已过期，请重新确认新批次。' :
        `已确认${operations[command.command].label}请求。`, receipt)} /> : null}
  </section>;
}
