// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import type { BilibiliEditorProbe, BilibiliPublishingPort } from '../../../browser/bilibili-publishing.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { BILIBILI_EDITOR_FRAME_URL, BILIBILI_EDITOR_URL, BILIBILI_LIST_FRAME_URL, BILIBILI_LIST_URL } from '../../../contracts/publishing-settings.ts';
import { classifyPublicationReceipt } from '../evidence.ts';
import type { PublicationReceipt } from '../evidence.ts';
import type { ClaimOptions, PreSubmitBaseline, SubmissionState, TrustedPreparation } from '../store/store.ts';
import { executeBilibiliSubmission, verifyBilibiliSubmission } from './bilibili.ts';

type Probe = Awaited<ReturnType<BilibiliPublishingPort['inspect']>>['probe'];
type List = Extract<Probe, { kind: 'list' }>;
const authorId = '123456789', articleId = '1135792468113579246', otherId = '1135792468113579250';
const canonical = `https://www.bilibili.com/opus/${articleId}`;
const draft = { title: 'B 站专栏原始标题', body: '原始正文第一段。\r\n\r\n真实标签 #夹具# 第二段。', bodyFormat: 'plain' as const };
const submissionId = 'original-submission', taskId = 'original-task', verificationTaskId = 'verification-task';
const targetId = 'fixture-original-target', documentKey = `bilibili_${'b'.repeat(64)}`;
const submitJob = { kind: 'publication', taskId, task: { purpose: 'publication' } } as ClaimedJob;
const verifyJob = { kind: 'publication_verify', taskId: verificationTaskId, task: { purpose: 'publication_receipt' } } as ClaimedJob;
const row = { articleId, authorId, title: draft.title, status: 'published' as const, url: canonical };

function fixture(options: { coverRef?: string; editor?: Partial<BilibiliEditorProbe>; drift?: Partial<BilibiliEditorProbe>;
  noAcceptance?: boolean; acceptanceUrl?: string; nativeCreate?: boolean; preExistingAcceptance?: boolean; list?: Partial<List>;
  lostClaim?: boolean; lostClick?: boolean; staleControl?: boolean; replacementAfterClick?: boolean } = {}) {
  const trace: string[] = [];
  const content = { ...draft, ...(options.coverRef ? { coverRef: options.coverRef } : {}) };
  let state: SubmissionState = 'authorized';
  let baseline: PreSubmitBaseline | null = null, dispatchedAt: string | null = null;
  let receipt: PublicationReceipt | null = null;
  let clicked = false;
  const editor = (): BilibiliEditorProbe => ({ kind: 'editor', url: BILIBILI_EDITOR_URL, authorId, observedAt: Date.now(), title: content.title,
    body: content.body.replace(/\r\n/g, '\n'), contentFrameUrl: BILIBILI_EDITOR_FRAME_URL, contentFrameVerified: true, bodyRegistered: true,
    settingsOpen: true, publicNow: true, customCover: Boolean(options.coverRef), coverRef: options.coverRef, blocking: false, ...options.editor });
  const view = () => ({ id: submissionId, draftId: 'fixture-draft', accountId: 'fixture-account', taskId, verificationTaskId, preparationTargetId: documentKey,
    content, contentRevision: 2, authorId, platformId: 'bilibili', accountArchived: false, state, baseline, dispatchedAt, receipt, recovery: null,
    expectedPlatformArticleId: null, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const store = {
    async readForWorker(_job: ClaimedJob, _id: string, flags?: { beforeWrite?: boolean }) {
      if (flags?.beforeWrite) trace.push('native fence');
      return view();
    },
    async claimSubmission(_job: ClaimedJob, _id: string, observation: TrustedPreparation, permit: ClaimOptions) {
      assert.deepEqual(observation.bilibili, { targetId: documentKey, settingsOpen: true, publicNow: true,
        customCover: Boolean(options.coverRef), acceptanceAbsent: true });
      assert.equal(observation.contentFrameVerified, true);
      assert.equal(observation.observedCoverRef, options.coverRef);
      assert.ok(observation.finalControl?.ref);
      assert.equal(observation.finalControl?.label, '发布');
      assert.deepEqual(permit.baseline, { authorId, capturedAt: observation.observedAt, articleIds: [],
        bilibili: { editorTargetId: documentKey, acceptanceAbsent: true } });
      assert.equal(permit.platformArticleId, undefined);
      trace.push('claim');
      baseline = permit.baseline;
      dispatchedAt = new Date().toISOString();
      state = 'dispatching';
      if (options.lostClaim) throw new Error('test COMMIT acknowledgement lost');
      return { tabId: observation.tabId, ref: observation.finalControl.ref };
    },
    async markUnknown() { if (state === 'dispatching') state = 'unknown'; return view(); },
    async recordObservation(_job: ClaimedJob, _id: string, observation: Parameters<typeof classifyPublicationReceipt>[1]) {
      assert.ok(baseline && dispatchedAt);
      receipt = classifyPublicationReceipt({ articleId: 'fixture-draft', attemptId: submissionId, contentVersion: 2, platformId: 'bilibili',
        authorId, title: content.title, baseline, dispatchedAt: Date.parse(dispatchedAt), expectedPlatformArticleId: receipt?.platformArticleId }, observation);
      assert.notEqual(receipt.status, 'unknown');
      state = receipt.status;
      trace.push(`record:${state}`);
      return view();
    },
  } as unknown as Parameters<typeof executeBilibiliSubmission>[0];
  const browser: BilibiliPublishingPort = {
    async documentKey() { return documentKey; },
    async inspect(tabId, _signal, attrs) {
      if (tabId === 1) {
        trace.push('editor');
        if (clicked && !options.noAcceptance || options.preExistingAcceptance) {
          const received = { kind: 'acceptance' as const, url: BILIBILI_EDITOR_URL, authorId, observedAt: Date.now(), articleId, fromOriginalDispatch: true as const };
          return { probe: options.nativeCreate ? { ...received, receiptSource: 'native_create' } :
            { ...received, receiptSource: 'modal_link', articleUrl: options.acceptanceUrl ?? canonical } };
        }
        if (!clicked) assert.equal(attrs?.coverRef, options.coverRef);
        return { probe: editor(), finalRef: 'native-publish' };
      }
      trace.push('management');
      return { probe: { kind: 'list', url: BILIBILI_LIST_URL, authorId, observedAt: Date.now(), ready: true, contentFrameUrl: BILIBILI_LIST_FRAME_URL,
        items: [row], ...options.list } };
    },
    async prepareDraft() { throw new Error('submission cannot reopen a draft'); },
    async dispatch(tabId, ref, verify, _signal, beforeClick) {
      assert.equal(tabId, 1);
      assert.equal(ref, 'native-publish');
      if (!verify({ ...editor(), ...options.drift })) return 'not_dispatched';
      await beforeClick?.();
      trace.push('click');
      clicked = true;
      if (options.lostClick) throw new Error('test native acknowledgement lost');
      return 'verified_dispatch';
    },
  };
  const execute = (job = submitJob) => executeBilibiliSubmission(store, browser, job, {
    submissionId, editorTabId: 1, editorTargetId: targetId, editorDocumentKey: documentKey,
    async readEditorTarget() { return options.replacementAfterClick && clicked ? 'replacement-target' : targetId; },
    async beforeDispatch() { trace.push('returned'); }, async beforeClick() {
      trace.push('fresh returned'); if (options.staleControl) throw new AppError('cloud_browser_handoff', 'control lost', 409);
    },
  });
  const verify = (inspectArticle?: (id: string) => Promise<Probe | null>) =>
    verifyBilibiliSubmission(store, browser, verifyJob, { submissionId, tabId: 2, inspectArticle });
  return { execute, verify, trace };
}

test('Bilibili spends one permit for the known editor and uses only the original new modal for acceptance', async () => {
  const client = fixture({ coverRef: 'frozen-custom-cover' });
  const accepted = await client.execute();
  assert.equal(accepted.state, 'submitted');
  assert.equal(accepted.receipt?.platformArticleId, articleId);
  assert.deepEqual(client.trace, ['returned', 'editor', 'claim', 'fresh returned', 'native fence', 'click', 'editor', 'record:submitted']);
  const verified = await client.verify();
  assert.equal(verified.dispatch, 'read_only');
  assert.equal(verified.state, 'published');
  assert.equal(verified.receipt?.url, canonical);
  assert.deepEqual(client.trace.slice(-2), ['management', 'record:published']);
});

test('Bilibili requires exact source text, settings, explicit switch state and frozen custom cover before claim', async () => {
  const cases = [fixture({ editor: { body: '其他正文' } }), fixture({ editor: { settingsOpen: false } }),
    fixture({ editor: { contentFrameVerified: undefined } }), fixture({ editor: { customCover: undefined } }), fixture({ editor: { publicNow: undefined } }),
    fixture({ coverRef: 'approved', editor: { coverRef: 'other' } }), fixture({ preExistingAcceptance: true })];
  for (const client of cases) {
    await assert.rejects(client.execute(), { code: 'submission_preflight_failed' });
    assert.equal(client.trace.includes('claim'), false);
  }
});

test('Bilibili leaves the spent permit unknown if settings drift, handoff is lost, or SQL acknowledgement is missing', async () => {
  for (const client of [fixture({ drift: { settingsOpen: false } }), fixture({ staleControl: true }), fixture({ lostClaim: true })]) {
    const failed = await client.execute();
    assert.equal(failed.state, 'unknown');
    assert.equal(failed.dispatch, 'not_dispatched');
    assert.equal(client.trace.includes('click'), false);
    await assert.rejects(client.execute({ ...submitJob, recovered: true }), { code: 'submission_permit_unavailable' });
  }
});

test('Bilibili never derives an ID from a missing modal, a foreign target, or a legacy cv URL', async () => {
  const cases = [fixture({ noAcceptance: true }), fixture({ replacementAfterClick: true }),
    fixture({ acceptanceUrl: 'https://www.bilibili.com/read/cv123456' })];
  await Promise.all(cases.map(async client => {
    const receipt = await client.execute();
    assert.equal(receipt.state, 'unknown');
    assert.equal(client.trace.filter(event => event === 'click').length, 1);
    await assert.rejects(client.verify(), { code: 'submission_receipt_unavailable' });
  }));
});

test('Bilibili accepts an original modal after lost click acknowledgement and verifies only a canonical exact-ID article', async () => {
  const client = fixture({ lostClick: true, list: { items: [{ ...row, articleId: otherId, url: `https://www.bilibili.com/opus/${otherId}` }] } });
  const original = await client.execute();
  assert.equal(original.dispatch, 'unknown');
  assert.equal(original.state, 'submitted');
  const wrong = await client.verify(async id => ({ kind: 'article', url: canonical, authorId: '90000', observedAt: Date.now(), articleId: id, title: draft.title }));
  assert.equal(wrong.state, 'submitted');
  const correct = await client.verify(async id => {
    assert.equal(id, articleId);
    return { kind: 'article', url: canonical, authorId, observedAt: Date.now(), articleId: id, title: draft.title };
  });
  assert.equal(correct.state, 'published');
  assert.equal(client.trace.filter(event => event === 'click').length, 1);
});

test('Bilibili keeps the original canonical acceptance link while the management row remains under review', async () => {
  const client = fixture({ list: { items: [{ ...row, status: 'submitted', url: undefined }] } });
  const original = await client.execute();
  const reviewed = await client.verify();
  assert.equal(reviewed.state, 'submitted');
  assert.deepEqual(reviewed.receipt, original.receipt);
  assert.equal(reviewed.receipt?.url, canonical);
  assert.equal(client.trace.filter(event => event === 'record:submitted').length, 1);
});

test('Bilibili keeps an official response-bound ID without creating a public link and verifies that exact ID later', async () => {
  const client = fixture({ nativeCreate: true, list: { items: [{ ...row, status: 'submitted', url: undefined }] } });
  const accepted = await client.execute();
  assert.equal(accepted.state, 'submitted');
  assert.equal(accepted.receipt?.platformArticleId, articleId);
  assert.notEqual(accepted.receipt?.url, canonical);
  assert.deepEqual((await client.verify()).receipt, accepted.receipt);
  const reviewed = await client.verify(async id => ({ kind: 'article', url: canonical, authorId, observedAt: Date.now(), articleId: id, title: draft.title }));
  assert.equal(reviewed.state, 'published');
  assert.equal(reviewed.receipt?.url, canonical);
});
