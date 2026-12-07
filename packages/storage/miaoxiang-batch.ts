import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AppError } from '../contracts/index.ts';
import { MIAOXIANG_BATCH_OPEN_REQUEST_ID, MIAOXIANG_GENERATE_TOOL, MIAOXIANG_STATUS_TOOL, MIAOXIANG_STUDIO_URL,
  miaoxiangGenerationId, miaoxiangLyricsSha256, miaoxiangSongIndex, miaoxiangSongText, normalizeMiaoxiangText } from '../contracts/miaoxiang.ts';
import type { MiaoxiangBatchItem, MiaoxiangBatchProgress } from '../contracts/miaoxiang.ts';

type Receipt = { id: string; name: string; status: 'queued' | 'running' | 'done' | 'failed'; args: Record<string, unknown>; result: unknown };
const tab = z.number().int().positive();
const generation = z.object({ ok: z.literal(true), data: z.object({ generationId: miaoxiangGenerationId, lyricsSha256: miaoxiangLyricsSha256 }) });
const completion = z.object({ ok: z.literal(true), data: z.object({ status: z.literal('completed'), generationId: miaoxiangGenerationId,
  assetIds: z.array(miaoxiangGenerationId).length(2).refine(ids => ids[0] !== ids[1]) }) });
const inconclusive = z.object({ ok: z.literal(true), data: z.object({ status: z.literal('unknown'), generationId: miaoxiangGenerationId }) });
const openTab = z.object({ ok: z.literal(true), data: z.object({ tabId: tab }),
  evidence: z.object({ miaoxiangTargetId: miaoxiangGenerationId }) });
const batchGenerate = z.strictObject({ tabId: tab, songIndex: miaoxiangSongIndex, ...miaoxiangSongText });
const batchTabUnbound = () => new AppError('miaoxiang_batch_tab_unbound', '批量创作须使用本批次打开的原妙响页签。', 409);
const hash = (text: string) => createHash('sha256').update(normalizeMiaoxiangText(text)).digest('hex');

export async function readMiaoxiangBatchTab(client: PoolClient, taskId: string) {
  const { rows: [row] } = await client.query<{ result: unknown }>(`SELECT result FROM cloud_jobs
    WHERE task_id=$1 AND kind='tool' AND request_id=$2 AND status='done'
      AND payload->>'name'='tabs_create' AND payload->'args'->>'url'=$3 AND payload->'args'->'reuse'='false'::jsonb`,
  [taskId, MIAOXIANG_BATCH_OPEN_REQUEST_ID, MIAOXIANG_STUDIO_URL]);
  const proof = openTab.safeParse(row?.result);
  if (!proof.success) throw batchTabUnbound();
  return { tabId: proof.data.data.tabId, targetId: proof.data.evidence.miaoxiangTargetId };
}

export async function readMiaoxiangBatchItems(client: PoolClient, taskId: string, manifest: readonly MiaoxiangBatchItem[]) {
  const { rows } = await client.query<Receipt>(`SELECT id,status,payload->>'name' AS name,payload->'args' AS args,result
    FROM cloud_jobs WHERE task_id=$1 AND kind='tool' AND (payload->>'name'=$2 OR
      (payload->>'name'=$3 AND status='done' AND result->'data'->>'status' IN ('completed','unknown'))) ORDER BY seq`,
  [taskId, MIAOXIANG_GENERATE_TOOL, MIAOXIANG_STATUS_TOOL]);
  const generations = new Map(rows.filter(row => row.name === MIAOXIANG_GENERATE_TOOL).map(row => [row.args.songIndex, row]));
  const observations = rows.filter(row => row.name === MIAOXIANG_STATUS_TOOL);
  const groupIds = new Set<string>(), assets = new Set<string>();
  return manifest.map((song, index): MiaoxiangBatchProgress => {
    const songIndex = index + 1, job = generations.get(songIndex);
    if (!job) return { songIndex, status: 'waiting' };
    const board = tab.safeParse(job.args.tabId);
    const base = { songIndex, jobId: job.id, ...(board.success ? { tabId: board.data } : {}) };
    if (job.status === 'queued' || job.status === 'running') return { ...base, status: job.status };
    if (job.status === 'failed') {
      const code = z.object({ code: z.string() }).safeParse(job.result);
      const refused = code.success && ['miaoxiang_preflight_failed', 'miaoxiang_batch_tab_unbound'].includes(code.data.code);
      return { ...base, status: refused ? 'failed' : 'unknown' };
    }
    const created = generation.safeParse(job.result);
    if (!board.success || !created.success || created.data.data.lyricsSha256 !== song.lyricsSha256 ||
        groupIds.has(created.data.data.generationId)) return { ...base, status: 'unknown' };
    const { generationId } = created.data.data;
    groupIds.add(generationId);
    let unknown = false;
    for (const observation of observations) {
      if (observation.args.tabId !== board.data || observation.args.lyricsSha256 !== song.lyricsSha256 ||
          observation.args.generationId !== generationId) continue;
      const check = inconclusive.safeParse(observation.result);
      if (check.success && check.data.data.generationId === generationId) unknown = true;
      const checked = completion.safeParse(observation.result);
      if (!checked.success || checked.data.data.generationId !== generationId ||
          checked.data.data.assetIds.some(id => assets.has(id))) continue;
      const { assetIds } = checked.data.data;
      for (const id of assetIds) assets.add(id);
      return { ...base, status: 'completed', generationId, assetIds };
    }
    return { ...base, status: unknown ? 'unknown' : 'awaiting_assets', generationId };
  });
}

export async function authorizeBatchGeneration(client: PoolClient, taskId: string, manifest: readonly MiaoxiangBatchItem[], args: unknown) {
  const input = batchGenerate.safeParse(args);
  if (!input.success || input.data.songIndex > manifest.length) {
    throw new AppError('miaoxiang_batch_input_mismatch', '请使用原批次清单中的序号、歌词和风格。', 409);
  }
  const { songIndex, tabId, lyrics, style } = input.data;
  const expected = manifest[songIndex - 1];
  if (hash(lyrics) !== expected.lyricsSha256 || hash(style) !== expected.styleSha256) {
    throw new AppError('miaoxiang_batch_input_mismatch', '本首歌词或风格与原批次清单不一致。', 409);
  }
  const original = await readMiaoxiangBatchTab(client, taskId);
  if (original.tabId !== tabId) throw batchTabUnbound();
  const items = await readMiaoxiangBatchItems(client, taskId, manifest);
  if (items[songIndex - 1].status !== 'waiting') {
    throw new AppError('miaoxiang_already_requested', '原批次的本首已有生成请求。请查询原动作回执。', 409);
  }
  if (items.slice(0, songIndex - 1).some(item => item.status !== 'completed')) {
    throw new AppError('miaoxiang_batch_out_of_order', '请先确认原批次的前一首已生成两首作品。', 409);
  }
}
