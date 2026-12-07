import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle, JSHandle, Page, Request, Response } from 'playwright-core';
import { CNBLOGS_AUTHOR_ID, cnblogsNewEditorPostId, cnblogsPublicationBody, cnblogsUploadedImageUrl, isCnblogsImageFile } from '../contracts/publishing-settings.ts';
import type { CnblogsUploadedImage } from '../contracts/publishing-settings.ts';
import { ASSET_MAX_BATCH_BYTES, isStaticJpegOrPng } from '../domain/assets/file.ts';
import { validatePublicationDraft } from '../domain/publishing/submission.ts';
import type { PublicationDraft } from '../domain/publishing/submission.ts';
import { CapyBrowserError } from './capybrowser.ts';
import { armCnblogsClick, CNBLOGS_PUBLISHING_PROBE, sameCnblogsEditor, sameCnblogsProof } from './cnblogs-publishing-probe.ts';
import type { CnblogsDom, CnblogsEditorProbe, CnblogsProbe } from './cnblogs-publishing-probe.ts';
import type { BrowserConnection, UploadPayload } from './connection.ts';
import { fillEditorInput, pasteEditorImage } from './editor-input.ts';

export { cnblogsPublicPostUrl } from '../contracts/publishing-settings.ts';
export { CNBLOGS_EDITOR_URL, CNBLOGS_LIST_URL } from './cnblogs-publishing-probe.ts';
export type { CnblogsEditorProbe, CnblogsListProbe, CnblogsProbe } from './cnblogs-publishing-probe.ts';

export type CnblogsDispatchResult = 'verified_dispatch' | 'not_dispatched' | 'unknown';
export type CnblogsInspection = { probe: CnblogsProbe; finalRef?: string };
export interface CnblogsPublishingPort {
  inspect(tabId: number, signal?: AbortSignal): Promise<CnblogsInspection>;
  prepareDraft(tabId: number, input: { authorId: string; draft: PublicationDraft; beforeMutation(): Promise<void>;
    assertWriteWindow?(): void; previousArticleIds?: readonly string[] }, signal?: AbortSignal): Promise<CnblogsEditorProbe>;
  dispatch(tabId: number, ref: string, verify: (editor: CnblogsEditorProbe) => boolean, signal?: AbortSignal,
    beforeClick?: () => Promise<void>): Promise<CnblogsDispatchResult>;
}

type Action = { check(): void; write<T>(work: () => Promise<T>): Promise<T>; loadUpload?(ref: string): Promise<UploadPayload> };
type Native = {
  timeout: number;
  run<T>(signal: AbortSignal | undefined, work: (action: Action) => Promise<T>, deadlineMs?: number): Promise<T>;
  tab(tabId: number): { page: Page; generation(): string; hasDialog(): boolean; newRef(): string };
};
type NativeTab = ReturnType<Native['tab']>;
type Observation = { proof: JSHandle<CnblogsDom>; probe: CnblogsProbe; url: string; generation: string; editorId?: string };
type Ready = Observation & { tabId: number; probe: CnblogsEditorProbe; creation: CreationWitness };
type Target = Observation & { tabId: number; ref: string };
const ports = new WeakMap<BrowserConnection, CnblogsPublishingPort>();
const dispose = (handle?: JSHandle | null) => handle?.dispose().catch(() => {});
const failure = (code: string, message: string) => new CapyBrowserError(code, message);
const different = () => failure('publication_editor_content_mismatch', '博客园编辑器、账号或原稿已变化，请重新核对。');
const invalidImage = () => failure('publication_media_unverified', '博客园未能核对素材文件或上传后插入的图片链接。');

function stillHere(tab: NativeTab, previous: Pick<Observation, 'url' | 'generation'>) {
  return !tab.page.isClosed() && !tab.hasDialog() && tab.page.url() === previous.url && tab.generation() === previous.generation;
}

async function read(tab: NativeTab, retryCreation?: CreationWitness): Promise<Observation> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const url = tab.page.url();
    const site = new URL(url);
    const generation = tab.generation();
    const editorId = cnblogsNewEditorPostId(url) ?? undefined;
    if (tab.hasDialog() || site.origin !== 'https://i.cnblogs.com' || site.username || site.password || site.search || site.hash ||
        !editorId && !/^\/posts(?:\/edit)?\/?$/.test(site.pathname)) {
      throw failure('identity_wrong_site', '请打开博客园原账号后台的随笔编辑器或随笔列表。');
    }
    const proof = await tab.page.mainFrame().evaluateHandle<CnblogsDom | null>(CNBLOGS_PUBLISHING_PROBE);
    let keep = false;
    try {
      const handle = await proof.getProperty('data');
      const data = await handle.jsonValue().finally(() => dispose(handle));
      if (data?.url === url && stillHere(tab, { url, generation })) {
        keep = true;
        return { proof: proof as JSHandle<CnblogsDom>, probe: { ...data, observedAt: Date.now() }, url, generation, editorId };
      }
      // A native auto-save can change the URL during the DOM snapshot. Only an
      // already witnessed creation permits a fresh read, never another edit.
      if (!retryCreation || tab.hasDialog() || ![data?.url, tab.page.url()].some(value => {
        const id = value && cnblogsNewEditorPostId(value);
        return id && (!editorId || id === editorId) && retryCreation.matches(id);
      })) throw different();
    } finally { if (!keep) await dispose(proof); }
  }
  throw different();
}

async function field(observed: Observation, name: 'title' | 'body' | 'control') {
  const handle = await observed.proof.getProperty(name);
  const element = handle.asElement() as ElementHandle<Element> | null;
  if (!element) await dispose(handle);
  return element;
}

function matchesDraft(probe: CnblogsProbe, authorId: string, title: string, body: string): probe is CnblogsEditorProbe {
  return probe.kind === 'editor' && !probe.blocking && probe.authorId === authorId && probe.title === title && probe.body === body;
}

function creationPayload(request: Request, expectedTitle: string, expectedBody: string) {
  const payload = request.postDataBuffer();
  if (!payload?.length || payload.length > 400_000) return false;
  const type = request.headers()['content-type']?.split(';')[0]?.trim().toLowerCase();
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(payload);
  let entries: [string, unknown][];
  if (type === 'application/json') {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    entries = Object.entries(parsed);
  } else if (type === 'application/x-www-form-urlencoded') {
    entries = [...new URLSearchParams(raw)];
  } else return false;
  const fields = new Map<string, unknown>();
  for (const [key, value] of entries) {
    const name = key.toLowerCase();
    if (fields.has(name)) return false;
    fields.set(name, value);
  }
  const bodyKeys = ['body', 'content', 'markdown', 'postbody'].filter(key => fields.has(key));
  if (bodyKeys.length !== 1 || fields.get('title') !== expectedTitle ||
      ['id', 'postid', 'draftid'].some(key => fields.has(key) && fields.get(key) !== '' && fields.get(key) !== null)) return false;
  const markdown = fields.get(bodyKeys[0]);
  return typeof markdown === 'string' && markdown.replace(/\r\n/g, '\n') === expectedBody;
}

function watchCreation(page: Page, previousArticleIds: readonly string[], title: string) {
  const frame = page.mainFrame(), previous = new Set(previousArticleIds);
  const requests = new Set<Request>();
  const origin = 'https://i.cnblogs.com';
  let expectedBody: string | undefined, ambiguous = false, createdId: string | undefined;
  const request = (current: Request) => {
    if (expectedBody === undefined || current.method() !== 'POST' || current.redirectedFrom()) return;
    try {
      const site = new URL(current.url());
      if (site.origin !== origin || site.username || site.password || current.frame() !== frame ||
          !creationPayload(current, title, expectedBody)) return;
      if (requests.size >= 64) { ambiguous = true; return; }
      requests.add(current);
    } catch { /* Requests in a worker or other origin cannot prove this draft. */ }
  };
  const fail = (current: Request) => { requests.delete(current); };
  const response = (result: Response) => {
    if (!requests.delete(result.request()) || result.status() !== 201) return;
    const location = result.headers().location;
    if (!location) return;
    try {
      const id = cnblogsNewEditorPostId(new URL(location, result.url()).href);
      if (!id) return;
      if (createdId || previous.has(id)) { ambiguous = true; return; }
      createdId = id;
    } catch { /* Invalid Location is not creation evidence. */ }
  };
  function stop() {
    page.off('request', request);
    page.off('requestfailed', fail);
    page.off('response', response);
    page.off('close', stop);
    requests.clear();
  }
  page.on('request', request);
  page.on('requestfailed', fail);
  page.on('response', response);
  page.once('close', stop);
  return { expectBody: (value: string) => { expectedBody = value; },
    matches: (id: string) => !ambiguous && requests.size === 0 && createdId === id, stop };
}
type CreationWitness = ReturnType<typeof watchCreation>;

async function matchesOriginal(current: Observation, original: Observation, creation: CreationWitness) {
  if (current.editorId && !creation.matches(current.editorId)) return false;
  const sameDocument = current.url === original.url && current.generation === original.generation;
  const autoSaved = !original.editorId && !!current.editorId;
  return (sameDocument || autoSaved) && await original.proof.evaluate(sameCnblogsEditor, current.proof).catch(() => false);
}

async function readUploadedImage(tab: NativeTab, original: Observation, authorId: string, uploaded: readonly CnblogsUploadedImage[],
  check: () => void, timeout: number, signal?: AbortSignal): Promise<{ editor: Observation; markdown: string }> {
  const expires = performance.now() + timeout;
  do {
    check();
    if (!stillHere(tab, original)) throw different();
    const next = await read(tab);
    let keep = false;
    try {
      const probe = next.probe;
      if (probe.kind !== 'editor' || probe.authorId !== authorId || probe.title || !stillHere(tab, original) ||
          !await original.proof.evaluate(sameCnblogsEditor, next.proof)) throw different();
      const lines = probe.body.split('\n').map(line => line.trim()).filter(Boolean);
      const markdown = lines[uploaded.length];
      const url = markdown && cnblogsUploadedImageUrl(markdown);
      if (!probe.blocking && url && lines.length === uploaded.length + 1 &&
          uploaded.every((image, index) => lines[index] === image.markdown && cnblogsUploadedImageUrl(image.markdown) !== url)) {
        keep = true;
        return { editor: next, markdown };
      }
    } finally { if (!keep) await dispose(next.proof); }
    await delay(75, undefined, { signal });
  } while (performance.now() < expires);
  throw invalidImage();
}

export function cnblogsPublishingPort(connection: BrowserConnection): CnblogsPublishingPort {
  const port = ports.get(connection);
  if (!port) throw failure('publishing_driver_unavailable', '当前浏览器没有受控博客园取证能力。');
  return port;
}

/** Only native PageTools installs the scoped controls and fresh document handles. */
export function attachCnblogsPublishingPort(connection: BrowserConnection, native: Native) {
  let target: Target | undefined;
  let prepared: Ready | undefined;
  let submissionSpent = false;
  const options = { timeout: native.timeout, noWaitAfter: true };
  const clearTarget = () => { void dispose(target?.proof); target = undefined; };
  const clearPrepared = () => { prepared?.creation.stop(); void dispose(prepared?.proof); prepared = undefined; };
  // A same-document auto-save can invalidate browser refs but keep the editor DOM.
  // The independent document handle is revalidated before a ref can be issued again.
  const clear = (tabId: number) => { if (target?.tabId === tabId) clearTarget(); };

  function project(current: Observation, probe: CnblogsEditorProbe, uploadedImages?: readonly CnblogsUploadedImage[]): CnblogsEditorProbe {
    return { ...probe, ...(current.editorId ? { draftId: current.editorId } : {}), ...(uploadedImages?.length ? { uploadedImages } : {}) };
  }

  const port: CnblogsPublishingPort = {
    inspect(tabId, signal) {
      return native.run(signal, async action => {
        const tab = native.tab(tabId);
        clear(tabId);
        const current = await read(tab, prepared?.tabId === tabId ? prepared.creation : undefined);
        let kept = false;
        try {
          const { probe } = current;
          if (submissionSpent || probe.kind !== 'editor' || prepared?.tabId !== tabId) return { probe };
          const frozen = prepared.probe;
          if (!matchesDraft(probe, frozen.authorId, frozen.title, frozen.body) || !await matchesOriginal(current, prepared, prepared.creation)) {
            clearPrepared();
            return { probe };
          }
          const finalProbe = project(current, probe, frozen.uploadedImages);
          if (!probe.finalLabel || probe.finalLabel === '发布草稿' && !finalProbe.draftId) return { probe: finalProbe };
          action.check();
          if (!stillHere(tab, current)) throw different();
          const ref = tab.newRef();
          clearTarget();
          target = { ...current, tabId, ref };
          kept = true;
          // Observe and freeze a delayed, same-document auto-save ID once proven.
          if (!prepared.editorId && finalProbe.draftId) {
            prepared.editorId = finalProbe.draftId;
            prepared.url = current.url;
            prepared.generation = current.generation;
          }
          return { probe: finalProbe, finalRef: ref };
        } finally { if (!kept) await dispose(current.proof); }
      });
    },
    async prepareDraft(tabId, { authorId, draft, beforeMutation, assertWriteWindow, previousArticleIds = [] }, signal) {
      const title = draft.title, source = draft.body.replace(/\r\n/g, '\n'), refs = draft.imageRefs ?? [];
      if (!CNBLOGS_AUTHOR_ID.test(authorId) || !validatePublicationDraft('cnblogs', draft).ok || [...title].length > 100 ||
          source.length > 50_000 || title !== title.trim() || /[\u0000-\u001f\u007f\u2028\u2029]/.test(title) ||
          /[\u0000\r]/.test(source) || !title.isWellFormed() || !source.isWellFormed()) {
        throw failure('publishing_driver_unsupported', '博客园准备仅支持原账号 Markdown 随笔和已授权的正文配图。');
      }
      const uploadTimeout = Math.min(native.timeout * 3, 30_000);
      const deadline = refs.length ? native.timeout + 5000 + refs.length * uploadTimeout : undefined;
      let guardFailure: { error: unknown } | undefined;
      const checkWindow = () => { try { assertWriteWindow?.(); } catch (error) { guardFailure = { error }; throw error; } };
      const guard = async () => {
        try { await beforeMutation(); } catch (error) { guardFailure = { error }; throw error; }
        checkWindow();
      };
      try {
        return await native.run(signal, async action => {
          if (submissionSpent) throw different();
          const tab = native.tab(tabId);
          clearTarget();
          clearPrepared();
          let current = await read(tab);
          const creation = watchCreation(tab.page, previousArticleIds, title);
          let kept = false;
          try {
            if (current.editorId || !matchesDraft(current.probe, authorId, '', '')) throw different();
            action.check();
            await tab.page.bringToFront();
            const uploaded: CnblogsUploadedImage[] = [];
            const checkEditor = async () => {
              const fresh = await read(tab);
              try {
                if (!stillHere(tab, current) || fresh.editorId && !creation.matches(fresh.editorId) ||
                    !await current.proof.evaluate(sameCnblogsProof, fresh.proof)) throw different();
              } finally { await dispose(fresh.proof); }
              checkWindow();
            };
            const files: UploadPayload[] = [];
            let bytes = 0;
            for (const ref of refs) {
              action.check();
              const file = await action.loadUpload?.(ref);
              if (!Buffer.isBuffer(file?.buffer) || !isCnblogsImageFile(file.mimeType, file.buffer.length) ||
                  !isStaticJpegOrPng(file) || (bytes += file.buffer.length) > ASSET_MAX_BATCH_BYTES) throw invalidImage();
              files.push({ ...file, name: `jaryn-image-${files.length + 1}.${file.mimeType === 'image/png' ? 'png' : 'jpg'}` });
            }
            for (const [index, file] of files.entries()) {
              await guard();
              const element = await field(current, 'body');
              if (!element) throw different();
              try {
                if (!await pasteEditorImage(element, file, async work => {
                  await checkEditor();
                  return action.write(work);
                })) throw invalidImage();
              } finally { await dispose(element); }
              const receipt = await readUploadedImage(tab, current, authorId, uploaded, action.check, uploadTimeout, signal);
              await dispose(current.proof);
              current = receipt.editor;
              uploaded.push({ ref: refs[index], markdown: receipt.markdown });
            }
            const body = cnblogsPublicationBody(source, refs, uploaded);
            if (body === null) throw invalidImage();
            // The upload snippets are temporary. With images, write the final body before the
            // title so an auto-save cannot be bound to an intermediate image-only document.
            const fields = refs.length ? ['body', 'title'] as const : ['title', 'body'] as const;
            for (const name of fields) {
              if (current.probe.kind !== 'editor') throw different();
              const expectedTitle = name === 'title' ? title : current.probe.title;
              const expectedBody = name === 'body' ? body : current.probe.body;
              await guard();
              const element = await field(current, name);
              if (!element) throw different();
              try {
                const result = await fillEditorInput(tab.page, element, {
                  text: name === 'title' ? title : body, mode: 'replace', method: 'insert_text', timeoutMs: native.timeout,
                  check: action.check, write: async work => {
                    await checkEditor();
                    return action.write(() => { creation.expectBody(expectedBody); return work(); });
                  },
                });
                if (!result.ok) throw different();
              } finally { await dispose(element); }
              const after = await read(tab, creation);
              if (!matchesDraft(after.probe, authorId, expectedTitle, expectedBody) || !await matchesOriginal(after, current, creation)) {
                await dispose(after.proof);
                throw different();
              }
              await dispose(current.proof);
              current = after;
            }
            if (!matchesDraft(current.probe, authorId, title, body)) throw different();
            const probe = project(current, current.probe, uploaded);
            prepared = { ...current, tabId, probe, creation };
            kept = true;
            return probe;
          } finally { if (!kept) { creation.stop(); await dispose(current.proof); } }
        }, deadline);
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
          const original = prepared;
          if (submissionSpent || previous?.tabId !== tabId || previous.ref !== ref || original?.tabId !== tabId) return 'not_dispatched';
          target = undefined;
          try {
            const tab = native.tab(tabId);
            if (!stillHere(tab, previous)) return 'not_dispatched';
            const control = await field(previous, 'control');
            if (!control) return 'not_dispatched';
            try {
              action.check();
              await tab.page.bringToFront();
              await control.click({ ...options, trial: true });
              const current = await read(tab);
              try {
                const { probe } = current;
                const frozen = original.probe;
                if (!matchesDraft(probe, frozen.authorId, frozen.title, frozen.body) || !stillHere(tab, previous) ||
                    current.editorId && !original.creation.matches(current.editorId) ||
                    !await previous.proof.evaluate(sameCnblogsProof, current.proof) || !verify(project(current, probe))) return 'not_dispatched';
                const gate = await control.evaluateHandle(armCnblogsClick, { proof: current.proof, timeout: native.timeout });
                try {
                  if (await gate.evaluate(listener => listener?.status()) !== 'waiting') return 'not_dispatched';
                  action.check();
                  await beforeClick?.();
                  submissionSpent = true;
                  if (!stillHere(tab, current) || current.editorId && !original.creation.matches(current.editorId) ||
                      !await gate.evaluate(listener => listener?.arm())) return 'not_dispatched';
                  if (current.editorId && !original.creation.matches(current.editorId)) return 'not_dispatched';
                  await action.write(() => { dispatching = true; return control.click(options); });
                  return await gate.evaluate(listener => listener?.status()) === 'allowed' ? 'verified_dispatch' : 'unknown';
                } finally {
                  await gate.evaluate(listener => listener?.release()).catch(() => {});
                  await dispose(gate);
                }
              } finally { await dispose(current.proof); }
            } finally { await dispose(control); }
          } finally { if (submissionSpent) clearPrepared(); await dispose(previous.proof); }
        });
      } catch { return dispatching ? 'unknown' : 'not_dispatched'; }
    },
  };
  ports.set(connection, port);
  return clear;
}
