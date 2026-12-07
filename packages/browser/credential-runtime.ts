// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { CapyBrowser } from './capybrowser.ts';
import type { BrowserCredentialStore, ResolvedBrowserCredential } from '../domain/browser-settings/index.ts';

const signature = (credential: ResolvedBrowserCredential | null) => credential
  ? createHash('sha256').update(`${credential.source}:${credential.revision}:${credential.apiKey}`).digest('hex')
  : '';

export type BrowserProviderRuntime = {
  /** Re-read the stored credential; returns the provider to use right now. */
  refresh(): Promise<CapyBrowser | undefined>;
  /** Last resolved provider. Undefined until the first refresh completes. */
  provider(): CapyBrowser | undefined;
  configured(): boolean;
  /** Last resolved credential, including which source it came from. */
  credential(): ResolvedBrowserCredential | null;
  /** True when refresh installed a different provider instance. */
  changed(): boolean;
};

/**
 * Keeps one CapyBrowser client in sync with the deployment credential. The API
 * and Worker share the same stored key, so saving it on the settings page takes
 * effect in both processes within one refresh interval without a restart.
 */
export function createBrowserProviderRuntime(store: BrowserCredentialStore): BrowserProviderRuntime {
  let provider: CapyBrowser | undefined;
  let resolved: ResolvedBrowserCredential | null = null;
  let current = '';
  let changed = false;
  return {
    async refresh() {
      let credential: ResolvedBrowserCredential | null;
      try { credential = await store.current(); }
      catch { changed = false; return provider; }  // 数据库抖动时继续用当前客户端
      const next = signature(credential);
      changed = false;
      if (next === current) return provider;
      current = next;
      resolved = credential;
      provider = credential ? new CapyBrowser({ apiKey: credential.apiKey }) : undefined;
      changed = true;
      return provider;
    },
    provider: () => provider,
    configured: () => Boolean(provider),
    credential: () => resolved,
    changed: () => changed,
  };
}
