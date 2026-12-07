import type { BrowserConnection, ToolResult } from './connection.ts';
import { X_EDITOR_URL } from '../contracts/publishing-settings.ts';

export type TextPostTab = { tabId: number; url: string };
export type TextPostEditor = { body: string; length: number; ref: string };
export type TextPostControl = { ref: string; label: string };
export type TextPostItem = { id: string; url: string; text: string };

export type TextPostPort = {
  open(url: string, signal?: AbortSignal): Promise<number>;
  close(tabId: number, signal?: AbortSignal): Promise<void>;
  editor(tabId: number, signal?: AbortSignal): Promise<TextPostEditor>;
  fill(tabId: number, text: string, signal?: AbortSignal): Promise<void>;
  submit(tabId: number, labels: readonly string[], signal?: AbortSignal): Promise<TextPostControl | null>;
  posts(tabId: number, signal?: AbortSignal): Promise<TextPostItem[]>;
  click(tabId: number, ref: string, signal?: AbortSignal): Promise<'clicked' | 'unknown'>;
  navigate(tabId: number, url: string, signal?: AbortSignal): Promise<void>;
  text(tabId: number, signal?: AbortSignal): Promise<string>;
  url(tabId: number, signal?: AbortSignal): Promise<string | null>;
  tabs(signal?: AbortSignal): Promise<TextPostTab[]>;
};

export const X_TEXT_POST_SELECTORS = Object.freeze({
  editor: '[data-testid="tweetTextarea_0"]',
  submit: '[data-testid="tweetButtonInline"],[data-testid="tweetButton"]',
  composer: X_EDITOR_URL,
});

const failure = (code: string, text: string) => Object.assign(new Error(text), { code });
const resultData = <T>(result: ToolResult): T => {
  if (!result.ok) throw failure(result.code ?? 'browser_tool_error', result.text);
  return result.data as T;
};

/** A conservative text-post port built only on the shared, audited browser tools. */
export function textPostPort(connection: BrowserConnection): TextPostPort {
  return {
    async open(url, signal) {
      const data = resultData<{ tabId: number }>(await connection.execute('tabs_create', { url, reuse: false }, signal));
      if (!Number.isSafeInteger(data?.tabId) || data.tabId < 1) throw failure('browser_tab_unavailable', '无法打开原发布页面。');
      return data.tabId;
    },
    async close(tabId, signal) {
      await connection.execute('tabs_close', { tabId }, signal).catch(() => undefined);
    },
    async editor(tabId, signal) {
      const data = resultData<{ elements: Array<{ ref: string; text?: string; value?: string; valueLength?: number }> }>(
        await connection.execute('query_elements', { tabId, selector: X_TEXT_POST_SELECTORS.editor, visibleOnly: true, limit: 2 }, signal));
      const elements = data.elements ?? [];
      if (elements.length !== 1) throw failure('publication_editor_not_ready', '未找到唯一的原发布输入框。');
      const [element] = elements;
      const body = element.value ?? element.text ?? '';
      return { body, length: element.valueLength ?? body.length, ref: element.ref };
    },
    async fill(tabId, text, signal) {
      const result = await connection.execute('fill_editor', { tabId, selector: X_TEXT_POST_SELECTORS.editor, text, method: 'auto' }, signal);
      if (!result.ok) throw failure(result.code ?? 'publication_editor_content_mismatch', result.text);
    },
    async submit(tabId, labels, signal) {
      const data = resultData<{ elements: Array<{ ref: string; text?: string; name?: string; value?: string }> }>(
        await connection.execute('query_elements', { tabId, selector: X_TEXT_POST_SELECTORS.submit, visibleOnly: true, limit: 5 }, signal));
      const wanted = new Set(labels.map(label => label.toLowerCase()));
      const matches = (data.elements ?? []).filter(element =>
        [element.text, element.name, element.value].filter(Boolean).some(value => wanted.has(String(value).trim().toLowerCase())));
      if (matches.length !== 1) return null;
      const element = matches[0];
      return { ref: element.ref, label: String(element.text ?? element.name ?? element.value).trim() };
    },
    async posts(tabId, signal) {
      const data = resultData<{ elements: Array<{ href?: string; text?: string }> }>(
        await connection.execute('query_elements', { tabId, selector: 'a[href*="/status/"]', visibleOnly: true, limit: 100 }, signal));
      const items: TextPostItem[] = [], seen = new Set<string>();
      for (const element of data.elements ?? []) {
        if (!element.href) continue;
        const id = /\/status\/([1-9][0-9]{0,24})(?:[/?#]|$)/.exec(element.href)?.[1];
        if (!id || seen.has(id)) continue;
        seen.add(id);
        items.push({ id, url: element.href, text: element.text ?? '' });
      }
      return items;
    },
    async click(tabId, ref, signal) {
      try {
        const result = await connection.execute('click', { tabId, ref }, signal);
        if (!result.ok) return 'unknown';
        return result.effect?.dispatched ? 'clicked' : 'unknown';
      } catch {
        return 'unknown';
      }
    },
    async navigate(tabId, url, signal) {
      const result = await connection.execute('navigate', { tabId, url }, signal);
      if (!result.ok) throw failure(result.code ?? 'navigation_failed', result.text);
    },
    async text(tabId, signal) {
      const data = resultData<{ text?: string }>(await connection.execute('read_page', { tabId, maxChars: 8000 }, signal));
      return String(data?.text ?? '');
    },
    async url(tabId, signal) {
      const tabs = await this.tabs(signal);
      return tabs.find(tab => tab.tabId === tabId)?.url ?? null;
    },
    async tabs(signal) {
      const data = resultData<Array<{ tabId: number; url: string }>>(await connection.execute('tabs_list', {}, signal));
      return (data ?? []).filter(tab => Number.isSafeInteger(tab.tabId) && typeof tab.url === 'string');
    },
  };
}
