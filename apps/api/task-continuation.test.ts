import assert from 'node:assert/strict';
import test from 'node:test';
import type { Principal, Task } from '../../packages/contracts/index.ts';
import type { Repository } from '../../packages/storage/index.ts';
import type { TaskExecutionStore } from '../../packages/domain/task-execution/index.ts';
import { taskContinuationRoute } from './task-continuation.ts';

const admin: Principal = { orgId: 'continuation-fixture', actorId: 'fixture-admin', role: 'admin' };
const external: Principal = { ...admin, actorId: 'fixture-external', role: 'external' };
const sourceId = 'c69c7f27-1930-4f5f-bd0a-0e4936b22647';
const child: Task = { id: 'a1d43dcb-36b9-4dd6-879a-880ee42defd3', title: '检查目标', goal: '继续并核对状态',
  mode: 'agent', status: 'queued', continuationOf: sourceId, createdAt: '2026-11-18T01:00:00.000Z',
  updatedAt: '2026-11-18T01:00:00.000Z' };
const request = (overrides: Partial<Parameters<typeof taskContinuationRoute>[0]> = {}) =>
  taskContinuationRoute({
    method: 'POST', principal: admin, taskId: sourceId, body: async () => ({ goal: '继续并核对状态', idempotencyKey: 'continuation-request-01' }),
    executions: { async assertContinuationAvailable(actor: Principal, id: string) {
      assert.equal(actor, admin);
      assert.equal(id, sourceId);
    } } as unknown as TaskExecutionStore,
    repo: { async createContinuationTask(actor: Principal, id: string, input: { goal: string; idempotencyKey: string }) {
      assert.equal(actor, admin);
      assert.equal(id, sourceId);
      assert.deepEqual(input, { goal: '继续并核对状态', idempotencyKey: 'continuation-request-01' });
      return { task: child, created: true };
    } } as unknown as Repository,
    ...overrides,
  });

test('continuation requires an administrator and configured checkpoint storage before reading the request', async () => {
  await assert.rejects(request({ principal: external, body: async () => assert.fail('body must not be read') }), { code: 'permission_denied' });
  await assert.rejects(request({ executions: undefined, body: async () => assert.fail('body must not be read') }),
    { code: 'task_continuation_unavailable' });
});

test('continuation validates the request and returns created or idempotent replay status', async () => {
  assert.deepEqual(await request(), { status: 201, data: { task: child, created: true } });
  const replay = await request({
    repo: { async createContinuationTask() { return { task: child, created: false }; } } as unknown as Repository,
  });
  assert.deepEqual(replay, { status: 200, data: { task: child, created: false } });
  for (const body of [
    { goal: '', idempotencyKey: 'continuation-request-01' },
    { goal: '继续', idempotencyKey: 'internal:continuation-request' },
    { goal: '继续', idempotencyKey: 'continuation-request-01', continuationOf: sourceId },
  ]) {
    await assert.rejects(request({ body: async () => body }), { name: 'ZodError' });
  }
});
