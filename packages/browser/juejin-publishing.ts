import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle, Page } from 'playwright-core';
import { JUEJIN_AUTHOR_ID } from '../contracts/publishing-settings.ts';
import { validatePublicationDraft } from '../domain/publishing/submission.ts';
import type { PublicationDraft } from '../domain/publishing/submission.ts';
import { CapyBrowserError } from './capybrowser.ts';
import type { BrowserConnection } from './connection.ts';
import { JUEJIN_ARM_FINAL_CLICK, JUEJIN_ARTICLE_PROBE, JUEJIN_EDITOR_URL, JUEJIN_MEDIA_PATTERN, JUEJIN_PUBLISHING_PROBE,
  JUEJIN_WRITE_MARKDOWN } from './juejin-publishing-probe.ts';
import type { JuejinArticleProof, JuejinEditorProbe, JuejinProbe } from './juejin-publishing-probe.ts';

export { JUEJIN_EDITOR_URL, juejinAuthorPostsUrl } from './juejin-publishing-probe.ts';
export type { JuejinArticleProof, JuejinEditorProbe, JuejinListProbe, JuejinProbe, JuejinReceiptProbe } from './juejin-publishing-probe.ts';

export type JuejinDispatchResult = 'verified_dispatch' | 'not_dispatched' | 'unknown';
export type JuejinInspection = { probe: JuejinProbe; finalRef?: string };
type JuejinDraftInput = { authorId: string; draft: PublicationDraft; beforeMutation(): Promise<void>; assertWriteWindow?(): void };
type Field = 'title' | 'body';
export interface JuejinPublishingPort {
  inspect(tabId: number, signal?: AbortSignal): Promise<JuejinInspection>;
  prepareDraft(tabId: number, input: JuejinDraftInput, signal?: AbortSignal): Promise<JuejinEditorProbe>;
  dispatch(tabId: number, ref: string, verify: (probe: JuejinEditorProbe) => boolean, signal?: AbortSignal): Promise<JuejinDispatchResult>;
  inspectArticle(tabId: number, signal?: AbortSignal): Promise<JuejinArticleProof | null>;
}

type Action = { check(): void; write<T>(operation: () => Promise<T>): Promise<T> };
type Native = {
  timeout: number;
  run<T>(signal: AbortSignal | undefined, work: (action: Action) => Promise<T>): Promise<T>;
  tab(tabId: number): { page: Page; generation(): string; hasDialog(): boolean; newRef(): string };
};
type NativeTab = ReturnType<Native['tab']>;
type Handle = ElementHandle<Element>;
type Target = { tabId: number; generation: string; ref: string; handle: Handle };
const ports = new WeakMap<BrowserConnection, JuejinPublishingPort>();
const dispose = (handle: Handle | null | undefined) => handle?.dispose().catch(() => {});
const failure = (code: string, text: string) => new CapyBrowserError(code, text);
const different = () => failure('publication_editor_content_mismatch', '掘金编辑器与原稿不一致，或已切换到另一草稿。');

function checkPage(tab: NativeTab, url: string, generation: string) {
  if (tab.page.isClosed() || tab.hasDialog() || tab.page.url() !== url || tab.generation() !== generation) {
    throw failure('stale_ref', '掘金页面已变化，请重新核对原草稿。');
  }
}

function sameElement(first: Handle, second: Handle) {
  return first.evaluate((held, fresh) => held === fresh && held.isConnected, second);
}

async function read(tab: NativeTab, field?: Field) {
  const url = tab.page.url();
  const site = new URL(url);
  const generation = tab.generation();
  if (tab.hasDialog() || site.origin !== 'https://juejin.cn' || site.username || site.password ||
      !/^\/(?:editor\/drafts\/(?:new|[1-9]\d{5,24}(?:\/published)?\/?$)|user\/[1-9]\d{0,23}\/posts\/?$)/.test(site.pathname)) {
    throw failure('identity_wrong_site', '请打开掘金原稿、发布受理页或本人文章列表。');
  }
  const projection = await tab.page.mainFrame().evaluateHandle(JUEJIN_PUBLISHING_PROBE(field));
  let control: Handle | null = null, root: Handle | null = null;
  async function element(key: 'root' | 'control') {
    const value = await projection.getProperty(key);
    const handle = value.asElement() as Handle | null;
    if (!handle) await value.dispose().catch(() => {});
    return handle;
  }
  try {
    const handle = await projection.getProperty('data');
    const data = await handle.jsonValue().finally(() => handle.dispose().catch(() => {})) as JuejinProbe | null;
    if (!data || data.url !== url) throw failure('identity_wrong_site', '掘金当前页无法核对原稿或作品。');
    if (data.kind === 'editor') {
      control = await element('control');
      if (field) root = await element('root');
    }
    checkPage(tab, url, generation);
    return { probe: { ...data, observedAt: Date.now() }, control, root, generation };
  } catch (error) {
    await Promise.all([dispose(control), dispose(root)]);
    throw error;
  } finally { await projection.dispose().catch(() => {}); }
}

const readKey = ({ observedAt: _observedAt, ...probe }: JuejinEditorProbe) => JSON.stringify(probe);

export function juejinPublishingPort(connection: BrowserConnection) {
  const port = ports.get(connection);
  if (!port) throw failure('publishing_driver_unavailable', '当前浏览器没有受控掘金取证能力。');
  return port;
}

/** Native PageTools registers fixed browser operations here. No generic tool calls this port. */
export function attachJuejinPublishingPort(connection: BrowserConnection, native: Native) {
  let target: Target | undefined;
  const options = { timeout: native.timeout, noWaitAfter: true };
  function clear(tabId: number) {
    if (target?.tabId !== tabId) return;
    void dispose(target.handle);
    target = undefined;
  }

  const port: JuejinPublishingPort = {
    inspect(tabId, signal) {
      return native.run(signal, async action => {
        const tab = native.tab(tabId);
        clear(tabId);
        const { probe, control, generation } = await read(tab);
        if (!control) return { probe };
        try {
          action.check();
          checkPage(tab, probe.url, generation);
          if (target) clear(target.tabId);
          const ref = tab.newRef();
          target = { tabId, generation, ref, handle: control };
          return { probe, finalRef: ref };
        } catch (error) {
          await dispose(control);
          throw error;
        }
      });
    },
    async dispatch(tabId, ref, verify, signal) {
      let dispatching = false;
      try {
        return await native.run(signal, async action => {
          const original = target;
          if (original?.tabId !== tabId || original.ref !== ref) return 'not_dispatched';
          target = undefined;
          try {
            const tab = native.tab(tabId);
            if (tab.hasDialog() || original.generation !== tab.generation()) return 'not_dispatched';
            // Opening the author baseline activates another tab even when the editor remains controlled.
            action.check();
            await tab.page.bringToFront();
            if (tab.hasDialog() || original.generation !== tab.generation()) return 'not_dispatched';
            await original.handle.click({ ...options, trial: true });
            const { probe, control, generation } = await read(tab);
            try {
              if (!control || probe.kind !== 'editor' || original.generation !== generation || !verify(probe) ||
                  !await sameElement(original.handle, control)) return 'not_dispatched';
              checkPage(tab, probe.url, generation);
              const gate = await original.handle.evaluateHandle(JUEJIN_ARM_FINAL_CLICK, { expected: readKey(probe), timeout: native.timeout });
              try {
                if (await gate.evaluate(listener => listener?.status()) !== 'armed') return 'not_dispatched';
                checkPage(tab, probe.url, generation);
                await action.write(() => {
                  dispatching = true;
                  return original.handle.click(options);
                });
                return await gate.evaluate(listener => listener?.status()) === 'allowed' ? 'verified_dispatch' : 'unknown';
              } finally {
                await gate.evaluate(listener => listener?.release()).catch(() => {});
                await gate.dispose().catch(() => {});
              }
            } finally { await dispose(control); }
          } finally { await dispose(original.handle); }
        });
      } catch {
        return dispatching ? 'unknown' : 'not_dispatched';
      }
    },
    async prepareDraft(tabId, { authorId, draft, beforeMutation, assertWriteWindow }, signal) {
      const source = draft.body.replace(/\r\n/g, '\n');
      if (!JUEJIN_AUTHOR_ID.test(authorId) || !validatePublicationDraft('juejin', draft).ok ||
          draft.coverRef || draft.imageRefs?.length || draft.imageRequirement === 'required' ||
          /[\u0000-\u001f\u007f]/.test(draft.title) || /[\u0000\r]/.test(source) || source.length > 50_000 ||
          JUEJIN_MEDIA_PATTERN.test(source)) {
        throw failure('publishing_driver_unsupported', '掘金自动准备仅支持原账号无附件的 Markdown 稿件。');
      }
      let guardFailure: { error: unknown } | undefined;
      try {
        return await native.run(signal, async action => {
          const tab = native.tab(tabId);
          const original = { title: draft.title, body: source };
          let originalRoot: Handle | null = null;
          let knownDraftId: string | null = null;
          const readField = async (field: Field) => {
            const result = await read(tab, field);
            const { probe, root, control } = result;
            try {
              if (probe.kind !== 'editor' || !root || probe.authorId !== authorId || probe.blocking || probe.hasMedia ||
                  probe.title !== '' && probe.title !== original.title || probe.body !== '' && probe.body !== original.body) throw different();
              if (originalRoot) {
                if (!await sameElement(originalRoot, root) || knownDraftId && probe.draftId !== knownDraftId) throw different();
                knownDraftId ??= probe.draftId;
              } else {
                if (probe.url !== JUEJIN_EDITOR_URL || probe.draftId || probe.title !== '' || probe.body !== '' ||
                    probe.panelReady || probe.finalConfirmationPresent) throw different();
                originalRoot = root;
              }
              checkPage(tab, probe.url, result.generation);
              return { ...result, probe };
            } catch (error) { await dispose(control); throw error; }
            finally { if (root !== originalRoot) await dispose(root); }
          };
          try {
            for (const field of ['title', 'body'] as const) {
              const existing = await readField(field);
              const { probe, control } = existing;
              try {
                if (probe[field] === original[field]) continue;
                if (!control || probe.panelReady || probe.finalConfirmationPresent) throw different();
                await control.click({ ...options, trial: true });
                try { await beforeMutation(); }
                catch (error) { guardFailure = { error }; throw error; }
                const fresh = await readField(field);
                try {
                  if (!fresh.control || existing.generation !== fresh.generation || readKey(probe) !== readKey(fresh.probe) ||
                      !await sameElement(control, fresh.control)) throw different();
                  checkPage(tab, probe.url, fresh.generation);
                  try { assertWriteWindow?.(); }
                  catch (error) { guardFailure = { error }; throw error; }
                  if (field === 'title') await action.write(() => control.fill(original.title, options));
                  else {
                    const written = await action.write(() => control.evaluate(JUEJIN_WRITE_MARKDOWN, {
                      url: probe.url, authorId, title: original.title, source,
                    }));
                    if (!written) throw different();
                  }
                } finally { await dispose(fresh.control); }
              } finally { await dispose(control); }
            }
            // The editor assigns the draft URL asynchronously after autosave.
            for (let attempt = 0; attempt < 20; attempt++) {
              const { probe, control } = await readField('body');
              await dispose(control);
              if (probe.title !== original.title || probe.body !== original.body) throw different();
              if (probe.draftId) return probe;
              await delay(125, undefined, { signal });
            }
            throw failure('publishing_preparation_unavailable', '掘金尚未提供可核对的已保存草稿编号。');
          } finally { await dispose(originalRoot); }
        });
      } catch (error) {
        if (guardFailure) throw guardFailure.error;
        throw error;
      }
    },
    inspectArticle(tabId, signal) {
      return native.run(signal, async action => {
        const tab = native.tab(tabId);
        const href = tab.page.url(), url = new URL(href), generation = tab.generation();
        const articleId = /^\/post\/([1-9]\d{18})\/?$/.exec(url.pathname)?.[1];
        if (!articleId || url.origin !== 'https://juejin.cn' || url.username || url.password || url.search || url.hash || tab.hasDialog()) return null;
        const proof = await tab.page.mainFrame().evaluate<JuejinArticleProof | null>(JUEJIN_ARTICLE_PROBE);
        action.check();
        checkPage(tab, href, generation);
        return proof?.url === href && proof.articleId === articleId ? { ...proof, observedAt: Date.now() } : null;
      });
    },
  };
  ports.set(connection, port);
  return clear;
}
