import { createHash } from 'node:crypto';
import type { ElementHandle, Frame, JSHandle, Page } from 'playwright-core';
import { DAYU_AUTHOR_ID, dayuCoverRefs, isDayuCoverSelection, isDayuEditorUrl, isDayuListUrl, sameDayuCover } from '../contracts/publishing-settings.ts';
import type { DayuCover } from '../contracts/publishing-settings.ts';
import type { PublicationDraft } from '../domain/publishing/submission.ts';
import type { BrowserConnection, UploadPayload } from './connection.ts';
import { CapyBrowserError } from './capybrowser.ts';
import { dayuImageHasRole, inspectDayuImage, verifyDayuImage } from './dayu-publishing-cover.ts';
import type { DayuImageRole } from './dayu-publishing-cover.ts';
import { armDayuClick, DAYU_PUBLISHING_PROBE, sameDayuProof } from './dayu-publishing-probe.ts';
import type { DayuDom, DayuEditorData, DayuEditorProbe, DayuProbe } from './dayu-publishing-probe.ts';

export { DAYU_EDITOR_URL, DAYU_LIST_URL } from '../contracts/publishing-settings.ts';
export type { DayuEditorProbe, DayuListProbe, DayuProbe } from './dayu-publishing-probe.ts';
export type DayuDispatchResult = 'verified_dispatch' | 'not_dispatched' | 'unknown';
export interface DayuPublishingPort {
  prepareDraft(tabId: number, input: { authorId: string; draft: PublicationDraft }, signal?: AbortSignal): Promise<DayuEditorProbe>;
  inspect(tabId: number, signal?: AbortSignal, options?: { coverRef?: string; dayuCover?: DayuCover; imageRefs?: readonly string[] }): Promise<{ probe: DayuProbe; finalRef?: string }>;
  documentKey(tabId: number, signal?: AbortSignal): Promise<string>;
  dispatch(tabId: number, ref: string, verify: (editor: DayuEditorProbe) => boolean, signal?: AbortSignal,
    beforeClick?: () => Promise<void>): Promise<DayuDispatchResult>;
}

type Action = { check(): void; write<T>(operation: () => Promise<T>): Promise<T>; loadUpload?(id: string): Promise<UploadPayload> };
type Native = {
  timeout: number;
  run<T>(signal: AbortSignal | undefined, work: (action: Action) => Promise<T>): Promise<T>;
  tab(tabId: number): { page: Page; generation(): string; hasDialog(): boolean; newRef(): string };
};
type Tab = ReturnType<Native['tab']>;
type Observation = { proof: JSHandle<DayuDom>; data: DayuDom['data']; url: string; generation: string };
type Media = { coverRef: string; dayuCover?: DayuCover; imageRefs?: readonly string[] };
type MediaProof = { bodyCoverCount: number; bodyCoverRefs?: readonly string[]; bodyImageRefs?: readonly string[] };
type VerifiedMedia = MediaProof & { bodyOrder: readonly string[] };
type Target = Observation & { tabId: number; ref: string; media: Media; documentKey: string };
type DispatchWitness = { page: Page; accepted: boolean; arrival?: string; generation?: string; stop(): void;
  title: string; body: string; authorId: string; media: Media; proof: VerifiedMedia };
const ports = new WeakMap<BrowserConnection, DayuPublishingPort>();
const dispose = (handle?: JSHandle | null) => handle?.dispose().catch(() => {});
const failure = (code: string, message: string) => new CapyBrowserError(code, message);
const different = () => failure('publication_editor_content_mismatch', '大鱼号原账号、编辑器或原稿内容未通过核对。');
const editorWaiting = () => failure('publication_editor_not_ready', '大鱼号原编辑器尚未就绪或已有内容。');
const badMedia = () => failure('publication_editor_media_unverified', '大鱼号横版封面、竖版封面或正文配图与授权素材未通过核对。');

function stillHere(tab: Tab, previous: Pick<Observation, 'url' | 'generation'>) {
  return !tab.page.isClosed() && !tab.hasDialog() && tab.page.url() === previous.url && tab.generation() === previous.generation;
}

async function read(tab: Tab): Promise<Observation> {
  const scope = { url: tab.page.url(), generation: tab.generation() };
  if (tab.hasDialog() || !isDayuEditorUrl(scope.url) && !isDayuListUrl(scope.url)) {
    throw failure('identity_wrong_site', '请在大鱼号原账号的图文编辑器或内容管理页核对。');
  }
  const proof = await tab.page.mainFrame().evaluateHandle<DayuDom | null>(DAYU_PUBLISHING_PROBE);
  try {
    const value = await proof.getProperty('data');
    const data = await value.jsonValue().finally(() => dispose(value));
    if (!data || data.url !== scope.url || !stillHere(tab, scope)) throw different();
    return { proof: proof as JSHandle<DayuDom>, data: { ...data, observedAt: Date.now() }, ...scope };
  } catch (error) {
    await dispose(proof);
    throw error;
  }
}

async function elementField(handle: JSHandle, name: string) {
  const value = await handle.getProperty(name);
  const element = value.asElement() as ElementHandle<Element> | null;
  if (!element) await dispose(value);
  return element;
}

async function currentProof(tab: Tab, expected: Observation) {
  if (!stillHere(tab, expected)) return false;
  const found = await read(tab);
  try { return stillHere(tab, expected) && await expected.proof.evaluate(sameDayuProof, found.proof); }
  finally { await dispose(found.proof); }
}

async function nativeDocumentKey(tab: Tab, original: Observation) {
  const data = original.data;
  if (data.kind !== 'editor' || data.blocking || data.contentFrameVerified !== true || !data.authorId) throw different();
  const session = await tab.page.context().newCDPSession(tab.page);
  const collect = async () => {
    const [{ targetInfo }, { frameTree }] = await Promise.all([session.send('Target.getTargetInfo'), session.send('Page.getFrameTree')]);
    const children = frameTree.childFrames?.filter(node => node.frame.url === data.contentFrameUrl) ?? [];
    if (targetInfo.type !== 'page' || !targetInfo.targetId || frameTree.frame.url !== original.url ||
        !frameTree.frame.id || !frameTree.frame.loaderId || children.length !== 1 || !children[0].frame.id || !children[0].frame.loaderId) {
      throw different();
    }
    return JSON.stringify([targetInfo.targetId, frameTree.frame.id, frameTree.frame.loaderId, children[0].frame.id, children[0].frame.loaderId, data.credit]);
  };
  try {
    const first = await collect();
    if (!await currentProof(tab, original) || await collect() !== first || !stillHere(tab, original)) throw different();
    return `dayu_${createHash('sha256').update(first).digest('hex')}`;
  } finally { await session.detach().catch(() => {}); }
}

function project(data: DayuEditorData, media?: Media, proof?: MediaProof): DayuEditorProbe {
  const { contentLength: _length, bodyImages, coverMode: _mode, coverPresent, credit: _credit, ...probe } = data;
  return { ...probe, ...(media && proof ? { coverRef: media.coverRef, ...(media.dayuCover ? { dayuCover: media.dayuCover } : {}),
    bodyCoverCount: proof.bodyCoverCount, ...(proof.bodyCoverRefs ? { bodyCoverRefs: proof.bodyCoverRefs } : {}),
    ...(proof.bodyImageRefs ? { bodyImageRefs: proof.bodyImageRefs } : {}) } : { bodyCoverCount: 0 }),
    blocking: data.blocking || Boolean(!media && (coverPresent || bodyImages)) };
}

async function approvedImage(action: Action, id: string, role: DayuImageRole) {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(id) || !action.loadUpload) throw badMedia();
  action.check();
  const file = await action.loadUpload(id);
  const dimensions = file && Buffer.isBuffer(file.buffer) && inspectDayuImage(file);
  if (!dimensions || !dayuImageHasRole(dimensions, role)) throw badMedia();
  return file;
}

function coverRoles(media: Media) {
  return dayuCoverRefs(media.coverRef, media.dayuCover).map(ref => ({
    ref, role: (ref === media.dayuCover?.verticalRef ? 'vertical' : 'horizontal') as DayuImageRole,
  }));
}

async function orderedCovers(observation: Observation, name: 'horizontalCovers' | 'listHorizontalCovers' | 'previewHorizontal',
  files: readonly UploadPayload[], optional = false) {
  const group = await observation.proof.getProperty(name);
  try {
    const count = await group.evaluate(images => Array.isArray(images) ? images.length : images === undefined ? -1 : -2);
    if (optional && count === -1) return true;
    if (count !== files.length) return false;
    for (const [index, file] of files.entries()) {
      const node = await elementField(group, String(index));
      try { if (!node || !await verifyDayuImage(node, file, 'horizontal')) return false; }
      finally { await dispose(node); }
    }
    return true;
  } finally { await dispose(group); }
}

async function portraitCover(observation: Observation, property: 'verticalCover' | 'listVerticalCover' | 'previewVertical',
  file: UploadPayload | undefined, optional = false) {
  const node = await elementField(observation.proof, property);
  try { return node ? Boolean(file && await verifyDayuImage(node, file, 'vertical')) : !file || optional; }
  finally { await dispose(node); }
}

async function mediaMatches(observed: Observation, action: Action, media: Media): Promise<VerifiedMedia | undefined> {
  const refs = media.imageRefs ?? [];
  const list = observed.data.kind === 'list';
  if (!isDayuCoverSelection(media.coverRef, media.dayuCover, refs) || observed.data.kind === 'editor' &&
      (observed.data.blocking || !observed.data.coverPresent ||
        observed.data.coverMode !== (media.dayuCover?.additionalHorizontalRefs ? 'triple' : 'single'))) return;
  const inline = await observed.proof.getProperty(list ? 'listBodyImages' : 'bodyImages');
  try {
    const count = await inline.evaluate(images => Array.isArray(images) ? images.length : -1);
    const roles = coverRoles(media);
    if (count < refs.length || count > refs.length + roles.length) return;
    const covers: { ref: string; file: UploadPayload; role: DayuImageRole }[] = [];
    for (const { ref, role } of roles) covers.push({ ref, role, file: await approvedImage(action, ref, role) });
    const horizontal = covers.filter(entry => entry.role === 'horizontal').map(entry => entry.file);
    const vertical = covers.find(entry => entry.role === 'vertical')?.file;
    if (!await orderedCovers(observed, list ? 'listHorizontalCovers' : 'horizontalCovers', horizontal) ||
        !await portraitCover(observed, list ? 'listVerticalCover' : 'verticalCover', vertical) ||
        !list && (!await orderedCovers(observed, 'previewHorizontal', horizontal, !media.dayuCover) ||
          !await portraitCover(observed, 'previewVertical', vertical, !media.dayuCover))) return;

    let matched = 0, expected: UploadPayload | undefined;
    const seenCovers = new Set<string>(), bodyOrder: string[] = [];
    for (let index = 0; index < count; index++) {
      action.check();
      const image = await elementField(inline, String(index));
      if (!image) return;
      try {
        if (matched < refs.length) {
          expected ??= await approvedImage(action, refs[matched], 'body');
          if (await verifyDayuImage(image, expected, 'body')) {
            expected = undefined;
            bodyOrder.push(refs[matched++]);
            continue;
          }
        }
        if (count === refs.length) return;
        let reference: string | undefined;
        for (const { ref, file } of covers) {
          if (!seenCovers.has(ref) && await verifyDayuImage(image, file, 'body')) { reference = ref; break; }
        }
        if (!reference) return;
        seenCovers.add(reference);
        bodyOrder.push(reference);
      } finally { await dispose(image); }
    }
    if (matched === refs.length) return { bodyOrder, bodyCoverCount: seenCovers.size, ...(media.dayuCover ? { bodyCoverRefs: [...seenCovers] } : {}),
      ...(media.imageRefs === undefined ? {} : { bodyImageRefs: refs }) };
  } finally { await dispose(inline); }
}

function sameRefs(a: readonly string[] | undefined, b: readonly string[] | undefined) {
  return (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((ref, index) => ref === b?.[index]);
}

async function listProofMatches(tab: Tab, observed: Observation) {
  if (!stillHere(tab, observed)) return false;
  const now = await read(tab);
  try {
    return stillHere(tab, observed) && await observed.proof.evaluate((before, after) => before.data.kind === 'list' &&
      after.data.kind === 'list' && before.data.ready && after.data.ready && before.data.authorId === after.data.authorId &&
      before.root === after.root && before.listTop === after.listTop && before.listBody === after.listBody &&
      before.listVerticalCover === after.listVerticalCover && before.listHorizontalCovers && after.listHorizontalCovers &&
      before.listHorizontalCovers.length === after.listHorizontalCovers.length &&
      before.listHorizontalCovers.every((image, index) => image === after.listHorizontalCovers![index]) &&
      before.listBodyImages && after.listBodyImages && before.listBodyImages.length === after.listBodyImages.length &&
      before.listBodyImages.every((image, index) => image === after.listBodyImages![index]) &&
      before.listImageSources && after.listImageSources && before.listImageSources.length === after.listImageSources.length &&
      before.listImageSources.every((value, index) => value.every((field, part) => field === after.listImageSources![index][part])) &&
      JSON.stringify(before.data.items) === JSON.stringify(after.data.items), now.proof);
  } finally { await dispose(now.proof); }
}

export function dayuPublishingPort(connection: BrowserConnection): DayuPublishingPort {
  const port = ports.get(connection);
  if (!port) throw failure('publishing_driver_unavailable', '当前浏览器没有受控大鱼号取证能力。');
  return port;
}

export function attachDayuPublishingPort(connection: BrowserConnection, native: Native) {
  let target: Target | undefined, spent = false;
  let dispatchedPage: DispatchWitness | undefined;
  const clear = (tabId: number) => {
    if (target?.tabId !== tabId) return;
    void dispose(target.proof);
    target = undefined;
  };
  const clickOptions = { timeout: native.timeout, noWaitAfter: true };

  const port: DayuPublishingPort = {
    documentKey(tabId, signal) {
      return native.run(signal, async action => {
        const tab = native.tab(tabId), current = await read(tab);
        try { action.check(); return await nativeDocumentKey(tab, current); }
        finally { await dispose(current.proof); }
      });
    },
    async prepareDraft(tabId, { authorId, draft }, signal) {
      const title = draft.title, body = draft.body.replace(/\r\n/g, '\n'), titleLength = Array.from(title).length;
      const coverRef = draft.coverRef;
      if (!DAYU_AUTHOR_ID.test(authorId) || draft.bodyFormat !== 'plain' || !coverRef || !isDayuCoverSelection(coverRef, draft.dayuCover, draft.imageRefs) ||
          draft.imageRequirement === 'absent' || titleLength < 5 || titleLength > 50 || !title.isWellFormed() || !body.isWellFormed() ||
          title.trim() !== title || !body.trim() || body.length > 50000 || /[\x00-\x1f\x7f\u2028\u2029]/.test(title) ||
          /[\x00-\x09\x0b-\x1f\x7f]/.test(body)) {
        throw failure('publishing_driver_unsupported', '大鱼号准备仅支持原账号纯文本图文、一张授权横版封面及有序授权正文配图。');
      }
      return native.run(signal, async action => {
        if (spent) throw different();
        const tab = native.tab(tabId);
        clear(tabId);
        for (const { ref, role } of coverRoles({ coverRef, dayuCover: draft.dayuCover })) await approvedImage(action, ref, role);
        for (const ref of draft.imageRefs ?? []) await approvedImage(action, ref, 'body');
        const current = await read(tab);
        try {
          const empty = current.data;
          if (empty.kind !== 'editor' || empty.blocking || empty.authorId !== authorId || empty.title || empty.body ||
              empty.contentLength !== 0 || empty.bodyImages || empty.coverPresent || empty.panelOpen) throw editorWaiting();
          action.check();
          return { ...project(empty), documentKey: await nativeDocumentKey(tab, current), requiresManualEntry: true };
        } finally { await dispose(current.proof); }
      });
    },
    inspect(tabId, signal, { coverRef, dayuCover, imageRefs } = {}) {
      const media = coverRef && isDayuCoverSelection(coverRef, dayuCover, imageRefs) ?
        { coverRef, dayuCover: dayuCover && structuredClone(dayuCover), imageRefs: imageRefs?.slice() } : undefined;
      return native.run(signal, async action => {
        const tab = native.tab(tabId);
        clear(tabId);
        const observed = await read(tab);
        let kept = false;
        try {
          if (observed.data.kind === 'list') {
            const dispatched = dispatchedPage;
            const transition = () => dispatched?.accepted && dispatched.page === tab.page &&
              dispatched.arrival === observed.url && dispatched.generation === observed.generation && stillHere(tab, observed);
            const top = observed.data.items[0], refs = media?.imageRefs ?? [], originalRefs = dispatched?.media.imageRefs ?? [];
            const original = dispatched && media && media.coverRef === dispatched.media.coverRef &&
              sameDayuCover(media.dayuCover, dispatched.media.dayuCover) && sameRefs(refs, originalRefs) &&
              observed.data.authorId === dispatched.authorId && top?.title === dispatched.title && top.body === dispatched.body;
            const matched = media && transition() && observed.data.ready && original
              ? await mediaMatches(observed, action, media) : undefined;
            const verified = matched && dispatched && (media?.dayuCover ?
              sameRefs(matched.bodyOrder, dispatched.proof.bodyOrder) :
              refs.length === 0 || matched.bodyCoverCount === dispatched.proof.bodyCoverCount) &&
              await listProofMatches(tab, observed) && transition();
            const items = observed.data.items.map(({ body, ...item }, index) => {
              if (!verified || index !== 0) return item;
              const { bodyOrder: _order, ...proof } = matched;
              return { ...item, body, coverRef: media!.coverRef,
                ...(media!.dayuCover ? { dayuCover: media!.dayuCover, ...proof } :
                  proof.bodyImageRefs === undefined ? {} : proof) };
            });
            return { probe: { ...observed.data, items, ...(transition() ? { fromOriginalDispatch: true as const } : {}) } };
          }
          const matched = media ? await mediaMatches(observed, action, media) : undefined;
          const verified = matched && await currentProof(tab, observed) ? matched : undefined;
          const probe = project(observed.data, verified ? media : undefined, verified);
          if (spent || !media || !verified || probe.blocking || !probe.bodyRegistered || !probe.informationSource || !probe.panelOpen ||
              !await observed.proof.evaluate(proof => Boolean(proof.control))) return { probe };
          action.check();
          const documentKey = await nativeDocumentKey(tab, observed);
          const ref = tab.newRef();
          target = { ...observed, tabId, ref, media, documentKey };
          kept = true;
          return { probe: { ...probe, documentKey }, finalRef: ref };
        } finally { if (!kept) await dispose(observed.proof); }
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
            const control = await elementField(previous.proof, 'control');
            if (!control) return 'not_dispatched';
            try {
              action.check();
              await tab.page.bringToFront();
              await control.click({ ...clickOptions, trial: true });
              const current = await read(tab);
              try {
                if (current.data.kind !== 'editor' || !await previous.proof.evaluate(sameDayuProof, current.proof)) return 'not_dispatched';
                const gate = await control.evaluateHandle(armDayuClick, { proof: current.proof, timeout: native.timeout });
                try {
                  if (await gate.evaluate(listener => listener?.status()) !== 'waiting') return 'not_dispatched';
                  const matched = await mediaMatches(current, action, previous.media);
                  if (!matched || await nativeDocumentKey(tab, current) !== previous.documentKey ||
                      !verify({ ...project(current.data, previous.media, matched), documentKey: previous.documentKey })) return 'not_dispatched';
                  const { title, body, authorId } = current.data;
                  action.check();
                  await beforeClick();
                  spent = true;
                  if (!stillHere(tab, current) || !await gate.evaluate(listener => listener?.arm())) return 'not_dispatched';
                  await action.write(() => {
                    dispatching = true;
                    const onNavigation = (frame: Frame) => {
                      if (frame !== tab.page.mainFrame()) return;
                      if (!witness.arrival && isDayuListUrl(frame.url())) {
                        witness.arrival = frame.url();
                        witness.generation = tab.generation();
                      } else {
                        witness.arrival = undefined;
                        witness.stop();
                      }
                    };
                    const witness: DispatchWitness = { page: tab.page, accepted: false, title, body, authorId, media: previous.media,
                      proof: matched, stop() {
                        clearTimeout(timer);
                        tab.page.off('framenavigated', onNavigation);
                        tab.page.off('close', witness.stop);
                      } };
                    const timer = setTimeout(witness.stop, 20_000);
                    timer.unref();
                    dispatchedPage = witness;
                    tab.page.on('framenavigated', onNavigation);
                    tab.page.on('close', witness.stop);
                    return control.click(clickOptions);
                  });
                  const outcome = await gate.evaluate(listener => listener?.status());
                  if (outcome !== 'allowed') {
                    dispatchedPage?.stop();
                    dispatchedPage = undefined;
                    return outcome === 'blocked' ? 'not_dispatched' : 'unknown';
                  }
                  if (dispatchedPage) dispatchedPage.accepted = true;
                  return 'verified_dispatch';
                } finally { await gate.evaluate(listener => listener?.release()).catch(() => {}); await dispose(gate); }
              } finally { await dispose(current.proof); }
            } finally { await dispose(control); }
          } finally { await dispose(previous.proof); }
        });
      } catch {
        dispatchedPage?.stop();
        dispatchedPage = undefined;
        return dispatching ? 'unknown' : 'not_dispatched';
      }
    },
  };
  ports.set(connection, port);
  return clear;
}
