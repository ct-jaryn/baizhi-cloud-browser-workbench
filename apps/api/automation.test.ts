import assert from 'node:assert/strict';
import test from 'node:test';
import type { Principal, Task } from '../../packages/contracts/index.ts';
import type { Schedule, ScheduleRun } from '../../packages/domain/automation/index.ts';
import { automationRoutes } from './automation.ts';
import { dispatch, taskInput } from './external.ts';

const admin: Principal = { orgId: 'fixture-org', actorId: 'fixture-admin', role: 'admin' };
const external: Principal = { ...admin, actorId: 'fixture-agent', role: 'external' };
const scheduleId = 'efc0eb82-035f-455f-9679-c18c008dd4b4';
const model = { id: '7bbac809-cc36-4b96-b328-4f94eda77ed0', revision: 3 };
const url = new URL('http://localhost/api/automation/schedules');
const updateUrl = new URL(url.pathname + '/' + scheduleId, url);
const base = {
  title: '定期检查', goal: '读取页面', timezone: 'Asia/Shanghai',
  cadence: { kind: 'interval', minutes: 60 },
} as const;
const receipt: Schedule = {
  ...base, id: scheduleId, enabled: true, revision: 7,
  createdAt: '2026-11-18T01:00:00.000Z', updatedAt: '2026-11-18T02:00:00.000Z',
};

type Store = Parameters<typeof automationRoutes>[0];
const stub = (methods: Partial<Store>) => methods as Store;

test('plans carry selected models, an inherited variant and an explicit default variant to the store', async () => {
  const variants = [
    { title: '继承计划', goal: '读取同一站点' },
    { title: '自动识别和部署模型', goal: '读取其他站点', taskModeId: null, model: null },
    { title: '单独配置', goal: '读取目标页面', taskModeId: 'csdn', model: { ...model, revision: 4 } },
  ];
  const store = stub({
    async create(principal, input, requestId) {
      assert.equal(principal, admin);
      assert.equal(requestId, 'original-schedule-request');
      assert.deepEqual(input, { ...base, taskModeId: 'toutiao', model, variants, rotation: 'ordered' });
      return receipt;
    },
  });
  const result = await automationRoutes(store, admin, 'POST', url, async () => ({
    ...base, taskModeId: ' toutiao ', model, variants, rotation: 'ordered', requestId: 'original-schedule-request',
  }));
  assert.deepEqual(result, { status: 201, data: { schedule: receipt } });
});

test('edits distinguish omitted bindings from explicit null and restrict access to administrators', async () => {
  const updates: unknown[] = [];
  const store = stub({
    async update(principal, id, input, revision) {
      assert.equal(principal, admin);
      assert.equal(id, scheduleId);
      assert.equal(revision, 7);
      updates.push(input);
      return receipt;
    },
  });
  for (const binding of [{}, { taskModeId: null, model: null }]) {
    const result = await automationRoutes(store, admin, 'PATCH', updateUrl, async () => ({ ...base, ...binding, expectedRevision: 7 }));
    assert.equal(result?.status, 200);
  }
  assert.deepEqual(updates, [base, { ...base, taskModeId: null, model: null }]);
  await assert.rejects(automationRoutes(store, external, 'PATCH', updateUrl, async () => assert.fail('unauthorized request body read')),
    { code: 'permission_denied' });
});

test('malformed model references and task mode IDs are rejected before plan mutations', async () => {
  const store = stub({});
  const invalid = [
    { model: { id: model.id, revision: 0 } },
    { model: { id: model.id, revision: 2 ** 31 } },
    { model: { id: 'bad-id', revision: 1 } },
    { model: { ...model, apiKey: 'fixture-only-value' } },
    { taskModeId: ' ' },
    { variants: [{ title: '正常方案', goal: '读取页面' }, { title: '无效方案', goal: '读取页面', model: { id: model.id } }] },
  ];
  for (const binding of invalid) {
    await assert.rejects(automationRoutes(store, admin, 'POST', url, async () => ({ ...base, ...binding })), { name: 'ZodError' });
  }
});

test('manual runs pass their confirmed plan revision and accept earlier clients', async () => {
  const revisions: Array<number | undefined> = [];
  const run: ScheduleRun = { id: scheduleId, scheduleId, trigger: 'manual', status: 'queued', scheduledAt: receipt.createdAt,
    createdAt: receipt.createdAt, updatedAt: receipt.updatedAt };
  const route = new URL(updateUrl.pathname + '/run', updateUrl);
  const store = stub({
    async runNow(principal, id, requestId, expectedRevision) {
      assert.equal(principal, admin);
      assert.equal(id, scheduleId);
      assert.equal(requestId, 'confirmed-schedule-run');
      revisions.push(expectedRevision);
      return run;
    },
  });
  const body = { requestId: 'confirmed-schedule-run' };
  for (const input of [{ ...body, expectedRevision: 7 }, body]) {
    assert.deepEqual(await automationRoutes(store, admin, 'POST', route, async () => input), { status: 202, data: { run } });
  }
  await assert.rejects(automationRoutes(store, admin, 'POST', route, async () => ({ ...body, expectedRevision: 0 })), { name: 'ZodError' });
  assert.deepEqual(revisions, [7, undefined]);
});

test('the schedule route accepts an explicit loop budget only with checkpoints and supports clearing it', async () => {
  const body = { ...base, taskModeId: 'douyin', loopTokenBudget: 15_000 };
  const store = stub({
    async create(_principal, input) {
      assert.deepEqual(input, body);
      return { ...receipt, ...body };
    },
    async update(_principal, _id, input) {
      assert.equal(input.loopTokenBudget, null);
      return receipt;
    },
  });
  await assert.rejects(automationRoutes(store, admin, 'POST', url, async () => body), { code: 'schedule_loop_checkpoint_required' });
  const options = { checkpointConfigured: true };
  assert.equal((await automationRoutes(store, admin, 'POST', url, async () => body, options))?.status, 201);
  assert.equal((await automationRoutes(store, admin, 'PATCH', updateUrl, async () => ({ ...body, loopTokenBudget: null })))?.status, 200);
  for (const loopTokenBudget of [9999, 10_000.1, 1_000_000_001, '15000']) {
    await assert.rejects(automationRoutes(store, admin, 'POST', url, async () => ({ ...body, loopTokenBudget }), options), { name: 'ZodError' });
  }
  const normal = { title: '单次运行', goal: '读取一个页面', mode: 'agent' as const, idempotencyKey: 'fixture-one-off' };
  assert.deepEqual(taskInput.parse({ ...normal, loopTokenBudget: 15_000, scheduleLoop: { tokenBudget: 15_000 } }), normal);
});

test('external task begin ignores named modes and selected model references', async () => {
  const task: Task = { id: scheduleId, title: '外部目标', goal: '外部目标', status: 'queued', mode: 'external',
    createdAt: receipt.createdAt, updatedAt: receipt.updatedAt };
  const repo = {
    async createTask(principal, input) {
      assert.equal(principal, external);
      assert.deepEqual(input, { title: task.title, goal: task.goal, mode: 'external', idempotencyKey: 'external-original-request' });
      return { task, created: true };
    },
    async getExternalTask(principal, taskId) {
      assert.equal(principal, external);
      assert.equal(taskId, task.id);
      return task;
    },
  } satisfies Pick<Parameters<typeof dispatch>[0], 'createTask' | 'getExternalTask'>;
  const result = await dispatch(repo as Parameters<typeof dispatch>[0], external, 'external.task.begin', {
    title: task.title, idempotencyKey: 'external-original-request', taskModeId: 'csdn', modelId: model.id, modelRevision: model.revision,
  }, { browserConfigured: false });
  assert.deepEqual(result, { ok: true, event: 'external.task', task, created: true });
});
