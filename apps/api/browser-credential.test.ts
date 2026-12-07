import assert from 'node:assert/strict';
import test from 'node:test';
import { CapyBrowserError } from '../../packages/browser/index.ts';
import type { BrowserProviderRuntime } from '../../packages/browser/credential-runtime.ts';
import type { BrowserCredentialStore, BrowserCredentialView } from '../../packages/domain/browser-settings/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { accountLabel, browserCredentialRoutes } from './browser-credential.ts';

const admin: Principal = { orgId: 'credential-route', actorId: 'admin', role: 'admin' };
const external: Principal = { ...admin, role: 'external' };

function deps(overrides: { manageable?: boolean; verify?: (key: string) => Promise<string | undefined> } = {}) {
  const state = { view: {
    configured: false, revision: 0, environmentConfigured: false, manageable: overrides.manageable ?? true,
  } as BrowserCredentialView };
  const calls: string[] = [];
  const store = {
    async view() { return state.view; },
    async save(_principal: Principal, key: string, verify: (key: string) => Promise<string | undefined>) {
      calls.push('save:' + key);
      if (!state.view.manageable) throw Object.assign(new Error('unmanageable'), { code: 'browser_credential_unmanageable' });
      const account = await (overrides.verify ?? (async () => '账号'))(key);
      state.view = { configured: true, source: 'database', revision: state.view.revision + 1,
        ...(account ? { account } : {}), verifiedAt: new Date().toISOString(),
        environmentConfigured: state.view.environmentConfigured, manageable: true };
      return state.view;
    },
    async clear() {
      calls.push('clear');
      state.view = { configured: state.view.environmentConfigured, revision: 0,
        ...(state.view.environmentConfigured ? { source: 'environment' as const } : {}),
        environmentConfigured: state.view.environmentConfigured, manageable: true };
      return state.view;
    },
  } as unknown as BrowserCredentialStore;
  const runtime = {
    async refresh() { calls.push('refresh'); return undefined; },
  } as unknown as BrowserProviderRuntime;
  return { store, runtime, calls, rebind: () => { calls.push('rebind'); } };
}

test('credential routes are administrator-only and report status without the secret', async () => {
  const { store, runtime, calls, rebind } = deps();
  await assert.rejects(browserCredentialRoutes({ store, runtime, rebind }, external, 'GET',
    '/api/settings/browser-credential', async () => ({})), { code: 'permission_denied' });
  const status = await browserCredentialRoutes({ store, runtime, rebind }, admin, 'GET',
    '/api/settings/browser-credential', async () => ({}));
  assert.deepEqual(status, { status: 200, data: { credential: { configured: false, revision: 0,
    environmentConfigured: false, manageable: true } } });
  assert.deepEqual(calls, []);

  // 其它路径不归它处理。
  assert.equal(await browserCredentialRoutes({ store, runtime, rebind }, admin, 'GET', '/api/status', async () => ({})), null);
});

test('saving verifies the key, refreshes the runtime and rebinds provider-bound stores', async () => {
  const verified: string[] = [];
  const { store, runtime, calls, rebind } = deps({ verify: async key => { verified.push(key); return '账号 A'; } });
  const saved = await browserCredentialRoutes({ store, runtime, rebind }, admin, 'PUT',
    '/api/settings/browser-credential', async () => ({ apiKey: 'capy_key_0123456789' }));
  assert.equal(saved?.status, 200);
  assert.deepEqual(verified, ['capy_key_0123456789']);
  assert.deepEqual(calls, ['save:capy_key_0123456789', 'refresh', 'rebind']);
  assert.equal((saved?.data as { credential: BrowserCredentialView }).credential.source, 'database');

  const cleared = await browserCredentialRoutes({ store, runtime, rebind }, admin, 'DELETE',
    '/api/settings/browser-credential', async () => ({}));
  assert.equal(cleared?.status, 200);
  assert.deepEqual(calls.slice(3), ['clear', 'refresh', 'rebind']);
});

test('a provider rejection becomes a clear 400 instead of a gateway error', async () => {
  const { store, runtime, rebind } = deps({
    verify: async () => { throw new CapyBrowserError('unauthorized', '百智云拒绝鉴权，请检查服务凭据', { httpStatus: 401 }); },
  });
  await assert.rejects(browserCredentialRoutes({ store, runtime, rebind }, admin, 'PUT',
    '/api/settings/browser-credential', async () => ({ apiKey: 'capy_key_0123456789' })),
  { code: 'browser_credential_rejected', status: 400 });
});

test('account labels come from common /me shapes and stay short', () => {
  assert.equal(accountLabel({ name: ' 某公司 ' }), '某公司');
  assert.equal(accountLabel({ data: { email: 'ops@example.com' } }), 'ops@example.com');
  assert.equal(accountLabel({ id: 42 }), '42');
  assert.equal(accountLabel({}), undefined);
  assert.equal(accountLabel(null), undefined);
});
