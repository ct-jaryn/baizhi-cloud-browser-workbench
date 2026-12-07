import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Pool } from 'pg';
import { AppError, type Principal, type Task } from '../../packages/contracts/index.ts';
import { ExternalAccess } from '../../packages/storage/access.ts';
import { migrate, Repository } from '../../packages/storage/index.ts';
import { ExternalModelSettingsStore } from '../../packages/domain/external-model/index.ts';
import { ModelSettingsRepository } from '../../packages/domain/model-settings/index.ts';
import { catalog, dispatch } from './external.ts';
import { externalModelSettings } from './external-model-settings.ts';
import type { DelegatedModelRuntime } from './external.ts';
import { handleMcp } from './mcp.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置';
const orgId = 'external-model-owner-org';
const otherOrgId = 'external-model-other-org';
const admin: Principal = { orgId, actorId: 'external-model-admin', role: 'admin' };
const otherAdmin: Principal = { orgId: otherOrgId, actorId: 'external-model-other-admin', role: 'admin' };
const runtime = { browserConfigured: true, delegatedModel: { defaultEnabled: false, modelConfigured: true }, timeoutMs: 0 };
const modelEncryptionKey = 'external-model-isolated-fixture-encryption-key-only';
const modelOrigin = 'https://model.example.test';

async function connectMcp(repo: Repository, principal: Principal, delegatedModel: DelegatedModelRuntime) {
  const local = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      await handleMcp(req, res, body, repo, principal, true, undefined, delegatedModel);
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
  const client = new Client({ name: 'fixture-external-model', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
  let closed = false;
  return {
    client,
    async close() {
      if (closed) return;
      closed = true;
      await client.close().catch(() => {});
      if (local.listening) await new Promise<void>(resolve => {
        local.close(() => resolve());
        local.closeAllConnections();
      });
    },
  };
}

async function internalModelJob(pool: Pool, taskId: string) {
  const { rows: [row] } = await pool.query<{ id: string; payload: Record<string, unknown> }>(
    `SELECT id,payload FROM cloud_jobs WHERE task_id=$1 AND request_id='internal:agent'`, [taskId]);
  return row;
}

async function taskCount(pool: Pool, principal: Principal, idempotencyKey: string) {
  const { rows: [row] } = await pool.query<{ count: string }>(`SELECT count(*) FROM cloud_tasks
    WHERE org_id=$1 AND actor_id=$2 AND idempotency_key=$3`, [principal.orgId, principal.actorId, idempotencyKey]);
  return Number(row.count);
}

async function fixture(t: TestContext) {
  const schema = 'external_model_' + randomUUID().replaceAll('-', '');
  const control = new Pool({ connectionString, connectionTimeoutMillis: 3500 });
  const database = new URL(connectionString!);
  database.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString: database.href, connectionTimeoutMillis: 3500 });
  t.after(async () => {
    try {
      await pool.end();
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(pool);
  const repo = new Repository(pool);
  const access = new ExternalAccess(pool);
  const externalPrincipal = async (workspaceId: string, name: string): Promise<Principal> => {
    const key = await access.createKey(workspaceId, 'fixture ' + name);
    const requested = await access.request(key.apiKey, name);
    assert.equal((await access.decide(workspaceId, requested.requestId, true))?.status, 'approved');
    const principal = await access.authenticate(requested.accessToken);
    assert.ok(principal);
    return principal;
  };
  return {
    pool,
    repo,
    settings: new ExternalModelSettingsStore(pool),
    owner: await externalPrincipal(orgId, 'owner'),
    sibling: await externalPrincipal(orgId, 'sibling'),
    other: await externalPrincipal(otherOrgId, 'other workspace'),
  };
}

test('external model delegation is workspace-gated, owner-scoped, idempotent and cancelable after disable',
  { skip, timeout: 30_000 }, async t => {
    const { pool, repo, settings, owner, sibling, other } = await fixture(t);
    const update = (principal: Principal, body: unknown) => externalModelSettings(settings, principal, 'PATCH', async () => body);
    const call = (principal: Principal, type: string, params: unknown, options: typeof runtime = runtime) =>
      dispatch(repo, principal, type, params, options);

    assert.deepEqual(await settings.get(orgId), { enabled: false, revision: 0, updatedAt: null });
    assert.deepEqual(await externalModelSettings(settings, admin, 'GET', async () => assert.fail('GET must not read a body')),
      { externalModel: { enabled: false, revision: 0, updatedAt: null } });
    assert.deepEqual(await settings.get(otherOrgId), { enabled: false, revision: 0, updatedAt: null });
    await assert.rejects(externalModelSettings(settings, owner, 'GET', async () => undefined),
      { code: 'permission_denied', status: 403 });
    await assert.rejects(update(owner, { enabled: true, expectedRevision: 0 }), { code: 'permission_denied', status: 403 });
    await assert.rejects(update(admin, { enabled: true, expectedRevision: 0, orgId: otherOrgId }), { name: 'ZodError' });

    const taskInput = { title: '外部委托模型任务', goal: '在本地队列登记，不调用模型或浏览器。', idempotencyKey: 'delegated-owner-task' };
    await assert.rejects(call(owner, 'agent.run', taskInput), { code: 'external_product_llm_disabled', status: 403 });
    await assert.rejects(call(other, 'agent.run', { ...taskInput, idempotencyKey: 'other-workspace-task' }),
      { code: 'external_product_llm_disabled', status: 403 });

    const enabled = await update(admin, { enabled: true, expectedRevision: 0 });
    assert.equal(enabled.externalModel.enabled, true);
    assert.equal(enabled.externalModel.revision, 1);
    assert.ok(enabled.externalModel.updatedAt);
    assert.deepEqual(await settings.get(otherOrgId), { enabled: false, revision: 0, updatedAt: null });
    await assert.rejects(call(other, 'agent.run', { ...taskInput, idempotencyKey: 'other-workspace-after-enable' }),
      { code: 'external_product_llm_disabled', status: 403 });
    const siblingTask = await call(sibling, 'agent.run', { ...taskInput, idempotencyKey: 'same-workspace-sibling-task' });
    assert.ok('task' in siblingTask);
    assert.equal(siblingTask.created, true);
    assert.equal(siblingTask.task.mode, 'agent');

    const sameRevision = await Promise.allSettled([
      settings.update(admin, { enabled: false, expectedRevision: 1 }),
      settings.update(admin, { enabled: false, expectedRevision: 1 }),
    ]);
    assert.equal(sameRevision.filter(result => result.status === 'fulfilled').length, 1);
    const revisionConflict = sameRevision.find(result => result.status === 'rejected');
    assert.ok(revisionConflict && revisionConflict.status === 'rejected');
    assert.equal(revisionConflict.reason.code, 'workspace_external_model_changed');
    assert.equal(revisionConflict.reason.status, 409);
    const concurrentSetting = await settings.get(orgId);
    assert.equal(concurrentSetting.enabled, false);
    assert.equal(concurrentSetting.revision, 2);
    assert.ok(concurrentSetting.updatedAt);

    const reenabled = await update(admin, { enabled: true, expectedRevision: 2 });
    assert.equal(reenabled.externalModel.enabled, true);
    assert.equal(reenabled.externalModel.revision, 3);
    await assert.rejects(call(owner, 'agent.run', { ...taskInput, mode: 'agent' }), { name: 'ZodError' });
    await assert.rejects(call(owner, 'agent.run', { title: taskInput.title, idempotencyKey: 'missing-goal' }), { name: 'ZodError' });

    const first = await call(owner, 'agent.run', taskInput);
    assert.ok('task' in first);
    assert.equal(first.created, true);
    assert.equal(first.task.mode, 'agent');
    assert.equal(first.task.status, 'queued');
    const replay = await call(owner, 'agent.run', taskInput);
    assert.ok('task' in replay);
    assert.equal(replay.created, false);
    assert.equal(replay.task.id, first.task.id);
    await assert.rejects(call(sibling, 'external.task.get', { externalTaskId: first.task.id }),
      { code: 'task_not_found', status: 404 });
    await assert.rejects(call(other, 'external.task.get', { externalTaskId: first.task.id }),
      { code: 'task_not_found', status: 404 });
    await assert.rejects(call(sibling, 'external.task.end', { externalTaskId: first.task.id, status: 'done' }),
      { code: 'task_not_found', status: 404 });

    const status = await call(owner, 'external.task.get', { externalTaskId: first.task.id });
    assert.ok('task' in status && status.task);
    assert.equal(status.task.id, first.task.id);
    assert.equal(status.task.mode, 'agent');
    assert.equal(status.task.status, 'queued');
    const agentTasks = await call(owner, 'external.task.list', { status: 'all', mode: 'agent' });
    assert.ok('tasks' in agentTasks);
    assert.deepEqual(agentTasks.tasks.map(task => task.id), [first.task.id]);
    const defaultTasks = await call(owner, 'external.task.list', { status: 'all' });
    assert.ok('tasks' in defaultTasks);
    assert.ok(!defaultTasks.tasks.some(task => task.id === first.task.id));
    const events = await call(owner, 'external.task.events', { externalTaskId: first.task.id });
    assert.ok('events' in events);
    assert.ok(events.events?.some(event => event.type === 'task.created'));
    await assert.rejects(call(sibling, 'external.task.events', { externalTaskId: first.task.id }),
      { code: 'task_not_found', status: 404 });

    await assert.rejects(call(owner, 'external.task.end', { externalTaskId: first.task.id, status: 'done' }),
      { code: 'model_task_result_reserved', status: 409 });
    await assert.rejects(call(owner, 'agent.tool', { externalTaskId: first.task.id, name: 'tabs_list', args: {} }),
      { code: 'permission_denied', status: 403 });
    await assert.rejects(call(sibling, 'agent.tool', { externalTaskId: first.task.id, name: 'tabs_list', args: {} }),
      { code: 'task_not_found', status: 404 });

    const disabled = await update(admin, { enabled: false, expectedRevision: 3 });
    assert.equal(disabled.externalModel.enabled, false);
    assert.equal(disabled.externalModel.revision, 4);
    await assert.rejects(call(owner, 'agent.run', { ...taskInput, idempotencyKey: 'new-after-disable' }),
      { code: 'external_product_llm_disabled', status: 403 });
    const replayAfterDisable = await call(owner, 'agent.run', taskInput);
    assert.ok('task' in replayAfterDisable);
    assert.equal(replayAfterDisable.created, false);
    assert.equal(replayAfterDisable.task.id, first.task.id);
    const statusAfterDisable = await call(owner, 'external.task.get', { externalTaskId: first.task.id });
    assert.ok('task' in statusAfterDisable && statusAfterDisable.task);
    assert.equal(statusAfterDisable.task.id, first.task.id);
    const agentTasksAfterDisable = await call(owner, 'external.task.list', { status: 'all', mode: 'agent' });
    assert.ok('tasks' in agentTasksAfterDisable);
    assert.deepEqual(agentTasksAfterDisable.tasks.map(task => task.id), [first.task.id]);

    const stopped = await call(owner, 'external.task.stop', { externalTaskId: first.task.id, requestId: 'stop-delegated-task' });
    assert.ok('pending' in stopped && stopped.pending);
    assert.ok('task' in stopped && stopped.task);
    assert.equal(stopped.task.id, first.task.id);
    const { rows: [closeJob] } = await pool.query<{ kind: string; status: string; payload: { status?: string } }>(
      `SELECT kind,status,payload FROM cloud_jobs WHERE task_id=$1 AND kind='close'`, [first.task.id]);
    assert.deepEqual(closeJob, { kind: 'close', status: 'queued', payload: { status: 'cancelled', summary: '' } });

    const audit = await pool.query<{ org_id: string; actor_id: string; action: string; detail: Record<string, unknown> }>(
      `SELECT org_id,actor_id,action,detail FROM cloud_operations_audit WHERE action='external.model.updated' ORDER BY id`);
    assert.equal(audit.rows.length, 4);
    assert.ok(audit.rows.every(row => row.org_id === orgId && row.actor_id === admin.actorId && row.action === 'external.model.updated'));
    assert.deepEqual(audit.rows.map(row => row.detail.revision), [1, 2, 3, 4]);
    assert.deepEqual(audit.rows.map(row => row.detail.enabled), [true, false, true, false]);
    assert.deepEqual(await settings.get(otherOrgId), { enabled: false, revision: 0, updatedAt: null });
  });

test('delegated runs freeze the workspace model, share the HTTP/MCP contract and only fall back when unbound',
  { skip, timeout: 30_000 }, async t => {
    const { pool, repo, owner } = await fixture(t);
    const models = new ModelSettingsRepository(pool, { encryptionKey: modelEncryptionKey, allowedOrigins: [modelOrigin] });
    const validations: Array<{ orgId: string; id: string; revision: number; transactionBound: boolean }> = [];
    const validateModel: NonNullable<DelegatedModelRuntime['validateModel']> = async (principal, selected, client) => {
      assert.equal(principal.role, 'admin');
      validations.push({ orgId: principal.orgId, id: selected.id, revision: selected.revision, transactionBound: Boolean(client) });
      const connection = await models.get(principal, selected.id, client);
      if (!connection.selectable) throw new AppError('model_unavailable', 'fixture model unavailable', 409);
      if (connection.revision !== selected.revision) throw new AppError('model_connection_changed', 'fixture model changed', 409);
    };
    const externalSettings = new ExternalModelSettingsStore(pool, false, validateModel);
    const delegatedModel: DelegatedModelRuntime = { defaultEnabled: false, modelConfigured: true, validateModel };
    const commandSettings = { browserConfigured: true, delegatedModel, timeoutMs: 0 };
    const update = (body: unknown) => externalModelSettings(externalSettings, admin, 'PATCH', async () => body);
    const call = (params: unknown) => dispatch(repo, owner, 'agent.run', params, commandSettings);

    const modelA = await models.create(admin, { name: 'Selected fixture A', endpoint: modelOrigin + '/a', model: 'model-a', apiKey: 'fixture-only-model-a-key' });
    const modelB = await models.create(admin, { name: 'Selected fixture B', endpoint: modelOrigin + '/b', model: 'model-b', apiKey: 'fixture-only-model-b-key' });
    assert.equal(modelA.selectable, true);
    assert.equal(modelB.selectable, true);

    const initial = await externalSettings.get(orgId);
    assert.deepEqual(initial, { enabled: false, revision: 0, updatedAt: null });
    await assert.rejects(update({ enabled: true, expectedRevision: 0, model: { id: randomUUID(), revision: 1 } }),
      { code: 'model_connection_not_found' });
    assert.deepEqual(await externalSettings.get(orgId), initial);

    const selectedA = await update({ enabled: true, expectedRevision: 0, model: { id: modelA.id, revision: modelA.revision } });
    assert.deepEqual(selectedA.externalModel.model, { id: modelA.id, revision: modelA.revision });
    assert.equal(selectedA.externalModel.revision, 1);
    const omittedModel = await update({ enabled: true, expectedRevision: 1 });
    assert.deepEqual(omittedModel.externalModel.model, { id: modelA.id, revision: modelA.revision });
    assert.equal(omittedModel.externalModel.revision, 1);

    const directInput = { title: 'HTTP command run', goal: '只登记本地委托任务，不运行模型或浏览器。', idempotencyKey: 'freeze-model-http-run' };
    await assert.rejects(call({ ...directInput, modelId: modelA.id, modelRevision: modelA.revision }), { name: 'ZodError' });
    const direct = await call(directInput);
    assert.ok('task' in direct && direct.task);
    assert.equal(direct.created, true);
    const firstTask = direct.task as Task;
    const firstJob = await internalModelJob(pool, firstTask.id);
    assert.ok(firstJob);
    assert.deepEqual({ modelId: firstJob.payload.modelId, modelRevision: firstJob.payload.modelRevision },
      { modelId: modelA.id, modelRevision: modelA.revision });
    assert.doesNotMatch(JSON.stringify(firstTask), new RegExp(modelA.id + '|' + modelB.id));
    assert.equal(await taskCount(pool, owner, directInput.idempotencyKey), 1);

    const selectedB = await update({ enabled: true, expectedRevision: 1, model: { id: modelB.id, revision: modelB.revision } });
    assert.deepEqual(selectedB.externalModel.model, { id: modelB.id, revision: modelB.revision });
    assert.equal(selectedB.externalModel.revision, 2);
    const validationsBeforeReplay = validations.length;
    const replay = await call(directInput);
    assert.ok('task' in replay && replay.task);
    assert.equal(replay.created, false);
    assert.equal(replay.task.id, firstTask.id);
    assert.equal(validations.length, validationsBeforeReplay);
    assert.equal((await internalModelJob(pool, firstTask.id))?.id, firstJob.id);
    assert.deepEqual((await internalModelJob(pool, firstTask.id))?.payload, firstJob.payload);
    assert.equal(await taskCount(pool, owner, directInput.idempotencyKey), 1);

    const session = await connectMcp(repo, owner, delegatedModel);
    let mcpTask: Task;
    try {
      const { tools } = await session.client.listTools();
      const agentTool = tools.find(tool => tool.name === 'agent_run');
      assert.ok(agentTool);
      const schema = agentTool.inputSchema as { properties?: Record<string, unknown> };
      assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), ['goal', 'idempotencyKey', 'title']);

      const mcpInput = { title: 'MCP command run', goal: '只登记另一个本地委托任务。', idempotencyKey: 'freeze-model-mcp-run' };
      const mcpResult = await session.client.callTool({ name: 'agent_run', arguments: mcpInput });
      assert.equal(mcpResult.isError, false);
      const mcpReceipt = mcpResult.structuredContent as { task?: Task; created?: boolean };
      assert.ok(mcpReceipt.task);
      assert.equal(mcpReceipt.created, true);
      mcpTask = mcpReceipt.task;
      const mcpJob = await internalModelJob(pool, mcpTask.id);
      assert.ok(mcpJob);
      assert.deepEqual({ modelId: mcpJob.payload.modelId, modelRevision: mcpJob.payload.modelRevision },
        { modelId: modelB.id, modelRevision: modelB.revision });
      assert.doesNotMatch(JSON.stringify(mcpReceipt), new RegExp(modelA.id + '|' + modelB.id));

      const rejectedModelOverride = await session.client.callTool({ name: 'agent_run', arguments: {
        title: 'Caller model override', goal: '拒绝客户端选择模型。', idempotencyKey: 'caller-model-override',
        model: { id: modelA.id, revision: modelA.revision },
      } });
      assert.equal(rejectedModelOverride.isError, true);
      assert.equal((rejectedModelOverride.structuredContent as { code?: string }).code, 'invalid_args');
      assert.equal(await taskCount(pool, owner, 'caller-model-override'), 0);
    } finally { await session.close(); }

    const genericCatalog = catalog(true, true, true);
    assert.deepEqual(genericCatalog.productModel, { enabled: true, available: true, command: 'agent.run' });
    assert.doesNotMatch(JSON.stringify(genericCatalog), new RegExp(modelA.id + '|' + modelB.id + '|modelRevision'));

    const staleModel = await models.patch(admin, modelB.id, modelB.revision, { name: 'Changed after selection' });
    assert.equal(staleModel.revision, modelB.revision + 1);
    const staleInput = { title: 'Stale selected model', goal: '不能静默回退到部署默认模型。', idempotencyKey: 'stale-bound-model' };
    await assert.rejects(call(staleInput), { code: 'model_unavailable', status: 503 });
    assert.equal(await taskCount(pool, owner, staleInput.idempotencyKey), 0);

    const currentSettings = await externalSettings.get(orgId);
    assert.equal(currentSettings.revision, 2);
    await assert.rejects(update({ enabled: true, expectedRevision: currentSettings.revision,
      model: { id: randomUUID(), revision: 1 } }), { code: 'model_connection_not_found' });
    assert.deepEqual(await externalSettings.get(orgId), currentSettings);

    const cleared = await update({ enabled: true, expectedRevision: currentSettings.revision, model: null });
    assert.equal(cleared.externalModel.model, undefined);
    assert.equal(cleared.externalModel.revision, 3);
    const fallbackInput = { title: 'Deployment fallback', goal: '无工作区模型时使用部署默认模型。', idempotencyKey: 'default-model-fallback' };
    const fallback = await call(fallbackInput);
    assert.ok('task' in fallback && fallback.task);
    const fallbackJob = await internalModelJob(pool, fallback.task.id);
    assert.ok(fallbackJob);
    assert.equal('modelId' in fallbackJob.payload, false);
    assert.equal('modelRevision' in fallbackJob.payload, false);

    await assert.rejects(dispatch(repo, owner, 'agent.run', {
      title: 'Missing default model', goal: '未配置默认模型时拒绝创建。', idempotencyKey: 'missing-default-model',
    }, { browserConfigured: true, delegatedModel: { defaultEnabled: false, modelConfigured: false, validateModel }, timeoutMs: 0 }),
    { code: 'model_unavailable', status: 503 });
    assert.equal(await taskCount(pool, owner, 'missing-default-model'), 0);
    assert.ok(validations.some(entry => entry.id === modelA.id && entry.revision === modelA.revision && entry.transactionBound));
    assert.ok(validations.some(entry => entry.id === modelB.id && entry.revision === modelB.revision && entry.transactionBound));
    assert.ok(validations.every(entry => entry.orgId === orgId));
  });
