import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const provider = new URL(process.env.JARYN_RECOVERY_PROVIDER_ORIGIN ?? '');
assert.equal(provider.protocol, 'http:');
assert.equal(provider.hostname, '127.0.0.1');
assert.ok(provider.port);
const providerHost = 'https://capybrowser.app.baizhi.cloud';
const socketHost = 'wss://worker-recovery.fixture.baizhi.cloud';
const connection = new URL('../../../packages/browser/connection.ts', import.meta.url);
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== providerHost || input instanceof Request) throw new Error('fixture_outbound_blocked');
  if (process.env.JARYN_RECOVERY_INTERRUPT_CONTROL === '1' && options?.method === 'POST' && url.pathname.endsWith('/control')) {
    process.stdout.write('fixture_native_control_not_requested\n');
    await new Promise<never>(() => {});
  }
  return originalFetch(new URL(url.pathname + url.search, provider), options);
};

// Keep the production CDP transport and browser commands. Only the fixture's
// signed-address origin is translated to its localhost WebSocket bridge.
const wsModule = 'data:text/javascript,' + encodeURIComponent(`
  import WebSocket from ${JSON.stringify(import.meta.resolve('ws'))};
  export default class extends WebSocket {
    constructor(address, options) {
      const url = new URL(address);
      if (url.origin !== ${JSON.stringify(socketHost)} || !/^\\/control\\/cgr_[a-f0-9]{32}$/.test(url.pathname) || url.search) {
        throw new Error('fixture_control_outbound_blocked');
      }
      super(new URL(url.pathname, ${JSON.stringify('ws://' + provider.host)}), options);
    }
  }
`);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'ws' && context.parentURL === connection.href) return { url: wsModule, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

if (process.env.JARYN_RECOVERY_OBSERVE_CANCELLATION === '1') {
  const { Repository } = await import('../../../packages/storage/index.ts');
  const cancellationRequested = Repository.prototype.cancellationRequested;
  Repository.prototype.cancellationRequested = async function (job) {
    const cancelled = await cancellationRequested.call(this, job);
    if (cancelled) process.stdout.write('fixture_cancel_observed\n');
    return cancelled;
  };
}

if (process.env.JARYN_RECOVERY_INTERRUPT_CLICK === '1' || process.env.JARYN_RECOVERY_INTERRUPT_PAGE_OPEN === '1') {
  const { PageTools } = await import('../../../packages/browser/connection.ts');
  const execute = PageTools.prototype.execute;
  PageTools.prototype.execute = async function (name, args, signal) {
    const result = await execute.call(this, name, args, signal);
    if (process.env.JARYN_RECOVERY_INTERRUPT_CLICK === '1' && name === 'click' && args.selector === '#apply' && result.ok) {
      process.stdout.write('fixture_native_click_completed\n');
      await new Promise<never>(() => {});
    }
    if (process.env.JARYN_RECOVERY_INTERRUPT_PAGE_OPEN === '1' && name === 'tabs_create' && result.ok) {
      process.stdout.write('fixture_native_page_opened\n');
      await new Promise<never>(() => {});
    }
    return result;
  };
}
