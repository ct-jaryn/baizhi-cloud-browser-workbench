import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createModel } from '../../packages/agent/model.ts';
import type { JobSpec, Principal } from '../../packages/contracts/index.ts';
import { browserToolArgsValid, browserTools, FILL_EDITOR_HTML_LIMIT, FILL_EDITOR_TEXT_LIMIT, observationalBrowserTools } from '../../packages/contracts/tools.ts';
import { collectionToolAllowed } from '../../packages/domain/collection/data.ts';
import type { Repository } from '../../packages/storage/index.ts';
import { catalog, dispatch } from './external.ts';
import { handleMcp } from './mcp.ts';

const principal: Principal = { orgId: 'fixture-org', actorId: 'fixture-actor', role: 'external' };
const externalTaskId = '86fe89cb-541b-4c29-ba15-7e8c7632289d';
const jobId = '3d222fd7-7400-4ec6-8d82-9c527eaa5d7a';
const assetId = 'ab638027-72a8-4922-bfeb-78d3e45b879f';
const settings = { browserConfigured: true, timeoutMs: 0 };

function queue() {
  const enqueued: JobSpec[] = [];
  const repo = {
    async enqueueExternal(actor: Principal, taskId: string, spec: JobSpec) {
      assert.equal(actor, principal);
      assert.equal(taskId, externalTaskId);
      enqueued.push(spec);
      return { ...spec, id: jobId, taskId, status: 'queued' };
    },
    async getJob(actor: Principal, taskId: string, id: string) {
      assert.equal(actor, principal);
      assert.equal(taskId, externalTaskId);
      assert.equal(id, jobId);
      return { ...enqueued.at(-1), id, taskId, status: 'done', result: { ok: true, text: 'Fixture complete.' } };
    },
  } as unknown as Repository;
  return { repo, enqueued };
}

test('external browser validation rejects malformed arguments before enqueue and preserves valid queued payloads', async () => {
  const { repo, enqueued } = queue();
  const call = (name: string, args: unknown, requestId?: string) =>
    dispatch(repo, principal, 'agent.tool', { externalTaskId, name, args, requestId }, settings);

  const malformed: Array<[string, unknown]> = [
    ['tabs_create', {}], ['tabs_create', { url: 'file:///tmp/denied' }],
    ['tabs_create', { url: 'https://credentials@example.test' }],
    ['tabs_create', { url: 'https://example.test', reuse: 'false' }],
    ['read_page', { tabId: '1' }], ['read_page', { tabId: 1, maxChars: 20_001 }],
    ['query_elements', { tabId: 1, ref: 'g-current:e1' }],
    ['query_elements', { tabId: 1, selector: 'h2', limit: 101 }],
    ['query_elements', { tabId: 1, selector: 'a >> text=out' }],
    ['click', { tabId: 1, selector: ' ', text: '' }],
    ['click', { tabId: 1, text: 'save', expect: { selector: '#ack', visible: 'yes' } }],
    ['click', { tabId: 1, text: 'save', expect: { timeoutMs: 1 } }],
    ['type_text', { tabId: 1, text: 'No destination' }],
    ['type_text', { tabId: 1, field: 'Title', text: 'A'.repeat(501), charByChar: true }],
    ['type_text', { tabId: 1, field: 'Title', text: 'A'.repeat(50_001) }],
    ['fill_editor', { tabId: 1, selector: 'textarea', text: 'hello', method: 'unknown' }],
    ['fill_editor', { tabId: 1, selector: 'textarea', text: 'hello', html: '<p>hello</p>', method: 'insert_text' }],
    ['fill_editor', { tabId: 1, selector: 'textarea', text: 'A'.repeat(FILL_EDITOR_TEXT_LIMIT + 1) }],
    ['fill_editor', { tabId: 1, selector: 'textarea', text: 'hello', html: 'A'.repeat(FILL_EDITOR_HTML_LIMIT + 1) }],
    ['press_key', { tabId: 1, key: 'Enter', text: 'Escape' }],
    ['wait_for', { tabId: 1, ref: 'g-current:e1' }],
    ['handle_dialog', { tabId: 1, accept: 'false' }],
    ['upload_file', { tabId: 1, files: ['/tmp/private-example'] }],
    ['evaluate_js', { tabId: 1 }], ['evaluate_js', { tabId: 1, script: 'x'.repeat(4097) }],
    ['evaluate_js', { tabId: 1, expression: 'document.title', script: 'location.href' }],
  ];
  for (const [name, args] of malformed) {
    assert.equal(browserToolArgsValid(name, args), false, name);
    await assert.rejects(call(name, args, 'write-stable'), { code: 'invalid_args' });
  }
  await assert.rejects(call('click', { tabId: 1, text: 'save' }), { code: 'request_id_required' });
  await assert.rejects(call('evaluate_js', { tabId: 1, expression: 'document.cookie' }), { code: 'policy_denied' });
  await assert.rejects(call('evaluate_js', { tabId: 1, expression: 'document.body.remove()' }), { code: 'browser_script_unsupported' });
  await assert.rejects(call('fill_editor', { tabId: 1, selector: '#editor', text: 'hello', html: '<p onclick="alert(1)">hello</p>' }, 'bad-html'),
    { code: 'editor_html_invalid' });
  assert.equal(enqueued.length, 0);

  const unicodeBody = '文'.repeat(FILL_EDITOR_HTML_LIMIT - '<p></p>'.length);
  const calls: Array<[string, Record<string, unknown>, string?]> = [
    ['tabs_create', { url: ' https://example.test/page ', reuse: false }, 'open-original'],
    ['read_page', { tabId: 1, maxChars: 20_000, light: false }],
    ['query_elements', { tabId: 1, selector: ' .card ', limit: 100, visibleOnly: true, within: 'g-one:e2', frame: 'frame-1', ref: 'g-compat:e1' }],
    ['click', { tabId: 1, text: 'Save', frame: 'frame-1', resolveTarget: true, expect: { selector: '#saved', visible: false, timeoutMs: 100 } }, 'write-original'],
    ['hover', { tabId: 1, field: 'Title' }, 'hover-field-original'],
    ['type_text', { tabId: 1, field: 'Title', text: '', mode: 'replace', charByChar: false, submit: false }, 'text-original'],
    ['fill_editor', { tabId: 1, selector: 'textarea', text: 'abc', method: 'insert_text', mode: 'append' }, 'editor-original'],
    ['fill_editor', { tabId: 1, selector: 'textarea', text: 'abc', charByChar: true }, 'editor-character-mode'],
    ['fill_editor', { tabId: 1, selector: '[contenteditable]', text: unicodeBody, html: `<p>${unicodeBody}</p>`, method: 'paste' }, 'large-editor-original'],
    ['press_key', { tabId: 1, text: 'Ctrl+A', frame: 'frame-1' }, 'key-original'],
    ['wait_for', { tabId: 1, text: 'Ready', timeoutMs: 15_000, ref: 'g-compat:e1' }],
    ['handle_dialog', { tabId: 1, accept: false }, 'dialog-original'],
    ['upload_file', { tabId: 1, selector: 'input[type=file]', files: [assetId] }, 'upload-original'],
    ['evaluate_js', { tabId: 1, script: 'document.title', frame: 'frame-1' }],
  ];
  for (const [name, args, requestId] of calls) {
    const result = await call(name, args, requestId);
    assert.ok('pending' in result && result.pending);
    const last = enqueued.at(-1);
    assert.deepEqual(last?.payload, { name, args, target: 'capybrowser' });
    if (requestId) assert.equal(last?.requestId, requestId);
  }
  assert.equal(enqueued.length, calls.length);
  assert.equal(observationalBrowserTools.has('evaluate_js'), true);
  assert.equal(collectionToolAllowed('evaluate_js'), false);
});

test('HTTP catalog, MCP discovery and model requests project the same browser parameters', async t => {
  const http = catalog(true).browserTools;
  const evaluate = browserTools.find(tool => tool.name === 'evaluate_js');
  assert.ok(evaluate);
  assert.deepEqual(http.find(tool => tool.name === 'evaluate_js'), evaluate);
  const query = browserTools.find(tool => tool.name === 'query_elements');
  assert.ok(query);
  assert.equal(Object.hasOwn(query.inputSchema.properties, 'ref'), false);
  assert.equal(Object.hasOwn(query.inputSchema.properties, 'within'), true);

  let observed: Record<string, unknown> | undefined;
  const model = createModel({ url: 'https://model.example.test', key: 'fixture', model: 'fixture',
    fetchImpl: async (_input, init) => {
      observed = JSON.parse(String(init?.body));
      return Response.json({ choices: [{ message: { content: 'Fixture ready.' }, finish_reason: 'stop' }] });
    },
  });
  await model.step([{ role: 'user', content: 'test' }], 64, undefined, 'observational');
  const modelTools = observed?.tools as Array<{ function: { name: string; parameters: unknown } }>;
  assert.deepEqual(modelTools.find(tool => tool.function.name === 'evaluate_js')?.function.parameters, evaluate.inputSchema);
  assert.equal(modelTools.some(tool => tool.function.name === 'click'), false);

  const { repo, enqueued } = queue();
  const listener = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      await handleMcp(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined, repo, principal, true);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  t.after(() => new Promise<void>(resolve => { listener.close(() => resolve()); listener.closeAllConnections(); }));
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  assert.ok(address && typeof address === 'object');
  const client = new Client({ name: 'fixture-browser-tools', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
    const { tools } = await client.listTools();
    const mcpEvaluate = tools.find(tool => tool.name === 'evaluate_js');
    assert.deepEqual(mcpEvaluate?.inputSchema.anyOf, evaluate.inputSchema.anyOf);
    assert.deepEqual(mcpEvaluate?.inputSchema.required, ['tabId', 'externalTaskId']);
    assert.deepEqual(mcpEvaluate?.inputSchema.properties?.script, evaluate.inputSchema.properties.script);
    assert.ok(tools.find(tool => tool.name === 'click')?.inputSchema.required?.includes('requestId'));
    const invalid = await client.callTool({ name: 'evaluate_js', arguments: { externalTaskId, tabId: 'wrong', expression: 'document.title' } });
    assert.equal(invalid.isError, true);
    assert.equal((invalid.structuredContent as { code?: string } | undefined)?.code, 'invalid_args');
    assert.equal(enqueued.length, 0);
    const noKey = await client.callTool({ name: 'click', arguments: { externalTaskId, tabId: 1, selector: 'button' } });
    assert.equal((noKey.structuredContent as { code?: string } | undefined)?.code, 'request_id_required');
    assert.equal(enqueued.length, 0);
    const valid = await client.callTool({ name: 'evaluate_js', arguments: { externalTaskId, tabId: 1, script: 'document.title' } });
    assert.equal(valid.isError, false);
    assert.deepEqual(enqueued[0]?.payload, { name: 'evaluate_js', args: { tabId: 1, script: 'document.title' }, target: 'capybrowser' });
  } finally { await client.close(); }
});
