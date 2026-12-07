import { z } from 'zod';

export const MIAOXIANG_STUDIO_URL = 'https://music.douyin.com/studio/create';
export const MIAOXIANG_GENERATE_TOOL = 'miaoxiang_generate';
export const MIAOXIANG_STATUS_TOOL = 'miaoxiang_song_status';
export const MIAOXIANG_SITE = 'miaoxiang';
export const MIAOXIANG_TASK_MODE = 'douyin-music';

const studioOrigin = new URL(MIAOXIANG_STUDIO_URL).origin;

export function needsMiaoxiangBrowserSite(name: unknown, args: unknown) {
  if (name === MIAOXIANG_GENERATE_TOOL || name === MIAOXIANG_STATUS_TOOL) return true;
  if ((name !== 'tabs_create' && name !== 'navigate') || !args || typeof args !== 'object' || !('url' in args) ||
      typeof args.url !== 'string') return false;
  const url = URL.parse(args.url);
  return Boolean(url && url.origin === studioOrigin && !url.username && !url.password);
}


const songText = (max: number) => z.string().min(1).max(max).refine(value =>
  value.isWellFormed() && Boolean(value.trim()) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value));

export const miaoxiangSongText = { lyrics: songText(4_000), style: songText(1_000) };
export const miaoxiangGenerationId = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
export const miaoxiangLyricsSha256 = z.string().regex(/^[a-f0-9]{64}$/);

export const MIAOXIANG_BATCH_STATUS_COMMAND = 'miaoxiang.batch.status';
export const MIAOXIANG_BATCH_OPEN_REQUEST_ID = 'miaoxiang:open-tab';
export const MIAOXIANG_MAX_BATCH_SONGS = 10;
export const miaoxiangSongIndex = z.number().int().min(1).max(MIAOXIANG_MAX_BATCH_SONGS);
export const miaoxiangBatchItem = z.strictObject({ lyricsSha256: miaoxiangLyricsSha256, styleSha256: miaoxiangLyricsSha256 });
export const miaoxiangBatchManifest = z.array(miaoxiangBatchItem).min(1).max(MIAOXIANG_MAX_BATCH_SONGS);
export type MiaoxiangBatchItem = z.infer<typeof miaoxiangBatchItem>;
export type MiaoxiangBatchProgress = {
  songIndex: number;
  status: 'waiting' | 'queued' | 'running' | 'awaiting_assets' | 'completed' | 'failed' | 'unknown';
  jobId?: string;
  tabId?: number;
  generationId?: string;
  assetIds?: string[];
};

export const normalizeMiaoxiangText = (text: string) => text.replace(/\r\n?/g, '\n');
