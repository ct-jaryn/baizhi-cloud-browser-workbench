import type { ServerResponse } from 'node:http';
import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { MAX_BROWSER_DOWNLOAD_BYTES } from '../../packages/browser/capybrowser.ts';
import type { CapyBrowser } from '../../packages/browser/index.ts';
import type { Repository } from '../../packages/storage/index.ts';
import { providerFailure } from './browser-management.ts';

export type BrowserDownloadProvider = Pick<CapyBrowser, 'listDownloads' | 'getDownload'>;
export const browserDownloadIdPattern = /^[A-Za-z0-9_-]{1,160}$/;
export const browserDownloadId = z.string().regex(browserDownloadIdPattern);
const inlineBrowserDownloadLimit = 1024 * 1024;

type BrowserDownload = {
  id: string;
  filename: string;
  state: 'receiving' | 'ready' | 'failed';
  bytes?: number;
  sha256?: string;
  code?: string;
  downloadPath?: string;
};
type VerifiedBrowserDownload = Awaited<ReturnType<BrowserDownloadProvider['getDownload']>>;
type DownloadResponse = { status: 200; data: { downloads: BrowserDownload[] }; download?: undefined } |
  { status: 200; download: VerifiedBrowserDownload; data?: undefined };

const safeCodes = new Set(['download_not_ready', 'download_gone', 'download_limit_exceeded', 'download_failed']);
const digestPattern = /^[a-f0-9]{64}$/i;
const providerFormatError = () => new AppError('cloud_browser_invalid_response', '百智云下载清单格式无效。', 502);

export function browserDownloadPath(taskId: string, downloadId: string, attempt = 1) {
  const path = `/api/tasks/${encodeURIComponent(taskId)}/browser/downloads/${encodeURIComponent(downloadId)}`;
  return attempt === 1 ? path : `${path}?attempt=${attempt}`;
}

function safeFilename(value: string) {
  const cleaned = value.toWellFormed().replace(/[\\/\x00-\x1f\x7f\p{Bidi_Control}]/gu, '_').trim();
  return cleaned === '.' || cleaned === '..' ? 'download' : Array.from(cleaned).slice(0, 180).join('') || 'download';
}

function downloadItems(taskId: string, value: Record<string, unknown>, attempt?: number): BrowserDownload[] {
  const items = value.items ?? value.downloads;
  if (!Array.isArray(items)) throw providerFormatError();
  const files = new Map<string, BrowserDownload>();
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { id, filename, state, size_bytes: size, sha256: digest, error_code: error } = item as Record<string, unknown>;
    if (typeof id !== 'string' || !browserDownloadIdPattern.test(id) || typeof filename !== 'string' ||
        (state !== 'receiving' && state !== 'ready' && state !== 'failed')) continue;
    if (files.has(id)) throw providerFormatError();
    const bytes = typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? size : undefined;
    const sha256 = typeof digest === 'string' && digestPattern.test(digest) ? digest.toLowerCase() : undefined;
    files.set(id, { id, filename: safeFilename(filename), state,
      ...(bytes !== undefined ? { bytes } : {}), ...(sha256 ? { sha256 } : {}),
      ...(typeof error === 'string' && safeCodes.has(error) ? { code: error } : {}),
      ...(state === 'ready' && sha256 && bytes !== undefined && bytes <= MAX_BROWSER_DOWNLOAD_BYTES
        ? { downloadPath: browserDownloadPath(taskId, id, attempt) } : {}),
    });
  }
  return [...files.values()];
}

export async function taskBrowserDownloads({ repo, provider, principal, taskId, downloadId, inline, signal, publicTask }: {
  repo: Pick<Repository, 'getTask' | 'getBrowser'>;
  provider: BrowserDownloadProvider;
  principal: Principal;
  taskId: string;
  downloadId?: string;
  inline?: boolean;
  signal?: AbortSignal;
  publicTask?: { id: string; attempt: number };
}): Promise<DownloadResponse> {
  if (downloadId !== undefined && !browserDownloadIdPattern.test(downloadId)) {
    throw new AppError('invalid_args', '下载文件标识无效。', 400);
  }
  const task = await repo.getTask(principal, taskId);
  if (!task || principal.role === 'external' && (task.mode !== 'external' || task.purpose)) {
    throw new AppError('task_not_found', '未找到任务。', 404);
  }
  if (task.purpose === 'knowledge_preview') {
    throw new AppError('knowledge_preview_control_reserved', '请在原知识项目中查看网页预览与释放状态。', 409);
  }
  const run = await repo.getBrowser(taskId);
  if (!run?.sessionId) throw new AppError('browser_not_started', '当前任务尚无可查询的云会话。', 409);
  if (run.status === 'released' || run.status === 'failed') {
    throw new AppError('download_gone', '原云会话已结束，下载文件已不可取回。', 410);
  }

  try {
    signal?.throwIfAborted();
    const downloads = downloadItems(publicTask?.id ?? taskId, await provider.listDownloads(run.sessionId, signal), publicTask?.attempt);
    if (downloadId === undefined) return { status: 200, data: { downloads } };
    const file = downloads.find(item => item.id === downloadId);
    if (!file) throw new AppError('download_not_found', '未找到下载文件。', 404);
    if (file.state !== 'ready' || file.bytes === undefined || !file.sha256) {
      throw new AppError('download_not_ready', '下载文件尚未就绪，或缺少字节校验信息。', 409);
    }
    if (file.bytes > MAX_BROWSER_DOWNLOAD_BYTES) {
      throw new AppError('download_limit_exceeded', '下载文件超过平台取回大小上限。', 413);
    }
    if (inline && file.bytes > inlineBrowserDownloadLimit) {
      throw new AppError('download_http_required', '文件超过 MCP 内嵌上限。请携带当前接入令牌通过 HTTP 下载。', 413);
    }
    return { status: 200, download: await provider.getDownload(run.sessionId, {
      id: file.id, state: 'ready', size_bytes: file.bytes, filename: file.filename, sha256: file.sha256,
    }, signal) };
  } catch (error) {
    return providerFailure(error);
  }
}

const maxConcurrentBrowserDownloads = 4;
let activeTransfers = 0;

/** Keep a slot until the verified bytes have been flushed or the client has gone away. */
export async function withBrowserDownloadTransfer<T>(res: ServerResponse, transfer: () => Promise<T>): Promise<T> {
  if (res.destroyed || res.writableEnded) throw new AppError('download_cancelled', '客户端已断开下载。', 409);
  if (activeTransfers >= maxConcurrentBrowserDownloads) {
    throw new AppError('browser_download_busy', '浏览器文件取回已达并发上限，请稍后查询原文件。', 429);
  }
  activeTransfers++;
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    activeTransfers--;
    res.off('close', release);
    res.off('finish', release);
  };
  res.once('close', release);
  res.once('finish', release);
  try {
    return await transfer();
  } catch (error) {
    release();
    throw error;
  }
}
