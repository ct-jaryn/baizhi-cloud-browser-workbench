import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../contracts/index.ts';
import { CapyBrowserError } from './capybrowser.ts';
import { controlCredentialBinding, createControlGrantConnector } from './control-grants.ts';
import type { ControlGrantReceipt, ControlGrantScope, ControlGrantStore } from './control-grants.ts';

const wall = Date.parse('2026-11-17T03:00:00Z');
const sessionDeadline = wall + 120_000;
const scope: ControlGrantScope = { taskId: 'fixture-task', sessionId: 'fixture_session', workerId: 'worker-first', fence: 1 };
const secret = 'fixture-control-capability';
const binding = controlCredentialBinding('fixture-api-key');
const closeable = () => ({ async close() {}, closed: false });
const grantId = (number: number) => `cgr_${number.toString(16).padStart(32, '0')}`;
const iso = (time: number) => new Date(time).toISOString();
type Phase = 'awaiting_first_connection' | 'claimed' | 'expired';

function fixture() {
  let receipt: ControlGrantReceipt | null = null;
  let liveFence = scope.fence;
  let sequence = 0;
  let run: Record<string, unknown> = { session_id: scope.sessionId, status: 'ready', expires_at: iso(sessionDeadline),
    control_state: 'agent', human_action_status: 'none' };
  let grant: { id: string; phase: Phase; connect_before: string } | undefined;
  const events: string[] = [], receipts: ControlGrantReceipt[] = [];
  const store: ControlGrantStore = {
    async read(candidate) {
      assert.equal(candidate.taskId, scope.taskId);
      assert.equal(candidate.sessionId, scope.sessionId);
      return receipt ? structuredClone(receipt) : null;
    },
    async compareAndSet(candidate, expected, value) {
      if (candidate.fence !== liveFence || expected !== (receipt?.revision ?? null)) return false;
      assert.equal(value.revision, (expected ?? 0) + 1);
      assert.equal(value.sessionId, scope.sessionId);
      assert.doesNotMatch(JSON.stringify(value), /wss:|fixture-control-capability|fixture-api-key/u);
      receipt = structuredClone(value);
      receipts.push(receipt);
      return true;
    },
  };
  const makeGrant = (recover: boolean) => {
    const current = ++sequence;
    const expiresAt = wall + 60_000 + current * 100;
    grant = { id: grantId(current), phase: 'awaiting_first_connection', connect_before: iso(expiresAt) };
    return { cdpUrl: `wss://capybrowser.app.baizhi.cloud/cdp?ticket=${secret}-${current}`, expiresAt,
      ...(recover ? { grantId: grant.id } : {}) };
  };
  const provider = {
    async getRunDetails(id: string) {
      assert.equal(id, scope.sessionId);
      events.push('get');
      return { ...run, ...(grant ? { control_grant: { ...grant } } : {}) };
    },
    async getControl(id: string) {
      assert.equal(id, scope.sessionId);
      assert.equal(receipt?.state, 'issuing');
      events.push('issue');
      return makeGrant(false);
    },
    async recoverControl(id: string, expected: string) {
      assert.equal(id, scope.sessionId);
      assert.equal(receipt?.state, 'recovering');
      assert.equal(receipt?.priorGrantId, expected);
      assert.equal(grant?.id, expected);
      assert.equal(grant?.phase, 'awaiting_first_connection');
      events.push(`recover:${expected}`);
      return makeGrant(true);
    },
  };
  const broker = (credentialBinding = binding, clock = () => wall) => createControlGrantConnector(provider, { store, credentialBinding, clock });
  const claim = () => { if (grant) grant.phase = 'claimed'; };
  const open = async (address: string) => {
    assert.match(address, /fixture-control-capability/);
    assert.equal(receipt?.state, 'connecting');
    events.push('open');
    claim();
    return closeable();
  };
  return { provider, broker, open, store, events, receipts, claim, receipt: () => receipt,
    patchRun: (value: Record<string, unknown>) => { run = { ...run, ...value }; },
    externalGrant: (phase: Phase) => { makeGrant(false); if (grant) grant.phase = phase; },
    nextFence: () => ({ ...scope, fence: ++liveFence, workerId: 'worker-new' }),
  };
}

test('initial issue observes the current grant ID and only an owned acknowledged grant can be reissued on reconnect', async () => {
  const item = fixture();
  await item.broker().connect(scope, item.open);
  assert.equal(item.receipt()?.state, 'connected');
  assert.equal(item.receipt()?.grantId, grantId(1));
  assert.deepEqual(item.receipts.map(row => row.state), ['issuing', 'issued', 'connecting', 'connected']);
  const next = item.nextFence();
  await item.broker().connect(next, item.open);
  assert.deepEqual(item.events, ['get','issue','get','open','get','issue','get','open']);
  assert.equal(item.receipt()?.grantId, grantId(2));
});

test('a failed handshake can replace only the observed still-unused ticket, without retrying the original URL', async () => {
  const item = fixture();
  const addresses: string[] = [];
  await item.broker().connect(scope, async address => {
    addresses.push(address);
    if (addresses.length === 1) throw new Error(address);
    return item.open(address);
  });
  assert.equal(addresses.length, 2);
  assert.notEqual(addresses[0], addresses[1]);
  assert.deepEqual(item.events.filter(event => event.startsWith('recover')), [`recover:${grantId(1)}`]);
  assert.equal(item.receipt()?.grantId, grantId(2));
  assert.equal(item.receipt()?.recoveries, 1);
});

test('a claimed failed handshake stays unconfirmed, and an unrelated claimed ticket is never replaced', async () => {
  const item = fixture();
  await assert.rejects(item.broker().connect(scope, async address => {
    item.claim();
    throw new Error(address);
  }), error => {
    assert.match(JSON.stringify(error), /control_connection_unconfirmed/);
    assert.doesNotMatch(String(error), /wss|fixture-control-capability/);
    return true;
  });
  await assert.rejects(item.broker().connect(item.nextFence(), item.open), { code: 'control_connection_unconfirmed', disposition: 'uncertain' });
  assert.equal(item.events.filter(event => event === 'issue').length, 1);
  assert.equal(item.events.some(event => event.startsWith('recover')), false);
  const unrelated = fixture();
  unrelated.externalGrant('claimed');
  await assert.rejects(unrelated.broker().connect(scope, unrelated.open), { code: 'control_connection_unconfirmed' });
  assert.deepEqual(unrelated.events, ['get']);
});

test('lost issue receipt can be reconciled only with the original configured credential and a fresh fence', async () => {
  const item = fixture();
  const issue = item.provider.getControl;
  item.provider.getControl = async id => {
    const result = await issue(id);
    throw new Error(result.cdpUrl);
  };
  await assert.rejects(item.broker().connect(scope, item.open), { code: 'control_request_unconfirmed', disposition: 'uncertain' });
  assert.equal(item.receipt()?.state, 'issuing');
  const next = item.nextFence();
  await assert.rejects(item.broker(controlCredentialBinding('rotated-key')).connect(next, item.open),
    { code: 'control_recovery_forbidden', disposition: 'blocked' });
  await assert.rejects(item.broker().connect(scope, item.open), { code: 'lease_lost' });
  await item.broker().connect(next, item.open);
  assert.deepEqual(item.events.filter(event => event.startsWith('recover')), [`recover:${grantId(1)}`]);
});

test('an unacknowledged recovery is never blindly repeated against its old grant ID', async () => {
  const item = fixture();
  const recover = item.provider.recoverControl;
  item.provider.recoverControl = async (id, expected) => {
    if (expected === grantId(1)) {
      const result = await recover(id, expected);
      throw new Error(result.cdpUrl);
    }
    return recover(id, expected);
  };
  await assert.rejects(item.broker().connect(scope, async () => { throw new Error('connect timeout'); }), { code: 'control_request_unconfirmed' });
  assert.equal(item.receipt()?.state, 'recovering');
  assert.equal(item.receipt()?.priorGrantId, grantId(1));
  await item.broker().connect(item.nextFence(), item.open);
  assert.deepEqual(item.events.filter(event => event.startsWith('recover')), [`recover:${grantId(1)}`, `recover:${grantId(2)}`]);
});

test('a still-current expected grant after a lost recovery waits for a new observation', async () => {
  const item = fixture();
  let recoverRequests = 0;
  item.provider.recoverControl = async () => {
    recoverRequests++;
    throw new CapyBrowserError('control_busy', secret, { uncertain: true });
  };
  await assert.rejects(item.broker().connect(scope, async () => { throw new Error('connect timeout'); }), { code: 'control_request_unconfirmed' });
  assert.equal(item.receipt()?.state, 'recovering');
  await assert.rejects(item.broker().connect(item.nextFence(), item.open), { code: 'control_busy', disposition: 'retry' });
  assert.equal(recoverRequests, 1);
});

test('human control, recovering runtime and a definitive busy issue never start another control mutation', async () => {
  const item = fixture();
  item.patchRun({ control_state: 'human_action_pending', human_action_status: 'waiting' });
  await assert.rejects(item.broker().connect(scope, item.open), { code: 'human_control_active' });
  item.patchRun({ control_state: 'agent', human_action_status: 'completed', runtime_connection: { state: 'recovering', retry_after_seconds: 7 } });
  await assert.rejects(item.broker().connect(scope, item.open), { code: 'session_recovering', retryAfterSeconds: 7 });
  assert.deepEqual(item.events, ['get', 'get']);
  item.patchRun({ runtime_connection: { state: 'connected' } });
  item.provider.getControl = async () => {
    item.externalGrant('awaiting_first_connection');
    throw new CapyBrowserError('control_busy', secret, { retryAfterSeconds: 10 });
  };
  await assert.rejects(item.broker().connect(scope, item.open), { code: 'control_busy', retryAfterSeconds: 10 });
  assert.equal(item.receipt()?.state, 'idle');
  await assert.rejects(item.broker().connect(scope, item.open), { code: 'control_busy' });
  assert.equal(item.events.some(event => event.startsWith('recover')), false);
});

test('a provider expiry or stale fence stops ticket mutations and closes a just-opened stale socket', async () => {
  const item = fixture();
  await assert.rejects(item.broker(binding, () => sessionDeadline).connect(scope, item.open), { code: 'session_not_ready' });
  let closed = false;
  await assert.rejects(item.broker().connect(scope, async () => {
    item.nextFence();
    return { async close() { closed = true; }, closed: false };
  }), { code: 'lease_lost' });
  assert.equal(closed, true);
  assert.equal(item.receipt()?.state, 'connecting');
});

test('an explicitly expired grant is issued normally against the same Session', async () => {
  const item = fixture();
  item.externalGrant('expired');
  await item.broker().connect(scope, item.open);
  assert.deepEqual(item.events, ['get','issue','get','open']);
  assert.equal(item.receipt()?.priorGrantId, grantId(1));
  assert.equal(item.receipt()?.grantId, grantId(2));
});

test('a revoked task cannot convert authorization failure into another control recovery', async () => {
  const item = fixture();
  await assert.rejects(item.broker().connect(scope, async () => {
    throw new AppError('external_access_revoked', '原接入已撤销或过期。', 403);
  }), { code: 'external_access_revoked' });
  assert.deepEqual(item.events, ['get', 'issue', 'get']);
});
