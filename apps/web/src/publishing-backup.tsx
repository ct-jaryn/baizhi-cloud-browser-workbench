import { useEffect, useId, useRef, useState } from 'react';
import type { PublicationDraft } from '../../../packages/domain/publishing/index.js';
import type { DraftState, PlanStatus } from '../../../packages/domain/publishing/store/store.js';
import { useFeature } from './features';
import { ApiError, request } from './api';
import { Dialog, ErrorBanner, useLibraryRead } from './library-controls';
import type { LibraryProps } from './library-controls';
import { Empty, PanelHeading, Tag, timeText } from './task-view';

const root = '/api/publishing-backup';
const archivePath = (id: string) => `${root}/archives/${encodeURIComponent(id)}`;
const archiveFormat = 'jaryn-web-publishing-backup';
const fileLimit = 16 * 1024 * 1024;

type Identity = { displayName: string; platformId: string; platformAccountId: string };
export type RecoveryAccount = Identity & { id: string; profileId: string; verifiedAt: string; archived: boolean; revision: number };
type Counts = { drafts: number; plans: number; historical: number; media: number };
type ArchiveSummary = { id: string; digest: string; account: Identity; createdAt: string; counts: Counts };
type ArchiveDraft = { id: string; content: PublicationDraft; revision: number; state: DraftState; createdAt: string; updatedAt: string; potentiallyDispatched: boolean };
type ArchivePlan = { id: string; label: string; draftIds: string[]; status: PlanStatus; revision: number; createdAt: string; updatedAt: string };
type ArchiveAsset = { id: string; sha256: string; mime: string; size: number };
type Mappings = { drafts: Record<string, string>; plans: Record<string, string> };
type Archive = Omit<ArchiveSummary, 'counts'> & { drafts: ArchiveDraft[]; plans: ArchivePlan[]; assets: ArchiveAsset[]; materialized: Mappings };
type Proof = { previewId: string; expiresAt: string };
type ImportPreview = Proof & { digest: string; account: Omit<Identity, 'platformAccountId'>; counts: Counts };
type ImportReceipt = { archiveId: string; digest: string };
type Blocked = { id: string; code: string; assetIds?: string[] };
type RestorePreview = Proof & { draftIds: string[]; planIds: string[]; blockedDrafts: Blocked[]; blockedPlans: Blocked[]; media: Record<string, string> };
type Target = { accountId: string; expectedAccountRevision: number };
type Phase = 'download' | 'preview' | 'confirm';

const failureLabels: Record<string, string> = {
  request_too_large: '发文备份文件超过 16 MiB 上限。',
  backup_too_large: '发文备份文件超过 16 MiB 上限。',
  publishing_backup_too_large: '此账号的发文档案超过 16 MiB 导出上限。',
  backup_invalid: '发文备份格式或数据无效。',
  invalid_json: '发文备份格式或数据无效。',
  backup_checksum_mismatch: '文件内容与快照校验值不一致，请使用原始备份。',
  publishing_restore_account_mismatch: '请选择与原档案平台和账号编号完全一致的已核验账号。',
  publishing_binding_conflict: '请选择与原档案平台和账号编号完全一致的已核验账号。',
  publishing_account_archived: '目标发布账号已停用。启用并重新核验账号后可重新预检。',
  publishing_restore_preview_expired: '预检已过期，请重新预检。',
  publishing_restore_target_changed: '目标账号或素材状态已变化。请重新预检，再确认恢复范围。',
  publishing_restore_request_conflict: '请求与档案或目标账号不匹配，请重新预检。',
  identity_evidence_required: '请先通过「发布账号」用当前管理员会话重新核验同一账号。',
  stable_identity_required: '需要最近 15 分钟内的稳定账号核验。请重新核验并更新绑定。',
  publishing_revision_changed: '发布账号版本已变化，请刷新账号列表并重新预检。',
  historical_draft: '原稿属于历史状态，仅保留历史',
  media_unavailable: '原封面或配图缺失',
  media_batch_limit: '所需素材超出单次使用上限',
  body_already_dispatched: '同一内容已有提交记录，仅保留历史',
  archived_plan: '原计划已归档',
  draft_unavailable: '计划包含暂不可转入的稿件',
};
const staleCodes = new Set([
  'publishing_restore_preview_expired', 'publishing_restore_target_changed', 'publishing_restore_request_conflict',
  'publishing_restore_account_mismatch', 'publishing_binding_conflict', 'publishing_account_archived', 'publishing_revision_changed',
  'identity_evidence_required', 'stable_identity_required',
]);
const knownLabel = (code: string) => Object.hasOwn(failureLabels, code) ? failureLabels[code] : undefined;
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status < 300 || error.status === 408 || error.status >= 500;
const validProof = (proof?: Proof) => typeof proof?.previewId === 'string' && Boolean(proof.previewId) && Number.isFinite(Date.parse(proof.expiresAt));
const stateLabels: Record<DraftState | PlanStatus, string> = {
  draft: '草稿', archived: '已归档', authorized: '曾获授权', submitting: '原提交中', unknown: '结果待核验',
  submitted: '原平台已受理', published: '原平台已发布', rejected: '原平台未通过', paused: '原计划已暂停',
};
const countText = (counts: Counts) => `稿件 ${counts.drafts} · 历史稿件 ${counts.historical} · 计划 ${counts.plans} · 素材引用 ${counts.media}`;

function useBackupRequest(onUnauthorized: () => void) {
  const controller = useRef<AbortController>(null);
  const [busy, setBusy] = useState<Phase>();
  const [error, setError] = useState('');
  useEffect(() => () => controller.current?.abort(), []);
  async function run(phase: Phase, action: (signal: AbortSignal) => Promise<void>, failed: (error: unknown) => string) {
    if (controller.current) return;
    const current = new AbortController();
    controller.current = current;
    setBusy(phase);
    setError('');
    try { await action(AbortSignal.any([current.signal, AbortSignal.timeout(90_000)])); }
    catch (error) {
      if (current.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onUnauthorized();
      else setError(failed(error));
    } finally {
      if (!current.signal.aborted) { controller.current = null; setBusy(undefined); }
    }
  }
  return { busy, active: controller, error, setError, run };
}

function safeError(error: unknown, fallback: string) {
  if (!(error instanceof ApiError)) return fallback;
  return knownLabel(error.code) || (error.status === 403 ? '此操作需要工作区管理员权限。' : fallback);
}

function useExpired(proof?: Proof) {
  const [expiredId, setExpiredId] = useState<string>();
  const id = proof?.previewId;
  const end = Date.parse(proof?.expiresAt ?? '');
  useEffect(() => {
    if (!id || !Number.isFinite(end)) return;
    const timer = window.setTimeout(() => setExpiredId(id), Math.max(0, end - Date.now()));
    return () => window.clearTimeout(timer);
  }, [end, id]);
  return Boolean(id && (expiredId === id || end <= Date.now()));
}

export function PublishingBackupDownload({ accountId, onUnauthorized }: LibraryProps & { accountId: string }) {
  const call = useBackupRequest(onUnauthorized);
  return <>
    <button className="btn" type="button" disabled={Boolean(call.busy)} onClick={() => void call.run('download', async signal => {
      const response = await fetch(`${root}/export/${encodeURIComponent(accountId)}`, { signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new ApiError('', response.status, typeof body?.error?.code === 'string' ? body.error.code : '');
      }
      if (response.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') throw new Error('Invalid publishing archive');
      const data = await response.blob();
      signal.throwIfAborted();
      if (!data.size || data.size > fileLimit) throw new ApiError('', 413, 'backup_too_large');
      const filename = /filename="?([a-z0-9_.-]{1,150}\.json)"?(?:;|$)/i.exec(response.headers.get('content-disposition') ?? '')?.[1]
        ?? 'jaryn-publishing-backup.json';
      const objectUrl = URL.createObjectURL(data);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      try { link.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(objectUrl), 5000); }
    }, error => safeError(error, '发文档案下载失败，请稍后重试。'))}>{call.busy ? '正在导出…' : '导出发文档案'}</button>
    <ErrorBanner message={call.error} />
  </>;
}

function ImportArchive({ onClose, onImported, platformLabel, onUnauthorized }: LibraryProps & {
  onClose: () => void; onImported: (id: string) => void; platformLabel: (id: string) => string;
}) {
  const fileId = useId();
  const call = useBackupRequest(onUnauthorized);
  const [file, selectFile] = useState<File>();
  const [prepared, prepare] = useState<{ backup: object; preview: ImportPreview }>();
  const [confirmed, confirm] = useState(false);
  const [retryId, setRetryId] = useState<string>();
  const preview = prepared?.preview;
  const expired = useExpired(preview);
  function clear() { prepare(undefined); confirm(false); setRetryId(undefined); call.setError(''); }
  function inspect() {
    if (!file || call.active.current) return;
    clear();
    if (!file.size || file.size > fileLimit) { call.setError('请选择 16 MiB 以内的有效发文备份文件。'); return; }
    return call.run('preview', async signal => {
      let backup: unknown;
      try { backup = JSON.parse(await file.text()); } catch { throw new ApiError('', 400, 'backup_invalid'); }
      signal.throwIfAborted();
      if (!backup || typeof backup !== 'object' || !('format' in backup) || backup.format !== archiveFormat ||
        !('version' in backup) || backup.version !== 1) throw new ApiError('', 400, 'backup_invalid');
      const result = await request<ImportPreview>(root + '/preview', { body: { backup }, signal });
      signal.throwIfAborted();
      if (!validProof(result) || !result.account || !result.counts || !/^[a-f0-9]{64}$/.test(result.digest)) throw new Error('Invalid archive preview');
      prepare({ backup, preview: result });
    }, error => safeError(error, '无法预检发文备份，请检查文件后重试。'));
  }
  function save() {
    if (!prepared || !retryId && (!confirmed || expired || Date.parse(prepared.preview.expiresAt) <= Date.now())) return;
    const requestId = retryId ?? crypto.randomUUID();
    return call.run('confirm', async signal => {
      const receipt = await request<ImportReceipt>(root + '/import', {
        body: { backup: prepared.backup, previewId: prepared.preview.previewId, requestId, confirm: true }, signal,
      });
      signal.throwIfAborted();
      if (!receipt?.archiveId || receipt.digest !== prepared.preview.digest) throw new Error('Invalid archive import receipt');
      onImported(receipt.archiveId);
    }, error => {
      if (error instanceof ApiError && staleCodes.has(error.code)) prepare(undefined);
      setRetryId(uncertain(error) ? requestId : undefined);
      confirm(false);
      return uncertain(error) ? '档案保存回执未确认，可重试原请求。' : safeError(error, '未能保存档案，请重新核对预检。');
    });
  }
  return <Dialog title="导入只读发文档案" busy={Boolean(call.busy)} onClose={onClose}>
    <div className="panel-body form">
      <p className="quiet">文件包含账号信息和原稿正文，请妥善保管。支持 16 MiB 以内的发文备份 JSON。</p>
      <div className="field"><label htmlFor={fileId}>发文备份文件</label>
        <input id={fileId} type="file" accept=".json,application/json" disabled={Boolean(call.busy)} data-initial-focus
          onChange={event => { selectFile(event.target.files?.[0]); clear(); }} />
      </div>
      <div className="actions"><button className="btn" type="button" disabled={!file || Boolean(call.busy)} onClick={() => void inspect()}>
        {call.busy === 'preview' ? '正在预检…' : '预检发文备份'}
      </button></div>
      {preview ? <div className="detail-block" role="status">
        <h3>{expired ? '预检已过期' : '可保存为只读档案'}</h3>
        <p>{preview.account.displayName} · {platformLabel(preview.account.platformId)}</p>
        <p className="quiet">{countText(preview.counts)}</p>
      </div> : null}
      {retryId ? <div className="actions"><button type="button" className="btn primary" disabled={Boolean(call.busy)} onClick={() => void save()}>
        {call.busy === 'confirm' ? '正在核对…' : '重试原请求'}
      </button></div> : preview && !expired ? <div className="actions">
        <label className="publication-authorize"><input type="checkbox" checked={confirmed} disabled={Boolean(call.busy)}
          onChange={event => confirm(event.target.checked)} /> 确认保存为只读档案</label>
        <button type="button" className="btn primary" disabled={!confirmed || Boolean(call.busy)} onClick={() => void save()}>
          {call.busy === 'confirm' ? '正在保存…' : '确认保存档案'}
        </button>
      </div> : null}
      <ErrorBanner message={call.error} />
    </div>
  </Dialog>;
}

function RestoreArchive({ archive, accounts, refreshAccounts, onClose, onRestored, onUnauthorized }: LibraryProps & {
  archive: Archive; accounts: RecoveryAccount[]; refreshAccounts: () => void; onClose: () => void; onRestored: (result: Mappings) => void;
}) {
  const selectId = useId();
  const call = useBackupRequest(onUnauthorized);
  const [accountId, choose] = useState('');
  const [prepared, prepare] = useState<{ target: Target; preview: RestorePreview }>();
  const [confirmed, confirm] = useState(false);
  const [retryId, setRetryId] = useState<string>();
  const eligible = accounts.filter(account => !account.archived && account.verifiedAt && account.profileId &&
    account.platformId === archive.account.platformId && account.platformAccountId === archive.account.platformAccountId);
  const account = eligible.find(account => account.id === accountId);
  const preview = prepared?.preview;
  const expired = useExpired(preview);
  const changed = Boolean(prepared && account?.revision !== prepared.target.expectedAccountRevision);
  const draftTitles = new Map(archive.drafts.map(item => [item.id, item.content.title || '无标题稿件']));
  const planTitles = new Map(archive.plans.map(item => [item.id, item.label]));
  const manifestAssets = new Set(archive.assets.map(item => item.id.toLowerCase()));
  const missingMedia = preview?.blockedDrafts.filter(item => item.code === 'media_unavailable') ?? [];
  const canRestoreMedia = missingMedia.some(item => item.assetIds?.some(id => manifestAssets.has(id.toLowerCase())));
  const unresolvedMedia = missingMedia.some(item => !item.assetIds?.length || item.assetIds.some(id => !manifestAssets.has(id.toLowerCase())));
  function clear() { prepare(undefined); confirm(false); setRetryId(undefined); call.setError(''); }
  function inspect() {
    if (!account || call.active.current) return;
    clear();
    const target = { accountId: account.id, expectedAccountRevision: account.revision };
    return call.run('preview', async signal => {
      const result = await request<RestorePreview>(archivePath(archive.id) + '/restore-preview', { body: target, signal });
      signal.throwIfAborted();
      if (!validProof(result) || !Array.isArray(result.draftIds) || !Array.isArray(result.planIds) || !result.media ||
        !Array.isArray(result.blockedDrafts) || !Array.isArray(result.blockedPlans)) throw new Error('Invalid draft restore preview');
      prepare({ target, preview: result });
    }, error => safeError(error, '转入预检未完成，请检查账号和所需素材。'));
  }
  function restore() {
    if (!prepared || !retryId && (!usable || !confirmed || expired || changed || Date.parse(prepared.preview.expiresAt) <= Date.now())) return;
    const requestId = retryId ?? crypto.randomUUID();
    return call.run('confirm', async signal => {
      const receipt = await request<Mappings>(archivePath(archive.id) + '/restore', { body: {
        ...prepared.target, previewId: prepared.preview.previewId, requestId, confirm: true,
      }, signal });
      signal.throwIfAborted();
      if (!receipt?.drafts || !receipt.plans) throw new Error('Invalid draft restore receipt');
      onRestored(receipt);
    }, error => {
      if (error instanceof ApiError && staleCodes.has(error.code)) prepare(undefined);
      setRetryId(uncertain(error) ? requestId : undefined);
      confirm(false);
      return uncertain(error) ? '转入回执未确认，可重试原请求核对。' : safeError(error, '转入未完成，请重新预检。');
    });
  }
  const usable = Boolean(preview && (preview.draftIds.length || preview.planIds.length));
  return <Dialog title="转入发文工作台" busy={Boolean(call.busy)} onClose={onClose}>
    <div className="panel-body form">
      <p className="quiet">仅转入可恢复的未派发稿件。恢复的计划保持暂停，历史稿件留在只读档案。所选账号须与原平台及账号一致，并有最近 15 分钟内的身份核验。</p>
      <div className="field"><label htmlFor={selectId}>目标发布账号</label>
        <select id={selectId} value={accountId} disabled={Boolean(call.busy)} data-initial-focus
          onChange={event => { choose(event.target.value); clear(); }}>
          <option value="">选择已核验的同一账号</option>{eligible.map(item => <option key={item.id} value={item.id}>
            {item.displayName} · {item.platformAccountId} · 核验于 {timeText(item.verifiedAt)}
          </option>)}
        </select>
      </div>
      {!eligible.length ? <p className="quiet">当前没有匹配账号。请在「发布账号」核验并绑定档案中的同一账号。</p> : null}
      <div className="actions">
        <button type="button" className="btn" disabled={!account || Boolean(call.busy)} onClick={() => void inspect()}>
          {call.busy === 'preview' ? '正在预检…' : '预检转入范围'}
        </button>
        <button type="button" className="btn text" disabled={Boolean(call.busy)} onClick={refreshAccounts}>刷新账号</button>
      </div>
      {preview ? <div className="detail-block" role="status">
        <h3>{changed ? '账号已变化，请重新预检' : expired ? '预检已过期' : usable ? '可转入工作台' : '当前无可转入内容'}</h3>
        <p className="quiet">可转入 {preview.draftIds.length} 份草稿 · {preview.planIds.length} 份暂停计划 · 匹配 {Object.keys(preview.media).length} 份素材。</p>
        {preview.blockedDrafts.length || preview.blockedPlans.length ? <ul className="publishing-receipts">
          {preview.blockedDrafts.map(item => <li key={item.id}>{draftTitles.get(item.id) || '稿件'} · {knownLabel(item.code) || '暂不可转入'}
            {item.code === 'media_unavailable' && item.assetIds?.length ? <details className="publishing-archive-files">
              <summary>{item.assetIds.length} 份缺失素材备份</summary>
              <ul>{item.assetIds.map(id => <li key={id}>{manifestAssets.has(id.toLowerCase()) ? <code>jaryn-asset-{id}.jaryn-asset</code> :
                <>原素材 <code>{id}</code> 缺少档案校验记录</>}</li>)}</ul>
            </details> : null}</li>)}
          {preview.blockedPlans.map(item => <li key={item.id}>{planTitles.get(item.id) || '计划'} · {knownLabel(item.code) || '暂不可转入'}</li>)}
        </ul> : null}
        {canRestoreMedia ? <p className="quiet">请先在素材库恢复所需的原素材备份，再重新预检。</p> : null}
        {unresolvedMedia ? <p className="quiet">缺少原素材校验记录的稿件继续保留在只读档案中。</p> : null}
      </div> : null}
      {retryId ? <button type="button" className="btn primary" disabled={Boolean(call.busy)} onClick={() => void restore()}>
        {call.busy === 'confirm' ? '正在核对…' : '重试原请求'}
      </button> : usable && !expired && !changed ? <div className="actions">
        <label className="publication-authorize"><input type="checkbox" checked={confirmed} disabled={Boolean(call.busy)}
          onChange={event => confirm(event.target.checked)} /> 确认转入草稿和暂停计划</label>
        <button type="button" className="btn primary" disabled={!confirmed || Boolean(call.busy)} onClick={() => void restore()}>
          {call.busy === 'confirm' ? '正在转入…' : '确认转入工作台'}
        </button>
      </div> : null}
      <ErrorBanner message={call.error} />
    </div>
  </Dialog>;
}

function ArchivedDraft({ draft, materializedId, onOpenDraft }: {
  draft: ArchiveDraft; materializedId?: string; onOpenDraft: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const media = Number(Boolean(draft.content.coverRef)) + (draft.content.imageRefs?.length ?? 0);
  return <li>
    <details onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{draft.content.title || '无标题稿件'} · {stateLabels[draft.state]}{draft.potentiallyDispatched || draft.state !== 'draft' ? ' · 只读历史' : ''}</summary>
      {open ? <div className="publishing-archive-draft">
        <p className="quiet">原稿版本 {draft.revision} · 更新于 {timeText(draft.updatedAt)} · {media} 份素材引用</p>
        <pre className="publishing-body" aria-label="档案正文" tabIndex={0}>{draft.content.body}</pre>
        {materializedId ? <div className="actions"><button type="button" className="btn" onClick={() => onOpenDraft(materializedId)}>查看工作台草稿</button></div> : null}
      </div> : null}
    </details>
  </li>;
}

export function PublishingBackup({ accounts, platformLabel, refreshAccounts, onRestored, onOpenDraft, onUnauthorized }: LibraryProps & {
  accounts: RecoveryAccount[]; platformLabel: (id: string) => string; refreshAccounts: () => void;
  onRestored: () => void; onOpenDraft: (id: string) => void;
}) {
  // 导入与档案恢复属于跨工作区迁移能力；导出与只读查看保留。
  const migration = useFeature('migration');
  const [generation, refresh] = useState(0);
  const [selected, select] = useState<string>();
  const [dialog, setDialog] = useState<'import' | 'restore'>();
  const [notice, setNotice] = useState('');
  const [cursors, setCursors] = useState<string[]>([]);
  const before = cursors.at(-1);
  const list = useLibraryRead<{ archives: ArchiveSummary[]; nextBefore?: string }>(root + '/archives' +
    (before ? `?before=${encodeURIComponent(before)}` : ''), generation, onUnauthorized);
  const next = list?.data?.nextBefore;
  const detail = useLibraryRead<{ archive: Archive }>(selected ? archivePath(selected) : null, generation, onUnauthorized);
  const archive = detail?.data?.archive;
  function update(message?: string) { setDialog(undefined); setNotice(message || ''); refresh(value => value + 1); }
  return <>
    <section className="panel">
      <PanelHeading title="发文备份"><div className="actions">
        <button type="button" className="btn button-icon" aria-label="刷新发文档案" onClick={() => update()}>⟳</button>
        {migration ? <button type="button" className="btn primary" onClick={() => setDialog('import')}>导入只读档案</button> : null}
      </div></PanelHeading>
      <div className="panel-body form">
        <p className="quiet">在「发布账号」可导出单账号档案。资料包括原稿、历史状态、计划和素材引用。图片文件通过素材备份单独保存和恢复。</p>
        <ErrorBanner message={list?.error ? '暂时无法读取发文档案。' : undefined} />
        {notice ? <p role="status" className="quiet">{notice}</p> : null}
      </div>
      {list?.data?.archives.length ? <ul className="resource-list">{list.data.archives.map(item => <li className="resource-row publishing-row" key={item.id}>
        <div className="resource-summary"><h3>{item.account.displayName}</h3><p>{platformLabel(item.account.platformId)} · {timeText(item.createdAt)}</p>
          <p>{countText(item.counts)}</p></div>
        <Tag badge={{ label: '只读档案', tone: 'neutral' }} />
        <div className="actions"><button type="button" className="btn" aria-pressed={item.id === selected}
          onClick={() => { select(item.id); setNotice(''); }}>查看档案</button></div>
      </li>)}</ul> : <Empty title={list ? '暂无发文档案' : '正在读取发文档案…'} />}
      {before || next ? <nav className="panel-body actions" aria-label="发文档案分页">
        {before ? <button type="button" className="btn" onClick={() => { select(undefined); setCursors(previous => previous.slice(0, -1)); }}>上一页</button> : null}
        {next && !list?.error ? <button type="button" className="btn" onClick={() => { select(undefined); setCursors(previous => [...previous, next]); }}>下一页</button> : null}
      </nav> : null}
    </section>
    {selected ? <section className="panel">
      <PanelHeading title={archive?.account.displayName || '发文档案'}>
        {archive ? <button type="button" className="btn" onClick={() => setDialog('restore')}>转入工作台</button> : null}
      </PanelHeading>
      {detail?.error ? <div className="panel-body"><ErrorBanner message="暂时无法读取所选档案。" /></div> : !archive ? <Empty title="正在读取档案…" /> :
        <div className="panel-body form">
          <p className="quiet">{platformLabel(archive.account.platformId)} · 原账号 {archive.account.platformAccountId} · 保存于 {timeText(archive.createdAt)}</p>
          <section className="detail-block"><h3>稿件与历史</h3>
            {archive.drafts.length ? <ul className="publishing-archive-list">{archive.drafts.map(item => <ArchivedDraft key={item.id} draft={item} onOpenDraft={onOpenDraft}
              materializedId={Object.hasOwn(archive.materialized.drafts, item.id) ? archive.materialized.drafts[item.id] : undefined} />)}</ul> :
              <p className="quiet">此档案没有稿件。</p>}
          </section>
          <section className="detail-block"><h3>稿件计划</h3>
            {archive.plans.length ? <ul className="publishing-receipts">{archive.plans.map(item => <li key={item.id}>
              <strong>{item.label}</strong> · {stateLabels[item.status]} · {item.draftIds.length} 份稿件
              {Object.hasOwn(archive.materialized.plans, item.id) ? ' · 已在工作台' : ''}
            </li>)}</ul> : <p className="quiet">此档案没有稿件计划。</p>}
          </section>
        </div>}
    </section> : null}
    {dialog === 'import' ? <ImportArchive platformLabel={platformLabel} onUnauthorized={onUnauthorized} onClose={() => setDialog(undefined)}
      onImported={id => { setCursors([]); select(id); update('发文档案已保存。'); }} /> : null}
    {dialog === 'restore' && archive ? <RestoreArchive key={archive.id} archive={archive} accounts={accounts} onUnauthorized={onUnauthorized} onClose={() => setDialog(undefined)}
      refreshAccounts={refreshAccounts} onRestored={result => {
        update(`已确认转入 ${Object.keys(result.drafts).length} 份草稿及 ${Object.keys(result.plans).length} 份暂停计划。`);
        onRestored();
      }} /> : null}
  </>;
}
