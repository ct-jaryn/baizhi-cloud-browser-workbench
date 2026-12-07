import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle, JSHandle, Page, Response } from 'playwright-core';
import { isMediumImageFile, isMediumImageSelection, isMediumPublishedListUrl, MEDIUM_AUTHOR_ID, mediumPersonalStoryUrl, mediumSavedEditorId, mediumSiteIssueLabels } from '../contracts/publishing-settings.ts';
import { validatePublicationDraft } from '../domain/publishing/submission.ts';
import type { PublicationDraft } from '../domain/publishing/submission.ts';
import { ASSET_MAX_BATCH_BYTES, isStaticJpegOrPng } from '../domain/assets/file.ts';
import { verifyMountedPublishingImage } from './baijiahao-cover.ts';
import type { UploadPayload } from './connection.ts';
import { CapyBrowserError } from './capybrowser.ts';
import type { BrowserConnection } from './connection.ts';
import { armMediumClick, MEDIUM_DRAFTS_URL, MEDIUM_EDITOR_URL, MEDIUM_IMAGE_HOSTS, MEDIUM_LIST_URL, MEDIUM_PUBLISHING_PROBE, sameMediumFields, sameMediumProof,
  stageMediumInput } from './medium-publishing-probe.ts';
import type { MediumDom, MediumEditorProbe, MediumProbe } from './medium-publishing-probe.ts';

export { MEDIUM_EDITOR_URL, MEDIUM_LIST_URL };
export { mediumPersonalStoryUrl } from '../contracts/publishing-settings.ts';
export type { MediumEditorProbe, MediumFinalLabel, MediumListProbe, MediumProbe, MediumReceiptProbe } from './medium-publishing-probe.ts';

export type MediumDispatchResult = 'verified_dispatch' | 'not_dispatched' | 'unknown';
export interface MediumPublishingPort {
  prepareDraft(input: { authorId: string; draft: PublicationDraft; beforeMutation(): Promise<void>;
    assertWriteWindow?(): void }, signal?: AbortSignal): Promise<{ tabId: number; probe: MediumEditorProbe }>;
  inspect(tabId: number, signal?: AbortSignal, imageRefs?: readonly string[]):
    Promise<{ probe: MediumProbe; finalRef?: string; observedImageRefs?: readonly string[] }>;
  dispatch(tabId: number, ref: string, verify: (editor: MediumEditorProbe) => boolean, signal?: AbortSignal,
    beforeClick?: () => Promise<void>): Promise<MediumDispatchResult>;
}

type Action = { check(): void; write<T>(operation: () => Promise<T>): Promise<T>; loadUpload?(ref: string): Promise<UploadPayload> };
type Native = {
  timeout: number;
  run<T>(signal: AbortSignal | undefined, work: (action: Action) => Promise<T>, deadlineMs?: number): Promise<T>;
  tab(tabId: number): { page: Page; generation(): string; hasDialog(): boolean; newRef(): string };
  newTab(): Promise<number>;
};
type NativeTab = ReturnType<Native['tab']>;
type Readback = { proof: JSHandle<MediumDom>; probe: MediumProbe; url: string; generation: string };
type Target = Readback & { tabId: number; ref: string; imageRefs: readonly string[] };
const ports = new WeakMap<BrowserConnection, MediumPublishingPort>();
const dispose = (handle?: JSHandle | null) => handle?.dispose().catch(() => {});
const failure = (code: string, message: string) => new CapyBrowserError(code, message);
const different = () => failure('publication_editor_content_mismatch', 'Medium 编辑器、当前账号或原稿内容未通过核对。');
const saveUnverified = () => failure('publication_editor_not_ready', 'Medium 原草稿未取得可核对的创建与保存证据。');

function stillHere(tab: NativeTab, previous: Pick<Readback, 'url' | 'generation'>) {
  return !tab.page.isClosed() && !tab.hasDialog() && tab.page.url() === previous.url && tab.generation() === previous.generation;
}

async function read(tab: NativeTab): Promise<Readback> {
  const url = tab.page.url(), parsed = new URL(url), generation = tab.generation();
  if (tab.hasDialog() || parsed.origin !== 'https://medium.com' || parsed.username || parsed.password ||
      parsed.href !== parsed.origin + parsed.pathname && !isMediumPublishedListUrl(url)) {
    throw failure('identity_wrong_site', '请打开 Medium 原账号的编辑器或作品页。');
  }
  const proof = await tab.page.mainFrame().evaluateHandle<MediumDom | null>(MEDIUM_PUBLISHING_PROBE);
  try {
    const handle = await proof.getProperty('data');
    const data = await handle.jsonValue().finally(() => dispose(handle));
    if (!data || !stillHere(tab, { url, generation }) || (data.kind === 'article'
      ? mediumPersonalStoryUrl(url, data.authorId, data.articleId) !== data.url : data.url !== url)) throw different();
    return { proof: proof as JSHandle<MediumDom>, probe: { ...data, observedAt: Date.now() }, url, generation };
  } catch (error) { await dispose(proof); throw error; }
}

async function readForPreparation(tab: NativeTab, authorId: string, draftId: string) {
  const readback = await read(tab);
  const probe = readback.probe;
  if (probe.kind === 'editor' && probe.siteIssue && probe.authorId === authorId && probe.draftId === draftId &&
      mediumSavedEditorId(probe.url) === draftId) {
    await dispose(readback.proof);
    throw failure(probe.siteIssue, mediumSiteIssueLabels[probe.siteIssue]);
  }
  return readback;
}

async function field(observation: Readback, key: 'title' | 'tail' | 'control') {
  const value = await observation.proof.getProperty(key);
  const handle = value.asElement() as ElementHandle<Element> | null;
  if (!handle) await dispose(value);
  return handle;
}

function editor(probe: MediumProbe, authorId: string, draftId: string, title: string, body: string): probe is MediumEditorProbe {
  return probe.kind === 'editor' && !probe.blocking && probe.authorId === authorId && probe.draftId === draftId &&
    probe.title === title && probe.body === body && !probe.imageCount;
}

async function verifyMedia(tab: NativeTab, action: Action, current: Readback, refs: readonly string[]) {
  if (current.probe.kind !== 'editor' || !isMediumImageSelection(refs) || (current.probe.imageCount ?? 0) !== refs.length) return false;
  if (!refs.length) return true;
  if (!action.loadUpload) return false;
  let total = 0;
  for (const [index, ref] of refs.entries()) {
    action.check();
    const file = await action.loadUpload(ref);
    if (!Buffer.isBuffer(file?.buffer) || !isMediumImageFile(file.mimeType, file.buffer.length) || !isStaticJpegOrPng(file)) return false;
    total += file.buffer.length;
    if (total > ASSET_MAX_BATCH_BYTES || !stillHere(tab, current)) return false;
    const source = await current.proof.evaluate((proof, at) => proof.images?.[at]?.source, index);
    if (!source) return false;
    const handle = await current.proof.evaluateHandle((proof, at) => proof.images?.[at]?.node, index);
    try {
      const image = handle.asElement() as ElementHandle<Element> | null;
      if (!image || !await verifyMountedPublishingImage(tab.page, image, file, source, host => MEDIUM_IMAGE_HOSTS.includes(host))) return false;
    } finally { await dispose(handle); }
  }
  action.check();
  const fresh = await read(tab);
  try { return stillHere(tab, current) && await current.proof.evaluate(sameMediumProof, fresh.proof); }
  finally { await dispose(fresh.proof); }
}

async function freshRedirect(response: Response | null, page: Page) {
  if (!response?.ok()) return null;
  const id = mediumSavedEditorId(response.url());
  const request = response.request(), original = request.redirectedFrom();
  if (!id || page.url() !== response.url() || request.method() !== 'GET' || !request.isNavigationRequest() ||
      request.frame() !== page.mainFrame() || original?.method() !== 'GET' || original.redirectedFrom() ||
      original.url() !== MEDIUM_EDITOR_URL || !original.isNavigationRequest() || original.frame() !== page.mainFrame()) return null;
  const redirected = await original.response();
  if (!redirected || ![302,303,307].includes(redirected.status())) return null;
  const location = redirected.headers().location;
  return location && new URL(location, MEDIUM_EDITOR_URL).href === response.url() ? id : null;
}

function blockOtherFrameInput() {
  const stop = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation(); };
  window.addEventListener('beforeinput', stop, true);
  window.addEventListener('keydown', stop, true);
  return () => {
    window.removeEventListener('beforeinput', stop, true);
    window.removeEventListener('keydown', stop, true);
  };
}

type Key = 'text' | 'Enter' | 'Shift+Enter';
async function enterMedium(tab: NativeTab, current: Readback, handle: ElementHandle<Element>, key: Key,
  text: string, replace: boolean, action: Action, timeout: number, checkWindow: () => void, skipNativeTextCaret: boolean) {
  if (!stillHere(tab, current)) throw different();
  const gate = await handle.evaluateHandle(stageMediumInput, { proof: current.proof, replace, key, timeout, skipNativeTextCaret });
  const frames = new Set(tab.page.frames());
  const reports = await Promise.allSettled([...frames].filter(frame => frame !== tab.page.mainFrame())
    .map(frame => frame.evaluateHandle(blockOtherFrameInput)));
  const guards = reports.flatMap(item => item.status === 'fulfilled' ? [item.value] : []);
  try {
    if (guards.length !== reports.length || !await gate.evaluate(current => current?.ready()) ||
        tab.page.frames().some(frame => !frames.has(frame)) || !stillHere(tab, current)) throw different();
    checkWindow();
    await action.write(() => key === 'text' ? tab.page.keyboard.insertText(text) : tab.page.keyboard.press(key));
  } finally {
    await Promise.allSettled([
      gate.evaluate(current => current?.release()).finally(() => dispose(gate)),
      ...guards.map(async guard => { try { await guard.evaluate(stop => stop()); } finally { await dispose(guard); } }),
    ]);
  }
}

export function mediumPublishingPort(connection: BrowserConnection): MediumPublishingPort {
  const port = ports.get(connection);
  if (!port) throw failure('publishing_driver_unavailable', '当前浏览器没有受控 Medium 取证能力。');
  return port;
}

/** Only native PageTools can create the dedicated editor and target special controls. */
export function attachMediumPublishingPort(connection: BrowserConnection, native: Native) {
  let target: Target | undefined, submissionSpent = false;
  const options = { timeout: native.timeout, noWaitAfter: true };
  const clearTarget = () => { void dispose(target?.proof); target = undefined; };
  const clear = (tabId: number) => { if (target?.tabId === tabId) clearTarget(); };
  const mediaDeadline = Math.min(native.timeout * 3 + 5_000, 35_000);
  const port: MediumPublishingPort = {
    async prepareDraft({ authorId, draft, beforeMutation, assertWriteWindow }, signal) {
      const title = draft.title, body = draft.body.replace(/\r\n/g, '\n');
      const words = body.split(/(\n\n|\n)/).filter(Boolean);
      if (!MEDIUM_AUTHOR_ID.test(authorId) || !validatePublicationDraft('medium', draft).ok || !title.isWellFormed() || !body.isWellFormed() || title.trim() !== title ||
          Array.from(title).length > 200 || /[\x00-\x1f\x7f\u2028\u2029]/.test(title) || body.length > 50_000 ||
          /[\x00-\x09\x0b-\x1f\x7f\u2028\u2029]/.test(body) || words.length > 199) {
        throw failure('publishing_driver_unsupported', 'Medium 准备仅支持原账号纯文本原标题和分段正文。');
      }
      let guardFailure: { error: unknown } | undefined;
      const checkWindow = () => { try { assertWriteWindow?.(); } catch (error) { guardFailure = { error }; throw error; } };
      const verifyWrite = async () => {
        try { await beforeMutation(); } catch (error) { guardFailure = { error }; throw error; }
        checkWindow();
      };
      try {
        return await native.run(signal, async action => {
          if (submissionSpent) throw different();
          action.check();
          const tabId = await native.newTab(), tab = native.tab(tabId);
          if (tab.page.url() !== 'about:blank' || tab.hasDialog()) throw different();
          await tab.page.goto(MEDIUM_DRAFTS_URL, { timeout: native.timeout, waitUntil: 'domcontentloaded' });
          const before = await read(tab);
          let previous: string[];
          try {
            const path = new URL(before.url).pathname.replace(/\/$/, '');
            const ids = await before.proof.evaluate(value => value.draftIds);
            if (!['/me/stories/drafts','/me/stories'].includes(path) || before.probe.kind !== 'drafts' || !before.probe.ready ||
                before.probe.authorId !== authorId || !ids || !stillHere(tab,before)) throw saveUnverified();
            previous = ids;
          } finally { await dispose(before.proof); }
          await verifyWrite();
          action.check();
          if (!stillHere(tab,before)) throw different();
          // Visiting New Story can itself create a draft. It shares the write guard.
          const response = await action.write(() => tab.page.goto(MEDIUM_EDITOR_URL, { timeout: native.timeout, waitUntil: 'domcontentloaded' }));
          const draftId = await freshRedirect(response, tab.page);
          if (!draftId || previous.includes(draftId)) throw saveUnverified();
          action.check();
          await tab.page.bringToFront();
          let current = await readForPreparation(tab, authorId, draftId);
          try {
            if (!editor(current.probe, authorId, draftId, '', '') || current.probe.panelOpen) throw different();
            let expectedBody = '';
            let skipNativeTextCaret = false;
            const work = async (name: 'title' | 'tail', key: Key, value: string, replace: boolean, expectedTitle: string) => {
              await verifyWrite();
              const handle = await field(current, name);
              try {
                if (!handle) throw different();
                await enterMedium(tab, current, handle, key, value, replace, action, native.timeout, checkWindow, skipNativeTextCaret);
              } finally { await dispose(handle); }
              const next = await readForPreparation(tab, authorId, draftId);
              // Chromium uses a second trailing LF caret placeholder in a
              // pre-wrap graf. Allow it only immediately after our soft key.
              skipNativeTextCaret = key === 'Shift+Enter' && editor(next.probe, authorId, draftId, expectedTitle, expectedBody + '\n') &&
                await next.proof.evaluate(value => value.tail?.lastChild?.nodeType === 3 && value.tail.lastChild.textContent!.endsWith('\n'));
              if (!stillHere(tab, current) || !skipNativeTextCaret && !editor(next.probe, authorId, draftId, expectedTitle, expectedBody) ||
                  !await current.proof.evaluate(sameMediumFields, next.proof)) {
                await dispose(next.proof);
                throw different();
              }
              await dispose(current.proof);
              current = next;
            };
            await work('title', 'text', title, true, title);
            let paragraph = '';
            for (const token of words) {
              action.check();
              expectedBody += token;
              if (token === '\n\n') { await work('tail', 'Enter', '', false, title); paragraph = ''; }
              else if (token === '\n') { await work('tail', 'Shift+Enter', '', false, title); paragraph += token; }
              else { await work('tail', 'text', token, paragraph === '', title); paragraph += token; }
            }
            if (!editor(current.probe, authorId, draftId, title, body)) throw different();
            const wait = performance.now() + Math.min(native.timeout / 2, 3000);
            while (current.probe.kind === 'editor' && !current.probe.saved && performance.now() < wait) {
              await delay(80);
              action.check();
              const next = await readForPreparation(tab, authorId, draftId);
              if (!stillHere(tab, current) || !editor(next.probe, authorId, draftId, title, body)) {
                await dispose(next.proof);
                throw different();
              }
              await dispose(current.proof);
              current = next;
            }
            if (current.probe.kind !== 'editor' || !current.probe.saved || !stillHere(tab, current)) throw saveUnverified();
            // A read-only reload of this proved draft also checks that native
            // typing reached platform persistence before the session is parked.
            action.check();
            await tab.page.reload({ timeout: native.timeout, waitUntil: 'domcontentloaded' });
            const saved = await readForPreparation(tab, authorId, draftId);
            try {
              if (saved.url !== current.url || !editor(saved.probe, authorId, draftId, title, body) || !saved.probe.saved || saved.probe.panelOpen) {
                throw saveUnverified();
              }
              return { tabId, probe: saved.probe };
            } finally { await dispose(saved.proof); }
          } finally { await dispose(current.proof); }
        });
      } catch (error) {
        if (guardFailure) throw guardFailure.error;
        throw error;
      }
    },
    inspect(tabId, signal, imageRefs = []) {
      return native.run(signal, async action => {
        const tab = native.tab(tabId);
        clear(tabId);
        const current = await read(tab);
        let kept = false;
        try {
          const { probe } = current;
          if (submissionSpent || probe.kind !== 'editor' || !probe.saved || !probe.draftId || !probe.panelOpen ||
              !probe.publishable || !probe.finalLabel || !await current.proof.evaluate(value => Boolean(value.control)) ||
              !await verifyMedia(tab, action, current, imageRefs)) return { probe };
          action.check();
          if (!stillHere(tab, current)) throw different();
          const ref = tab.newRef();
          clearTarget();
          target = { ...current, tabId, ref, imageRefs: [...imageRefs] };
          kept = true;
          return { probe: { ...probe, observedAt: Date.now() }, finalRef: ref, ...(imageRefs.length ? { observedImageRefs: [...imageRefs] } : {}) };
        } finally { if (!kept) await dispose(current.proof); }
      }, imageRefs.length ? mediaDeadline : undefined);
    },
    async dispatch(tabId, ref, verify, signal, beforeClick) {
      const deadline = target?.ref === ref && target.imageRefs.length ? mediaDeadline : undefined;
      let dispatching = false;
      try {
        return await native.run(signal, async action => {
          const previous = target;
          if (submissionSpent || previous?.tabId !== tabId || previous.ref !== ref) return 'not_dispatched';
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
                if (probe.kind !== 'editor' || !probe.draftId || !probe.saved || !probe.publishable || !probe.finalLabel ||
                    !stillHere(tab, previous) || !await previous.proof.evaluate(sameMediumProof, current.proof) ||
                    !await verifyMedia(tab, action, current, previous.imageRefs) ||
                    !verify({ ...probe, observedAt: Date.now() })) return 'not_dispatched';
                const gate = await control.evaluateHandle(armMediumClick, { proof: current.proof, timeout: native.timeout });
                try {
                  if (await gate.evaluate(listener => listener?.status()) !== 'waiting') return 'not_dispatched';
                  action.check();
                  await beforeClick?.();
                  submissionSpent = true;
                  if (!stillHere(tab, current) || !await gate.evaluate(listener => listener?.arm())) return 'not_dispatched';
                  await action.write(() => { dispatching = true; return control.click(options); });
                  return await gate.evaluate(listener => listener?.status()) === 'allowed' ? 'verified_dispatch' : 'unknown';
                } finally {
                  await gate.evaluate(listener => listener?.release()).catch(() => {});
                  await dispose(gate);
                }
              } finally { await dispose(current.proof); }
            } finally { await dispose(control); }
          } finally { await dispose(previous.proof); }
        }, deadline);
      } catch { return dispatching ? 'unknown' : 'not_dispatched'; }
    },
  };
  ports.set(connection, port);
  return clear;
}
