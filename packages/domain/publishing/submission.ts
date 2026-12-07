// SPDX-License-Identifier: AGPL-3.0-only
import { sameSubmissionScope } from './evidence.ts';
import type { SubmissionScope } from './evidence.ts';
import { editorAllowed, getPublishingAdapter } from './platforms.ts';
import type { PlatformAdapter, WritablePlatformId } from './platforms.ts';
import { isBaijiahaoImageSelection, dayuCoverRefs, isBilibiliBodyImageSelection, cnblogsPublicationBody, containsMarkdownMedia, isCnblogsImageSelection, isDayuCoverSelection, isMediumImageSelection, sameDayuCover } from '../../contracts/publishing-settings.ts';
import type { CnblogsUploadedImage, DayuCover } from '../../contracts/publishing-settings.ts';

export type PublicationDraft = {
  title: string;
  body: string;
  bodyFormat: 'plain' | 'markdown';
  coverRef?: string;
  dayuCover?: DayuCover;
  baijiahaoAdditionalCoverRefs?: readonly [string, string];
  imageRefs?: readonly string[];
  imageRequirement?: 'required' | 'absent';
  wordMin?: number;
  wordMax?: number;
};

export function publicationDraftAssetRefs({ coverRef, dayuCover, baijiahaoAdditionalCoverRefs, imageRefs }:
  Pick<PublicationDraft, 'coverRef' | 'dayuCover' | 'baijiahaoAdditionalCoverRefs' | 'imageRefs'>) {
  return [...(coverRef ? dayuCoverRefs(coverRef, dayuCover) : []), ...(baijiahaoAdditionalCoverRefs ?? []), ...(imageRefs ?? [])];
}

export type SubmissionPreparation = SubmissionScope & {
  platformId: WritablePlatformId;
  authorId: string;
  intent: 'draft' | 'publish';
  publishAuthorized: boolean;
  draft: PublicationDraft;
};

export type PreparedEditorObservation = SubmissionScope & {
  origin: 'browser_probe';
  url: string;
  contentFrameUrl?: string;
  contentFrameVerified?: boolean;
  authorId: string;
  title?: string;
  body?: string;
  fieldChecks: readonly { field: string; required: boolean; state: 'present' | 'missing' | 'unreadable' }[];
  observedImageRefs?: readonly string[];
  cnblogsImages?: readonly CnblogsUploadedImage[];
  observedCoverRef?: string;
  observedDayuCover?: DayuCover;
  observedBaijiahaoAdditionalCoverRefs?: readonly [string, string];
  finalControl?: { label: string; verifiedInContext: boolean; ref?: string };
};

export type ValidationIssue = { code: string; field: string };
const issue = (code: string, field: string): ValidationIssue => ({ code, field });
const textLength = (value: string) => Array.from(value).length;
const normalizedTitle = (value?: string) => (value ?? '').replace(/\s+/g, ' ').trim();
const normalizedBody = (value: string, plain: boolean) => plain ? value.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ') : value.replace(/\r\n/g, '\n');

// Unambiguous source markers only. This check does not claim to parse or
// compare rendered CommonMark documents and cannot verify a public receipt.
function plainArticleMarkup(text: string) {
  return /^[ \t]{0,3}(?:#{1,6}[ \t]+\S|`{3,}|~{3,}|>\s+\S)/m.test(text) ||
    /(?:^|[^\\])!?\[[^\]\n]+\]\([^\n)]+\)/.test(text);
}

function checkedDraft(adapter: PlatformAdapter, draft: PublicationDraft): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const title = adapter.editor.title;
  const titleLength = textLength(normalizedTitle(draft.title));
  const words = textLength(draft.body.replace(/\s/g, ''));
  if (title && (titleLength < title.min || (title.max !== undefined && titleLength > title.max))) issues.push(issue('title_length_invalid', 'title'));
  if (!words) issues.push(issue('required_field_missing', 'body'));
  if (draft.wordMin !== undefined && (!Number.isSafeInteger(draft.wordMin) || draft.wordMin < 1) ||
      draft.wordMax !== undefined && (!Number.isSafeInteger(draft.wordMax) || draft.wordMax < (draft.wordMin ?? 1))) {
    issues.push(issue('invalid_word_budget', 'body'));
  } else if ((draft.wordMin !== undefined && words < draft.wordMin) || (draft.wordMax !== undefined && words > draft.wordMax)) {
    issues.push(issue('body_length_invalid', 'body'));
  }
  if (draft.bodyFormat !== adapter.editor.bodyFormat ||
      adapter.content === 'article' && adapter.editor.bodyFormat === 'plain' && plainArticleMarkup(draft.body)) {
    issues.push(issue('body_format_invalid', 'body'));
  }
  if (adapter.required.includes('cover') && !draft.coverRef) issues.push(issue('required_field_missing', 'cover'));
  if (adapter.id === 'dayu' && !isDayuCoverSelection(draft.coverRef, draft.dayuCover, draft.imageRefs) ||
      adapter.id !== 'dayu' && draft.dayuCover !== undefined ||
      adapter.id !== 'baijiahao' && draft.baijiahaoAdditionalCoverRefs !== undefined ||
      adapter.id === 'baijiahao' && !isBaijiahaoImageSelection(draft.coverRef, draft.baijiahaoAdditionalCoverRefs, draft.imageRefs) ||
      adapter.id === 'bilibili' && !isBilibiliBodyImageSelection(draft.coverRef, draft.imageRefs) ||
      adapter.id === 'medium' && (draft.coverRef || !isMediumImageSelection(draft.imageRefs)) ||
      adapter.id === 'cnblogs' && (draft.coverRef || !isCnblogsImageSelection(draft.imageRefs) ||
        draft.imageRequirement === 'absent' && containsMarkdownMedia(draft.body))) {
    issues.push(issue('attachment_requirement_mismatch', 'images'));
  }
  const imageCount = publicationDraftAssetRefs(draft).length;
  if (draft.imageRequirement === 'required' && imageCount === 0 || draft.imageRequirement === 'absent' && (adapter.id === 'baijiahao' ? (draft.imageRefs?.length ?? 0) : imageCount) > 0) {
    issues.push(issue('attachment_requirement_mismatch', 'images'));
  }
  return issues;
}

export function validatePublicationDraft(platformId: string, draft: PublicationDraft) {
  const adapter = getPublishingAdapter(platformId);
  const issues = adapter ? checkedDraft(adapter, draft) : [issue('adapter_not_implemented', 'platform')];
  return { ok: issues.length === 0, issues };
}

/** Guard a prospective final click using frozen content and a trusted page readback. */
export function validateSubmissionPreparation(input: SubmissionPreparation, observation: PreparedEditorObservation) {
  const adapter = getPublishingAdapter(input.platformId);
  if (!adapter) return { ok: false, issues: [issue('adapter_not_implemented', 'platform')] };
  const issues = checkedDraft(adapter, input.draft);
  if (input.intent !== 'publish' || input.publishAuthorized !== true) issues.push(issue('publish_authorization_required', 'intent'));
  if (observation.origin !== 'browser_probe' || !sameSubmissionScope(input, observation)) issues.push(issue('attempt_unbound', 'attempt'));
  if (!input.authorId || input.authorId !== observation.authorId) issues.push(issue('author_unbound', 'author'));
  if (!editorAllowed(adapter, observation.url, observation.contentFrameUrl, observation.contentFrameVerified === true) ||
      adapter.editor.sameOriginFrame && !observation.contentFrameUrl ||
      adapter.editor.frameSelector && observation.contentFrameVerified !== true) issues.push(issue('editor_wrong_site', 'editor'));
  if (adapter.editor.title && normalizedTitle(input.draft.title) !== normalizedTitle(observation.title)) issues.push(issue('verify_failed', 'title'));
  const plain = adapter.editor.bodyFormat === 'plain';
  const expectedBody = adapter.id === 'cnblogs' ? cnblogsPublicationBody(input.draft.body, input.draft.imageRefs, observation.cnblogsImages) :
    normalizedBody(input.draft.body, plain);
  if (typeof observation.body !== 'string' || normalizedBody(observation.body, plain) !== expectedBody) {
    issues.push(issue('verify_failed', 'body'));
  }
  const required = new Set([...adapter.required, ...observation.fieldChecks.filter(check => check.required).map(check => check.field)]);
  for (const field of required) {
    const checks = observation.fieldChecks.filter(check => check.field === field);
    if (!checks.length || checks.some(check => check.state === 'unreadable')) issues.push(issue('required_field_unreadable', field));
    else if (checks.some(check => check.state === 'missing')) issues.push(issue('required_field_missing', field));
  }
  if (input.draft.coverRef && observation.observedCoverRef !== input.draft.coverRef) issues.push(issue('attachment_unverified', 'cover'));
  if (!sameDayuCover(input.draft.dayuCover, observation.observedDayuCover)) issues.push(issue('attachment_unverified', 'cover'));
  const expectedCovers = input.draft.baijiahaoAdditionalCoverRefs;
  const actualCovers = observation.observedBaijiahaoAdditionalCoverRefs;
  if (expectedCovers === undefined ? actualCovers !== undefined : !actualCovers ||
      actualCovers.length !== expectedCovers.length || expectedCovers.some((ref, index) => ref !== actualCovers[index])) {
    issues.push(issue('attachment_unverified', 'cover'));
  }
  const expected = input.draft.imageRefs ?? [];
  const actual = observation.observedImageRefs ?? [];
  if ((input.draft.imageRequirement === 'absent' && (actual.length || adapter.id !== 'baijiahao' && observation.observedCoverRef)) ||
      actual.length !== expected.length || expected.some((ref, index) => ref !== actual[index])) {
    issues.push(issue('attachment_unverified', 'images'));
  }
  const target = observation.finalControl;
  if (!target?.ref || target.verifiedInContext !== true || !adapter.editor.finalLabels.includes(target.label)) {
    issues.push(issue('final_control_unverified', 'submit'));
  }
  return { ok: issues.length === 0, issues };
}
