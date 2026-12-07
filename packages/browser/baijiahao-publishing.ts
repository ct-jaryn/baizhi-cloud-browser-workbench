import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle, Frame, JSHandle, Page } from 'playwright-core';
import { BAIJIAHAO_AUTHOR_ID, baijiahaoCoverRefs, baijiahaoDispatchArticleId, isBaijiahaoEditorUrl, isBaijiahaoImageSelection,
  isBaijiahaoListUrl } from '../contracts/publishing-settings.ts';
import { ASSET_MAX_BYTES } from '../domain/assets/file.ts';
import { validatePublicationDraft } from '../domain/publishing/submission.ts';
import type { PublicationDraft } from '../domain/publishing/submission.ts';
import { isStaticBaijiahaoAsset, verifyBaijiahaoCover, verifyBaijiahaoMedia } from './baijiahao-cover.ts';
import { armBaijiahaoClick, armBaijiahaoRetype, BAIJIAHAO_PUBLISHING_PROBE, sameBaijiahaoEditor, sameBaijiahaoProof } from './baijiahao-publishing-probe.ts';
import type { BaijiahaoDom, BaijiahaoEditorProbe, BaijiahaoProbe } from './baijiahao-publishing-probe.ts';
import { CapyBrowserError } from './capybrowser.ts';
import type { BrowserConnection, UploadPayload } from './connection.ts';
import { fillEditorInput } from './editor-input.ts';

export { BAIJIAHAO_EDITOR_URL, BAIJIAHAO_LIST_URL } from './baijiahao-publishing-probe.ts';
export type { BaijiahaoDispatchProbe, BaijiahaoEditorProbe, BaijiahaoListProbe, BaijiahaoProbe } from './baijiahao-publishing-probe.ts';
export type BaijiahaoDispatchResult = 'verified_dispatch'|'not_dispatched'|'unknown';
export interface BaijiahaoPublishingPort {
  prepareDraft(tabId: number, input: { authorId: string; draft: PublicationDraft; beforeMutation(): Promise<void>;
    assertWriteWindow?(): void }, signal?: AbortSignal): Promise<BaijiahaoEditorProbe>;
  inspect(tabId: number, signal?: AbortSignal, options?: Partial<Media>): Promise<{ probe: BaijiahaoProbe; finalRef?: string }>;
  documentKey(tabId: number, signal?: AbortSignal): Promise<string>;
  dispatch(tabId: number, ref: string, verify: (editor: BaijiahaoEditorProbe) => boolean, signal?: AbortSignal,
    beforeClick?: () => Promise<void>): Promise<BaijiahaoDispatchResult>;
}

type Action = { check(): void; write<T>(operation: () => Promise<T>): Promise<T>; loadUpload?(id: string): Promise<UploadPayload> };
type Native = {
  timeout: number;
  run<T>(signal: AbortSignal | undefined, work: (action: Action) => Promise<T>): Promise<T>;
  tab(tabId: number): { page: Page; generation(): string; hasDialog(): boolean; newRef(): string };
};
type NativeTab = ReturnType<Native['tab']>;
type Observation = { proof: JSHandle<BaijiahaoDom>; data: BaijiahaoDom['data']; url: string; generation: string };
type Media = { coverRef: string; baijiahaoAdditionalCoverRefs?: readonly [string,string]; imageRefs?: readonly string[] };
type Target = Observation & { tabId: number; ref: string; media: Media };
type Field = 'title'|'frame'|'image'|'chooser'|'upload'|'confirm'|'control';
const ports = new WeakMap<BrowserConnection, BaijiahaoPublishingPort>();
const raster = /^image\/(?:jpeg|png|gif|webp|bmp)$/;
const assetId = /^[A-Za-z0-9_-]{1,160}$/;
const dispose = (handle?: JSHandle | null) => handle?.dispose().catch(() => {});
const failure = (code: string, message: string) => new CapyBrowserError(code, message);
const different = () => failure('publication_editor_content_mismatch', '百家号原账号、当前编辑器或原稿内容未通过核对。');
const editorWaiting = () => failure('publication_editor_not_ready', '百家号原稿尚未完成恢复、登记与保存核验。');
const badCover = () => failure('publication_editor_media_unverified', '百家号封面或正文配图与授权素材未通过核对。');

function stillHere(tab: NativeTab, previous: Pick<Observation,'url'|'generation'>) {
  return !tab.page.isClosed() && !tab.hasDialog() && tab.page.url() === previous.url && tab.generation() === previous.generation;
}

async function read(tab: NativeTab, allowDispatchReceipt = false): Promise<Observation> {
  const url = tab.page.url(), generation = tab.generation();
  const clue = allowDispatchReceipt ? baijiahaoDispatchArticleId(url) : null;
  if (tab.hasDialog() || !clue && !isBaijiahaoEditorUrl(url) && !isBaijiahaoListUrl(url)) {
    throw failure('identity_wrong_site', '请在百家号原账号的图文编辑器或内容管理页核对。');
  }
  const proof = await tab.page.mainFrame().evaluateHandle<BaijiahaoDom | null>(BAIJIAHAO_PUBLISHING_PROBE(clue));
  try {
    const handle = await proof.getProperty('data');
    const data = await handle.jsonValue().finally(() => dispose(handle));
    if (!data || data.url !== url || !stillHere(tab, { url, generation })) throw different();
    return { proof: proof as JSHandle<BaijiahaoDom>, data: { ...data, observedAt: Date.now() }, url, generation };
  } catch (error) { await dispose(proof); throw error; }
}

async function field(observed: Observation, name: Field) {
  const value = await observed.proof.getProperty(name);
  const target = value.asElement() as ElementHandle<Element> | null;
  if (!target) await dispose(value);
  return target;
}

async function bodyElement(observed: Observation) {
  if (observed.data.kind !== 'editor') return null;
  const iframe = await field(observed, 'frame');
  if (!iframe) return null;
  try {
    const frame = await iframe.contentFrame();
    if (!frame || frame.isDetached() || frame.url() !== observed.data.contentFrameUrl) return null;
    const body = await frame.$('body[contenteditable="true"]');
    return body ? { body: body as ElementHandle<Element>, frame } : null;
  } finally { await dispose(iframe); }
}

function exact(data: Observation['data'], authorId: string, title: string, body: string, allowTriple: boolean): data is Extract<Observation['data'], {kind:'editor'}> {
  return data.kind === 'editor' && !data.blocking && data.contentFrameVerified === true && data.authorId === authorId &&
    data.title === title && data.body === body && !data.bodyImageCount && (data.single || allowTriple && data.triple);
}

function project(data: Extract<Observation['data'], {kind:'editor'}>, media?: Media, manual = false): BaijiahaoEditorProbe {
  const { saved, restored: _restored, wordCount: _words, coverReady: _ready, single, triple, coverCount,
    bodyImageCount, coverDialog, ...probe } = data;
  return { ...probe, ...(media ? { coverRef: media.coverRef,
    ...(media.baijiahaoAdditionalCoverRefs ? { baijiahaoAdditionalCoverRefs: media.baijiahaoAdditionalCoverRefs } : {}),
    ...(media.imageRefs?.length ? { bodyImageRefs: media.imageRefs } : {}) } : {}),
    ...(manual ? { requiresManualMedia: true as const } : {}),
    blocking: probe.blocking || !saved || !(single || triple) || coverDialog || Boolean((coverCount || bodyImageCount) && !media) };
}

function extendedMedia(media: Media) {
  return Boolean(media.baijiahaoAdditionalCoverRefs || media.imageRefs?.length);
}

async function approvedUpload(action: Action, id: string, staticOnly = false) {
  if (!assetId.test(id) || !action.loadUpload) throw badCover();
  action.check();
  const file = await action.loadUpload(id);
  if (!file?.name || /[/\\\u0000]/.test(file.name) || !raster.test(file.mimeType) || !Buffer.isBuffer(file.buffer) ||
      !file.buffer.length || file.buffer.length > ASSET_MAX_BYTES || staticOnly && !isStaticBaijiahaoAsset(file)) throw badCover();
  return file;
}

function matchesFile(observed: Observation, file: UploadPayload) {
  const want = { name: file.name, size: file.buffer.length, mime: file.mimeType, digest: createHash('sha256').update(file.buffer).digest('hex') };
  return observed.proof.evaluate(async (proof, expected) => {
    const actual = proof.files?.length === 1 ? proof.files[0] : null;
    if (!actual || actual.name !== expected.name || actual.type !== expected.mime || actual.size !== expected.size) return false;
    const bytes = await crypto.subtle.digest('SHA-256', await actual.arrayBuffer());
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('') === expected.digest;
  }, want).catch(() => false);
}

async function pixels(tab: NativeTab, observed: Observation, file: UploadPayload) {
  const image = await field(observed, 'image');
  if (!image) return false;
  try { return await verifyBaijiahaoCover(image, file) && stillHere(tab, observed); }
  finally { await dispose(image); }
}

async function currentProof(tab: NativeTab, expected: Observation) {
  if (!stillHere(tab, expected)) return false;
  const found = await read(tab);
  try { return stillHere(tab, expected) && await expected.proof.evaluate(sameBaijiahaoProof, found.proof); }
  finally { await dispose(found.proof); }
}

async function mediaMatches(tab: NativeTab, current: Observation, action: Action, media: Media) {
  const { data } = current;
  const covers = baijiahaoCoverRefs(media.coverRef, media.baijiahaoAdditionalCoverRefs);
  const inline = media.imageRefs ?? [];
  if (data.kind !== 'editor' || data.blocking || !data.coverReady || data.coverDialog ||
      data.coverCount !== covers.length || data.bodyImageCount !== inline.length ||
      !(covers.length === 1 ? data.single : data.triple)) return false;
  if (!extendedMedia(media)) {
    return await pixels(tab, current, await approvedUpload(action, media.coverRef)) && await currentProof(tab, current);
  }
  for (const [role, refs, name] of [['cover', covers, 'coverImages'], ['body', inline, 'bodyImages']] as const) {
    const images = await current.proof.getProperty(name);
    try {
      for (const [index, ref] of refs.entries()) {
        const handle = await images.getProperty(String(index));
        try {
          const image = handle.asElement() as ElementHandle<Element> | null;
          if (!image || !await verifyBaijiahaoMedia(tab.page, image, await approvedUpload(action, ref, true), role)) return false;
        } finally { await dispose(handle); }
      }
    } finally { await dispose(images); }
  }
  return await currentProof(tab, current);
}

async function nativeDocumentKey(tab: NativeTab, original: Observation) {
  const scope = original.data;
  if (scope.kind !== 'editor' || scope.blocking || scope.contentFrameVerified !== true || !scope.authorId) throw different();
  const session = await tab.page.context().newCDPSession(tab.page);
  const collect = async () => {
    const [{ targetInfo }, { frameTree }] = await Promise.all([session.send('Target.getTargetInfo'), session.send('Page.getFrameTree')]);
    const matching = frameTree.childFrames?.filter(node => node.frame.url === scope.contentFrameUrl) ?? [];
    if (targetInfo.type !== 'page' || !targetInfo.targetId || frameTree.frame.url !== original.url ||
        !frameTree.frame.id || !frameTree.frame.loaderId || matching.length !== 1 || !matching[0].frame.id || !matching[0].frame.loaderId) {
      throw different();
    }
    return JSON.stringify([targetInfo.targetId, frameTree.frame.id, frameTree.frame.loaderId, matching[0].frame.id, matching[0].frame.loaderId]);
  };
  try {
    const first = await collect();
    if (!await currentProof(tab, original) || await collect() !== first || !stillHere(tab, original)) throw different();
    return `baijiahao_${createHash('sha256').update(first).digest('hex')}`;
  } finally { await session.detach().catch(() => {}); }
}

function blockForeignKeys() {
  const stop = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation(); };
  const release = () => {
    clearTimeout(timer);
    window.removeEventListener('beforeinput', stop, true);
    window.removeEventListener('keydown', stop, true);
  };
  const timer = setTimeout(release, 45_000);
  window.addEventListener('beforeinput', stop, true);
  window.addEventListener('keydown', stop, true);
  return release;
}

async function retypeRegistered(tab: NativeTab, observed: Observation, frame: Frame, body: ElementHandle<Element>, source: string,
  action: Action, beforeChunk: () => Promise<void>, assertWriteWindow: () => void) {
  const characters = Array.from(source);
  if (characters.length > 2500 || !await currentProof(tab, observed)) throw editorWaiting();
  const session = await tab.page.context().newCDPSession(tab.page);
  const frames = new Set(tab.page.frames());
  const guards = await Promise.allSettled([...frames].filter(other => other !== frame).map(other => other.evaluateHandle(blockForeignKeys)));
  const activeGuards = guards.flatMap(guard => guard.status === 'fulfilled' ? [guard.value] : []);
  let target: JSHandle<{ ready(): boolean; complete(): boolean; cancel(): void } | null> | undefined;
  try {
    if (activeGuards.length !== guards.length || !await currentProof(tab, observed)) throw different();
    target = await body.evaluateHandle(armBaijiahaoRetype, { address: observed.url, authorId: observed.data.authorId, source });
    for (let offset = 0; offset < characters.length; offset += 32) {
      await beforeChunk();
      if (!stillHere(tab, observed) || frame.isDetached() || tab.page.frames().some(other => !frames.has(other)) ||
          !await target.evaluate(current => current?.ready())) throw different();
      await action.write(async () => {
        for (const char of characters.slice(offset, offset + 32)) {
          action.check(); assertWriteWindow();
          const press = char === '\n' ? { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' } : { key: char, text: char };
          await session.send('Input.dispatchKeyEvent', { type: 'keyDown', ...press });
          await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: press.key,
            ...(press.code ? { code: press.code, windowsVirtualKeyCode: 13 } : {}) });
        }
      });
    }
    if (!await target.evaluate(value => value?.complete())) throw different();
  } finally {
    await Promise.allSettled([session.detach(), target?.evaluate(current => current?.cancel()).finally(() => dispose(target)),
      ...activeGuards.map(async guard => { try { await guard.evaluate(stop => stop()); } finally { await dispose(guard); } })]);
  }
}

export function baijiahaoPublishingPort(connection: BrowserConnection): BaijiahaoPublishingPort {
  const port = ports.get(connection);
  if (!port) throw failure('publishing_driver_unavailable', '当前浏览器没有受控百家号取证能力。');
  return port;
}

export function attachBaijiahaoPublishingPort(connection: BrowserConnection, native: Native) {
  let target: Target | undefined, submissionSpent = false;
  let dispatchedTab: number | undefined;
  const options = { timeout: native.timeout, noWaitAfter: true };
  const reset = () => { void dispose(target?.proof); target = undefined; };
  const clear = (tabId: number) => { if (target?.tabId === tabId) reset(); };

  async function clickPreparation(tab: NativeTab, observed: Observation, selector: 'chooser'|'confirm',
    action: Action, authorize: () => Promise<void>, checkWindow: () => void) {
    const button = await field(observed, selector);
    if (!button) throw badCover();
    try {
      await button.click({ ...options, trial: true });
      if (!await currentProof(tab, observed)) throw different();
      const gate = await button.evaluateHandle(armBaijiahaoClick, { proof: observed.proof, field: selector, timeout: native.timeout });
      try {
        if (await gate.evaluate(listener => listener?.status()) !== 'waiting') throw different();
        await authorize();
        if (!stillHere(tab, observed) || !await gate.evaluate(listener => listener?.arm())) throw different();
        checkWindow();
        await action.write(() => button.click(options));
        if (await gate.evaluate(listener => listener?.status()) !== 'allowed') throw badCover();
      } finally { await gate.evaluate(listener => listener?.release()).catch(() => {}); await dispose(gate); }
    } finally { await dispose(button); }
  }

  const port: BaijiahaoPublishingPort = {
    documentKey(tabId, signal) {
      return native.run(signal, async action => {
        const tab = native.tab(tabId), original = await read(tab);
        try { action.check(); return await nativeDocumentKey(tab, original); }
        finally { await dispose(original.proof); }
      });
    },
    async prepareDraft(tabId, { authorId, draft, beforeMutation, assertWriteWindow }, signal) {
      const title = draft.title, source = draft.body.replace(/\r\n/g, '\n');
      if (!BAIJIAHAO_AUTHOR_ID.test(authorId) || !validatePublicationDraft('baijiahao', draft).ok || !draft.coverRef ||
          !title.isWellFormed() || !source.isWellFormed() ||
          title !== title.trim() || /[\x00-\x1f\x7f\u2028\u2029]/.test(title) || /[\x00-\x09\x0b-\x1f\x7f]/.test(source) || source.length > 50000) {
        throw failure('publishing_driver_unsupported', '百家号准备需要原账号、纯文本正文和工作区授权封面。');
      }
      const { coverRef, baijiahaoAdditionalCoverRefs, imageRefs } = draft;
      const media = { coverRef, baijiahaoAdditionalCoverRefs, imageRefs };
      const manualMedia = extendedMedia(media);
      let guardFailure: { error: unknown } | undefined;
      const writeWindow = () => { try { assertWriteWindow?.(); } catch (error) { guardFailure = { error }; throw error; } };
      const authorize = async () => {
        try { await beforeMutation(); } catch (error) { guardFailure = { error }; throw error; }
        writeWindow();
      };
      try {
        return await native.run(signal, async action => {
          if (submissionSpent) throw different();
          const tab = native.tab(tabId);
          clear(tabId);
          const file = await approvedUpload(action, coverRef, manualMedia);
          if (manualMedia) {
            for (const ref of [...(baijiahaoAdditionalCoverRefs ?? []), ...(imageRefs ?? [])]) await approvedUpload(action, ref, true);
          }
          action.check();
          await tab.page.bringToFront();
          let current = await read(tab);
          try {
            const replace = async (next: Observation) => { await dispose(current.proof); current = next; };
            const advance = async (expectedTitle: string, expectedBody: string) => {
              const next = await read(tab);
              if (!exact(next.data, authorId, expectedTitle, expectedBody, manualMedia) || !stillHere(tab, current) ||
                  !await current.proof.evaluate(sameBaijiahaoEditor, next.proof)) {
                await dispose(next.proof);
                throw different();
              }
              await replace(next);
            };
            const waitUntil = async (predicate: () => boolean, expectedTitle: string, expectedBody: string, ms: number) => {
              const bound = performance.now() + ms;
              while (!predicate() && performance.now() < bound) {
                await delay(70);
                action.check();
                await advance(expectedTitle, expectedBody);
              }
              return predicate();
            };
            // The real editor restores an account-wide draft asynchronously.
            const restored = () => exact(current.data, authorId, '', '', manualMedia) && current.data.restored && !current.data.coverCount && !current.data.coverDialog;
            const readinessDeadline = performance.now() + Math.min(native.timeout, 2300);
            while (!restored() && performance.now() < readinessDeadline) {
              if (current.data.kind !== 'editor' || current.data.title || current.data.body || current.data.coverCount || current.data.bodyImageCount ||
                  current.data.authorId && current.data.authorId !== authorId || !stillHere(tab,current)) throw editorWaiting();
              action.check();
              await delay(75);
              await replace(await read(tab));
            }
            if (!restored()) throw editorWaiting();
            const input = async (target: ElementHandle<Element>, value: string) => {
              await authorize();
              const result = await fillEditorInput(tab.page, target, { text: value, mode: 'replace', method: 'insert_text', timeoutMs: native.timeout,
                check: action.check, write: async operation => {
                  if (!await currentProof(tab, current)) throw different();
                  writeWindow();
                  return action.write(operation);
                } });
              if (!result.ok) throw different();
            };
            const titleTarget = await field(current, 'title');
            if (!titleTarget) throw different();
            try { await input(titleTarget, title); } finally { await dispose(titleTarget); }
            await advance(title, '');
            const scope = await bodyElement(current);
            if (!scope) throw different();
            try { await input(scope.body, source); } finally { await dispose(scope.body); }
            await advance(title, source);
            if (!await waitUntil(() => current.data.kind === 'editor' && current.data.bodyRegistered, title, source, 1150)) {
              if (current.data.kind !== 'editor' || current.data.wordCount !== 0 || current.data.coverCount || current.data.coverDialog) throw editorWaiting();
              const retry = await bodyElement(current);
              if (!retry) throw different();
              try { await retypeRegistered(tab, current, retry.frame, retry.body, source, action, authorize, writeWindow); }
              finally { await dispose(retry.body); }
              await advance(title, source);
            }
            if (!await waitUntil(() => current.data.kind === 'editor' && current.data.bodyRegistered && current.data.saved, title, source, 1800)) {
              throw editorWaiting();
            }
            if (current.data.kind !== 'editor' || current.data.coverCount || current.data.bodyImageCount || current.data.coverDialog) throw badCover();
            if (manualMedia) return { ...project(current.data, undefined, true), documentKey: await nativeDocumentKey(tab, current) };
            await clickPreparation(tab, current, 'chooser', action, authorize, writeWindow);
            await advance(title, source);
            if (!await waitUntil(() => current.data.kind === 'editor' && current.data.coverDialog, title, source, 900)) throw badCover();
            const upload = await field(current, 'upload');
            if (!upload) throw badCover();
            try {
              const accepts = await upload.evaluate((node, media) => {
                if (!(node instanceof HTMLInputElement) || node.type !== 'file') return false;
                const masks = node.accept.toLowerCase().split(',').map(value => value.trim()).filter(Boolean);
                return !masks.length || masks.some(mask => mask === 'image/*' || mask === media.mime ||
                  mask.startsWith('.') && media.name.toLowerCase().endsWith(mask));
              }, { mime: file.mimeType, name: file.name });
              if (!accepts) throw badCover();
              await authorize();
              if (!await currentProof(tab, current)) throw different();
              writeWindow();
              await action.write(() => upload.setInputFiles(file, { timeout: native.timeout }));
              await advance(title, source);
              if (!await current.proof.evaluate((proof, selected) => proof.upload === selected, upload) || !await matchesFile(current, file)) throw badCover();
            } finally { await dispose(upload); }
            const confirmBy = performance.now() + 1200;
            while (!await current.proof.evaluate(proof => Boolean(proof.confirm)) && performance.now() < confirmBy) {
              await delay(70); action.check(); await advance(title, source);
            }
            if (!await matchesFile(current, file)) throw badCover();
            await clickPreparation(tab, current, 'confirm', action, authorize, writeWindow);
            await advance(title, source);
            if (!await waitUntil(() => current.data.kind === 'editor' && current.data.coverCount === 1 && current.data.coverReady && !current.data.coverDialog &&
                current.data.saved && current.data.bodyRegistered, title, source, 1800)) throw badCover();
            if (current.data.kind !== 'editor' || !await pixels(tab, current, file) || !await currentProof(tab, current)) throw badCover();
            return { ...project(current.data, media), documentKey: await nativeDocumentKey(tab, current) };
          } finally { await dispose(current.proof); }
        });
      } catch (error) { if (guardFailure) throw guardFailure.error; throw error; }
    },
    inspect(tabId, signal, { coverRef, baijiahaoAdditionalCoverRefs, imageRefs } = {}) {
      const media = coverRef && isBaijiahaoImageSelection(coverRef, baijiahaoAdditionalCoverRefs, imageRefs) ? {
        coverRef, baijiahaoAdditionalCoverRefs: baijiahaoAdditionalCoverRefs && structuredClone(baijiahaoAdditionalCoverRefs),
        imageRefs: imageRefs?.slice(),
      } : undefined;
      return native.run(signal, async action => {
        const tab = native.tab(tabId);
        clear(tabId);
        const current = await read(tab, dispatchedTab === tabId);
        let kept = false;
        try {
          if (current.data.kind !== 'editor') return { probe: current.data };
          const data = current.data;
          const verified = media && await mediaMatches(tab, current, action, media) ? media : undefined;
          const probe = project(data, verified);
          if (submissionSpent || !verified || probe.blocking || !probe.bodyRegistered ||
              !await current.proof.evaluate(proof => Boolean(proof.control))) return { probe };
          action.check();
          if (!stillHere(tab, current)) throw different();
          const ref = tab.newRef();
          reset();
          target = { ...current, tabId, ref, media: verified };
          kept = true;
          return { probe, finalRef: ref };
        } finally { if (!kept) await dispose(current.proof); }
      });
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
            const control = await field(previous, 'control');
            if (!control) return 'not_dispatched';
            try {
              action.check();
              await tab.page.bringToFront();
              await control.click({ ...options, trial: true });
              const current = await read(tab);
              try {
                if (current.data.kind !== 'editor' || !await previous.proof.evaluate(sameBaijiahaoProof, current.proof)) return 'not_dispatched';
                const gate = await control.evaluateHandle(armBaijiahaoClick, { proof: current.proof, field: 'control' as const, timeout: native.timeout });
                try {
                  if (await gate.evaluate(listener => listener?.status()) !== 'waiting' ||
                      !await mediaMatches(tab, current, action, previous.media) ||
                      !verify(project(current.data, previous.media))) return 'not_dispatched';
                  action.check();
                  await beforeClick?.();
                  submissionSpent = true;
                  if (!stillHere(tab, current) || !await gate.evaluate(listener => listener?.arm())) return 'not_dispatched';
                  await action.write(() => { dispatching = true; dispatchedTab = tabId; return control.click(options); });
                  const outcome = await gate.evaluate(listener => listener?.status());
                  if (outcome === 'blocked') dispatchedTab = undefined;
                  return outcome === 'allowed' ? 'verified_dispatch' : 'unknown';
                } finally { await gate.evaluate(listener => listener?.release()).catch(() => {}); await dispose(gate); }
              } finally { await dispose(current.proof); }
            } finally { await dispose(control); }
          } finally { await dispose(previous.proof); }
        });
      } catch { return dispatching ? 'unknown' : 'not_dispatched'; }
    },
  };
  ports.set(connection, port);
  return clear;
}
