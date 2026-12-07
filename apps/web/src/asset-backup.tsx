import { useEffect, useId, useRef, useState } from 'react';
import type { AssetItem, AssetLibrary } from '../../../packages/domain/assets/index.js';
import { ApiError } from './api';
import { Dialog, ErrorBanner, useLibraryRead } from './library-controls';
import type { LibraryProps } from './library-controls';
import { timeText } from './task-view';

const root = '/api/asset-backup';
const containerType = 'application/octet-stream';
const imageLimit = 8 * 1024 * 1024;
const archiveLimit = imageLimit + 4 * 1024 + 12;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sha256 = /^[0-9a-f]{64}$/;
const formats: Record<string, string> = {
  'image/jpeg': 'JPEG', 'image/png': 'PNG', 'image/gif': 'GIF', 'image/webp': 'WebP', 'image/bmp': 'BMP',
};
const sizeText = (bytes: number) => bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB` : `${Math.max(1, Math.ceil(bytes / 1024))} KiB`;

type BackupPreview = {
  previewId: string;
  targetLibraryId: string;
  digest: string;
  expiresAt: string;
  asset: { name: string; mime: string; bytes: number; sha256: string };
  alreadyPresent: boolean;
};
type AssetRestoreReceipt = { assetId: string; libraryId: string; reused: boolean };
type RestoreAttempt = { file: File; libraryId: string; previewId: string; requestId: string };

const messages: Record<string, string> = {
  asset_backup_invalid: '请选择从素材详情导出的有效 .jaryn-asset 文件。',
  asset_backup_integrity: '备份内容校验失败，请使用原始备份文件。',
  asset_backup_preview_expired: '预检已过期，请重新预检后再确认。',
  asset_backup_target_changed: '目标库中的匹配内容已变化，请重新预检。',
  asset_backup_request_conflict: '请求编号与当前备份或目标库不一致，请重新预检。',
  asset_backup_too_large: '备份文件超过上限。单张图片最多 8 MiB。',
  request_too_large: '备份文件超过上限。单张图片最多 8 MiB。',
  asset_too_large: '备份中的图片超过 8 MiB。',
  invalid_asset_type: '目前支持 JPEG、PNG、GIF、WebP 或 BMP 图片素材。',
  asset_not_found: '该素材已不可用，请刷新素材库后重试。',
  asset_library_not_found: '目标素材库已不可用，请关闭对话框并重新选择。',
  asset_library_full: '目标素材库已满，请选择其他素材库。',
  asset_storage_unavailable: '素材存储暂不可用，请稍后重试。',
  asset_integrity_failed: '原素材内容校验失败。',
};

function message(error: unknown, fallback: string, onUnauthorized: () => void) {
  if (error instanceof ApiError && error.status === 401) { onUnauthorized(); return ''; }
  if (error instanceof ApiError && error.status === 403) return '导出和恢复素材备份需要工作区管理员权限。';
  return error instanceof ApiError && Object.hasOwn(messages, error.code) ? messages[error.code] : fallback;
}

function uncertainReceipt(error: unknown) {
  return !(error instanceof ApiError) || error.status === 408 || error.status >= 500 && error.code !== 'asset_integrity_failed';
}

async function ensureOk(response: Response) {
  if (response.ok) return;
  const body = await response.json().catch(() => null);
  throw new ApiError('', response.status, typeof body?.error?.code === 'string' ? body.error.code : '');
}

async function postArchive<T>(operation: 'preview' | 'apply', libraryId: string, file: File, signal: AbortSignal, headers?: Record<string, string>) {
  const query = new URLSearchParams({ libraryId });
  const response = await fetch(`${root}/${operation}?${query}`, {
    method: 'POST', body: file, signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'content-type': containerType, ...headers },
  });
  await ensureOk(response);
  return await response.json() as T;
}

function useAssetBackupOperation<Operation extends string>() {
  const controller = useRef<AbortController>(null);
  const [busy, setBusy] = useState<Operation>();
  useEffect(() => () => controller.current?.abort(), []);
  async function run(operation: Operation, action: (signal: AbortSignal) => Promise<void>, failed: (error: unknown) => void) {
    if (controller.current) return;
    const current = new AbortController();
    controller.current = current;
    setBusy(operation);
    try { await action(AbortSignal.any([current.signal, AbortSignal.timeout(90_000)])); }
    catch (error) { if (!current.signal.aborted) failed(error); }
    finally {
      if (!current.signal.aborted) { controller.current = null; setBusy(undefined); }
    }
  }
  return { busy, run, active: controller };
}

export function AssetBackupDownload({ assetId, onUnauthorized }: LibraryProps & { assetId: string }) {
  const { busy, run } = useAssetBackupOperation<'download'>();
  const [error, setError] = useState('');
  return <>
    <button className="btn" type="button" disabled={Boolean(busy)} onClick={() => void run('download', async signal => {
      setError('');
      const response = await fetch(`${root}/export/${encodeURIComponent(assetId)}`, {
        signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      });
      await ensureOk(response);
      if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== containerType) throw new Error('Invalid asset archive response');
      const blob = await response.blob();
      signal.throwIfAborted();
      if (!blob.size || blob.size > archiveLimit) throw new Error('Invalid asset archive size');
      const disposition = response.headers.get('content-disposition') ?? '';
      const filename = /filename="?([a-z0-9_-]{1,100}\.jaryn-asset)"?(?:;|$)/i.exec(disposition)?.[1] ?? 'jaryn-asset.jaryn-asset';
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = filename;
      try { anchor.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(objectUrl), 5000); }
    }, failure => setError(message(failure, '无法导出素材备份，请稍后重试。', onUnauthorized)))}>
      {busy ? '正在导出…' : '导出素材备份'}
    </button>
    <ErrorBanner message={error} />
  </>;
}

function AssetRestoreResult({ receipt, onOpen, onUnauthorized }: LibraryProps & {
  receipt: AssetRestoreReceipt;
  onOpen: (asset: AssetItem) => void;
}) {
  const items = useLibraryRead<{ items: AssetItem[] }>(`/api/assets/libraries/${encodeURIComponent(receipt.libraryId)}/items`, 0, onUnauthorized);
  const asset = !items?.error ? items?.data?.items.find(item => item.id === receipt.assetId && item.libraryId === receipt.libraryId) : undefined;
  return <div className="detail-block" role="status">
    <h3>恢复已确认</h3>
    <label className="field"><span>素材编号</span><input readOnly value={receipt.assetId} className="mono" /></label>
    {asset && receipt.reused ? <p className="quiet">本次沿用了库中的原素材。</p> : null}
    {asset ? <div className="actions"><button className="btn" type="button" onClick={() => onOpen(asset)}>查看素材</button></div> :
      <p className="quiet">{items?.error ? '暂时无法核对目标库中的素材。' : items?.data ? '目标库当前未显示该素材。' : '正在核对目标库中的素材…'}</p>}
  </div>;
}

export function AssetBackupRestore({ library, onClose, onRestored, onOpen, onUnauthorized }: LibraryProps & {
  library: AssetLibrary;
  onClose: () => void;
  onRestored: (receipt: AssetRestoreReceipt) => void;
  onOpen: (asset: AssetItem) => void;
}) {
  const fileId = useId();
  const confirmId = useId();
  const { busy, run, active } = useAssetBackupOperation<'preview' | 'apply'>();
  const [file, chooseFile] = useState<File>();
  const [preview, setPreview] = useState<BackupPreview>();
  const [expiredPreview, setExpiredPreview] = useState<string>();
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<AssetRestoreReceipt>();
  const [unconfirmed, setUnconfirmed] = useState<RestoreAttempt>();
  const previewId = preview?.previewId;
  const expiresAt = preview ? Date.parse(preview.expiresAt) : NaN;
  const expired = Boolean(previewId && (expiredPreview === previewId || expiresAt <= Date.now()));
  useEffect(() => {
    if (!previewId || !Number.isFinite(expiresAt)) return;
    const timer = window.setTimeout(() => { setExpiredPreview(previewId); setConfirmed(false); }, Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt, previewId]);

  const retry = unconfirmed?.file === file && unconfirmed?.libraryId === library.id && unconfirmed?.previewId === previewId ? unconfirmed : undefined;

  function clearPreview() {
    setUnconfirmed(undefined);
    setPreview(undefined);
    setConfirmed(false);
    setExpiredPreview(undefined);
    setReceipt(undefined);
    setError('');
  }

  function inspect() {
    if (!file || active.current) return;
    clearPreview();
    if (!file.size || file.size > archiveLimit) {
      setError(file.size ? '备份文件超过上限。单张图片最多 8 MiB。' : '备份文件为空，请重新选择。');
      return;
    }
    return run('preview', async signal => {
      const result = await postArchive<BackupPreview>('preview', library.id, file, signal);
      signal.throwIfAborted();
      if (!result || !uuid.test(result.previewId) || result.targetLibraryId !== library.id || !sha256.test(result.digest) ||
        !Number.isFinite(Date.parse(result.expiresAt)) || typeof result.alreadyPresent !== 'boolean' ||
        !result.asset?.name || !Object.hasOwn(formats, result.asset.mime) || !sha256.test(result.asset.sha256) ||
        !Number.isSafeInteger(result.asset.bytes) || result.asset.bytes < 1 || result.asset.bytes > imageLimit) {
        throw new Error('Invalid asset backup preview');
      }
      setPreview(result);
    }, failure => setError(message(failure, '无法预检素材备份，请检查文件后重试。', onUnauthorized)));
  }

  function apply() {
    if (!file || !previewId || receipt || active.current) return;
    if (!retry && (!confirmed || expired || expiresAt <= Date.now())) return;
    setError('');
    const attempt = retry ?? { file, libraryId: library.id, previewId, requestId: crypto.randomUUID() };
    return run('apply', async signal => {
      const result = await postArchive<AssetRestoreReceipt>('apply', attempt.libraryId, attempt.file, signal, {
        'X-Backup-Preview-Id': attempt.previewId, 'X-Backup-Request-Id': attempt.requestId,
      });
      signal.throwIfAborted();
      if (!result || !uuid.test(result.assetId) || result.libraryId !== library.id || typeof result.reused !== 'boolean') {
        throw new Error('Invalid asset restore receipt');
      }
      setUnconfirmed(undefined);
      setReceipt(result);
      setConfirmed(false);
      onRestored(result);
    }, failure => {
      const unknown = uncertainReceipt(failure);
      if (failure instanceof ApiError && ['asset_backup_preview_expired', 'asset_backup_target_changed', 'asset_backup_request_conflict', 'asset_library_not_found'].includes(failure.code)) {
        clearPreview();
      } else {
        setUnconfirmed(unknown ? attempt : undefined);
        setConfirmed(false);
      }
      setError(unknown ? '未收到恢复回执。可重试原请求核对。' : message(failure, '恢复请求未通过。请检查文件和目标库后再确认。', onUnauthorized));
    });
  }

  return <Dialog title="恢复素材" busy={Boolean(busy)} onClose={onClose}>
    <div className="panel-body form">
      <p className="quiet">恢复到「{library.name}」。请选择一份 .jaryn-asset 图片备份，单张图片原文件最多 8 MiB。</p>
      <div className="field"><label htmlFor={fileId}>素材备份文件</label>
        <input id={fileId} type="file" accept=".jaryn-asset,application/octet-stream" disabled={Boolean(busy)} data-initial-focus
          onChange={event => { chooseFile(event.target.files?.[0]); clearPreview(); }} />
      </div>
      <div className="actions"><button type="button" className="btn" disabled={!file || Boolean(busy)} onClick={() => void inspect()}>
        {busy === 'preview' ? '正在预检…' : '预检素材备份'}
      </button></div>
      {preview && !receipt ? <div className="detail-block" role="status">
        <h3>{expired ? '预检已过期' : preview.alreadyPresent ? '目标库已有相同素材' : '可恢复素材'}</h3>
        <dl className="facts">
          <div><dt>文件名</dt><dd>{preview.asset.name}</dd></div>
          <div><dt>图片格式</dt><dd>{formats[preview.asset.mime]}</dd></div>
          <div><dt>图片大小</dt><dd>{sizeText(preview.asset.bytes)}</dd></div>
        </dl>
        <p className="quiet">{retry ? '重试使用原备份、目标库和请求编号。' : expired ? '请重新预检。' : preview.alreadyPresent ? '同名且内容一致，确认后会沿用原素材。' : '确认后会新增一份素材，保留库中原有内容。'}</p>
        {!expired ? <p className="quiet">预检有效至 <time dateTime={preview.expiresAt}>{timeText(preview.expiresAt)}</time>。</p> : null}
      </div> : null}
      {retry ? <div className="actions">
        <button type="button" className="btn primary" disabled={Boolean(busy)} onClick={() => void apply()}>
          {busy === 'apply' ? '正在核对回执…' : '重试原请求'}
        </button>
      </div> : preview && !expired && !receipt ? <div className="actions">
        <input id={confirmId} type="checkbox" checked={confirmed} disabled={Boolean(busy)} onChange={event => setConfirmed(event.target.checked)} />
        <label htmlFor={confirmId}>确认恢复到「{library.name}」</label>
        <button type="button" className="btn primary" disabled={!confirmed || Boolean(busy)} onClick={() => void apply()}>
          {busy === 'apply' ? '正在恢复…' : '确认恢复素材'}
        </button>
      </div> : null}
      {receipt ? <AssetRestoreResult receipt={receipt} onUnauthorized={onUnauthorized} onOpen={onOpen} /> : null}
      <ErrorBanner message={error} />
    </div>
  </Dialog>;
}
