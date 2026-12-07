import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Pool } from 'pg';
import type { Principal } from '../../packages/contracts/index.ts';
import { browserTools as modelBrowserTools } from '../../packages/contracts/index.ts';
import { MIAOXIANG_GENERATE_TOOL, MIAOXIANG_STATUS_TOOL } from '../../packages/contracts/miaoxiang.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { catalog, dispatch } from './external.ts';
import { handleMcp } from './mcp.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const orgId = 'miaoxiang-external-org';
const owner: Principal = { orgId, actorId: 'miaoxiang-external-owner', role: 'external' };
const sibling: Principal = { ...owner, actorId: 'miaoxiang-external-sibling' };
const settings = { browserConfigured: true, timeoutMs: 0 };
const lyrics = '[verse]\n夜色沿着河岸慢慢落下\n我把未寄出的信折成纸船\n[chorus]\n愿每一颗星都记得回家的方向';
const style = '温暖的独立流行，钢琴和弦乐，女声，中慢速';
const args = { tabId: 4, lyrics, style };
const generationId = 'miaoxiang-generation-verified-fixture';
const lyricsSha256 = createHash('sha256').update(lyrics, 'utf8').digest('hex');

async function fixture(t: TestContext) {
  const schema = 'miaoxiang_external_' + randomUUID().replaceAll('-', '');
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
  const client = new Client({ name: 'fixture-miaoxiang-external', version: '1.0.0' });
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

type Receipt = { isError: boolean; structuredContent: Record<string, unknown> };
function value(receipt: Receipt, key: string) { return receipt.structuredContent[key]; }

test('HTTP and MCP expose the two external-only song tools, deduplicate their jobs, and fence concurrent generations',
  { skip, timeout: 90_000 }, async t => {
    const { pool, repo } = await fixture(t);
    const httpTools = catalog(true).browserTools;
    const names = [MIAOXIANG_GENERATE_TOOL, MIAOXIANG_STATUS_TOOL];
    for (const name of names) {
      assert.ok(httpTools.some(tool => tool.name === name), `HTTP catalog missing ${name}`);
      assert.equal(modelBrowserTools.some(tool => tool.name === name), false, `internal model catalog leaked ${name}`);
    }

    const session = await connectMcp(repo, owner);
    const siblingSession = await connectMcp(repo, sibling);
    try {
      const { tools } = await session.client.listTools();
      const generateTool = tools.find(tool => tool.name === MIAOXIANG_GENERATE_TOOL);
      const statusTool = tools.find(tool => tool.name === MIAOXIANG_STATUS_TOOL);
      const httpGenerateTool = httpTools.find(tool => tool.name === MIAOXIANG_GENERATE_TOOL);
      const httpStatusTool = httpTools.find(tool => tool.name === MIAOXIANG_STATUS_TOOL);
      assert.ok(generateTool);
      assert.ok(statusTool);
      assert.ok(httpGenerateTool);
      assert.ok(httpStatusTool);
      assert.deepEqual(generateTool.inputSchema.properties?.lyrics,
        (httpGenerateTool.inputSchema.properties as Record<string, unknown>).lyrics);
      assert.deepEqual(statusTool.inputSchema.properties?.lyricsSha256,
        (httpStatusTool.inputSchema.properties as Record<string, unknown>).lyricsSha256);
      assert.ok(generateTool.inputSchema.required?.includes('requestId'));
      assert.equal(statusTool.inputSchema.required?.includes('requestId'), false);

      const begin = { title: '妙响单曲外部任务', goal: '只在本任务中完成一次妙响单曲生成并核对。', idempotencyKey: 'miaoxiang-http-mcp-begin' };
      const httpBegin = await dispatch(repo, owner, 'external.task.begin', begin, settings);
      assert.ok('task' in httpBegin && httpBegin.task);
      assert.equal(httpBegin.created, true);
      const firstTask = httpBegin.task;
      const mcpBegin = await session.client.callTool({ name: 'task_begin', arguments: begin }) as Receipt;
      assert.equal(mcpBegin.isError, false);
      assert.equal(value(mcpBegin, 'created'), false);
      assert.equal((value(mcpBegin, 'task') as { id?: string }).id, firstTask.id);

      const request = { externalTaskId: firstTask.id, requestId: 'reqA', ...args };
      const httpGenerate = await dispatch(repo, owner, 'agent.tool', {
        externalTaskId: firstTask.id, name: MIAOXIANG_GENERATE_TOOL, args, requestId: 'reqA',
      }, settings);
      assert.ok('pending' in httpGenerate && httpGenerate.pending);
      const { rows: firstRows } = await pool.query<{ id: string; request_id: string; payload: Record<string, unknown> }>(
        `SELECT id::text AS id,request_id,payload FROM cloud_jobs WHERE task_id=$1 AND request_id='reqA'`, [firstTask.id]);
      assert.equal(firstRows.length, 1);
      assert.equal(firstRows[0].id, httpGenerate.jobId);
      assert.deepEqual(firstRows[0].payload, { name: MIAOXIANG_GENERATE_TOOL, args, target: 'capybrowser' });

      const statusArgs = { tabId: args.tabId, generationId, lyricsSha256 };
      const unboundStatus = await session.client.callTool({ name: MIAOXIANG_STATUS_TOOL,
        arguments: { externalTaskId: firstTask.id, ...statusArgs } }) as Receipt;
      assert.equal(unboundStatus.isError, true);
      assert.equal(value(unboundStatus, 'code'), 'miaoxiang_generation_unbound');
      const { rows: noStatusJob } = await pool.query<{ count: string }>(`SELECT count(*) FROM cloud_jobs
        WHERE task_id=$1 AND kind='tool' AND payload->>'name'=$2`, [firstTask.id, MIAOXIANG_STATUS_TOOL]);
      assert.equal(Number(noStatusJob[0].count), 0);

      const executing = await repo.claimJob('miaoxiang-external-fixture-worker', 45, 12);
      assert.ok(executing);
      assert.equal(executing.id, httpGenerate.jobId);
      await repo.completeJob(executing, { ok: true, data: { generationId, lyricsSha256 } });

      const mcpReplay = await session.client.callTool({ name: MIAOXIANG_GENERATE_TOOL, arguments: request }) as Receipt;
      assert.equal(mcpReplay.isError, false);
      assert.equal(value(mcpReplay, 'jobId'), httpGenerate.jobId);
      assert.equal(value(mcpReplay, 'pending'), undefined);

      const boundStatus = await dispatch(repo, owner, 'agent.tool', {
        externalTaskId: firstTask.id, name: MIAOXIANG_STATUS_TOOL, args: statusArgs, requestId: 'status-bound',
      }, settings);
      assert.ok('pending' in boundStatus && boundStatus.pending);
      const { rows: statusJobs } = await pool.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM cloud_jobs
        WHERE task_id=$1 AND kind='tool' AND payload->>'name'=$2`, [firstTask.id, MIAOXIANG_STATUS_TOOL]);
      assert.equal(statusJobs.length, 1);
      assert.deepEqual(statusJobs[0].payload, { name: MIAOXIANG_STATUS_TOOL, args: statusArgs, target: 'capybrowser' });

      const raceBegin = await dispatch(repo, owner, 'external.task.begin', {
        title: '妙响并发唯一性', goal: '验证一个任务只入队一次生成。', idempotencyKey: 'miaoxiang-parallel-generate',
      }, settings);
      assert.ok('task' in raceBegin && raceBegin.task);
      const raceTask = raceBegin.task;
      const competing = await Promise.allSettled(['req-race-a', 'req-race-b'].map(requestId => dispatch(repo, owner, 'agent.tool', {
        externalTaskId: raceTask.id, name: MIAOXIANG_GENERATE_TOOL, args, requestId,
      }, settings)));
      const accepted = competing.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof dispatch>>> =>
        result.status === 'fulfilled');
      const rejected = competing.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      assert.equal(accepted.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal((rejected[0].reason as { code?: string }).code, 'miaoxiang_already_requested');
      const { rows: raceRows } = await pool.query<{ request_id: string }>(`SELECT request_id FROM cloud_jobs
        WHERE task_id=$1 AND kind='tool' AND payload->>'name'=$2`, [raceTask.id, MIAOXIANG_GENERATE_TOOL]);
      assert.equal(raceRows.length, 1);
      assert.ok(['req-race-a', 'req-race-b'].includes(raceRows[0].request_id));

      const denied = await siblingSession.client.callTool({ name: MIAOXIANG_GENERATE_TOOL, arguments: {
        externalTaskId: firstTask.id, requestId: 'sibling-attempt', ...args,
      } }) as Receipt;
      assert.equal(denied.isError, true);
      assert.equal(value(denied, 'code'), 'task_not_found');
      const deniedHttp = dispatch(repo, sibling, 'agent.tool', {
        externalTaskId: firstTask.id, name: MIAOXIANG_GENERATE_TOOL, args, requestId: 'sibling-http-attempt',
      }, settings);
      await assert.rejects(deniedHttp, { code: 'task_not_found' });
      const { rows: privateRows } = await pool.query<{ count: string }>(`SELECT count(*) FROM cloud_jobs WHERE task_id=$1
        AND request_id IN ('sibling-attempt','sibling-http-attempt')`, [firstTask.id]);
      assert.equal(Number(privateRows[0].count), 0);
    } finally {
      await siblingSession.close();
      await session.close();
    }
  });
