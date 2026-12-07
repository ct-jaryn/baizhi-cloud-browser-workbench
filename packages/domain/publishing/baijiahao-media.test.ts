import assert from 'node:assert/strict';
import test from 'node:test';
import { baijiahaoCoverRefs, isBaijiahaoImageSelection, isBaijiahaoMediaFile } from '../../contracts/publishing-settings.ts';
import { publicationDraftSchema } from './draft-schema.ts';
import { publicationDraftAssetRefs, validatePublicationDraft, validateSubmissionPreparation } from './submission.ts';
import type { PreparedEditorObservation, PublicationDraft, SubmissionPreparation } from './submission.ts';
import { assertManagedPlanDraft } from './store/store.ts';

const refs = ['a1234567-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'b1234567-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  'c1234567-cccc-4ccc-8ccc-cccccccccccc', 'd1234567-dddd-4ddd-8ddd-dddddddddddd'];
const coverRef = refs[0], additional = [refs[1], refs[2]] as const, imageRefs = [refs[3]];
const authorId = '123456789012';
const single: PublicationDraft = { title: '百家号单封面兼容', body: '保持原始正文。', bodyFormat: 'plain', coverRef, imageRequirement: 'required' };
const content = { ...single, baijiahaoAdditionalCoverRefs: additional, imageRefs };

test('Baijiahao media roles are ordered, bounded and case-insensitively distinct', () => {
  assert.deepEqual(baijiahaoCoverRefs(coverRef), [coverRef]);
  assert.deepEqual(baijiahaoCoverRefs(coverRef, additional), refs.slice(0, 3));
  assert.deepEqual(publicationDraftAssetRefs(content), refs);
  assert.equal(isBaijiahaoImageSelection(coverRef, additional, imageRefs), true);
  assert.equal(isBaijiahaoImageSelection(coverRef, undefined, undefined), true);
  assert.equal(isBaijiahaoImageSelection(undefined, additional, []), false);
  assert.equal(isBaijiahaoImageSelection(coverRef, [refs[1], coverRef.toUpperCase()], []), false);
  assert.equal(isBaijiahaoImageSelection(coverRef, additional, [refs[1].toUpperCase()]), false);
  assert.equal(isBaijiahaoImageSelection(coverRef, additional, Array.from({ length: 10 }, (_, index) => 'body_' + index)), false);
  assert.equal(isBaijiahaoImageSelection(coverRef, [refs[1]] as unknown as readonly [string, string], []), false);
  for (const mime of ['image/jpeg', 'image/png']) {
    assert.equal(isBaijiahaoMediaFile(mime, 8 * 1024 * 1024), true);
    assert.equal(isBaijiahaoMediaFile(mime, 8 * 1024 * 1024 + 1), false);
  }
  for (const size of [0, -1, NaN, 1.5]) assert.equal(isBaijiahaoMediaFile('image/png', size), false);
  assert.equal(isBaijiahaoMediaFile('image/gif', 100), false);
});

test('Baijiahao preserves legacy required-cover drafts and explicitly absent body images', () => {
  assert.equal(validatePublicationDraft('baijiahao', single).ok, true);
  assert.doesNotThrow(() => assertManagedPlanDraft('baijiahao', authorId, single));
  assert.equal(validatePublicationDraft('baijiahao', content).ok, true);
  assert.doesNotThrow(() => assertManagedPlanDraft('baijiahao', authorId, content));
  assert.deepEqual(publicationDraftSchema.parse(content), content);
  assert.equal(validatePublicationDraft('baijiahao', { ...single, imageRequirement: 'absent' }).ok, true);
  assert.equal(validatePublicationDraft('baijiahao', { ...content, imageRequirement: 'absent' }).ok, false);
  assert.equal(validatePublicationDraft('baijiahao', { ...single, coverRef: undefined }).ok, false);
  for (const platform of ['dayu', 'bilibili', 'toutiao', 'csdn']) {
    assert.equal(validatePublicationDraft(platform, content).ok, false);
  }
  assert.equal(publicationDraftSchema.safeParse({ ...content, coverRef: undefined }).success, false);
  assert.equal(publicationDraftSchema.safeParse({ ...content, baijiahaoAdditionalCoverRefs: [refs[1]] }).success, false);
  assert.equal(publicationDraftSchema.safeParse({ ...content, imageRefs: [coverRef.toUpperCase()] }).success, false);
});

test('Baijiahao final preparation binds each cover slot and every body image independently', () => {
  const scope = { articleId: 'original', attemptId: 'attempt', contentVersion: 2 };
  const input: SubmissionPreparation = { ...scope, authorId, platformId: 'baijiahao', draft: content, intent: 'publish', publishAuthorized: true };
  const observed: PreparedEditorObservation = { ...scope, authorId, origin: 'browser_probe',
    url: 'https://baijiahao.baidu.com/builder/rc/edit?type=news', contentFrameUrl: 'about:blank', contentFrameVerified: true,
    title: content.title, body: content.body, observedCoverRef: coverRef, observedBaijiahaoAdditionalCoverRefs: additional,
    observedImageRefs: imageRefs, fieldChecks: [{ field: 'cover', required: true, state: 'present' }],
    finalControl: { label: '发布', ref: 'original-control', verifiedInContext: true } };
  assert.equal(validateSubmissionPreparation(input, observed).ok, true);
  for (const patch of [{ observedBaijiahaoAdditionalCoverRefs: undefined },
    { observedBaijiahaoAdditionalCoverRefs: [additional[1], additional[0]] as const },
    { observedImageRefs: [] }, { observedImageRefs: [...imageRefs, coverRef] }]) {
    assert.equal(validateSubmissionPreparation(input, { ...observed, ...patch }).ok, false);
  }
  const legacy = { ...input, draft: single };
  const original = { ...observed, observedBaijiahaoAdditionalCoverRefs: undefined, observedImageRefs: undefined };
  assert.equal(validateSubmissionPreparation(legacy, original).ok, true);
  assert.equal(validateSubmissionPreparation(legacy, observed).ok, false);
  assert.equal(validateSubmissionPreparation({ ...legacy, draft: { ...single, imageRequirement: 'absent' } }, original).ok, true);
});
