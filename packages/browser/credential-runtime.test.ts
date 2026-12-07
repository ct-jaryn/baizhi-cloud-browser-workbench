import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserProviderRuntime } from './credential-runtime.ts';
import type { BrowserCredentialStore, ResolvedBrowserCredential } from '../domain/browser-settings/index.ts';

function store(initial: ResolvedBrowserCredential | null) {
  let current = initial;
  let reads = 0;
  return {
    get currentValue() { return current; },
    get reads() { return reads; },
    set(credential: ResolvedBrowserCredential | null) { current = credential; },
    store: {
      async current() { reads++; return current; },
    } as unknown as BrowserCredentialStore,
  };
}

test('provider runtime installs a client only when the credential changes', async () => {
  const fixture = store({ apiKey: 'capy_key_one_0123456789', source: 'database', revision: 1 });
  const runtime = createBrowserProviderRuntime(fixture.store);
  assert.equal(runtime.provider(), undefined);
  assert.equal(runtime.configured(), false);
  const first = await runtime.refresh();
  assert.ok(first);
  assert.equal(runtime.configured(), true);
  assert.equal(runtime.changed(), true);
  assert.equal(runtime.credential()?.apiKey, 'capy_key_one_0123456789');

  await runtime.refresh();
  assert.equal(runtime.changed(), false, 'an unchanged revision must not rebuild the client');
  assert.equal(runtime.provider(), first);

  fixture.set({ apiKey: 'capy_key_two_0123456789', source: 'database', revision: 2 });
  const second = await runtime.refresh();
  assert.equal(runtime.changed(), true);
  assert.notEqual(second, first);
  assert.equal(runtime.credential()?.revision, 2);

  fixture.set(null);
  assert.equal(await runtime.refresh(), undefined);
  assert.equal(runtime.configured(), false);
  assert.equal(runtime.changed(), true);
});

test('a failing credential read keeps the last usable client', async () => {
  const fixture = store({ apiKey: 'capy_key_one_0123456789', source: 'database', revision: 1 });
  const runtime = createBrowserProviderRuntime(fixture.store);
  const first = await runtime.refresh();
  fixture.store.current = async () => { throw new Error('database unavailable'); };
  assert.equal(await runtime.refresh(), first);
  assert.equal(runtime.configured(), true);
  assert.equal(runtime.changed(), false);
});
