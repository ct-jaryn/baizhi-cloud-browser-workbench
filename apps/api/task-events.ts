import type { ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { Repository } from '../../packages/storage/index.ts';

export async function streamTaskEvents(
  repo: Pick<Repository, 'getTask' | 'listEvents'>, principal: Principal, taskId: string, after: string, res: ServerResponse,
) {
  if (res.destroyed) return;
  const controller = new AbortController();
  const { signal } = controller;
  const disconnected = () => controller.abort();
  res.once('close', disconnected);
  try {
    const task = await repo.getTask(principal, taskId);
    if (signal.aborted) return;
    if (!task) throw new AppError('task_not_found', '未找到任务。', 404);
    if (!/^\d{1,18}$/.test(after)) throw new AppError('invalid_event_id', '事件偏移无效。');
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff',
    });
    res.flushHeaders();
    res.write('retry: 1500\n\n');
    let cursor = after, ping = Date.now();
    while (!signal.aborted) {
      const batch = await repo.listEvents(principal, taskId, cursor);
      if (signal.aborted) return;
      for (const event of batch) {
        if (!res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`)) {
          res.end();
          return;
        }
        cursor = event.id;
      }
      if (Date.now() - ping >= 15_000) { res.write(': keepalive\n\n'); ping = Date.now(); }
      try { await delay(800, undefined, { signal }); } catch { return; }
    }
  } finally {
    res.off('close', disconnected);
  }
}
