import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle, JSHandle, Page } from 'playwright-core';
import { WEIBO_AUTHOR_ID, WEIBO_POST_ID } from '../contracts/publishing-settings.ts';
import { ASSET_MAX_BATCH_BYTES, ASSET_MAX_BYTES } from '../domain/assets/file.ts';
import { validatePublicationDraft } from '../domain/publishing/submission.ts';
import type { PublicationDraft } from '../domain/publishing/submission.ts';
import { CapyBrowserError } from './capybrowser.ts';
import type { BrowserConnection, UploadPayload } from './connection.ts';
import { fillEditorInput } from './editor-input.ts';
import { armWeiboClick, sameWeiboDom, sameWeiboMedia, WEIBO_PUBLISHING_PROBE, weiboPublishingUrl } from './weibo-publishing-probe.ts';
import type { WeiboDomProof, WeiboEditorProbe, WeiboProbe } from './weibo-publishing-probe.ts';

export { WEIBO_EDITOR_URL, weiboAuthorPostsUrl } from './weibo-publishing-probe.ts';
export type { WeiboEditorProbe, WeiboListProbe, WeiboProbe } from './weibo-publishing-probe.ts';

export type WeiboDispatchResult = 'verified_dispatch' | 'not_dispatched' | 'unknown';
export type WeiboInspection = { probe: WeiboProbe; finalRef?: string };
type WeiboDraftInput = { authorId: string; draft: PublicationDraft; beforeMutation(): Promise<void>; assertWriteWindow?(): void };
export interface WeiboPublishingPort {
  inspect(tabId: number, signal?: AbortSignal): Promise<WeiboInspection>;
  prepareDraft(tabId: number, input: WeiboDraftInput, signal?: AbortSignal): Promise<WeiboEditorProbe>;
  dispatch(tabId: number, ref: string, verify: (editor: WeiboEditorProbe) => boolean, signal?: AbortSignal,
    beforeClick?: () => Promise<void>): Promise<WeiboDispatchResult>;
  expand(tabId: number, authorId: string, articleId: string, signal?: AbortSignal): Promise<boolean>;
}

type Action = { check(): void; write<T>(operation: () => Promise<T>): Promise<T>; loadUpload?(ref: string): Promise<UploadPayload> };
type Native = {
  timeout: number;
  run<T>(signal: AbortSignal | undefined, work: (action: Action) => Promise<T>): Promise<T>;
  tab(tabId: number): { page: Page; generation(): string; hasDialog(): boolean; newRef(): string };
};
type NativeTab = ReturnType<Native['tab']>;
type Held = { proof: JSHandle<WeiboDomProof>; url: string; generation: string };
type Target = Held & { tabId: number; ref: string };
type AttachedImages = Held & { tabId: number; refs: string[] };
const ports = new WeakMap<BrowserConnection, WeiboPublishingPort>();
const mimeType = /^image\/(?:jpeg|png|gif|webp|bmp)$/;
const dispose = (handle: JSHandle | null | undefined) => handle?.dispose().catch(() => {});
const failure = (code: string, text: string) => new CapyBrowserError(code, text);
const different = () => failure('publication_editor_content_mismatch', '微博编辑器或原稿内容已变化，请核对原账号和发微博框。');
const invalidMedia = () => failure('publication_editor_media_unverified', '无法核对所选微博配图，请核对原发微博框。');

function stillHere(tab: NativeTab, previous: Pick<Held, 'url' | 'generation'>) {
  return !tab.page.isClosed() && !tab.hasDialog() && tab.page.url() === previous.url && tab.generation() === previous.generation;
}

async function read(tab: NativeTab, articleId?: string) {
  const url = tab.page.url();
  const site = weiboPublishingUrl(url);
  const generation = tab.generation();
  if (!site || tab.hasDialog()) throw failure('identity_wrong_site', '请打开微博首页或原账号作品列表。');
  const proof = await tab.page.mainFrame().evaluateHandle<WeiboDomProof | null>(WEIBO_PUBLISHING_PROBE(articleId));
  try {
    const raw = await proof.getProperty('data');
    const data = await raw.jsonValue().finally(() => dispose(raw));
    if (!stillHere(tab, { url, generation }) || !data || data.url !== site.origin + site.pathname) {
      throw failure('stale_ref', '微博页面已变化，请重新核对。');
    }
    return { proof: proof as JSHandle<WeiboDomProof>, data, url, generation };
  } catch (error) { await dispose(proof); throw error; }
}

type Readback = Awaited<ReturnType<typeof read>>;
async function element(readback: Held, key: 'textarea' | 'upload' | 'control' | 'expansion') {
  const value = await readback.proof.getProperty(key);
  const target = value.asElement() as ElementHandle<Element> | null;
  if (!target) await dispose(value);
  return target;
}

function editing(readback: Readback, authorId: string, body: string) {
  const data = readback.data;
  return data.kind === 'editor' && !data.blocking && data.authorId === authorId && data.body === body;
}

type FileEvidence = { name: string; type: string; size: number; sha256: string };
async function verifiedUpload(proof: JSHandle<WeiboDomProof>, expected: FileEvidence[], timeout: number) {
  return proof.evaluate(async (record, { expected, timeout }) => {
    if (record.files?.length !== expected.length || record.sources?.length !== expected.length) return false;
    const signal = AbortSignal.timeout(timeout);
    const digest = async (bytes: ArrayBuffer) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    for (const [index, file] of record.files.entries()) {
      const item = expected[index];
      if (file.name !== item.name || file.type !== item.type || file.size !== item.size ||
          await digest(await file.arrayBuffer()) !== item.sha256) return false;
      const source = record.sources[index];
      const url = new URL(source);
      const local = url.protocol === 'blob:' && url.origin === location.origin ||
        url.protocol === 'data:' && /^data:image\/(?:jpeg|png|gif|webp|bmp);base64,/i.test(source);
      // Only immutable previews identify the same bytes as the rendered image.
      if (!local || signal.aborted) return false;
      const response = await fetch(source, { signal });
      if (!response.ok || !response.body) return false;
      const bytes = new Uint8Array(item.size);
      const reader = response.body.getReader();
      try {
        let position = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (position + chunk.value.length > item.size) return false;
          bytes.set(chunk.value, position);
          position += chunk.value.length;
        }
        if (position !== item.size || await digest(bytes.buffer) !== item.sha256) return false;
      } finally { void reader.cancel().catch(() => {}); }
    }
    return !signal.aborted;
  }, { expected, timeout }).catch(() => false);
}

export function weiboPublishingPort(connection: BrowserConnection): WeiboPublishingPort {
  const port = ports.get(connection);
  if (!port) throw failure('publishing_driver_unavailable', '当前浏览器没有受控微博取证能力。');
  return port;
}

/** Browser and authority hooks stay private to the native PageTools instance. */
export function attachWeiboPublishingPort(connection: BrowserConnection, native: Native) {
  let target: Target | undefined;
  let images: AttachedImages | undefined;
  let submissionSpent = false;
  const options = { timeout: native.timeout, noWaitAfter: true };
  const clearTarget = () => { void dispose(target?.proof); target = undefined; };
  const clearImages = () => { void dispose(images?.proof); images = undefined; };
  const clear = (tabId: number) => {
    if (target?.tabId === tabId) clearTarget();
    if (images?.tabId === tabId) clearImages();
  };

  async function editor(tabId: number, current: Readback): Promise<WeiboEditorProbe | null> {
    if (current.data.kind !== 'editor') return null;
    const { previewCount, mediaReady, fileCount, ...data } = current.data;
    const hasMedia = previewCount > 0 || fileCount > 0;
    const held = images;
    const verified = hasMedia && mediaReady && held?.tabId === tabId && held.generation === current.generation &&
      held.url === current.url && held.refs.length === previewCount && held.refs.length === fileCount &&
      await held.proof.evaluate(sameWeiboMedia, current.proof);
    return { ...data, observedAt: Date.now(), imageRefs: verified ? [...held!.refs] : [],
      blocking: data.blocking || !mediaReady || hasMedia && !verified };
  }

  const port: WeiboPublishingPort = {
    inspect(tabId, signal) {
      return native.run(signal, async action => {
        const tab = native.tab(tabId);
        if (target?.tabId === tabId) clearTarget();
        const current = await read(tab);
        let kept = false;
        try {
          const probe = await editor(tabId, current) ?? { ...current.data as Extract<WeiboProbe, {kind: 'list'}>, observedAt: Date.now() };
          if (probe.kind !== 'editor' || probe.blocking || submissionSpent ||
              !await current.proof.evaluate(snapshot => Boolean(snapshot.control))) return { probe };
          action.check();
          if (!stillHere(tab, current)) throw different();
          const ref = tab.newRef();
          clearTarget();
          target = { tabId, ref, url: current.url, generation: current.generation, proof: current.proof };
          kept = true;
          return { probe, finalRef: ref };
        } finally { if (!kept) await dispose(current.proof); }
      });
    },
    async prepareDraft(tabId, { authorId, draft, beforeMutation, assertWriteWindow }, signal) {
      const body = draft.body.replace(/\r\n/g, '\n');
      const refs = [...(draft.imageRefs ?? [])];
      if (!WEIBO_AUTHOR_ID.test(authorId) || !validatePublicationDraft('weibo', draft).ok || draft.coverRef ||
          !body.isWellFormed() || /[\u0000\r]/.test(body) || body.length > 50_000 || refs.length > 9 ||
          new Set(refs.map(id => id.toLowerCase())).size !== refs.length || !refs.every(id => /^[A-Za-z0-9_-]{1,160}$/.test(id))) {
        throw failure('publishing_driver_unsupported', '微博准备仅支持原账号的一条普通微博纯文本和已授权配图。');
      }
      let guardFailure: { error: unknown } | undefined;
      const guard = async () => {
        try { await beforeMutation(); } catch (error) { guardFailure = { error }; throw error; }
      };
      const checkWindow = () => {
        try { assertWriteWindow?.(); } catch (error) { guardFailure = { error }; throw error; }
      };
      try {
        return await native.run(signal, async action => {
          if (submissionSpent) throw different();
          const tab = native.tab(tabId);
          clear(tabId);
          const initial = await read(tab);
          try {
            if (!editing(initial, authorId, '') || initial.data.kind !== 'editor' || !initial.data.mediaReady ||
                initial.data.previewCount || initial.data.fileCount) throw different();
            const textarea = await element(initial, 'textarea');
            const upload = refs.length ? await element(initial, 'upload') : null;
            try {
              if (!textarea || refs.length && (!upload || !action.loadUpload)) throw invalidMedia();
              const payloads: UploadPayload[] = [];
              let size = 0;
              for (const ref of refs) {
                action.check();
                const payload = await action.loadUpload!(ref);
                if (!payload?.name || /[\\/\u0000]/.test(payload.name) || !mimeType.test(payload.mimeType) ||
                    !Buffer.isBuffer(payload.buffer) || !payload.buffer.length || payload.buffer.length > ASSET_MAX_BYTES ||
                    (size += payload.buffer.length) > ASSET_MAX_BATCH_BYTES) throw invalidMedia();
                payloads.push(payload);
              }
              if (upload && !(await upload.evaluate((node, types) => {
                if (!(node instanceof HTMLInputElement) || node.type !== 'file' || types.length > 1 && !node.multiple) return false;
                const accepted = node.accept.toLowerCase().split(',').map(mask => mask.trim()).filter(Boolean);
                return !accepted.length || types.every(({ name, mime }) => accepted.some(mask => mask === 'image/*' || mask === mime ||
                  mask.startsWith('.') && name.toLowerCase().endsWith(mask)));
              }, payloads.map(({ name, mimeType: mime }) => ({ name, mime }))))) throw invalidMedia();

              await guard();
              checkWindow();
              action.check();
              await tab.page.bringToFront();
              const unchanged = async (expected: Held) => {
                const current = await read(tab);
                try { return stillHere(tab, expected) && await expected.proof.evaluate(sameWeiboDom, current.proof); }
                finally { await dispose(current.proof); }
              };
              if (!await unchanged(initial)) throw different();
              const textResult = await fillEditorInput(tab.page, textarea, { text: body, mode: 'replace', method: 'insert_text', timeoutMs: native.timeout,
                check: action.check,
                write: async work => {
                  if (!await unchanged(initial)) throw different();
                  checkWindow();
                  return action.write(work);
                } });
              if (!textResult.ok) throw different();
              const written = await read(tab);
              try {
                if (!editing(written, authorId, body) || !stillHere(tab, initial) || written.data.kind !== 'editor' ||
                    !written.data.mediaReady || written.data.previewCount || written.data.fileCount ||
                    !await initial.proof.evaluate((old, current) => old.composer === current.composer && old.textarea === current.textarea &&
                      old.upload === current.upload, written.proof)) throw different();
                if (!upload) return (await editor(tabId, written))!;
                await guard();
                if (!await unchanged(written)) throw different();
                checkWindow();
                await action.write(() => upload.setInputFiles(payloads, { timeout: native.timeout }));

                const expected = payloads.map(file => ({ name: file.name, type: file.mimeType, size: file.buffer.length,
                  sha256: createHash('sha256').update(file.buffer).digest('hex') }));
                const expires = performance.now() + native.timeout;
                do {
                  action.check();
                  const next = await read(tab);
                  let kept = false;
                  try {
                    if (!editing(next, authorId, body) || !stillHere(tab, initial) || next.data.kind !== 'editor' ||
                        !await initial.proof.evaluate((old, current) => old.composer === current.composer && old.textarea === current.textarea &&
                          old.upload === current.upload, next.proof)) throw different();
                    if (next.data.fileCount !== expected.length || next.data.previewCount > expected.length) throw invalidMedia();
                    if (next.data.mediaReady && next.data.previewCount === expected.length) {
                      if (!await verifiedUpload(next.proof, expected, native.timeout) || !await unchanged(next)) throw invalidMedia();
                      action.check();
                      clearImages();
                      images = { tabId, refs, proof: next.proof, url: next.url, generation: next.generation };
                      kept = true;
                      return (await editor(tabId, next))!;
                    }
                  } finally { if (!kept) await dispose(next.proof); }
                  await delay(70);
                } while (performance.now() < expires);
                throw invalidMedia();
              } finally { await dispose(written.proof); }
            } finally { await Promise.all([dispose(textarea), dispose(upload)]); }
          } finally { await dispose(initial.proof); }
        });
      } catch (error) {
        if (guardFailure) throw guardFailure.error;
        throw error;
      }
    },
    async dispatch(tabId, ref, verify, signal, beforeClick) {
      let dispatching = false;
      try {
        return await native.run(signal, async action => {
          const previous = target;
          if (submissionSpent || previous?.tabId !== tabId || previous.ref !== ref) return 'not_dispatched';
          target = undefined;
          try {
            const tab = native.tab(tabId);
            if (!stillHere(tab, previous)) return 'not_dispatched';
            const control = await element(previous, 'control');
            if (!control) return 'not_dispatched';
            try {
              action.check();
              await tab.page.bringToFront();
              await control.click({ ...options, trial: true });
              const current = await read(tab);
              try {
                const probe = await editor(tabId, current);
                if (!probe || probe.blocking || !verify(probe) || !stillHere(tab, previous) ||
                    !await previous.proof.evaluate(sameWeiboDom, current.proof)) return 'not_dispatched';
                const gate = await control.evaluateHandle(armWeiboClick, { proof: current.proof, url: current.url, timeout: native.timeout });
                try {
                  if (await gate.evaluate(listener => listener?.status()) !== 'waiting') return 'not_dispatched';
                  action.check();
                  await beforeClick?.();
                  submissionSpent = true;
                  if (!stillHere(tab, current) || !await gate.evaluate(listener => listener?.arm())) return 'not_dispatched';
                  await action.write(() => {
                    dispatching = true;
                    return control.click(options);
                  });
                  return await gate.evaluate(listener => listener?.status()) === 'allowed' ? 'verified_dispatch' : 'unknown';
                } finally {
                  await gate.evaluate(listener => listener?.release()).catch(() => {});
                  await dispose(gate);
                }
              } finally { await dispose(current.proof); }
            } finally { await dispose(control); }
          } finally { await dispose(previous.proof); }
        });
      } catch {
        return dispatching ? 'unknown' : 'not_dispatched';
      }
    },
    async expand(tabId, authorId, articleId, signal) {
      if (!WEIBO_AUTHOR_ID.test(authorId) || !WEIBO_POST_ID.test(articleId)) return false;
      return native.run(signal, async action => {
        const tab = native.tab(tabId);
        const current = await read(tab, articleId);
        try {
          if (current.data.kind !== 'list' || current.data.authorId !== authorId || !current.data.ready) return false;
          const control = await element(current, 'expansion');
          if (!control) return false;
          try {
            action.check();
            await tab.page.bringToFront();
            await control.click({ ...options, trial: true });
            if (!stillHere(tab, current)) return false;
            const gate = await control.evaluateHandle(armWeiboClick, { proof: current.proof, article: articleId, url: current.url, timeout: native.timeout });
            try {
              if (!await gate.evaluate(listener => listener?.arm())) return false;
              await action.write(() => control.click(options));
              return await gate.evaluate(listener => listener?.status()) === 'allowed';
            } finally {
              await gate.evaluate(listener => listener?.release()).catch(() => {});
              await dispose(gate);
            }
          } finally { await dispose(control); }
        } finally { await dispose(current.proof); }
      });
    },
  };
  ports.set(connection, port);
  return clear;
}
