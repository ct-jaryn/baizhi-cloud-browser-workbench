// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import type { DayuEditorProbe, DayuListProbe, DayuPublishingPort } from '../../../browser/dayu-publishing.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { classifyPublicationReceipt } from '../evidence.ts';
import type { PublicationReceipt } from '../evidence.ts';
import type { ClaimOptions, PreSubmitBaseline, SubmissionState, TrustedPreparation } from '../store/store.ts';
import { executeDayuSubmission, verifyDayuSubmission } from './dayu.ts';

const authorId = '2376543210', articleId = '6543210987654321', oldId = '6543210987654320';
const origin = 'https://mp.dayu.com', editorUrl = `${origin}/dashboard/article/write`, listUrl = `${origin}/dashboard/contents`;
const coverRef = 'fixture-frozen-cover';
const body = '这里是第一段。\r\n\r\n这里有第二段。';
const draft = { title: '大鱼号原始正文标题', body, bodyFormat: 'plain' as const, coverRef, imageRequirement: 'required' as const };
const informationSource = '个人观点';
const submissionId = 'fixture-submission', taskId = 'fixture-task', verificationTaskId = 'fixture-verify-task';
const targetId = 'fixture-original-target', documentKey = `dayu_${'e'.repeat(64)}`;
const submitJob = { kind: 'publication', taskId, task: { purpose: 'publication' } } as ClaimedJob;
const verifyJob = { kind: 'publication_verify', taskId: verificationTaskId, task: { purpose: 'publication_receipt' } } as ClaimedJob;
type Row = DayuListProbe['items'][number];
const row = (id: string, overrides: Partial<Row> = {}): Row => ({
  articleId: id, authorId, title: id === oldId ? '旧稿选题标题' : draft.title, status: 'submitted', publishedAt: Date.now(),
  body: body.replace(/\r\n/g, '\n'), coverRef, ...overrides,
});

function fixture(options: { initial?: Row[]; landing?: Row[]; later?: Row[]; editor?: Partial<DayuEditorProbe>;
  drift?: Partial<DayuEditorProbe>; missingTransition?: boolean; wrongTarget?: boolean; staleHandoff?: boolean;
  lostClaim?: boolean; lostClick?: boolean; secondPageOnly?: boolean; imageRefs?: string[] } = {}) {
  const trace: string[] = [];
  let state: SubmissionState = 'authorized';
  let baseline: PreSubmitBaseline | null = null, dispatchedAt: string | null = null, expectedPlatformArticleId: string | null = null;
  let receipt: PublicationReceipt | null = null;
  let clicked = false, verifying = false;
  const editor = (): DayuEditorProbe => ({ kind: 'editor', url: editorUrl, authorId, observedAt: Date.now(), title: draft.title,
    body: body.replace(/\r\n/g, '\n'), bodyRegistered: true, bodyCoverCount: 1, contentFrameVerified: true, contentFrameUrl: `${origin}/ue-fixture`,
    coverRef, informationSource, panelOpen: true, blocking: false, bodyImageRefs: options.imageRefs, ...options.editor });
  const view = () => ({ id: submissionId, draftId: 'fixture-original', taskId, verificationTaskId, accountId: 'fixture-account',
    authorId, content: { ...draft, imageRefs: options.imageRefs }, contentRevision: 2, state, baseline, dispatchedAt, expectedPlatformArticleId, receipt, recovery: null,
    preparationTargetId: documentKey, platformId: 'dayu', accountArchived: false, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const store = {
    async readForWorker(_job: ClaimedJob, _id: string, flags?: { beforeWrite?: boolean }) {
      if (flags?.beforeWrite) trace.push('native fence');
      return view();
    },
    async claimSubmission(_job: ClaimedJob, _id: string, observation: TrustedPreparation, claim: ClaimOptions) {
      assert.deepEqual(observation.dayu, { targetId: documentKey, informationSource, bodyRegistered: true, bodyCoverCount: 1, previewOpen: true });
      assert.equal(observation.finalControl?.label, '确认发表');
      assert.ok(observation.finalControl?.ref);
      assert.deepEqual(observation.observedImageRefs, options.imageRefs);
      assert.deepEqual(claim.baseline.dayu, { matchingTitle: options.initial?.some(item => item.title === draft.title) ?? false, title: draft.title });
      assert.equal(claim.platformArticleId, undefined);
      trace.push('claim');
      baseline = claim.baseline;
      dispatchedAt = new Date().toISOString();
      state = 'dispatching';
      if (options.lostClaim) throw new Error('fixture ambiguous receipt of SQL COMMIT');
      return { tabId: observation.tabId, ref: observation.finalControl.ref };
    },
    async bindDayuDispatchArticle(_job: ClaimedJob, _id: string, proof: Parameters<NonNullable<Parameters<typeof executeDayuSubmission>[0]['bindDayuDispatchArticle']>>[2]) {
      assert.equal(proof.articleId, articleId);
      assert.equal(proof.editorTargetId, documentKey);
      assert.equal(proof.title, draft.title);
      assert.equal(proof.body, body.replace(/\r\n/g, '\n'));
      assert.equal(proof.coverRef, coverRef);
      assert.deepEqual(proof.bodyImageRefs, options.imageRefs);
      assert.equal(proof.url, listUrl);
      assert.ok(Number.isSafeInteger(proof.itemCreatedAt));
      trace.push('bind original ID');
      expectedPlatformArticleId = proof.articleId;
    },
    async markUnknown() { if (state === 'dispatching') state = 'unknown'; return view(); },
    async recordObservation(_job: ClaimedJob, _id: string, observation: Parameters<typeof classifyPublicationReceipt>[1]) {
      assert.ok(baseline && dispatchedAt);
      receipt = classifyPublicationReceipt({ platformId: 'dayu', authorId, articleId: 'fixture-original', attemptId: submissionId,
        contentVersion: 2, title: draft.title, dispatchedAt: Date.parse(dispatchedAt), baseline,
        expectedPlatformArticleId: expectedPlatformArticleId ?? undefined }, observation);
      assert.notEqual(receipt.status, 'unknown');
      state = receipt.status;
      trace.push(`record:${state}`);
      return view();
    },
  } as unknown as Parameters<typeof executeDayuSubmission>[0];
  const browser: DayuPublishingPort = {
    async documentKey() { return documentKey; },
    async inspect(tabId, _signal, opts) {
      if (tabId === 1 && !clicked) {
        assert.equal(opts?.coverRef, coverRef);
        assert.deepEqual(opts?.imageRefs, options.imageRefs ?? []);
        trace.push('editor');
        return { probe: editor(), finalRef: 'final-ref' };
      }
      if (tabId === 1) {
        assert.equal(opts?.coverRef, coverRef);
        trace.push('original landing');
        const landing = options.secondPageOnly ? [row(oldId)] : options.landing ?? [row(articleId,
          { bodyImageRefs: options.imageRefs, bodyCoverCount: 1 }), row(oldId)];
        return { probe: { kind: 'list', url: listUrl, authorId, observedAt: Date.now(), ready: true, items: landing,
          ...(!options.missingTransition ? { fromOriginalDispatch: true } : {}) } };
      }
      trace.push('list');
      return { probe: { kind: 'list', url: listUrl, authorId, observedAt: Date.now(), ready: true,
        items: verifying || clicked ? options.later ?? [row(articleId, { status: 'published', publishedAt: undefined, body: undefined })] : options.initial ?? [row(oldId)] } };
    },
    async prepareDraft() { throw new Error('submission cannot prepare a replacement draft'); },
    async dispatch(tabId, ref, verify, _signal, beforeClick) {
      assert.equal(tabId, 1);
      assert.equal(ref, 'final-ref');
      if (!verify({ ...editor(), ...options.drift })) return 'not_dispatched';
      await beforeClick?.();
      trace.push('click');
      clicked = true;
      if (options.lostClick) throw new Error('fixture lost click acknowledgement');
      return 'verified_dispatch';
    },
  };
  const execute = (job = submitJob) => executeDayuSubmission(store, browser, job, {
    submissionId, editorTabId: 1, listTabId: 2, editorTargetId: targetId, editorDocumentKey: documentKey, informationSource,
    async readEditorTarget() { return options.wrongTarget && clicked ? 'replacement-target' : targetId; },
    async beforeDispatch() { trace.push('returned'); }, async beforeClick() {
      trace.push('fresh returned'); if (options.staleHandoff) throw new AppError('cloud_browser_handoff', 'control lost', 409);
    },
  });
  function verify() {
    verifying = true;
    return verifyDayuSubmission(store, browser, verifyJob, { submissionId, tabId: 2 });
  }
  return { execute, verify, trace, view };
}

test('Dayu authorizes exact source, single cover and preview then binds only the original automatic transition', async () => {
  const client = fixture();
  const accepted = await client.execute();
  assert.equal(accepted.state, 'submitted');
  assert.equal(accepted.receipt?.platformArticleId, articleId);
  assert.equal(accepted.receipt?.url, listUrl);
  assert.equal(client.view().expectedPlatformArticleId, articleId);
  assert.deepEqual(client.view().baseline?.articleIds, [oldId]);
  assert.deepEqual(client.trace, ['returned', 'list', 'editor', 'claim', 'fresh returned', 'native fence', 'click', 'original landing',
    'bind original ID', 'record:submitted']);
  assert.equal((await client.verify()).state, 'published');
  assert.deepEqual(client.trace.slice(-2), ['list', 'record:published']);
});

test('Dayu rejects a missing preview, changed source or cover, unregistered body, and unverified frame', async () => {
  for (const client of [fixture({ editor: { panelOpen: false } }), fixture({ editor: { informationSource: '转载' } }),
    fixture({ editor: { coverRef: 'unapproved' } }), fixture({ editor: { bodyRegistered: false } }),
    fixture({ editor: { contentFrameVerified: undefined } })]) {
    await assert.rejects(client.execute(), { code: 'submission_preflight_failed' });
    assert.equal(client.trace.includes('claim'), false);
  }
});

test('Dayu verifies the frozen independent images in order before spending the permit and binding the receipt', async () => {
  const imageRefs = ['fixture-body-vertical', 'fixture-body-horizontal'];
  const approved = fixture({ imageRefs });
  assert.equal((await approved.execute()).state, 'submitted');
  assert.equal(approved.view().expectedPlatformArticleId, articleId);
  assert.equal((await approved.verify()).state, 'published');
  const reversed = fixture({ imageRefs, editor: { bodyImageRefs: [...imageRefs].reverse() } });
  await assert.rejects(reversed.execute(), { code: 'submission_preflight_failed' });
  assert.equal(reversed.trace.includes('claim'), false);
  const drift = fixture({ imageRefs, drift: { bodyImageRefs: [] } });
  assert.equal((await drift.execute()).dispatch, 'not_dispatched');
  assert.equal(drift.trace.includes('click'), false);
});

test('Dayu retains an earlier title collision in the baseline and does not infer an ID from the list', async () => {
  const collision = fixture({ initial: [row(oldId, { title: draft.title, status: 'draft' })] });
  assert.equal((await collision.execute()).state, 'unknown');
  assert.equal(collision.view().baseline?.dayu?.matchingTitle, true);
  assert.equal(collision.trace.filter(step => step === 'click').length, 1);
  assert.equal(collision.trace.includes('bind original ID'), false);
});

test('Dayu refuses to replay an ambiguous claim, changed preview or unreturned handoff', async () => {
  for (const client of [fixture({ lostClaim: true }), fixture({ drift: { bodyCoverCount: 0 } }), fixture({ staleHandoff: true })]) {
    const outcome = await client.execute();
    assert.equal(outcome.state, 'unknown');
    assert.equal(outcome.dispatch, 'not_dispatched');
    assert.equal(client.trace.includes('click'), false);
    await assert.rejects(client.execute({ ...submitJob, recovered: true }), { code: 'submission_permit_unavailable' });
    assert.equal(client.trace.filter(step => step === 'claim').length, 1);
  }
});

test('Dayu refuses to infer an ID from a non-original, stale, later generic or multi-row display', async () => {
  const cases = [fixture({ missingTransition: true }), fixture({ wrongTarget: true }), fixture({ secondPageOnly: true }),
    fixture({ landing: [row(oldId), row(articleId)] }), fixture({ landing: [row(articleId, { publishedAt: undefined })] }),
    fixture({ landing: [row(articleId, { body: undefined })] }), fixture({ landing: [row(articleId, { body: '同标题不同正文' })] }),
    fixture({ landing: [row(articleId, { coverRef: undefined })] }), fixture({ landing: [row(articleId, { coverRef: 'different-cover' })] }),
    fixture({ landing: [row(articleId, { publishedAt: Date.now() - 3600_000 })] }),
    fixture({ landing: [row(articleId), row('6543210987654990', { title: '另一新稿' })] }),
    fixture({ imageRefs: ['frozen-first', 'frozen-second'], landing: [row(articleId, { bodyImageRefs: ['frozen-second', 'frozen-first'], bodyCoverCount: 1 })] }),
    fixture({ imageRefs: ['frozen-first'], landing: [row(articleId, { bodyImageRefs: ['frozen-first'], bodyCoverCount: 0 })] })];
  await Promise.all(cases.map(async client => {
    const outcome = await client.execute();
    assert.equal(outcome.state, 'unknown');
    assert.equal(client.trace.includes('bind original ID'), false);
    assert.equal(client.trace.filter(step => step === 'click').length, 1);
    await assert.rejects(client.verify(), { code: 'submission_receipt_unavailable' });
  }));
});

test('Dayu preserves a lost click acknowledgement until the original transition provides positive evidence', async () => {
  const client = fixture({ lostClick: true });
  const outcome = await client.execute();
  assert.equal(outcome.state, 'submitted');
  assert.equal(outcome.dispatch, 'unknown');
  assert.equal(client.trace.filter(step => step === 'click').length, 1);
});
