import assert from 'node:assert/strict';
import test from 'node:test';
import { CapyBrowser } from './capybrowser.ts';
import { createHumanControl } from './human-control.ts';

const id = 'sess_original';
const time = '2026-11-17T12:00:00.000+08:00';
const entry = '2026-11-17T12:10:00.000+08:00';
const work = '2026-11-17T12:30:00.000+08:00';
const deadline = '2026-11-17T12:45:00.000+08:00';
const base = '/openapi/v1/browser/sessions/sess_original';
const link = 'https://capybrowser.app.baizhi.cloud/human/fixture#opaque-capability';
const idle = { session_id: id, status: 'ready', control_state: 'agent', human_action_status: 'none',
  expires_at: deadline, human_action: null };
const waiting = { ...idle, control_state: 'human_action_pending', human_action_status: 'waiting', human_action: { expires_at: entry, url: null } };
const active = { ...idle, control_state: 'human', human_action_status: 'in_progress', human_action: { expires_at: work, url: null } };
const issued = { session_id: id, control_state: 'human_action_pending', human_action: { expires_at: entry, url: link } };
const ended = { session_id: id, control_state: 'agent' };
const cancelled = { ...idle, human_action_status: 'cancelled' };
const revoked = { ...idle, human_action_status: 'revoked' };

function fixture(observations: readonly unknown[], replies: readonly unknown[] = []) {
  const reads = observations.slice(), writes = replies.slice();
  const calls: { method: string; path: string; body?: string }[] = [];
  const provider = new CapyBrowser({ apiKey: 'isolated_fixture_key', fetchImpl: async (request, init) => {
    const method = init?.method ?? 'GET', path = new URL(String(request)).pathname;
    calls.push({ method, path, body: typeof init?.body === 'string' ? init.body : undefined });
    const result = (method === 'GET' ? reads : writes).shift();
    if (result instanceof Response) return result;
    if (result instanceof Error) throw result;
    assert.notEqual(result, undefined);
    return Response.json({ code: 'ok', data: result });
  } });
  return { handoff: createHumanControl(provider, { clock: () => Date.parse(time) }), calls };
}

test('human status and viewer observations are independent and expose no provider capability', async () => {
  const picture = { scope: 'session_latest_picture_connection', state: 'connecting', channel: 'handoff',
    observed_at: time, connected_at: time, last_displayed_at: time, displayed_at: null, viewer_secret: link };
  const old = { ...idle, control_state: undefined, human_action_status: undefined };
  const { handoff } = fixture([{ ...waiting, cdp_url: link, human_action: { ...waiting.human_action, url: link }, viewer_observation: picture },
    active, { ...idle, human_action_status: 'completed' }, old]);
  const view = await handoff.read(id);
  assert.equal(view.status, 'waiting');
  assert.equal(view.expiryKind, 'enter_before');
  assert.equal(view.expiresAt, Date.parse(entry));
  assert.equal(view.viewer?.state, 'connecting');
  assert.equal(view.viewer?.lastDisplayedAt, Date.parse(time));
  assert.equal(view.viewer?.displayedAt, null);
  assert.equal(JSON.stringify(view).includes('opaque-capability'), false);
  const inProgress = await handoff.read(id);
  assert.equal(inProgress.status, 'in_progress');
  assert.equal(inProgress.expiryKind, 'operation_deadline');
  assert.equal(inProgress.expiresAt, Date.parse(work));
  assert.equal((await handoff.read(id)).status, 'completed');
  const unknown = await handoff.read(id);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.controlState, 'unknown');
  assert.equal(unknown.expiresAt, null);
  assert.equal(unknown.viewer, undefined);
});

test('cancellation and revocation require an exact same-session readback after the mutation acknowledgement', async () => {
  const { handoff, calls } = fixture([idle, waiting, waiting, cancelled, active, revoked], [issued, issued, ended, ended]);
  const wait = { sessionId: id, expectedStatus: 'waiting' as const, expectedExpiresAt: Date.parse(entry) };
  assert.deepEqual(await handoff.begin({ sessionId: id, expectedStatus: 'none' }),
    { sessionId: id, status: 'waiting', controlState: 'human_action_pending', expiresAt: Date.parse(entry), url: link });
  assert.equal((await handoff.reissue(wait)).url, link);
  assert.deepEqual(await handoff.cancel(wait), { sessionId: id, status: 'cancelled', controlState: 'agent' });
  assert.deepEqual(await handoff.revoke({ sessionId: id, expectedStatus: 'in_progress', userRequested: true }),
    { sessionId: id, status: 'revoked', controlState: 'agent' });
  assert.deepEqual(calls.map(call => [call.method, call.path]), [
    ['GET', base], ['POST', base + '/handoff'], ['GET', base], ['POST', base + '/handoff/reissue'],
    ['GET', base], ['DELETE', base + '/handoff'], ['GET', base],
    ['GET', base], ['POST', base + '/handoff/revoke'], ['GET', base],
  ]);
  assert.equal(calls.find(call => call.path.endsWith('/handoff/revoke'))?.body, '{"user_requested":true}');
});

test('mutation acknowledgement is not proof when the terminal state conflicts, is unknown, or the session is no longer live', async t => {
  const cases = [
    ['ordinary return cannot prove revoke', 'revoke', { ...idle, human_action_status: 'completed' }],
    ['an active wait cannot prove cancellation', 'cancel', waiting],
    ['an active operation cannot prove revocation', 'revoke', active],
    ['unknown state cannot prove cancellation', 'cancel', { ...idle, human_action_status: undefined }],
    ['a different session cannot prove cancellation', 'cancel', { ...cancelled, session_id: 'sess_other' }],
    ['a stopped session cannot prove revocation', 'revoke', { ...revoked, status: 'released' }],
    ['an expired session cannot prove cancellation', 'cancel', { ...cancelled, expires_at: time }],
  ] as const;

  for (const [name, action, readback] of cases) await t.test(name, async () => {
    const initial = action === 'cancel' ? waiting : active;
    const { handoff, calls } = fixture([initial, readback], [ended]);
    const mutation = action === 'cancel'
      ? handoff.cancel({ sessionId: id, expectedStatus: 'waiting', expectedExpiresAt: Date.parse(entry) })
      : handoff.revoke({ sessionId: id, expectedStatus: 'in_progress', expectedExpiresAt: Date.parse(work), userRequested: true });
    await assert.rejects(mutation, (error: Error & { code: string; uncertain: boolean }) => {
      assert.equal(error.code, 'cloud_browser_invalid_response');
      assert.equal(error.uncertain, true);
      return true;
    });
    assert.deepEqual(calls.map(call => [call.method, call.path]), action === 'cancel' ? [
      ['GET', base], ['DELETE', base + '/handoff'], ['GET', base],
    ] : [
      ['GET', base], ['POST', base + '/handoff/revoke'], ['GET', base],
    ]);
  });
});

test('a lost terminal-state readback remains uncertain and never repeats the mutation', async () => {
  for (const action of ['cancel', 'revoke'] as const) {
    const initial = action === 'cancel' ? waiting : active;
    const { handoff, calls } = fixture([initial, new Error('fixture lost terminal GET')], [ended]);
    const mutation = action === 'cancel'
      ? handoff.cancel({ sessionId: id, expectedStatus: 'waiting', expectedExpiresAt: Date.parse(entry) })
      : handoff.revoke({ sessionId: id, expectedStatus: 'in_progress', expectedExpiresAt: Date.parse(work), userRequested: true });
    await assert.rejects(mutation, (error: Error & { code: string; uncertain: boolean }) => {
      assert.equal(error.code, 'cloud_browser_provider_unreachable');
      assert.equal(error.uncertain, true);
      return true;
    });
    assert.deepEqual(calls.map(call => [call.method, call.path]), action === 'cancel' ? [
      ['GET', base], ['DELETE', base + '/handoff'], ['GET', base],
    ] : [
      ['GET', base], ['POST', base + '/handoff/revoke'], ['GET', base],
    ]);
  }
});

test('session, state, explicit consent and known deadline are checked before any mutation', async () => {
  const { handoff, calls } = fixture([
    { ...idle, session_id: 'sess_wrong' }, active, waiting, { ...idle, expires_at: time },
    { ...waiting, human_action: { expires_at: 'not-a-time', url: link } }, { ...idle, control_state: 'human' },
  ]);
  await assert.rejects(handoff.begin({ sessionId: id, expectedStatus: 'none' }), { code: 'cloud_browser_invalid_response', uncertain: false });
  await assert.rejects(handoff.reissue({ sessionId: id, expectedStatus: 'waiting' }), { code: 'handoff_state_changed' });
  await assert.rejects(handoff.cancel({ sessionId: id, expectedStatus: 'waiting', expectedExpiresAt: Date.parse(work) }), { code: 'handoff_state_changed' });
  await assert.rejects(handoff.begin({ sessionId: id, expectedStatus: 'none' }), { code: 'session_not_ready' });
  await assert.rejects(handoff.cancel({ sessionId: id, expectedStatus: 'waiting' }), { code: 'handoff_state_changed' });
  await assert.rejects(handoff.begin({ sessionId: id, expectedStatus: 'none' }), { code: 'handoff_state_changed' });
  await assert.rejects(handoff.revoke({ sessionId: id, expectedStatus: 'in_progress', userRequested: false as true }), { code: 'invalid_args' });
  await assert.rejects(handoff.read(id, AbortSignal.abort(new Error(link))), { code: 'cancelled' });
  assert.deepEqual(calls.map(call => call.method), Array(6).fill('GET'));
});

test('untrusted issue links and malformed or lost acknowledgements never leak or trigger a retry', async () => {
  const badLinks = [
    'https://capybrowser.app.baizhi.cloud.evil.example/opaque-capability',
    'https://other.baizhi.cloud/opaque-capability',
    'https://opaque-capability@capybrowser.app.baizhi.cloud/somewhere',
    'https://capybrowser.app.baizhi.cloud:444/opaque-capability',
    'http://capybrowser.app.baizhi.cloud/opaque-capability',
    'https://capybrowser.app.baizhi.cloud/\\opaque-capability',
    'https://capybrowser.app.baizhi.cloud/opaque-capability\n',
  ];
  const replies = [
    ...badLinks.map(url => ({ ...issued, human_action: { expires_at: entry, url } })),
    { ...issued, session_id: 'sess_different' },
    { ...issued, human_action: { expires_at: time, url: link } },
    new Error(link),
    Response.json({ code: 'handoff_state_changed', message: link }, { status: 409 }),
  ];
  const { handoff, calls } = fixture(Array(replies.length).fill(idle), replies);
  for (let i = 0; i < replies.length; i++) {
    await assert.rejects(handoff.begin({ sessionId: id, expectedStatus: 'none' }), (error: Error & { code: string; uncertain: boolean }) => {
      assert.equal(error.message.includes('opaque-capability'), false);
      assert.equal(error.code, i === replies.length - 1 ? 'handoff_state_changed' :
        i === replies.length - 2 ? 'cloud_browser_provider_unreachable' : 'cloud_browser_invalid_response');
      assert.equal(error.uncertain, i !== replies.length - 1);
      return true;
    });
  }
  assert.equal(calls.length, replies.length * 2);
});
