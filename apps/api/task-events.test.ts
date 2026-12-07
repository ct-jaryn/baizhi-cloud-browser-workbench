import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { Principal, Task } from '../../packages/contracts/index.ts';
import { streamTaskEvents } from './task-events.ts';

const admin: Principal = { orgId: 'fixture', actorId: 'admin', role: 'admin' };
const timestamp = '2026-11-18T00:00:00.000Z';
const task: Task = {
  id: 'a9957f97-21ab-408e-8b74-000000000100', mode: 'external', status: 'running',
  title: '事件流夹具', goal: '核对事件流收尾', createdAt: timestamp, updatedAt: timestamp,
};

async function serve(t: TestContext, repo: Parameters<typeof streamTaskEvents>[0]) {
  const disconnected = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<unknown>();
  const server = createServer((_req, res) => {
    res.once('close', () => disconnected.resolve());
    void streamTaskEvents(repo, admin, task.id, '7', res)
      .then(() => finished.resolve(undefined), error => finished.resolve(error));
  });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { disconnected: disconnected.promise, finished: finished.promise, url: `http://127.0.0.1:${address.port}` };
}

test('a disconnect during task authorization does not start the event polling loop', { timeout: 3000 }, async t => {
  const started = Promise.withResolvers<void>();
  const authorized = Promise.withResolvers<Task>();
  let polls = 0;
  const fixture = await serve(t, {
    getTask() { started.resolve(); return authorized.promise; },
    async listEvents() {
      polls++;
      throw new Error('event poll attempted for a disconnected response');
    },
  });
  const controller = new AbortController();
  const response = assert.rejects(fetch(fixture.url, { signal: controller.signal }), { name: 'AbortError' });
  await started.promise;
  controller.abort();
  await Promise.all([response, fixture.disconnected]);
  authorized.resolve(task);
  assert.equal(await fixture.finished, undefined);
  assert.equal(polls, 0);
});

test('an authorized stream emits events after its cursor and stops while waiting for the next poll', { timeout: 3000 }, async t => {
  let polls = 0;
  const fixture = await serve(t, {
    async getTask(principal, taskId) {
      assert.equal(principal, admin);
      assert.equal(taskId, task.id);
      return task;
    },
    async listEvents(principal, taskId, cursor) {
      assert.equal(principal, admin);
      assert.equal(taskId, task.id);
      assert.equal(cursor, '7');
      polls++;
      return [{ id: '8', type: 'task.started', createdAt: timestamp, data: {} }];
    },
  });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(fixture.url, { signal: controller.signal });
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const body = response.body!.getReader();
  let text = '';
  while (!text.includes('"type":"task.started"')) {
    const chunk = await body.read();
    assert.equal(chunk.done, false);
    text += Buffer.from(chunk.value!).toString('utf8');
  }
  assert.match(text, /id: 8\ndata: /);
  controller.abort();
  await fixture.disconnected;
  assert.equal(await fixture.finished, undefined);
  assert.equal(polls, 1);
});
