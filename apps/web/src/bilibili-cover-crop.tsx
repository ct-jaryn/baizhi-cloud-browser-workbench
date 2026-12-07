import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AssetItem } from '../../../packages/domain/assets/index.js';
import { ApiError } from './api';
import { assetContent, newAssetUploadKey, uploadWorkspaceImage } from './asset-requests';
import { Dialog, ErrorBanner, viewError } from './library-controls';
import './library.css';
import './bilibili-cover-crop.css';

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_SOURCE_DIMENSION = 8192;
const MAX_OUTPUT_WIDTH = 1920;
const MIN_OUTPUT_WIDTH = 128;

type CropRect = { x: number; y: number; width: number; height: number };
type PendingUpload = { signature: string; requestId: string; file: File };

function maxZoomFor(image: ImageBitmap) {
  const width = Math.min(image.width, image.height * 16 / 9);
  const height = width * 9 / 16;
  return Math.max(1, Math.min(3, width / MIN_OUTPUT_WIDTH, height / 72));
}

function cropRect(image: ImageBitmap, zoom: number, horizontal: number, vertical: number): CropRect {
  const baseWidth = Math.min(image.width, image.height * 16 / 9);
  const baseHeight = baseWidth * 9 / 16;
  const width = baseWidth / zoom;
  const height = baseHeight / zoom;
  return {
    x: (image.width - width) * horizontal,
    y: (image.height - height) * vertical,
    width,
    height,
  };
}

function outputSize(rect: CropRect) {
  // Floating point division can put an exact 16:9 boundary a few ulps below
  // its integer unit. The tolerance is far below one source pixel.
  const units = Math.floor(Math.min(rect.width / 16, rect.height / 9, MAX_OUTPUT_WIDTH / 16) + 1e-7);
  if (units < MIN_OUTPUT_WIDTH / 16) throw new ApiError('所选范围太小，无法生成至少 128 × 72 的封面。', 400, 'cover_crop_too_small');
  return { width: units * 16, height: units * 9 };
}

function encodeJpeg(canvas: HTMLCanvasElement, quality: number) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new ApiError('无法生成裁剪后的封面，请重试。', 400, 'cover_crop_encode_failed')),
      'image/jpeg', quality);
  });
}

async function croppedFile(image: ImageBitmap, rect: CropRect, source: AssetItem) {
  const size = outputSize(rect);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d');
  if (!context) throw new ApiError('浏览器无法生成裁剪预览。', 400, 'cover_crop_unavailable');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, size.width, size.height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, rect.x, rect.y, rect.width, rect.height, 0, 0, size.width, size.height);

  let blob: Blob | undefined;
  for (const quality of [0.9, 0.82, 0.72]) {
    blob = await encodeJpeg(canvas, quality);
    if (blob.size > 0 && blob.size <= MAX_SOURCE_BYTES) break;
  }
  if (!blob || blob.size < 1 || blob.size > MAX_SOURCE_BYTES) {
    throw new ApiError('裁剪结果超过 8 MiB，请缩小取景范围或使用更小的原图。', 413, 'cover_crop_too_large');
  }
  const stem = source.filename.replace(/\.[^.]+$/, '') || 'bilibili-cover';
  return new File([blob], `${stem}-16x9.jpg`, { type: 'image/jpeg', lastModified: Date.now() });
}

async function readSource(source: AssetItem, signal: AbortSignal) {
  if (source.mime !== 'image/jpeg' && source.mime !== 'image/png') {
    throw new ApiError('封面裁剪仅支持 JPEG 或 PNG 原图。', 415, 'cover_crop_unsupported_type');
  }
  if (!Number.isSafeInteger(source.size) || source.size < 1 || source.size > MAX_SOURCE_BYTES) {
    throw new ApiError('原图必须在 8 MiB 以内。', 413, 'cover_crop_source_too_large');
  }
  const response = await fetch(assetContent(source.id), { credentials: 'same-origin', cache: 'no-store', signal });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new ApiError(result?.error?.message || `读取原图失败（${response.status}）`, response.status, result?.error?.code || 'asset_read_failed');
  }
  const blob = await response.blob();
  if (blob.size !== source.size || blob.type && blob.type !== source.mime) {
    throw new ApiError('原图与素材库记录不一致，请刷新素材库后重试。', 409, 'asset_changed');
  }
  const image = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  if (!image.width || !image.height || image.width > MAX_SOURCE_DIMENSION || image.height > MAX_SOURCE_DIMENSION) {
    image.close();
    throw new ApiError('原图尺寸无效或超过 8192 × 8192。', 400, 'cover_crop_invalid_dimensions');
  }
  const baseWidth = Math.min(image.width, image.height * 16 / 9);
  if (baseWidth < MIN_OUTPUT_WIDTH || baseWidth * 9 / 16 < 72) {
    image.close();
    throw new ApiError('原图分辨率不足，无法生成至少 128 × 72 的封面。', 400, 'cover_crop_too_small');
  }
  return image;
}

export function BilibiliCoverCrop({ source, onSelect, onClose, onUnauthorized }: {
  source: AssetItem; onSelect: (item: AssetItem) => void; onClose: () => void; onUnauthorized: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pendingUpload = useRef<PendingUpload | undefined>(undefined);
  const unauthorized = useRef(onUnauthorized);
  const [image, setImage] = useState<ImageBitmap>();
  const [loadError, setLoadError] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [zoom, setZoom] = useState(1);
  const [horizontal, setHorizontal] = useState(0.5);
  const [vertical, setVertical] = useState(0.5);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => { unauthorized.current = onUnauthorized; }, [onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    let loaded: ImageBitmap | undefined;
    setImage(undefined);
    setLoadError('');
    setUploadError('');
    setZoom(1);
    setHorizontal(0.5);
    setVertical(0.5);
    pendingUpload.current = undefined;
    void readSource(source, controller.signal).then(bitmap => {
      loaded = bitmap;
      if (disposed) { bitmap.close(); return; }
      setImage(bitmap);
    }).catch(error => {
      if (disposed) return;
      setLoadError(viewError(error, () => unauthorized.current()) || '');
    });
    return () => { disposed = true; controller.abort(); loaded?.close(); };
  }, [source.id, source.filename, source.mime, source.size]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !image) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    const rect = cropRect(image, zoom, horizontal, vertical);
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, rect.x, rect.y, rect.width, rect.height, 0, 0, canvas.width, canvas.height);
  }, [image, zoom, horizontal, vertical]);

  const maxZoom = image ? maxZoomFor(image) : 1;
  const currentRect = image ? cropRect(image, zoom, horizontal, vertical) : undefined;
  const canMoveHorizontally = Boolean(image && currentRect && image.width - currentRect.width > 0.001);
  const canMoveVertically = Boolean(image && currentRect && image.height - currentRect.height > 0.001);
  const currentSignature = image ? `${source.id}:${zoom.toFixed(4)}:${horizontal.toFixed(4)}:${vertical.toFixed(4)}:${image.width}x${image.height}` : '';
  const changeCrop = (change: () => void) => { pendingUpload.current = undefined; setUploadError(''); change(); };

  async function save() {
    if (inFlight.current || !image) return;
    inFlight.current = true;
    setBusy(true);
    setUploadError('');
    try {
      let pending = pendingUpload.current;
      if (!pending || pending.signature !== currentSignature) {
        const file = await croppedFile(image, cropRect(image, zoom, horizontal, vertical), source);
        pending = { signature: currentSignature, requestId: newAssetUploadKey(), file };
        pendingUpload.current = pending;
      }
      const item = await uploadWorkspaceImage(source.libraryId, pending.file, pending.requestId);
      if (item.libraryId !== source.libraryId || item.mime !== 'image/jpeg' || item.size !== pending.file.size) {
        throw new ApiError('上传回执与裁剪结果不一致，请使用原请求重试。', 502, 'cover_crop_upload_unconfirmed');
      }
      pendingUpload.current = undefined;
      onSelect(item);
      onClose();
    } catch (error) {
      setUploadError(viewError(error, () => unauthorized.current()));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const content = <Dialog title="裁剪为 16:9 封面" onClose={onClose} busy={busy}>
    <div className="panel-body form bilibili-cover-crop-body">
      <p className="quiet">原图不会修改。裁剪结果会保存为原素材库中的新 JPEG，并在成功后替换本次草稿的封面选择。</p>
      {image ? <>
        <div className="bilibili-cover-crop-preview" aria-label="16:9 封面预览">
          <canvas ref={canvasRef} width={960} height={540} role="img" aria-label="当前 16:9 封面取景" />
        </div>
        <div className="bilibili-cover-crop-controls">
          <label className="field"><span>缩放（{zoom.toFixed(2)}×）</span>
            <input aria-label="封面缩放" type="range" min="1" max={maxZoom.toFixed(2)} step="0.01" value={zoom.toFixed(2)} disabled={busy || maxZoom <= 1}
              onChange={event => changeCrop(() => setZoom(Math.min(maxZoom, Number(event.target.value))))} />
          </label>
          <label className="field"><span>水平位置（{Math.round(horizontal * 100)}%）</span>
            <input aria-label="水平裁剪位置" type="range" min="0" max="100" step="1" value={Math.round(horizontal * 100)} disabled={busy || !canMoveHorizontally}
              onChange={event => changeCrop(() => setHorizontal(Number(event.target.value) / 100))} />
          </label>
          <label className="field"><span>垂直位置（{Math.round(vertical * 100)}%）</span>
            <input aria-label="垂直裁剪位置" type="range" min="0" max="100" step="1" value={Math.round(vertical * 100)} disabled={busy || !canMoveVertically}
              onChange={event => changeCrop(() => setVertical(Number(event.target.value) / 100))} />
          </label>
        </div>
        <p className="field-note" role="status">输出尺寸不超过 1920 × 1080，不会放大原图；白底合成后保存为静态 JPEG。</p>
      </> : loadError ? <ErrorBanner message={loadError} /> : <p role="status">正在读取工作区原图…</p>}
      <ErrorBanner message={uploadError} />
      <div className="bilibili-cover-crop-actions">
        <button type="button" className="btn" onClick={onClose} disabled={busy}>取消</button>
        <button type="button" className="btn primary" onClick={() => void save()} disabled={!image || Boolean(loadError) || busy}>
          {busy ? '正在生成并保存…' : '保存并使用裁剪封面'}
        </button>
      </div>
    </div>
  </Dialog>;

  return typeof document === 'undefined' ? null : createPortal(content, document.body);
}
