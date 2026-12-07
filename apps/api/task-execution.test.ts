import assert from 'node:assert/strict';
import test from 'node:test';
import { CapyBrowser } from '../../packages/browser/capybrowser.ts';
import type { ExecutionControl, Principal } from '../../packages/contracts/index.ts';
import { requestTaskControl } from './task-execution.ts';

const principal: Principal = { orgId: 'fixture', actorId: 'operator', role: 'admin' };
const taskId = '46aab99d-108f-44a0-a26c-346a286594ee';
const sessionId = 'session-fixture-original';
const request = { requestId: 'fixture-resume', expectedRevision: 4 };

test('resume confirms the original session deadline before accepting a new request and replays an accepted receipt', async () => {
  let reads = 0, resumes = 0;
  let deadline: string | undefined;
  let execution: ExecutionControl = { phase: 'paused', revision: 4, updatedAt: new Date().toISOString() };
  const provider = new CapyBrowser({ apiKey: 'local-fixture-only', fetchImpl: async (input, init) => {
    reads++;
    assert.equal(init?.method, 'GET');
    assert.equal(new URL(String(input)).pathname, '/openapi/v1/browser/sessions/' + sessionId);
    return Response.json({ code: 'ok', data: { session_id: sessionId, status: 'ready', expires_at: deadline,
      control_state: 'agent', human_action_status: 'revoked' } });
  } });
  const resume = () => requestTaskControl({
    action: 'resume', principal, taskId, provider, body: async () => request,
    executions: {
      async get() { return execution; },
      async requestPause() { assert.fail('expected resume'); },
      async requestResume(actor, original, input) {
        assert.deepEqual(actor, principal);
        assert.equal(original, taskId);
        assert.deepEqual(input, request);
        const replayed = resumes++ > 0;
        execution = { ...execution, phase: 'resuming', revision: 5 };
        return { execution, replayed };
      },
    },
    repo: {
      async getBrowser(original) {
        assert.equal(original, taskId);
        return { taskId, sessionId, status: 'ready', createKey: 'original-key', maxSeconds: 120,
          createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
      },
    },
  });
  await assert.rejects(resume(), { code: 'cloud_browser_not_ready', status: 409 });
  deadline = new Date(Date.now() - 1000).toISOString();
  await assert.rejects(resume(), { code: 'cloud_browser_not_ready', status: 409 });
  assert.equal(resumes, 0);
  deadline = new Date(Date.now() + 60_000).toISOString();
  const accepted = await resume();
  assert.equal(accepted.execution.phase, 'resuming');
  assert.equal(accepted.replayed, false);
  assert.equal(reads, 3);
  deadline = undefined;
  const replay = await resume();
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.execution, accepted.execution);
  assert.equal(reads, 3);
});
