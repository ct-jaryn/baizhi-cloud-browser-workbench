import { createHash } from 'node:crypto';
import { z } from 'zod';

const MAX_DOCUMENTS = 24;
const MAX_INPUTS = 12;
const MAX_PENDING = 6;
const MAX_RECENT = 10;
const MAX_SEND_CONTROLS = 24;
const MAX_OBSERVED_REFS = 128;
const MAX_SEND_ELEMENTS = MAX_OBSERVED_REFS;
const MAX_SEND_CONTROLS_PER_DOCUMENT = 8;
const MAX_PROBE_DOCUMENTS = MAX_DOCUMENTS;
const MAX_PROBES_PER_DOCUMENT = 3;
const MAX_COMMENT_TEXT = 1200;
const MAX_COMMENT_ROW_TEXT = 2400;
const MAX_DOCUMENT_ID_LENGTH = 256;
const MAX_URL_LENGTH = 2048;
const videoIdPattern = /^[1-9]\d{5,24}$/;
const contentIdPattern = /^(?:douyin|tiktok):[1-9]\d{5,24}$/;
const commentHint = /评论|comment|reply/i;
const searchHint = /search|搜索|查找|筛选/i;
const sendHint = /发送|发布|发表|提交|send|post|publish|submit/i;

const platformSchema = z.enum(['douyin', 'tiktok']);
const contentIdSchema = z.string().regex(contentIdPattern);
const tabIdSchema = z.number().int().positive().safe();
const documentIdSchema = z.string().min(1).max(MAX_DOCUMENT_ID_LENGTH);
const documentSchema = z.strictObject({
  tabId: tabIdSchema,
  documentId: documentIdSchema,
  platform: platformSchema,
  contentId: contentIdSchema.optional(),
  sequence: z.number().int().nonnegative(),
  systemLoaded: z.boolean(),
  dirty: z.boolean(),
});
const fingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/);
const duplicateSchema = z.enum(['pending', 'failed', 'confirmed']);
const probeSchema = z.strictObject({
  tabId: tabIdSchema,
  documentId: documentIdSchema,
  count: z.number().int().min(1).max(MAX_PROBES_PER_DOCUMENT),
});
const inputSchema = z.strictObject({
  tabId: tabIdSchema,
  documentId: documentIdSchema,
  platform: platformSchema,
  contentId: contentIdSchema.optional(),
  sequence: z.number().int().nonnegative(),
  text: z.string().min(1).max(MAX_COMMENT_TEXT * 2),
  length: z.number().int().positive().max(50_000),
  fingerprint: fingerprintSchema,
  needle: z.string().min(1).max(MAX_COMMENT_TEXT * 2),
  consumed: z.boolean(),
  blocked: duplicateSchema.nullable(),
});
const pendingSchema = z.strictObject({
  id: z.number().int().positive(),
  tabId: tabIdSchema,
  documentId: documentIdSchema,
  platform: platformSchema,
  contentId: contentIdSchema.optional(),
  submitSequence: z.number().int().nonnegative(),
  text: z.string().min(1).max(MAX_COMMENT_TEXT * 2),
  length: z.number().int().positive().max(50_000),
  fingerprint: fingerprintSchema,
  needle: z.string().min(1).max(MAX_COMMENT_TEXT * 2),
  failureCounted: z.boolean(),
  baselineKnown: z.boolean().optional(),
  probes: z.array(probeSchema).max(MAX_PROBE_DOCUMENTS),
});
const recentSchema = z.strictObject({
  text: z.string().min(1).max(MAX_COMMENT_TEXT * 2),
  length: z.number().int().positive().max(50_000),
  fingerprint: fingerprintSchema,
});
const sendControlSchema = z.strictObject({
  tabId: tabIdSchema,
  documentId: documentIdSchema,
  ref: z.string().regex(/^[!-~]{1,100}$/),
});
const observedRefSchema = sendControlSchema.extend({
  url: z.string().max(MAX_URL_LENGTH).optional(),
  tagName: z.string().max(40).optional(),
  role: z.string().max(80).optional(),
  dataE2e: z.string().max(120).optional(),
  label: z.string().max(160).optional(),
  tabIndex: z.number().int().min(-1).max(32767).optional(),
});
const commentBaselineSchema = z.strictObject({
  tabId: tabIdSchema,
  documentId: documentIdSchema,
  contentId: contentIdSchema,
  comments: z.array(z.string().max(MAX_COMMENT_ROW_TEXT)).max(50),
});

export const douyinCommentStateSchema = z.strictObject({
  version: z.literal(1),
  documentSequence: z.number().int().nonnegative(),
  nextPendingId: z.number().int().positive(),
  documents: z.array(documentSchema).max(MAX_DOCUMENTS),
  inputs: z.array(inputSchema).max(MAX_INPUTS),
  pending: z.array(pendingSchema).max(MAX_PENDING),
  recentComments: z.array(recentSchema).max(MAX_RECENT),
  sendControls: z.array(sendControlSchema).max(MAX_SEND_CONTROLS),
  observedRefs: z.array(observedRefSchema).max(MAX_OBSERVED_REFS),
  lastCommentBaseline: commentBaselineSchema.optional(),
});

export type DouyinCommentState = z.infer<typeof douyinCommentStateSchema>;
export type DouyinCommentPlatform = z.infer<typeof platformSchema>;

export type DouyinCommentTargetInfo = {
  documentId?: string;
  url?: string;
  tagName?: string;
  role?: string;
  placeholder?: string;
  ariaLabel?: string;
  name?: string;
  dataE2e?: string;
  tabIndex?: number;
  isContentEditable?: boolean;
  label?: string;
};

export type DouyinCommentElementRef = DouyinCommentTargetInfo & {
  ref: string;
  tag?: string;
  text?: string;
};

export type DouyinCommentPageObservation = {
  tabId: number;
  documentId: string;
  url: string;
  videoId?: string;
};

export type DouyinCommentReadback = DouyinCommentPageObservation & {
  commentsLoaded: boolean;
  comments: string[];
};

export type DouyinCommentDuplicate = 'pending' | 'failed' | 'confirmed';
export type DouyinCommentInputResult = 'tracked' | 'not_comment_input' | 'invalid_text' | 'short_text' |
  'duplicate_pending' | 'duplicate_failed' | 'duplicate_confirmed';
export type DouyinCommentSendResult =
  | { status: 'pending'; pendingId: number }
  | { status: 'untracked' | 'duplicate_pending' | 'duplicate_failed' | 'duplicate_confirmed' | 'unsupported' | 'capacity' };
export type DouyinCommentReadbackStatus =
  | 'confirmed' | 'missing' | 'not_loaded' | 'wrong_video' | 'identity_unknown'
  | 'document_not_fresh' | 'document_dirty' | 'unreadable' | 'probe_limit';
export type DouyinCommentReadbackOutcome = {
  pendingId: number;
  status: DouyinCommentReadbackStatus;
  failure: boolean;
  text?: string;
};

const asBoundedText = (value: unknown, max: number) => typeof value === 'string' && value.length <= max ? value : '';
const codePointLength = (value: string) => [...value].length;
const truncateCodePoints = (value: string, max: number) => [...value].slice(0, max).join('');
const normalizedText = (value: string) => value.replace(/\s+/gu, '');
const fingerprint = (value: string) => createHash('sha256').update(normalizedText(value), 'utf8').digest('hex');

function platformForUrl(value: unknown): DouyinCommentPlatform | undefined {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (host === 'douyin.com' || host.endsWith('.douyin.com') || host === 'iesdouyin.com' || host.endsWith('.iesdouyin.com')) return 'douyin';
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return 'tiktok';
  } catch { return undefined; }
  return undefined;
}

function normalizeVideoId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const prefixed = /^(?:douyin|tiktok):([1-9]\d{5,24})$/.exec(value);
  const id = prefixed?.[1] ?? value;
  return videoIdPattern.test(id) ? id : undefined;
}

function contentIdFor(platform: DouyinCommentPlatform, url: string, observedVideoId?: string): string | undefined {
  const observed = normalizeVideoId(observedVideoId);
  if (observed) {
    const prefix = observedVideoId?.startsWith('tiktok:') ? 'tiktok' : observedVideoId?.startsWith('douyin:') ? 'douyin' : platform;
    return `${prefix}:${observed}`;
  }
  try {
    const parsed = new URL(url);
    const id = parsed.pathname.match(/\/(?:video|note)\/([1-9]\d{5,24})(?:\/|$)/)?.[1]
      ?? ['modal_id', 'vid'].map(key => parsed.searchParams.get(key)).find(value => value && videoIdPattern.test(value));
    return id ? `${platform}:${id}` : undefined;
  } catch { return undefined; }
}

function detailContentId(url: string, videoId?: string): string | undefined {
  const platform = platformForUrl(url);
  if (!platform) return undefined;
  const path = new URL(url).pathname;
  const id = (/^\/video\/([1-9]\d{5,24})\/?$/.exec(path) ??
    (platform === 'tiktok' ? /^\/@[^/]+\/video\/([1-9]\d{5,24})\/?$/.exec(path) : null))?.[1];
  if (!id || (videoId !== undefined && contentIdFor(platform, url, videoId) !== `${platform}:${id}`)) return undefined;
  return `${platform}:${id}`;
}

function commentNeedle(value: string): string {
  return normalizedText(value);
}

function recentText(value: string) {
  return truncateCodePoints(value, MAX_COMMENT_TEXT);
}

function getDocument(state: DouyinCommentState, _tabId: number, documentId: string) {
  // Tab IDs are local to a PageTools instance and may be renumbered after
  // recovery. A stable document ID must never become fresh because that handle changed.
  const matches = state.documents.filter(document => document.documentId === documentId);
  return matches.find(document => document.systemLoaded) ?? matches.at(-1);
}

function rememberDocument(state: DouyinCommentState, input: DouyinCommentPageObservation, systemLoaded: boolean) {
  const platform = platformForUrl(input.url);
  if (!platform || !tabIdSchema.safeParse(input.tabId).success || !documentIdSchema.safeParse(input.documentId).success) return undefined;
  const existing = getDocument(state, input.tabId, input.documentId);
  const contentId = contentIdFor(platform, input.url, input.videoId);
  if (existing) {
    existing.contentId = contentId ?? existing.contentId;
    existing.platform = platform;
    if (systemLoaded && !existing.systemLoaded) {
      existing.systemLoaded = true;
      existing.sequence = ++state.documentSequence;
    }
    return existing;
  }
  const document = {
    tabId: input.tabId,
    documentId: input.documentId,
    platform,
    ...(contentId ? { contentId } : {}),
    sequence: systemLoaded ? ++state.documentSequence : state.documentSequence,
    systemLoaded,
    dirty: false,
  };
  state.documents = [...state.documents, document].slice(-MAX_DOCUMENTS);
  return document;
}

function markDocumentDirty(state: DouyinCommentState, tabId: number, documentId: string) {
  const document = getDocument(state, tabId, documentId);
  if (document) document.dirty = true;
}

function addRecentComment(state: DouyinCommentState, text: string, bodyFingerprint: string, length = codePointLength(text)) {
  const existing = state.recentComments.findIndex(comment => comment.fingerprint === bodyFingerprint);
  if (existing >= 0) state.recentComments.splice(existing, 1);
  state.recentComments = [...state.recentComments, { text: recentText(text), length, fingerprint: bodyFingerprint }].slice(-MAX_RECENT);
}

export function createDouyinCommentState(): DouyinCommentState {
  return {
    version: 1, documentSequence: 0, nextPendingId: 1, documents: [], inputs: [], pending: [],
    recentComments: [], sendControls: [], observedRefs: [],
  };
}

export function parseDouyinCommentState(value: unknown): DouyinCommentState {
  return douyinCommentStateSchema.parse(value);
}

export function isDouyinCommentInput(target: DouyinCommentTargetInfo): boolean {
  if (!platformForUrl(target.url)) return false;
  const tagName = asBoundedText(target.tagName, 32).toLowerCase();
  const role = asBoundedText(target.role, 64).toLowerCase();
  const editable = target.isContentEditable === true;
  const textControl = tagName === 'textarea' || tagName === 'input' || role === 'textbox' || editable;
  if (!textControl) return false;
  const hint = [target.placeholder, target.ariaLabel, target.name, target.dataE2e, target.label]
    .map(value => asBoundedText(value, 500)).join(' ');
  return commentHint.test(hint) && !searchHint.test(hint);
}

export function isDouyinCommentSendControl(target: DouyinCommentTargetInfo): boolean {
  if (!platformForUrl(target.url)) return false;
  const tagName = asBoundedText(target.tagName, 32).toLowerCase();
  const role = asBoundedText(target.role, 64).toLowerCase();
  const dataE2e = asBoundedText(target.dataE2e, 120);
  const hint = [target.ariaLabel, target.name, dataE2e, target.label]
    .map(value => asBoundedText(value, 500)).join(' ').replace(/\s+/gu, ' ').trim();
  const interactive = tagName === 'button' || role === 'button' || (typeof target.tabIndex === 'number' && target.tabIndex >= 0);
  const siteTagged = commentHint.test(dataE2e) && sendHint.test(dataE2e);
  const genericSendLabel = /^(?:发送|发布|发表|提交|send|post|publish|submit)$/i.test(hint);
  return (interactive || siteTagged) && sendHint.test(hint) && (commentHint.test(hint) || genericSendLabel);
}

function mayBeSubmitControl(target: Pick<DouyinCommentTargetInfo, 'tagName' | 'role' | 'dataE2e' | 'label' | 'name' | 'ariaLabel' | 'tabIndex'>) {
  const tagName = asBoundedText(target.tagName, 32).toLowerCase();
  const role = asBoundedText(target.role, 64).toLowerCase();
  const dataE2e = asBoundedText(target.dataE2e, 120);
  const label = [target.ariaLabel, target.name, dataE2e, target.label]
    .map(value => asBoundedText(value, 500)).join(' ').replace(/\s+/gu, ' ').trim();
  const buttonLike = tagName === 'button' || role === 'button' || (typeof target.tabIndex === 'number' && target.tabIndex >= 0);
  const unlabeledSiteControl = ['div', 'span'].includes(tagName) && !label;
  return (buttonLike || unlabeledSiteControl) && (!label || sendHint.test(label));
}

export function checkDouyinCommentDuplicate(state: DouyinCommentState, text: string): DouyinCommentDuplicate | undefined {
  if (typeof text !== 'string' || text.length > 50_000) return undefined;
  return duplicateForFingerprint(state, fingerprint(text));
}

function duplicateForFingerprint(state: DouyinCommentState, valueFingerprint: string): DouyinCommentDuplicate | undefined {
  const pending = state.pending.find(comment => comment.fingerprint === valueFingerprint);
  if (pending) return pending.failureCounted ? 'failed' : 'pending';
  if (state.recentComments.some(comment => comment.fingerprint === valueFingerprint)) return 'confirmed';
  return undefined;
}

export type DouyinCommentSendPreflight = 'allowed' | 'untracked' | 'pending' | 'failed' | 'confirmed' | 'capacity' |
  'unrecognized_control' | 'not_send_control' | 'baseline_unknown' | 'baseline_present';

function baselineForInput(state: DouyinCommentState, input: DouyinCommentState['inputs'][number], url?: string) {
  const baseline = state.lastCommentBaseline;
  if (!baseline || baseline.tabId !== input.tabId || baseline.documentId !== input.documentId ||
      baseline.contentId !== input.contentId || (url !== undefined && detailContentId(url) !== baseline.contentId)) {
    return 'baseline_unknown';
  }
  return baseline.comments.some(row => normalizedText(row).includes(input.needle)) ? 'baseline_present' : 'allowed';
}

export function preflightDouyinCommentSend(state: DouyinCommentState, { tabId, documentId, ref }: {
  tabId: number; documentId: string; ref?: string;
}): DouyinCommentSendPreflight {
  let url: string | undefined;
  if (ref !== undefined) {
    const observed = state.observedRefs.find(control => control.tabId === tabId && control.documentId === documentId && control.ref === ref);
    if (!observed) return 'unrecognized_control';
    const sendControl = state.sendControls.some(control => control.tabId === tabId && control.documentId === documentId && control.ref === ref);
    if (!sendControl) return mayBeSubmitControl(observed) ? 'unrecognized_control' : 'not_send_control';
    url = observed.url;
  }
  const input = state.inputs.findLast(item => item.tabId === tabId && item.documentId === documentId);
  if (!input) return 'untracked';
  const duplicate = input.blocked ?? duplicateForFingerprint(state, input.fingerprint);
  if (duplicate) return duplicate;
  if (input.consumed) return 'untracked';
  return state.pending.length >= MAX_PENDING ? 'capacity' : baselineForInput(state, input, url);
}

export function isObservedDouyinSendRef(state: DouyinCommentState, tabId: number, ref: string) {
  return state.sendControls.some(control => control.tabId === tabId && control.ref === ref);
}

export function observeDouyinReadPage(state: DouyinCommentState, observation: DouyinCommentPageObservation): boolean {
  return Boolean(rememberDocument(state, observation, true));
}

export function recordDouyinCommentTargets(state: DouyinCommentState, { tabId, documentId, url, elements }: {
  tabId: number; documentId: string; url: string; elements: DouyinCommentElementRef[];
}): string[] {
  const supportedDocument = rememberDocument(state, { tabId, documentId, url }, true);
  if (!supportedDocument) return [];
  const refs: string[] = [];
  const observedRefs: Array<z.infer<typeof observedRefSchema>> = [];
  for (const element of (Array.isArray(elements) ? elements : []).slice(0, MAX_SEND_ELEMENTS)) {
    if (!element || typeof element !== 'object') continue;
    if (typeof element.ref !== 'string' || !/^[!-~]{1,100}$/.test(element.ref)) continue;
    const tagName = asBoundedText(element.tagName ?? element.tag, 40).toLowerCase();
    const role = asBoundedText(element.role, 80).toLowerCase();
    const dataE2e = asBoundedText(element.dataE2e, 120);
    const label = asBoundedText(element.label ?? element.name ?? element.text, 160);
    const tabIndex = typeof element.tabIndex === 'number' && Number.isInteger(element.tabIndex) && element.tabIndex >= -1 && element.tabIndex <= 32767
      ? element.tabIndex : undefined;
    if (!observedRefs.some(item => item.ref === element.ref)) observedRefs.push({ tabId, documentId, ref: element.ref,
      url,
      ...(tagName ? { tagName } : {}), ...(role ? { role } : {}), ...(dataE2e ? { dataE2e } : {}), ...(label ? { label } : {}),
      ...(tabIndex === undefined ? {} : { tabIndex }) });
    const target: DouyinCommentTargetInfo = {
      ...element,
      documentId: element.documentId ?? documentId,
      url: element.url ?? url,
      tagName: element.tagName ?? element.tag,
      tabIndex: element.tabIndex,
      label: element.label ?? element.text,
    };
    if (target.documentId !== documentId || target.url !== url || !isDouyinCommentSendControl(target) || refs.includes(element.ref)) continue;
    if (refs.length < MAX_SEND_CONTROLS_PER_DOCUMENT) refs.push(element.ref);
  }
  state.observedRefs = [
    ...state.observedRefs.filter(ref => ref.tabId !== tabId || ref.documentId !== documentId),
    ...observedRefs,
  ].slice(-MAX_OBSERVED_REFS);
  state.sendControls = [
    ...state.sendControls.filter(control => control.tabId !== tabId || control.documentId !== documentId),
    ...refs.map(ref => ({ tabId, documentId, ref })),
  ].slice(-MAX_SEND_CONTROLS);
  return refs;
}

export function recordDouyinCommentInput(state: DouyinCommentState, { tabId, text, targetInfo }: {
  tabId: number; text: string; targetInfo: DouyinCommentTargetInfo;
}): DouyinCommentInputResult {
  if (tabIdSchema.safeParse(tabId).success && typeof targetInfo.documentId === 'string') {
    state.inputs = state.inputs.filter(input => input.consumed || input.tabId !== tabId || input.documentId !== targetInfo.documentId);
  }
  if (!isDouyinCommentInput(targetInfo) || !targetInfo.url || !targetInfo.documentId || !tabIdSchema.safeParse(tabId).success) return 'not_comment_input';
  if (typeof text !== 'string' || text.length > 50_000) return 'invalid_text';
  if (codePointLength(text) > MAX_COMMENT_TEXT) return 'invalid_text';
  const document = rememberDocument(state, { tabId, documentId: targetInfo.documentId, url: targetInfo.url }, false);
  if (!document) return 'not_comment_input';
  const needle = commentNeedle(text);
  if (!needle) return 'short_text';
  const duplicate = checkDouyinCommentDuplicate(state, text) ?? null;
  const contentId = detailContentId(targetInfo.url);
  const typed = {
    tabId, documentId: document.documentId, platform: document.platform,
    ...(contentId ? { contentId } : {}), sequence: document.sequence,
    text: recentText(text), length: codePointLength(text), fingerprint: fingerprint(text), needle, consumed: false, blocked: duplicate,
  };
  state.inputs = [...state.inputs.filter(input => input.consumed || input.tabId !== tabId || input.documentId !== document.documentId), typed]
    .slice(-MAX_INPUTS);
  if (state.pending.some(pending => normalizedText(text).includes(pending.needle))) markDocumentDirty(state, tabId, document.documentId);
  return duplicate === 'pending' ? 'duplicate_pending' : duplicate === 'failed' ? 'duplicate_failed' :
    duplicate === 'confirmed' ? 'duplicate_confirmed' : 'tracked';
}

export type DouyinCommentSendReceipt = {
  tabId: number;
  documentId: string;
  url: string;
  successfulReceipt: true;
} & (
  | { action: 'click'; ref: string; targetInfo: DouyinCommentTargetInfo }
  | { action: 'enter'; submit: true; inputTarget: DouyinCommentTargetInfo }
);

/** Call only after a successful browser-tool receipt for an identified send-button click or submitted Enter. */
export function recordDouyinCommentSend(state: DouyinCommentState, receipt: DouyinCommentSendReceipt): DouyinCommentSendResult {
  const { tabId, documentId, url, action } = receipt;
  const platform = platformForUrl(url);
  if (!platform) return { status: 'unsupported' };
  if (receipt.successfulReceipt !== true ||
      (action === 'click' && (!state.sendControls.some(control => control.tabId === tabId && control.documentId === documentId && control.ref === receipt.ref) ||
        !isDouyinCommentSendControl(receipt.targetInfo) ||
        receipt.targetInfo.documentId !== documentId || receipt.targetInfo.url !== url)) ||
      (action === 'enter' && (receipt.submit !== true || !isDouyinCommentInput(receipt.inputTarget) ||
        receipt.inputTarget.documentId !== documentId || receipt.inputTarget.url !== url))) {
    return { status: 'untracked' };
  }
  const input = state.inputs.findLast(item => !item.consumed && item.tabId === tabId && item.documentId === documentId);
  if (!input || input.platform !== platform) return { status: 'untracked' };
  const duplicate = input.blocked ?? duplicateForFingerprint(state, input.fingerprint);
  if (duplicate === 'pending') {
    markDocumentDirty(state, tabId, documentId);
    input.consumed = true;
    return { status: 'duplicate_pending' };
  }
  if (duplicate === 'confirmed') {
    input.consumed = true;
    return { status: 'duplicate_confirmed' };
  }
  if (duplicate === 'failed') {
    markDocumentDirty(state, tabId, documentId);
    input.consumed = true;
    return { status: 'duplicate_failed' };
  }
  if (state.pending.length >= MAX_PENDING) {
    markDocumentDirty(state, tabId, documentId);
    return { status: 'capacity' };
  }
  if (baselineForInput(state, input, url) !== 'allowed') return { status: 'untracked' };
  input.consumed = true;
  const document = rememberDocument(state, { tabId, documentId, url }, false);
  if (!document) return { status: 'untracked' };
  const pendingId = state.nextPendingId++;
  state.pending = [...state.pending, {
    id: pendingId, tabId, documentId, platform,
    contentId: input.contentId,
    submitSequence: document.sequence,
    text: input.text, length: input.length, fingerprint: input.fingerprint, needle: input.needle,
    failureCounted: false, baselineKnown: true, probes: [],
  }];
  return { status: 'pending', pendingId };
}

export function recordDouyinDocumentLoad(state: DouyinCommentState, observation: DouyinCommentPageObservation):
  { status: 'new_document' | 'same_document' | 'unsupported'; sequence?: number } {
  const platform = platformForUrl(observation.url);
  if (!platform || !tabIdSchema.safeParse(observation.tabId).success ||
      !documentIdSchema.safeParse(observation.documentId).success) return { status: 'unsupported' };
  const existing = getDocument(state, observation.tabId, observation.documentId);
  if (existing?.systemLoaded) return { status: 'same_document', sequence: existing.sequence };
  const document = rememberDocument(state, observation, true);
  return document ? { status: 'new_document', sequence: document.sequence } : { status: 'unsupported' };
}

function probeCount(pending: DouyinCommentState['pending'][number], tabId: number, documentId: string) {
  return pending.probes.find(probe => probe.tabId === tabId && probe.documentId === documentId)?.count ?? 0;
}

function noteProbe(pending: DouyinCommentState['pending'][number], tabId: number, documentId: string) {
  const existing = pending.probes.find(probe => probe.tabId === tabId && probe.documentId === documentId);
  if (existing) existing.count++;
  else pending.probes = [...pending.probes, { tabId, documentId, count: 1 }].slice(-MAX_PROBE_DOCUMENTS);
}

function commentFound(comments: string[], pending: DouyinCommentState['pending'][number]): 'confirmed' | 'missing' | 'ambiguous' {
  if (pending.needle !== normalizedText(pending.text)) return 'ambiguous';
  let ambiguous = false;
  for (const comment of comments) {
    const normalized = normalizedText(comment);
    if (normalized === pending.needle) return 'confirmed';
    if (normalized.includes(pending.needle)) ambiguous = true;
  }
  return ambiguous ? 'ambiguous' : 'missing';
}

export function settleDouyinCommentReadback(state: DouyinCommentState, observation: DouyinCommentReadback): DouyinCommentReadbackOutcome[] {
  const document = rememberDocument(state, observation, true);
  if (!document) return [];
  const outcomes: DouyinCommentReadbackOutcome[] = [];
  const currentContentId = detailContentId(observation.url, observation.videoId);
  const baseline = observation.commentsLoaded === true && currentContentId
    ? commentBaselineSchema.safeParse({ tabId: observation.tabId, documentId: observation.documentId,
      contentId: currentContentId, comments: observation.comments })
    : undefined;
  if (baseline?.success) state.lastCommentBaseline = baseline.data;
  else if (state.lastCommentBaseline?.tabId === observation.tabId) delete state.lastCommentBaseline;
  for (const pending of state.pending) {
    if (pending.platform !== document.platform) continue;
    if (pending.documentId === observation.documentId ||
        !document.systemLoaded || document.sequence <= pending.submitSequence) {
      outcomes.push({ pendingId: pending.id, status: 'document_not_fresh', failure: false, text: pending.text });
      continue;
    }
    if (document.dirty) {
      outcomes.push({ pendingId: pending.id, status: 'document_dirty', failure: false, text: pending.text });
      continue;
    }
    if (pending.contentId && currentContentId && pending.contentId !== currentContentId) {
      outcomes.push({ pendingId: pending.id, status: 'wrong_video', failure: false, text: pending.text });
      continue;
    }
    if (!pending.contentId || !currentContentId) {
      outcomes.push({ pendingId: pending.id, status: 'identity_unknown', failure: false, text: pending.text });
      continue;
    }
    if (probeCount(pending, observation.tabId, observation.documentId) >= MAX_PROBES_PER_DOCUMENT) {
      outcomes.push({ pendingId: pending.id, status: 'probe_limit', failure: false, text: pending.text });
      continue;
    }
    noteProbe(pending, observation.tabId, observation.documentId);
    if (observation.commentsLoaded !== true || !baseline?.success) {
      outcomes.push({ pendingId: pending.id, status: observation.commentsLoaded === false ? 'not_loaded' : 'unreadable', failure: false, text: pending.text });
      continue;
    }
    const match = pending.baselineKnown === true ? commentFound(baseline.data.comments, pending) : 'ambiguous';
    if (match === 'confirmed') {
      addRecentComment(state, pending.text, pending.fingerprint, pending.length);
      state.pending = state.pending.filter(item => item.id !== pending.id);
      outcomes.push({ pendingId: pending.id, status: 'confirmed', failure: false, text: pending.text });
      continue;
    }
    if (match === 'ambiguous') {
      outcomes.push({ pendingId: pending.id, status: 'unreadable', failure: false, text: pending.text });
      continue;
    }
    const failure = !pending.failureCounted;
    pending.failureCounted = true;
    outcomes.push({ pendingId: pending.id, status: 'missing', failure, text: pending.text });
  }
  return outcomes;
}
