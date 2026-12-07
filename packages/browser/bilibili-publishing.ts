import { createHash } from 'node:crypto';
import type { CDPSession, ElementHandle, JSHandle, Page } from 'playwright-core';
import { BILIBILI_AUTHOR_ID, bilibiliOpusId, isBilibiliBodyImageFile, isBilibiliBodyImageSelection, isBilibiliCoverFile,
  isBilibiliEditorUrl, isBilibiliListUrl } from '../contracts/publishing-settings.ts';
import type { PublicationDraft } from '../domain/publishing/submission.ts';
import type { BrowserConnection, UploadPayload } from './connection.ts';
import { CapyBrowserError } from './capybrowser.ts';
import { bilibiliBodyImageKey, verifyBilibiliBodyImage } from './bilibili-publishing-body-image.ts';
import type { BilibiliBodyImage } from './bilibili-publishing-body-image.ts';
import { BILIBILI_COVER_MAX_BYTES, verifyBilibiliCover } from './bilibili-publishing-cover.ts';
import { armBilibiliClick, BILIBILI_PUBLISHING_CONTROL, BILIBILI_PUBLISHING_PROBE, sameBilibiliProof } from './bilibili-publishing-probe.ts';
import type { BilibiliDom, BilibiliEditorData, BilibiliEditorProbe, BilibiliProbe } from './bilibili-publishing-probe.ts';
import { watchBilibiliCreate } from './bilibili-publishing-receipt.ts';

export { BILIBILI_EDITOR_FRAME_URL, BILIBILI_EDITOR_URL, BILIBILI_LIST_FRAME_URL, BILIBILI_LIST_URL,
  bilibiliOpusId } from '../contracts/publishing-settings.ts';
export type { BilibiliAcceptanceProbe, BilibiliArticleProbe, BilibiliEditorProbe, BilibiliListProbe, BilibiliProbe } from './bilibili-publishing-probe.ts';
export type BilibiliDispatchResult = 'verified_dispatch' | 'not_dispatched' | 'unknown';
export interface BilibiliPublishingPort {
  prepareDraft(tabId: number, input: { authorId: string; draft: PublicationDraft }, signal?: AbortSignal): Promise<BilibiliEditorProbe>;
  inspect(tabId: number, signal?: AbortSignal, options?: MediaSelection): Promise<{ probe: BilibiliProbe; finalRef?: string }>;
  documentKey(tabId: number, signal?: AbortSignal): Promise<string>;
  dispatch(tabId: number, ref: string, verify: (editor: BilibiliEditorProbe) => boolean, signal?: AbortSignal,
    beforeClick?: () => Promise<void>): Promise<BilibiliDispatchResult>;
}

type Action = { check(): void; write<T>(operation: () => Promise<T>): Promise<T>; loadUpload?(id: string): Promise<UploadPayload> };
type Native = { timeout: number; run<T>(signal: AbortSignal | undefined, work: (action: Action) => Promise<T>): Promise<T>;
  tab(tabId: number): { page: Page; generation(): string; hasDialog(): boolean; newRef(): string } };
type Tab = ReturnType<Native['tab']>;
type Observation = { proof: JSHandle<BilibiliDom>; data: BilibiliDom['data']; url: string; generation: string };
type MediaSelection = { coverRef?: string; imageRefs?: readonly string[] };
type Target = Observation & { tabId: number; ref: string; media: MediaSelection; documentKey: string };
type Witness = { tabId: number; page: Page; generation: string; documentKey: string; authorId: string; priorReceiptIds: readonly string[];
  clickedAt: number; watch: Awaited<ReturnType<typeof watchBilibiliCreate>> };
const ports = new WeakMap<BrowserConnection, BilibiliPublishingPort>();
const dispose = (handle?: JSHandle | null) => handle?.dispose().catch(() => {});
const failure = (code: string, message: string) => new CapyBrowserError(code, message);
const different = () => failure('publication_editor_content_mismatch', 'B站专栏原账号、编辑器或原稿内容未通过核对。');
const editorWaiting = () => failure('publication_editor_not_ready', 'B站专栏原编辑器尚未就绪或已有内容。');
const badCover = () => failure('publication_editor_media_unverified', 'B站专栏原封面与已授权素材未通过核对。');
const badBodyImages = () => failure('publication_editor_media_unverified', 'B站专栏正文配图与已授权素材未通过核对。');

function stillHere(tab: Tab, original: Pick<Observation, 'url' | 'generation'>) {
  return !tab.page.isClosed() && !tab.hasDialog() && tab.page.url() === original.url && tab.generation() === original.generation;
}

async function read(tab: Tab): Promise<Observation> {
  const scope = { url: tab.page.url(), generation: tab.generation() };
  if (tab.hasDialog() || !isBilibiliEditorUrl(scope.url) && !isBilibiliListUrl(scope.url) && !bilibiliOpusId(scope.url)) {
    throw failure('identity_wrong_site', '请在B站原账号的专栏编辑器、图文管理或指定作品页核对。');
  }
  const proof = await tab.page.mainFrame().evaluateHandle<BilibiliDom | null>(BILIBILI_PUBLISHING_PROBE);
  try {
    const value = await proof.getProperty('data');
    const data = await value.jsonValue().finally(() => dispose(value));
    if (!data || data.url !== scope.url || !stillHere(tab, scope)) throw different();
    return { proof: proof as JSHandle<BilibiliDom>, data: { ...data, observedAt: Date.now() }, ...scope };
  } catch (error) {
    await dispose(proof);
    throw error;
  }
}

async function coverElement(observed: Observation) {
  const value = await observed.proof.getProperty('cover');
  const element = value.asElement() as ElementHandle<Element> | null;
  if (!element) await dispose(value);
  return element;
}

async function finalControl(tab: Tab, observed: Observation) {
  if (observed.data.kind !== 'editor') return null;
  const frameUrl = observed.data.contentFrameUrl;
  const frames = tab.page.mainFrame().childFrames().filter(frame => frame.url() === frameUrl);
  if (frames.length !== 1 || !stillHere(tab, observed)) return null;
  const proof = await frames[0].evaluateHandle<Element | null>(BILIBILI_PUBLISHING_CONTROL);
  const control = proof.asElement() as ElementHandle<Element> | null;
  if (!control) await dispose(proof);
  return control ? { frame: frames[0], control } : null;
}

async function currentProof(tab: Tab, expected: Observation) {
  if (!stillHere(tab, expected)) return false;
  const found = await read(tab);
  try { return stillHere(tab, expected) && await expected.proof.evaluate(sameBilibiliProof, found.proof); }
  finally { await dispose(found.proof); }
}

type TreeFrame = { id: string; loaderId: string; url: string };
type Tree<T extends Tree<T>> = { frame: TreeFrame; childFrames?: T[] };
function selectFrame<T extends Tree<T>>(tree: T, topUrl: string, childUrl: string) {
  const candidates = tree.childFrames?.filter(node => node.frame.url === childUrl) ?? [];
  if (tree.frame.url !== topUrl || !tree.frame.id || !tree.frame.loaderId || candidates.length !== 1 ||
      !candidates[0].frame.id || !candidates[0].frame.loaderId) throw different();
  return candidates[0];
}

async function documentScope(session: CDPSession, topUrl: string, childUrl: string) {
  const [{ targetInfo }, { frameTree }] = await Promise.all([session.send('Target.getTargetInfo'), session.send('Page.getFrameTree')]);
  const child = selectFrame(frameTree, topUrl, childUrl);
  if (targetInfo.type !== 'page' || !targetInfo.targetId) throw different();
  const key = createHash('sha256').update(JSON.stringify([targetInfo.targetId, frameTree.frame.id, frameTree.frame.loaderId,
    child.frame.id, child.frame.loaderId])).digest('hex');
  return `bilibili_${key}`;
}

async function nativeDocumentKey(tab: Tab, original: Observation) {
  const data = original.data;
  if (data.kind !== 'editor' && data.kind !== 'acceptance' || !data.authorId ||
      data.kind === 'editor' && (data.blocking || data.contentFrameVerified !== true)) throw different();
  const childUrl = await original.proof.evaluate(value => value.frameUrl);
  if (!childUrl) throw different();
  const session = await tab.page.context().newCDPSession(tab.page);
  try {
    const first = await documentScope(session, original.url, childUrl);
    const unchanged = data.kind === 'editor' ? await currentProof(tab, original) :
      await original.proof.evaluate(proof => proof.frame?.isConnected && proof.frame.contentDocument?.location.href === proof.frameUrl);
    if (!unchanged || await documentScope(session, original.url, childUrl) !== first || !stillHere(tab, original)) throw different();
    return first;
  } finally { await session.detach().catch(() => {}); }
}

function project(data: BilibiliEditorData, approved?: MediaSelection): BilibiliEditorProbe {
  const { wordCount: _count, coverCount, bodyImageCount, hasCrop: _crop, existingReceiptIds: _ids, ...probe } = data;
  return { ...probe, ...(approved?.coverRef ? { coverRef: approved.coverRef } : {}),
    ...(approved?.imageRefs?.length ? { bodyImageRefs: approved.imageRefs } : {}),
    blocking: data.blocking || Boolean((coverCount || data.customCover || bodyImageCount) && !approved) };
}

async function approvedBodyImage(action: Action, id: string) {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(id) || !action.loadUpload) throw badBodyImages();
  action.check();
  const file = await action.loadUpload(id);
  if (!file || !Buffer.isBuffer(file.buffer) || !isBilibiliBodyImageFile(file.mimeType, file.buffer.length)) throw badBodyImages();
  return file;
}

async function approvedCover(action: Action, id: string) {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(id) || !action.loadUpload) throw badCover();
  const file = await action.loadUpload(id);
  if (!file || !isBilibiliCoverFile(file.mimeType) || !Buffer.isBuffer(file.buffer) ||
      !file.buffer.length || file.buffer.length > BILIBILI_COVER_MAX_BYTES) throw badCover();
  return file;
}

function selectedCoverSource(observed: Observation) {
  return observed.proof.evaluate((proof, max) => {
    const url = proof.coverSource?.[0];
    return url && url.length <= max ? url : undefined;
  }, 4 * Math.ceil(BILIBILI_COVER_MAX_BYTES / 3) + 64);
}

async function coverMatches(tab: Tab, observed: Observation, action: Action, coverRef?: string) {
  const data = observed.data;
  if (data.kind !== 'editor' || data.blocking || !data.settingsOpen || data.publicNow !== true || data.hasCrop) return false;
  if (!coverRef) return data.customCover === false && data.coverCount === 0;
  if (data.customCover !== true || data.coverCount !== 1) return false;
  const image = await coverElement(observed);
  if (!image) return false;
  try {
    const file = await approvedCover(action, coverRef);
    const source = await selectedCoverSource(observed);
    return Boolean(source && await verifyBilibiliCover(tab.page, image, file, source));
  } finally { await dispose(image); }
}

async function mediaMatches(tab: Tab, observed: Observation, action: Action, { coverRef, imageRefs }: MediaSelection):
  Promise<readonly BilibiliBodyImage[] | undefined> {
  const refs = imageRefs ?? [];
  if (observed.data.kind !== 'editor' || observed.data.bodyImageCount !== refs.length ||
      !isBilibiliBodyImageSelection(coverRef, refs) || !await coverMatches(tab, observed, action, coverRef)) return;
  if (!refs.length) return await currentProof(tab, observed) ? [] : undefined;
  const sourceList = await observed.proof.evaluate(proof => proof.bodyImageSources?.map(({ url, afterLine }) => ({
    url: url.length <= 256 ? url : '', afterLine,
  })));
  if (!sourceList || sourceList.length !== refs.length || sourceList.some(source => !bilibiliBodyImageKey(source.url))) return;
  const elements = await observed.proof.getProperty('bodyImages');
  try {
    for (const [index, ref] of refs.entries()) {
      const value = await elements.getProperty(String(index));
      try {
        const image = value.asElement() as ElementHandle<Element> | null;
        if (!image || !await verifyBilibiliBodyImage(tab.page, image, await approvedBodyImage(action, ref), sourceList[index].url)) return;
      } finally { await dispose(value); }
    }
    return await currentProof(tab, observed) ? sourceList : undefined;
  } finally { await dispose(elements); }
}

export function bilibiliPublishingPort(connection: BrowserConnection): BilibiliPublishingPort {
  const port = ports.get(connection);
  if (!port) throw failure('publishing_driver_unavailable', '当前浏览器没有受控B站专栏取证能力。');
  return port;
}

export function attachBilibiliPublishingPort(connection: BrowserConnection, native: Native) {
  let target: Target | undefined, spent = false, witness: Witness | undefined;
  const clear = (tabId: number) => {
    if (witness?.tabId === tabId) witness.watch.stop();
    if (target?.tabId !== tabId) return;
    void dispose(target.proof);
    target = undefined;
  };
  const options = { timeout: native.timeout, noWaitAfter: true };
  const port: BilibiliPublishingPort = {
    documentKey(tabId, signal) {
      return native.run(signal, async action => {
        const tab = native.tab(tabId), current = await read(tab);
        try { action.check(); return await nativeDocumentKey(tab, current); }
        finally { await dispose(current.proof); }
      });
    },
    async prepareDraft(tabId, { authorId, draft }, signal) {
      const title = draft.title, body = draft.body.replace(/\r\n/g, '\n');
      const hasMedia = Boolean(draft.coverRef || draft.imageRefs?.length);
      if (!BILIBILI_AUTHOR_ID.test(authorId) || draft.bodyFormat !== 'plain' || !isBilibiliBodyImageSelection(draft.coverRef, draft.imageRefs) ||
          hasMedia && draft.imageRequirement === 'absent' || !hasMedia && draft.imageRequirement === 'required' ||
          !title.isWellFormed() || title.trim() !== title || !title || Array.from(title).length > 100 ||
          !body.isWellFormed() || !body.trim() || body.length > 50000 || /[\x00-\x1f\x7f\u2028\u2029]/.test(title) ||
          /[\x00-\x09\x0b-\x1f\x7f]/.test(body)) {
        throw failure('publishing_driver_unsupported', 'B站专栏准备需要原账号、纯文本正文和已授权的封面或正文配图。');
      }
      return native.run(signal, async action => {
        if (spent) throw different();
        clear(tabId);
        const tab = native.tab(tabId);
        if (draft.coverRef) await approvedCover(action, draft.coverRef);
        for (const ref of draft.imageRefs ?? []) await approvedBodyImage(action, ref);
        const current = await read(tab);
        try {
          const data = current.data;
          if (data.kind !== 'editor' || data.blocking || data.authorId !== authorId || data.title || data.body ||
              data.wordCount !== 0 || data.coverCount || data.bodyImageCount || data.customCover === true) throw editorWaiting();
          action.check();
          return { ...project(data), documentKey: await nativeDocumentKey(tab, current), requiresManualEntry: true };
        } finally { await dispose(current.proof); }
      });
    },
    inspect(tabId, signal, { coverRef, imageRefs } = {}) {
      const media = { coverRef, imageRefs: imageRefs?.slice() };
      return native.run(signal, async action => {
        if (target?.tabId === tabId) clear(tabId);
        const tab = native.tab(tabId), observed = await read(tab);
        let retained = false;
        try {
          if (observed.data.kind === 'acceptance') {
            const modal = observed.data;
            const bound = witness;
            const unbound = () => failure('publishing_receipt_unbound', '无法将这个B站专栏提示绑定到原提交。');
            if (!bound || bound.tabId !== tabId || bound.page !== tab.page || bound.generation !== observed.generation ||
                bound.authorId !== modal.authorId || await nativeDocumentKey(tab, observed) !== bound.documentKey) throw unbound();
            const articleId = await bound.watch.readId(bound.clickedAt);
            if (!articleId || modal.receiptSource === 'modal_link' && modal.articleId !== articleId ||
                bound.priorReceiptIds.includes(articleId) || !stillHere(tab, observed)) throw unbound();
            const confirmation = await read(tab);
            try {
              if (confirmation.data.kind !== 'acceptance' || confirmation.data.authorId !== modal.authorId ||
                  confirmation.data.receiptSource !== modal.receiptSource || confirmation.data.articleId !== modal.articleId ||
                  await nativeDocumentKey(tab, confirmation) !== bound.documentKey) throw unbound();
            } finally { await dispose(confirmation.proof); }
            bound.watch.stop();
            return { probe: modal.receiptSource === 'modal_link' ? { ...modal, fromOriginalDispatch: true } :
              { ...modal, articleId, fromOriginalDispatch: true } };
          }
          if (observed.data.kind !== 'editor') return { probe: observed.data };
          const approved = await mediaMatches(tab, observed, action, media);
          const probe = project(observed.data, approved ? media : undefined);
          if (spent || !approved || probe.blocking || !probe.bodyRegistered || !probe.settingsOpen ||
              !await observed.proof.evaluate(proof => Boolean(proof.control))) return { probe };
          action.check();
          const documentKey = await nativeDocumentKey(tab, observed);
          const ref = tab.newRef();
          target = { ...observed, tabId, ref, media, documentKey };
          retained = true;
          return { probe: { ...probe, documentKey }, finalRef: ref };
        } finally { if (!retained) await dispose(observed.proof); }
      });
    },
    async dispatch(tabId, ref, verify, signal, beforeClick) {
      let dispatching = false;
      try {
        return await native.run(signal, async action => {
          const previous = target;
          if (spent || previous?.tabId !== tabId || previous.ref !== ref || !beforeClick) return 'not_dispatched';
          target = undefined;
          try {
            const tab = native.tab(tabId);
            if (!stillHere(tab, previous)) return 'not_dispatched';
            const nativeTarget = await finalControl(tab, previous);
            if (!nativeTarget) return 'not_dispatched';
            const { control, frame } = nativeTarget;
            try {
              action.check();
              await tab.page.bringToFront();
              await control.click({ ...options, trial: true });
              const current = await read(tab);
              try {
                if (current.data.kind !== 'editor' || !await previous.proof.evaluate(sameBilibiliProof, current.proof)) return 'not_dispatched';
                const bodyImages = await mediaMatches(tab, current, action, previous.media);
                if (!bodyImages || await nativeDocumentKey(tab, current) !== previous.documentKey ||
                    !verify({ ...project(current.data, previous.media), documentKey: previous.documentKey })) return 'not_dispatched';
                const data = current.data;
                const coverSource = previous.media.coverRef ? await selectedCoverSource(current) : undefined;
                if (previous.media.coverRef && !coverSource) return 'not_dispatched';
                const gate = await current.proof.evaluateHandle(armBilibiliClick, native.timeout);
                let watch: Awaited<ReturnType<typeof watchBilibiliCreate>> | undefined;
                try {
                  if (await gate.evaluate(value => value?.status()) !== 'waiting') return 'not_dispatched';
                  action.check();
                  await beforeClick();
                  spent = true;
                  watch = await watchBilibiliCreate(tab.page, frame, { title: data.title, body: data.body, coverSource, bodyImages });
                  if (!stillHere(tab, current) || !await gate.evaluate(value => value?.arm())) return 'not_dispatched';
                  await action.write(() => {
                    dispatching = true;
                    watch?.arm();
                    return control.click(options);
                  });
                  const allowed = await gate.evaluate(value => ({ outcome: value?.status(), clickedAt: value?.clickedAt() }));
                  if (allowed.outcome !== 'allowed' || !allowed.clickedAt || !watch)
                    return allowed.outcome === 'blocked' ? 'not_dispatched' : 'unknown';
                  witness = { tabId, page: tab.page, generation: current.generation, documentKey: previous.documentKey,
                    authorId: data.authorId, priorReceiptIds: data.existingReceiptIds, clickedAt: allowed.clickedAt, watch };
                  return 'verified_dispatch';
                } finally {
                  if (witness?.watch !== watch) watch?.stop();
                  await gate.evaluate(value => value?.release()).catch(() => {});
                  await dispose(gate);
                }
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
