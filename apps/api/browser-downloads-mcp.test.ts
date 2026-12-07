import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CapyBrowser } from '../../packages/browser/index.ts';
import type { BrowserRecord, Principal, Task } from '../../packages/contracts/index.ts';
import type { Repository } from '../../packages/storage/index.ts';
import { handleMcp } from './mcp.ts';

const owner: Principal = { orgId: 'download-fixture-workspace', actorId: 'download-fixture-owner', role: 'external' };
const now = '2026-11-18T00:00:00.000Z';
const task: Task = {
  id: '10000000-0000-4000-8000-000000000001', title: 'Fixture download', goal: 'Read an existing fixture download',
  mode: 'external', status: 'running', createdAt: now, updatedAt: now, browser: { status: 'ready' },
};
const run: BrowserRecord = {
  taskId: task.id, sessionId: 'private-original-provider-session', createKey: 'private-original-create-key',
  createdAt: now, maxSeconds: 120, status: 'ready',
};
const listPath = '/openapi/v1/browser/sessions/' + run.sessionId + '/downloads';
const filePath = (id: string) => listPath + '/' + id + '/content';
const downloadPath = (id: string) => '/api/tasks/' + task.id + '/browser/downloads/' + id;
const bytes = Uint8Array.of(0, 10, 128, 255);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const filename = '附件.dat';
const smallId = 'download-small';
const largeId = 'download-large';
const corruptId = 'download-corrupt';
const receivingId = 'download-receiving';
const secondTask: Task = { ...task, id: '10000000-0000-4000-8000-000000000002', attempt: 2, externalRootId: task.id };
const secondRun: BrowserRecord = { ...run, taskId: secondTask.id, sessionId: 'private-second-provider-session',
  createKey: 'private-second-create-key' };
const secondListPath = '/openapi/v1/browser/sessions/' + secondRun.sessionId + '/downloads';
const secondBytes = Uint8Array.of(2, 20, 203);
const secondSha256 = createHash('sha256').update(secondBytes).digest('hex');
const secondFilename = '第二轮附件.dat';

function fixture(status: 'ready' | 'released' = 'ready', { resumed = false } = {}) {
  const paths: string[] = [];
  const runReads: string[] = [];
  const originalStatus = status === 'ready' ? 'running' : resumed ? 'cancelled' : 'done';
  const owned = (principal: Principal) => principal.orgId === owner.orgId && principal.actorId === owner.actorId;
  const repo: Pick<Repository, 'getTask' | 'getBrowser' | 'externalTaskRunId'> = {
    async externalTaskRunId(principal, rootId, attempt = 1) {
      if (!owned(principal) || rootId !== task.id) return null;
      if (attempt === 1) return task.id;
      return resumed && attempt === 2 ? secondTask.id : null;
    },
    async getTask(principal, id) {
      if (!owned(principal)) return null;
      if (id === task.id) return { ...task, status: originalStatus, browser: { status } };
      return resumed && id === secondTask.id ? secondTask : null;
    },
    async getBrowser(id) {
      runReads.push(id);
      if (id === task.id) return { ...run, status };
      return resumed && id === secondTask.id ? secondRun : null;
    },
  };
  const provider = new CapyBrowser({
    apiKey: 'local-download-fixture',
    fetchImpl: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(url.origin, 'https://capybrowser.app.baizhi.cloud');
      assert.equal(init?.method, 'GET');
      assert.equal(url.search, '');
      paths.push(url.pathname);
      if (url.pathname === listPath) {
        return Response.json({ code: 'ok', data: { items: [
          { id: smallId, filename, state: 'ready', size_bytes: bytes.byteLength, sha256,
            download_url: 'https://private-provider-fixture.invalid/signed', opaque_token: 'provider-secret-fixture' },
          { id: largeId, filename: 'large.dat', state: 'ready', size_bytes: 1024 * 1024 + 1, sha256 },
          { id: corruptId, filename: 'corrupt.dat', state: 'ready', size_bytes: bytes.byteLength, sha256 },
          { id: receivingId, filename: 'receiving.dat', state: 'receiving', size_bytes: 1 },
        ], session_id: run.sessionId } });
      }
      if (url.pathname === filePath(smallId)) {
        return new Response(bytes, { headers: { 'content-length': String(bytes.byteLength), 'x-content-sha256': sha256 } });
      }
      if (url.pathname === filePath(corruptId)) return new Response(Uint8Array.of(0, 10, 129, 255));
      if (resumed && url.pathname === secondListPath) {
        return Response.json({ code: 'ok', data: { items: [
          { id: smallId, filename: secondFilename, state: 'ready', size_bytes: secondBytes.byteLength, sha256: secondSha256 },
          { id: largeId, filename: '第二轮大文件.dat', state: 'ready', size_bytes: 1024 * 1024 + 1, sha256: secondSha256 },
        ], session_id: secondRun.sessionId } });
      }
      if (resumed && url.pathname === `${secondListPath}/${smallId}/content`) {
        return new Response(secondBytes, { headers: { 'content-length': String(secondBytes.byteLength), 'x-content-sha256': secondSha256 } });
      }
      assert.fail('Unexpected simulated provider route: ' + url.pathname);
    },
  });
  return { repo: repo as Repository, provider, paths, runReads };
}

async function connectMcp(t: TestContext, repo: Repository, principal: Principal, provider?: CapyBrowser) {
  const local = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      await handleMcp(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined, repo, principal, true, provider);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  const client = new Client({ name: 'fixture-browser-download', version: '1.0.0' });
  t.after(async () => {
    await client.close().catch(() => {});
    if (local.listening) await new Promise<void>(resolve => {
      local.close(() => resolve());
      local.closeAllConnections();
    });
  });
  await new Promise<void>((resolve, reject) => {
    local.once('error', reject);
    local.listen(0, '127.0.0.1', resolve);
  });
  const address = local.address();
  assert.ok(address && typeof address === 'object');
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
  return client;
}

function assertToolError(result: Awaited<ReturnType<Client['callTool']>>, code: string) {
  assert.equal(result.isError, true);
  assert.equal((result.structuredContent as { code?: string } | undefined)?.code, code);
}

test('MCP lists original task downloads and returns verified small files as embedded resources', { timeout: 10_000 }, async t => {
  const { repo, provider, paths, runReads } = fixture();
  const client = await connectMcp(t, repo, owner, provider);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.find(tool => tool.name === 'task_downloads')?.inputSchema.required, ['externalTaskId']);
  assert.deepEqual(tools.find(tool => tool.name === 'task_download')?.inputSchema.required, ['externalTaskId', 'downloadId']);

  const listed = await client.callTool({ name: 'task_downloads', arguments: { externalTaskId: task.id } });
  assert.notEqual(listed.isError, true);
  const output = listed.structuredContent as { ok?: boolean; downloads?: Array<{ id: string; state: string; downloadPath?: string }> } | undefined;
  assert.equal(output?.ok, true);
  const downloads = output?.downloads;
  assert.ok(Array.isArray(downloads));
  assert.deepEqual(downloads.map(file => file.id), [smallId, largeId, corruptId, receivingId]);
  const [small, large, , receiving] = downloads;
  assert.equal(small.state, 'ready');
  assert.equal(large.state, 'ready');
  assert.equal(receiving.state, 'receiving');
  assert.equal(small.downloadPath, downloadPath(smallId));
  assert.equal(large.downloadPath, downloadPath(largeId));
  assert.doesNotMatch(JSON.stringify(listed), /private-original|private-provider-fixture|provider-secret-fixture/);
  assert.deepEqual(paths, [listPath]);

  const downloaded = await client.callTool({ name: 'task_download', arguments: { externalTaskId: task.id, downloadId: smallId } });
  assert.notEqual(downloaded.isError, true);
  assert.deepEqual(downloaded.structuredContent, {
    ok: true, download: { id: smallId, filename, bytes: bytes.byteLength, sha256, downloadPath: downloadPath(smallId) },
  });
  assert.deepEqual(downloaded.content, [{ type: 'text', text: JSON.stringify(downloaded.structuredContent) }, {
    type: 'resource',
    resource: {
      uri: `jaryn-browser-download://${task.id}/${smallId}`,
      mimeType: 'application/octet-stream',
      blob: Buffer.from(bytes).toString('base64'),
    },
  }]);
  assert.deepEqual(runReads, [task.id, task.id]);
  assert.deepEqual(paths, [listPath, listPath, filePath(smallId)]);

  const largeDownload = await client.callTool({ name: 'task_download', arguments: { externalTaskId: task.id, downloadId: largeId } });
  assertToolError(largeDownload, 'download_http_required');
  assert.equal((largeDownload.structuredContent as { downloadPath?: string } | undefined)?.downloadPath, downloadPath(largeId));
  assert.deepEqual(paths, [listPath, listPath, filePath(smallId), listPath]);

  const corruptDownload = await client.callTool({ name: 'task_download', arguments: { externalTaskId: task.id, downloadId: corruptId } });
  assertToolError(corruptDownload, 'cloud_browser_download_unconfirmed');
  assert.doesNotMatch(JSON.stringify(corruptDownload), /"blob"/);
  assert.deepEqual(paths, [listPath, listPath, filePath(smallId), listPath, listPath, filePath(corruptId)]);
});

test('MCP denies downloads outside the task scope and rejects invalid identifiers before provider access', { timeout: 10_000 }, async t => {
  const { repo, provider, paths, runReads } = fixture();
  const foreign = await connectMcp(t, repo, { ...owner, actorId: 'another-fixture-actor' }, provider);
  const foreignList = await foreign.callTool({ name: 'task_downloads', arguments: { externalTaskId: task.id } });
  assertToolError(foreignList, 'task_not_found');
  const foreignFile = await foreign.callTool({ name: 'task_download', arguments: { externalTaskId: task.id, downloadId: smallId } });
  assertToolError(foreignFile, 'task_not_found');

  const authorized = await connectMcp(t, repo, owner, provider);
  const invalidFile = await authorized.callTool({ name: 'task_download', arguments: { externalTaskId: task.id, downloadId: 'invalid/id' } });
  assertToolError(invalidFile, 'invalid_args');
  assert.deepEqual(runReads, []);
  assert.deepEqual(paths, []);

  const missingFile = await authorized.callTool({ name: 'task_download', arguments: { externalTaskId: task.id, downloadId: 'download-unlisted' } });
  assertToolError(missingFile, 'download_not_found');
  assert.deepEqual(paths, [listPath]);
});

test('MCP returns cloud_browser_unavailable when no download provider is configured', { timeout: 10_000 }, async t => {
  const { repo, runReads } = fixture();
  const client = await connectMcp(t, repo, owner);
  const result = await client.callTool({ name: 'task_downloads', arguments: { externalTaskId: task.id } });
  assertToolError(result, 'cloud_browser_unavailable');
  assert.deepEqual(runReads, []);
});

test('MCP reports expired downloads without querying the provider for a released session', { timeout: 10_000 }, async t => {
  const { repo, provider, paths } = fixture('released');
  const client = await connectMcp(t, repo, owner, provider);
  assertToolError(await client.callTool({ name: 'task_downloads', arguments: { externalTaskId: task.id } }), 'download_gone');
  assertToolError(await client.callTool({ name: 'task_download', arguments: { externalTaskId: task.id, downloadId: smallId } }), 'download_gone');
  assert.deepEqual(paths, []);
});

test('MCP keeps download reads and HTTP links bound to the selected external attempt', { timeout: 10_000 }, async t => {
  const { repo, provider, paths, runReads } = fixture('released', { resumed: true });
  const client = await connectMcp(t, repo, owner, provider);
  const args = { externalTaskId: task.id, expectedAttempt: 2 };
  const secondPath = (id: string) => `${downloadPath(id)}?attempt=2`;
  const listed = await client.callTool({ name: 'task_downloads', arguments: args });
  assert.notEqual(listed.isError, true);
  const download = { id: smallId, filename: secondFilename, bytes: secondBytes.byteLength, sha256: secondSha256, downloadPath: secondPath(smallId) };
  assert.deepEqual(listed.structuredContent, { ok: true, downloads: [
    { ...download, state: 'ready' },
    { id: largeId, filename: '第二轮大文件.dat', state: 'ready', bytes: 1024 * 1024 + 1, sha256: secondSha256, downloadPath: secondPath(largeId) },
  ] });

  const file = await client.callTool({ name: 'task_download', arguments: { ...args, downloadId: smallId } });
  assert.notEqual(file.isError, true);
  assert.deepEqual(file.structuredContent, { ok: true, download });
  assert.ok(Array.isArray(file.content));
  assert.deepEqual(file.content[1], { type: 'resource', resource: {
    uri: `jaryn-browser-download://${task.id}/${smallId}?attempt=2`, mimeType: 'application/octet-stream', blob: Buffer.from(secondBytes).toString('base64'),
  } });
  assert.doesNotMatch(JSON.stringify([listed, file]), new RegExp(`${secondTask.id}|private-second-`));
  const tooLarge = await client.callTool({ name: 'task_download', arguments: { ...args, downloadId: largeId } });
  assertToolError(tooLarge, 'download_http_required');
  assert.equal((tooLarge.structuredContent as { downloadPath?: string } | undefined)?.downloadPath, secondPath(largeId));
  assert.deepEqual(runReads, [secondTask.id, secondTask.id, secondTask.id]);
  const originalPaths = [secondListPath, secondListPath, `${secondListPath}/${smallId}/content`, secondListPath];
  assert.deepEqual(paths, originalPaths);

  assertToolError(await client.callTool({ name: 'task_download', arguments: { externalTaskId: task.id, downloadId: smallId } }), 'download_gone');
  const foreign = await connectMcp(t, repo, { ...owner, actorId: 'another-fixture-actor' }, provider);
  assertToolError(await foreign.callTool({ name: 'task_downloads', arguments: args }), 'task_not_found');
  assertToolError(await foreign.callTool({ name: 'task_download', arguments: { ...args, downloadId: smallId } }), 'task_not_found');
  assertToolError(await client.callTool({ name: 'task_downloads', arguments: { ...args, expectedAttempt: 3 } }), 'task_not_found');
  assertToolError(await client.callTool({ name: 'task_download', arguments: { ...args, expectedAttempt: 3, downloadId: smallId } }), 'task_not_found');
  assert.deepEqual(runReads, [secondTask.id, secondTask.id, secondTask.id, task.id]);
  assert.deepEqual(paths, originalPaths);
});
