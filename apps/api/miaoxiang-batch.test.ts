import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Pool } from 'pg';
import type { Principal } from '../../packages/contracts/index.ts';
import { MIAOXIANG_GENERATE_TOOL, MIAOXIANG_STUDIO_URL, MIAOXIANG_STATUS_TOOL } from '../../packages/contracts/miaoxiang.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { dispatch } from './external.ts';
import { handleMcp } from './mcp.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const owner: Principal = { orgId: 'miaoxiang-batch-org', actorId: 'miaoxiang-batch-owner', role: 'external' };
const sibling: Principal = { ...owner, actorId: 'miaoxiang-batch-sibling' };
const settings = { browserConfigured: true, timeoutMs: 0 };
const songTexts = [
  { lyrics: '[verse]\n雨落在凌晨的窗台\n我把旧车票夹进诗页', style: '轻柔民谣，木吉他，女声' },
  { lyrics: '[verse]\n远山把晨光留给河流\n我们沿着风声继续向前', style: '明亮流行，钢琴与弦乐，男声' },
];
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const batch = songTexts.map(song => ({ lyricsSha256: sha256(song.lyrics), styleSha256: sha256(song.style) }));
const begin = (idempotencyKey: string, size = batch.length) => ({
  title: '妙响批量歌曲回归', goal: '依序生成并核对登记的歌曲。', idempotencyKey,
  miaoxiangBatch: size === batch.length ? batch : Array.from({ length: size }, (_, index) => ({
    lyricsSha256: sha256(`fixture-lyrics-${index + 1}`), styleSha256: sha256(`fixture-style-${index + 1}`),
  })),
});

type Receipt = { isError: boolean; structuredContent?: Record<string, unknown> };
type JobReceipt = { ok?: boolean; pending?: boolean; jobId?: string; code?: string };

async function fixture(t: TestContext) {
  const schema = 'miaoxiang_batch_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 3500, options: '-c search_path=' + schema });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  return { pool, repo: new Repository(pool) };
}

async function connectMcp(repo: Repository, principal: Principal) {
  const local = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      await handleMcp(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
        repo, principal, true);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    local.once('error', reject);
    local.listen(0, '127.0.0.1', resolve);
  });
  const address = local.address();
  assert.ok(address && typeof address === 'object');
  const client = new Client({ name: 'fixture-miaoxiang-batch', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
  return {
    client,
    async close() {
      await client.close().catch(() => {});
      if (local.listening) await new Promise<void>(resolve => {
        local.close(() => resolve());
        local.closeAllConnections();
      });
    },
  };
}

async function completeJob(repo: Repository, jobId: string, result: unknown, options?: {
  failed?: boolean; taskStatus?: 'done' | 'failed' | 'cancelled' | 'unknown'; summary?: string;
}) {
  const job = await repo.claimJob('miaoxiang-batch-fixture-worker', 45, 12);
  assert.ok(job, `expected queued job ${jobId}`);
  assert.equal(job.id, jobId);
  await repo.completeJob(job, result, options);
}

function content(receipt: Receipt) { return receipt.structuredContent ?? {}; }

async function beginTask(repo: Repository, key: string, size = batch.length) {
  const response = await dispatch(repo, owner, 'external.task.begin', begin(key, size), settings);
  assert.ok('task' in response && response.task);
  assert.equal(response.created, true);
  return response.task;
}

async function openStudio(repo: Repository, taskId: string) {
  const opened = await dispatch(repo, owner, 'agent.tool', {
    externalTaskId: taskId,
    name: 'tabs_create',
    args: { url: MIAOXIANG_STUDIO_URL, reuse: false },
    requestId: 'miaoxiang:open-tab',
  }, settings) as JobReceipt;
  assert.equal(opened.pending, true);
  assert.ok(opened.jobId);
  await completeJob(repo, opened.jobId, {
    ok: true,
    data: { tabId: 7, url: MIAOXIANG_STUDIO_URL },
    evidence: { miaoxiangTargetId: 'a-valid-fixture-target' },
  });
  return opened.jobId;
}

function songArgs(songIndex: number, tabId = 7, song = songTexts[songIndex - 1]) {
  return { songIndex, tabId, lyrics: song.lyrics, style: song.style };
}

async function queueGenerate(repo: Repository, taskId: string, songIndex: number, requestId: string, tabId = 7,
  song = songTexts[songIndex - 1]) {
  return await dispatch(repo, owner, 'agent.tool', {
    externalTaskId: taskId, name: MIAOXIANG_GENERATE_TOOL, args: songArgs(songIndex, tabId, song), requestId,
  }, settings) as JobReceipt;
}

async function queueStatus(repo: Repository, taskId: string, generationId: string, songIndex: number,
  requestId = `status-${songIndex}`) {
  return await dispatch(repo, owner, 'agent.tool', {
    externalTaskId: taskId, name: MIAOXIANG_STATUS_TOOL,
    args: { tabId: 7, generationId, lyricsSha256: batch[songIndex - 1].lyricsSha256 },
    requestId,
  }, settings) as JobReceipt;
}

test('batch begin is bounded, idempotent across HTTP and MCP, scoped, and exposed as a read-only batch status tool',
  { skip, timeout: 30_000 }, async t => {
    const { pool, repo } = await fixture(t);
    const session = await connectMcp(repo, owner);
    const siblingSession = await connectMcp(repo, sibling);
    try {
      const input = begin('miaoxiang-batch-http-mcp');
      const http = await dispatch(repo, owner, 'external.task.begin', input, settings);
      assert.ok('task' in http && http.task);
      assert.equal(http.created, true);
      const taskId = http.task.id;

      const { tools } = await session.client.listTools();
      const beginTool = tools.find(tool => tool.name === 'task_begin');
      const statusTool = tools.find(tool => tool.name === 'miaoxiang_batch_status');
      assert.ok(beginTool);
      assert.ok(statusTool);
      assert.ok(beginTool.inputSchema.properties?.miaoxiangBatch);
      assert.ok(statusTool.inputSchema.required?.includes('externalTaskId'));

      const mcpBegin = await session.client.callTool({ name: 'task_begin', arguments: input }) as Receipt;
      assert.equal(mcpBegin.isError, false);
      assert.equal(content(mcpBegin).created, false);
      assert.equal((content(mcpBegin).task as { id?: string })?.id, taskId);

      const tenSong = await dispatch(repo, owner, 'external.task.begin', begin('miaoxiang-batch-ten', 10), settings);
      assert.ok('task' in tenSong && tenSong.task);
      assert.equal(tenSong.created, true);
      const tenStatus = await dispatch(repo, owner, 'miaoxiang.batch.status',
        { externalTaskId: tenSong.task.id }, settings);
      assert.ok('items' in tenStatus);
      assert.equal((tenStatus.items as unknown[]).length, 10);

      const tooMany = { ...input, idempotencyKey: 'miaoxiang-batch-over-limit', miaoxiangBatch: Array.from({ length: 11 }, (_, index) => ({
        lyricsSha256: index.toString(16).padStart(64, '0'), styleSha256: (index + 20).toString(16).padStart(64, '0'),
      })) };
      await assert.rejects(dispatch(repo, owner, 'external.task.begin', tooMany, settings));
      const { rows: invalidTask } = await pool.query<{ count: string }>(
        `SELECT count(*) FROM cloud_tasks WHERE org_id=$1 AND actor_id=$2 AND idempotency_key=$3`,
        [owner.orgId, owner.actorId, tooMany.idempotencyKey]);
      assert.equal(Number(invalidTask[0].count), 0);

      const httpStatus = await dispatch(repo, owner, 'miaoxiang.batch.status', { externalTaskId: taskId }, settings);
      assert.ok('items' in httpStatus);
      const items = httpStatus.items as Array<{ songIndex: number; status: string }>;
      assert.deepEqual(items.map(item => [item.songIndex, item.status]), [[1, 'waiting'], [2, 'waiting']]);
      const mcpStatus = await session.client.callTool({ name: 'miaoxiang_batch_status', arguments: { externalTaskId: taskId } }) as Receipt;
      assert.equal(mcpStatus.isError, false);
      assert.deepEqual(content(mcpStatus).items, items);

      const denied = await siblingSession.client.callTool({ name: 'miaoxiang_batch_status',
        arguments: { externalTaskId: taskId } }) as Receipt;
      assert.equal(denied.isError, true);
      assert.equal(content(denied).code, 'task_not_found');
    } finally {
      await siblingSession.close();
      await session.close();
    }
  });

test('batch songs advance only through the bound studio tab and trusted two-asset status receipts',
  { skip, timeout: 30_000 }, async t => {
    const { repo } = await fixture(t);
    const task = await beginTask(repo, 'miaoxiang-batch-happy-path');
    const taskId = task.id;

    await openStudio(repo, taskId);
    await assert.rejects(queueGenerate(repo, taskId, 1, 'unbound-tab', 8), { code: 'miaoxiang_batch_tab_unbound' });
    await assert.rejects(queueGenerate(repo, taskId, 2, 'song-two-first'), { code: 'miaoxiang_batch_out_of_order' });
    await assert.rejects(queueGenerate(repo, taskId, 1, 'wrong-input', 7, {
      lyrics: songTexts[0].lyrics + '\n这段内容不在登记摘要中', style: songTexts[0].style,
    }), { code: 'miaoxiang_batch_input_mismatch' });

    const first = await queueGenerate(repo, taskId, 1, 'generate-1');
    assert.equal(first.pending, true);
    assert.ok(first.jobId);
    const sameRequest = await queueGenerate(repo, taskId, 1, 'generate-1');
    assert.equal(sameRequest.jobId, first.jobId);
    await assert.rejects(queueGenerate(repo, taskId, 1, 'generate-1-new-key'), { code: 'miaoxiang_already_requested' });
    await completeJob(repo, first.jobId, { ok: true, data: {
      generationId: 'miaoxiang-batch-generation-1', lyricsSha256: batch[0].lyricsSha256,
    } });

    const firstStatus = await queueStatus(repo, taskId, 'miaoxiang-batch-generation-1', 1);
    assert.equal(firstStatus.pending, true);
    assert.ok(firstStatus.jobId);
    await completeJob(repo, firstStatus.jobId, { ok: true, data: {
      status: 'completed', generationId: 'miaoxiang-batch-generation-1', assetIds: ['song-1-main', 'song-1-cover'],
    } });
    const afterFirst = await dispatch(repo, owner, 'miaoxiang.batch.status', { externalTaskId: taskId }, settings);
    assert.ok('items' in afterFirst);
    const firstItems = afterFirst.items as Array<{ songIndex: number; status: string; assetIds?: string[] }>;
    assert.deepEqual(firstItems.map(item => [item.songIndex, item.status]), [[1, 'completed'], [2, 'waiting']]);
    assert.deepEqual(firstItems[0].assetIds, ['song-1-main', 'song-1-cover']);

    const second = await queueGenerate(repo, taskId, 2, 'generate-2');
    assert.equal(second.pending, true);
    assert.ok(second.jobId);
    await completeJob(repo, second.jobId, { ok: true, data: {
      generationId: 'miaoxiang-batch-generation-2', lyricsSha256: batch[1].lyricsSha256,
    } });
    const secondStatus = await queueStatus(repo, taskId, 'miaoxiang-batch-generation-2', 2);
    assert.equal(secondStatus.pending, true);
    assert.ok(secondStatus.jobId);
    await completeJob(repo, secondStatus.jobId, { ok: true, data: {
      status: 'completed', generationId: 'miaoxiang-batch-generation-2', assetIds: ['song-2-main', 'song-2-cover'],
    } });

    const complete = await dispatch(repo, owner, 'miaoxiang.batch.status', { externalTaskId: taskId }, settings);
    assert.ok('items' in complete);
    assert.deepEqual((complete.items as Array<{ status: string }>).map(item => item.status), ['completed', 'completed']);
    const ended = await dispatch(repo, owner, 'external.task.end', {
      externalTaskId: taskId, status: 'done', requestId: 'batch-end-done',
    }, settings) as JobReceipt;
    assert.equal(ended.pending, true);
  });

test('unknown song-status receipts block later songs and task_end(done)',
  { skip, timeout: 30_000 }, async t => {
    const { repo } = await fixture(t);
    const task = await beginTask(repo, 'miaoxiang-batch-unknown');
    await openStudio(repo, task.id);
    const first = await queueGenerate(repo, task.id, 1, 'generate-unknown-1');
    assert.ok(first.jobId);
    await completeJob(repo, first.jobId, { ok: true, data: {
      generationId: 'miaoxiang-batch-generation-unknown', lyricsSha256: batch[0].lyricsSha256,
    } });
    const status = await queueStatus(repo, task.id, 'miaoxiang-batch-generation-unknown', 1);
    assert.ok(status.jobId);
    await completeJob(repo, status.jobId, { ok: true, data: {
      status: 'unknown', generationId: 'miaoxiang-batch-generation-unknown',
    } });

    const listed = await dispatch(repo, owner, 'miaoxiang.batch.status', { externalTaskId: task.id }, settings);
    assert.ok('items' in listed);
    const items = listed.items as Array<{ songIndex: number; status: string }>;
    assert.deepEqual(items.map(item => [item.songIndex, item.status]), [[1, 'unknown'], [2, 'waiting']]);
    await assert.rejects(queueGenerate(repo, task.id, 2, 'generate-blocked-2'), { code: 'miaoxiang_batch_out_of_order' });
    await assert.rejects(dispatch(repo, owner, 'external.task.end', {
      externalTaskId: task.id, status: 'done', requestId: 'batch-incomplete-end',
    }, settings), { code: 'miaoxiang_batch_incomplete' });

    const recoveredStatus = await queueStatus(repo, task.id, 'miaoxiang-batch-generation-unknown', 1, 'status-1-recheck');
    assert.ok(recoveredStatus.jobId);
    await completeJob(repo, recoveredStatus.jobId, { ok: true, data: {
      status: 'completed', generationId: 'miaoxiang-batch-generation-unknown', assetIds: ['recovered-main', 'recovered-cover'],
    } });
    const recovered = await dispatch(repo, owner, 'miaoxiang.batch.status', { externalTaskId: task.id }, settings);
    assert.ok('items' in recovered);
    const recoveredItems = recovered.items as Array<{ songIndex: number; status: string; assetIds?: string[] }>;
    assert.equal(recoveredItems[0].status, 'completed');
    assert.deepEqual(recoveredItems[0].assetIds, ['recovered-main', 'recovered-cover']);
    const next = await queueGenerate(repo, task.id, 2, 'generate-after-recheck');
    assert.equal(next.pending, true);
  });

test('replayed migrations retain the named batch constraint and existing tasks', { skip }, async t => {
  const { pool, repo } = await fixture(t);
  const task = await beginTask(repo, 'batch-migration-replay');
  await pool.query(`ALTER TABLE cloud_tasks RENAME CONSTRAINT cloud_tasks_miaoxiang_batch_check TO cloud_tasks_check`);
  await migrate(pool);
  await migrate(pool);
  const { rows: [row] } = await pool.query<{ miaoxiang_batch: unknown }>('SELECT miaoxiang_batch FROM cloud_tasks WHERE id=$1', [task.id]);
  assert.deepEqual(row.miaoxiang_batch, batch);
  for (const manifest of ['[]', '{}']) {
    await assert.rejects(pool.query('UPDATE cloud_tasks SET miaoxiang_batch=$2::jsonb WHERE id=$1', [task.id, manifest]),
      { code: '23514', constraint: 'cloud_tasks_miaoxiang_batch_check' });
  }
  await assert.rejects(pool.query("UPDATE cloud_tasks SET mode='agent' WHERE id=$1", [task.id]),
    { code: '23514', constraint: 'cloud_tasks_miaoxiang_batch_check' });
});
