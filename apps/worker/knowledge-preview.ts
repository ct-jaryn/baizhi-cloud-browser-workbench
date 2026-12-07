import { z } from 'zod';
import { CapyBrowserError, captureKnowledgePage } from '../../packages/browser/index.ts';
import { AppError } from '../../packages/contracts/index.ts';
import type { ClaimedJob } from '../../packages/contracts/index.ts';
import type { KnowledgePreviewStore } from '../../packages/domain/knowledge/web-preview.ts';
import type { Repository } from '../../packages/storage/index.ts';
import { RetryJob } from './browser.ts';
import type { createBrowsers } from './browser.ts';

const payload = z.object({ previewId: z.uuid() });
type Store = Pick<KnowledgePreviewStore, 'readForWorker' | 'beginCapture' | 'recordCapture'>;
type Browsers = Pick<ReturnType<typeof createBrowsers>, 'knowledgePreviewConnection'>;

export async function runKnowledgePreviewJob(
  store: Store,
  browsers: Browsers,
  repo: Pick<Repository, 'completeJob'>,
  job: ClaimedJob,
  configuredProxyId: unknown,
  signal: AbortSignal,
  capture: typeof captureKnowledgePage = captureKnowledgePage,
) {
  if (job.kind !== 'knowledge_preview' || job.task.purpose !== 'knowledge_preview') {
    throw new AppError('permission_denied', '当前任务没有网页预览权限。', 403);
  }
  const { previewId } = payload.parse(job.payload);
  const recoverDatabase = (error: unknown): never => {
    if (error instanceof AppError) throw error;
    throw new RetryJob(3);
  };
  const read = () => store.readForWorker(job, previewId).catch(recoverDatabase);
  const finish = async (captured: boolean) => {
    const summary = captured ? '已抓取网页，请检查预览内容。' : '网页预览结果待核对，已结束原执行。';
    const result = captured ? { ok: true, summary }
      : { ok: false, code: 'knowledge_preview_unconfirmed', text: summary };
    await repo.completeJob(job, result, { failed: !captured, taskStatus: captured ? 'done' : 'unknown', summary }).catch(recoverDatabase);
  };
  const preview = await read();
  if (preview.captured || preview.started) {
    await finish(preview.captured);
    return;
  }
  const connection = await browsers.knowledgePreviewConnection(job, preview.egressLineId, configuredProxyId, signal);
  signal.throwIfAborted();
  try {
    await store.beginCapture(job, previewId);
    signal.throwIfAborted();
    await store.recordCapture(job, previewId, await capture(connection, { url: preview.url }, signal));
  } catch (error) {
    // A database acknowledgement can be lost after the capture marker or receipt commits.
    const latest = await read();
    if (latest.captured) {
      await finish(true);
      return;
    }
    signal.throwIfAborted();
    if (!latest.started || error instanceof AppError && error.code !== 'knowledge_preview_unconfirmed' ||
        error instanceof CapyBrowserError && error.code.startsWith('knowledge_preview_')) throw error;
    await finish(false);
    return;
  }
  await finish(true);
}
