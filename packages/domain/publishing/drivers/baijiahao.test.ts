// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import type { BaijiahaoEditorProbe, BaijiahaoListProbe, BaijiahaoPublishingPort } from '../../../browser/baijiahao-publishing.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { classifyPublicationReceipt } from '../evidence.ts';
import type { PublicationReceipt } from '../evidence.ts';
import type { ClaimOptions, PreSubmitBaseline, SubmissionState, TrustedPreparation } from '../store/store.ts';
import { executeBaijiahaoSubmission, verifyBaijiahaoSubmission } from './baijiahao.ts';

const authorId = '890123456789012', postId = '12345678901234567', oldId = '12345678901234568';
const origin = 'https://baijiahao.baidu.com';
const editorUrl = `${origin}/builder/rc/edit?type=news`, listUrl = `${origin}/builder/rc/content`;
const clueUrl = `${origin}/builder/rc/clue?from=news&article_id=${postId}`;
const body = '这是原稿的第一段。\r\n\r\n  这是原稿的第二段。';
const coverRef = 'fixture-workspace-cover';
const draft = { title: '完整原稿标题', body, bodyFormat: 'plain' as const, coverRef, imageRequirement: 'required' as const };
const submissionId = 'fixture-submission', taskId = 'fixture-original-task', verificationTaskId = 'fixture-verify-task';
const targetId = 'fixture-original-editor-target';
const documentKey = `baijiahao_${'f'.repeat(64)}`;
const submitJob = { kind: 'publication', taskId, task: { purpose: 'publication' } } as ClaimedJob;
const verifyJob = { kind: 'publication_verify', taskId: verificationTaskId, task: { purpose: 'publication_receipt' } } as ClaimedJob;
type Row = BaijiahaoListProbe['items'][number];
const row = (articleId: string, status: Row['status'] = 'published', fields: Partial<Row> = {}): Row => ({
  articleId, authorId, title: draft.title, status, publishedAt: Date.now(), ...fields,
});

function fixture(options: { editor?: Partial<BaijiahaoEditorProbe>; afterClaim?: Partial<BaijiahaoEditorProbe>; receiptRows?: Row[];
  lostClaim?: boolean; lostClick?: boolean; leaseLost?: boolean; swappedTarget?: boolean; swappedDocument?: boolean; swappedAfterClick?: boolean;
  wrongAccountList?: boolean; noClue?: boolean; clueId?: string; staleReturnedControl?: boolean; transientTransition?: boolean } = {}) {
  let state: SubmissionState = 'authorized';
  let baseline: PreSubmitBaseline | null = null, dispatchedAt: string | null = null;
  let receipt: PublicationReceipt | null = null;
  let expectedPlatformArticleId: string | null = null;
  let clicked = false, verifying = false, staleTransition = Boolean(options.transientTransition);
  const trace: string[] = [];
  const editor = (): BaijiahaoEditorProbe => ({ kind: 'editor', url: editorUrl, authorId, observedAt: Date.now(), title: draft.title,
    body: body.replace(/\r\n/g, '\n'), contentFrameUrl: `${origin}/ue-fixture`, contentFrameVerified: true,
    bodyRegistered: true, coverRef, blocking: false, ...options.editor });
  const view = () => ({ id: submissionId, draftId: 'fixture-draft', accountId: 'fixture-account', contentRevision: 3, state, authorId,
    content: draft, platformId: 'baijiahao', accountArchived: false, taskId, verificationTaskId, preparationTargetId: documentKey,
    expiresAt: new Date(Date.now() + 60_000).toISOString(), baseline, dispatchedAt, expectedPlatformArticleId, receipt, recovery: null });
  const store = {
    async readForWorker(_job: ClaimedJob, _id: string, flags?: { beforeWrite?: boolean }) {
      if (flags?.beforeWrite) {
        trace.push('native fence');
        if (options.leaseLost) throw new AppError('lease_lost', 'lease lost', 409);
      }
      return view();
    },
    async claimSubmission(_job: ClaimedJob, _id: string, observation: TrustedPreparation, claim: ClaimOptions) {
      trace.push('claim');
      assert.equal(observation.observedCoverRef, coverRef);
      assert.deepEqual(observation.fieldChecks, [{ field: 'cover', required: true, state: 'present' }]);
      assert.deepEqual(observation.baijiahao, { targetId: documentKey, bodyRegistered: true });
      assert.equal(observation.contentFrameVerified, true);
      assert.equal(observation.finalControl?.label, '发布');
      assert.ok(observation.finalControl?.ref);
      assert.equal(claim.platformArticleId, undefined);
      state = 'dispatching';
      baseline = claim.baseline;
      dispatchedAt = new Date().toISOString();
      if (options.lostClaim) throw new Error('lost SQL acknowledgement');
      return { tabId: observation.tabId, ref: observation.finalControl.ref };
    },
    async bindBaijiahaoDispatchArticle(_job: ClaimedJob, _id: string, proof: { articleId: string }) {
      assert.equal(proof.articleId, postId);
      assert.equal(state, 'dispatching');
      trace.push('bind original clue');
      expectedPlatformArticleId = proof.articleId;
    },
    async markUnknown() { if (state === 'dispatching') state = 'unknown'; return view(); },
    async recordObservation(_job: ClaimedJob, _id: string, observation: Parameters<typeof classifyPublicationReceipt>[1]) {
      assert.ok(baseline && dispatchedAt);
      receipt = classifyPublicationReceipt({ articleId: 'fixture-draft', attemptId: submissionId, contentVersion: 3,
        platformId: 'baijiahao', authorId, title: draft.title, baseline, dispatchedAt: Date.parse(dispatchedAt),
        expectedPlatformArticleId: expectedPlatformArticleId ?? undefined }, observation);
      assert.notEqual(receipt.status, 'unknown');
      state = receipt.status;
      trace.push(`record:${state}`);
      return view();
    },
  } as unknown as Parameters<typeof executeBaijiahaoSubmission>[0];
  const browser: BaijiahaoPublishingPort = {
    async documentKey() { return options.swappedDocument && state === 'dispatching' ? 'replacement-document' : documentKey; },
    async inspect(tabId, _signal, opts) {
      if (tabId === 1) {
        if (clicked && !options.noClue) {
          trace.push('read clue');
          const articleId = options.clueId ?? postId;
          return { probe: { kind: 'dispatch_receipt', url: clueUrl.replace(postId, articleId), authorId, observedAt: Date.now(), articleId } };
        }
        if (clicked) { trace.push('no clue'); return { probe: editor() }; }
        assert.equal(opts?.coverRef, coverRef);
        trace.push('editor');
        return { probe: editor(), finalRef: 'fixture-final-control' };
      }
      trace.push('list');
      return { probe: { kind: 'list', url: listUrl, authorId: options.wrongAccountList ? '999999' : authorId, ready: true, observedAt: Date.now(),
        items: clicked || verifying ? options.receiptRows ?? [row(postId), row(oldId)] : [row(oldId)] } };
    },
    async prepareDraft() { throw new Error('submission cannot prepare a new page'); },
    async dispatch(tabId, ref, verify, _signal, beforeClick) {
      assert.equal(tabId, 1);
      assert.equal(ref, 'fixture-final-control');
      if (!verify({ ...editor(), ...options.afterClaim })) return 'not_dispatched';
      await beforeClick?.();
      clicked = true;
      trace.push('click');
      if (options.lostClick) throw new Error('lost browser acknowledgement');
      return 'verified_dispatch';
    },
  };
  const execute = (job = submitJob) => executeBaijiahaoSubmission(store, browser, job, {
    submissionId, editorTabId: 1, editorTargetId: targetId, editorDocumentKey: documentKey, listTabId: 2,
    async readEditorTarget() {
      if (clicked && staleTransition) {
        staleTransition = false;
        trace.push('target reloading');
        throw new Error('The current generation is navigating');
      }
      return options.swappedTarget && state === 'dispatching' || options.swappedAfterClick && clicked ? 'foreign-target' : targetId;
    },
    async beforeDispatch() { trace.push('returned control'); }, async refreshList() { trace.push('refresh'); },
    async beforeClick() {
      trace.push('fresh returned control');
      if (options.staleReturnedControl) throw new AppError('cloud_browser_handoff', 'control lost', 409);
    },
  });
  function verify(knownId?: string) {
    verifying = true;
    if (state === 'authorized') {
      state = knownId ? 'submitted' : 'unknown';
      dispatchedAt = new Date(Date.now() - 250).toISOString();
      baseline = { authorId, capturedAt: Date.now() - 500, articleIds: [oldId] };
      expectedPlatformArticleId = knownId ?? null;
      if (knownId) receipt = { status: 'submitted', platformArticleId: knownId, reason: 'list_submitted', evidence: [], simulated: false };
    }
    return verifyBaijiahaoSubmission(store, browser, verifyJob, { submissionId, tabId: 2 });
  }
  return { execute, verify, trace, view };
}

test('Baijiahao spends one permit for the original account, registered frame and frozen cover', async () => {
  const client = fixture();
  const published = await client.execute();
  assert.equal(published.state, 'published');
  assert.equal(published.receipt?.platformArticleId, postId);
  assert.equal(published.receipt?.url, listUrl);
  assert.deepEqual(client.view().baseline?.articleIds, [oldId]);
  assert.deepEqual(client.trace, ['returned control', 'list', 'editor', 'claim', 'fresh returned control', 'native fence', 'click', 'read clue',
    'bind original clue', 'refresh', 'list', 'record:published']);
});

test('Baijiahao rechecks the same target after transient navigation without clicking again', async () => {
  const client = fixture({ transientTransition: true });
  const published = await client.execute();
  assert.equal(published.state, 'published');
  assert.equal(published.receipt?.platformArticleId, postId);
  assert.equal(client.trace.filter(event => event === 'click').length, 1);
  assert.deepEqual(client.trace.slice(client.trace.indexOf('target reloading'), -2), ['target reloading', 'read clue', 'bind original clue', 'refresh']);
});

test('Baijiahao rejects changed title, body, selected cover, registered status or frame before claiming', async () => {
  for (const editor of [{ title: '其他标题' }, { body: '其他正文' }, { coverRef: 'foreign-cover' }, { coverRef: undefined },
    { bodyRegistered: false }, { contentFrameVerified: undefined }, { contentFrameUrl: 'https://example.test/foreign-frame' }]) {
    const client = fixture({ editor });
    await assert.rejects(client.execute(), { code: 'submission_preflight_failed' });
    assert.equal(client.trace.includes('claim'), false);
  }
});

test('Baijiahao does not click after changed frame, page target, document, handoff, lease or lost SQL acknowledgement', async () => {
  for (const client of [fixture({ afterClaim: { contentFrameUrl: `${origin}/new-frame` } }), fixture({ swappedTarget: true }),
    fixture({ swappedDocument: true }), fixture({ leaseLost: true }), fixture({ lostClaim: true }), fixture({ staleReturnedControl: true })]) {
    const result = await client.execute();
    assert.equal(result.dispatch, 'not_dispatched');
    assert.equal(result.state, 'unknown');
    assert.equal(client.trace.includes('click'), false);
    await assert.rejects(client.execute({ ...submitJob, recovered: true }), { code: 'submission_permit_unavailable' });
    assert.equal(client.trace.filter(stage => stage === 'claim').length, 1);
  }
});

test('Baijiahao reconciles a lost native acknowledgement only through the owner list', async () => {
  const client = fixture({ lostClick: true, receiptRows: [row(postId, 'submitted')] });
  const result = await client.execute();
  assert.equal(result.dispatch, 'unknown');
  assert.equal(result.state, 'submitted');
  assert.equal(client.trace.filter(stage => stage === 'click').length, 1);
});

test('Baijiahao refuses title-only reconciliation if the dispatch clue is missing, pre-existing, or in a different native tab', async () => {
  for (const client of [fixture({ noClue: true }), fixture({ clueId: oldId }), fixture({ swappedAfterClick: true })]) {
    const result = await client.execute();
    assert.equal(result.state, 'unknown');
    assert.equal(client.trace.includes('bind original clue'), false);
    assert.equal(client.trace.filter(event => event === 'click').length, 1);
    await assert.rejects(client.verify(), { code: 'submission_receipt_unavailable' });
  }
});

test('Baijiahao read-only recovery rejects wrong owner, wrong ID, draft and wrong title', async () => {
  for (const client of [fixture({ wrongAccountList: true }), fixture({ receiptRows: [row('12345678901234599')] }),
    fixture({ receiptRows: [row(postId, 'draft')] }), fixture({ receiptRows: [row(postId, 'published', { title: '其他标题' })] })]) {
    assert.equal((await client.verify(postId)).state, 'submitted');
    assert.deepEqual(client.trace, ['list', 'list', 'list', 'list']);
  }
});

test('Baijiahao verifies an already accepted original ID without a fresh timestamp', async () => {
  const client = fixture({ receiptRows: [row(oldId), row('12345678901234599'), row(postId, 'published', { publishedAt: undefined,
    url: 'https://example.test/synthetic' })] });
  const result = await client.verify(postId);
  assert.equal(result.state, 'published');
  assert.equal(result.receipt?.platformArticleId, postId);
  assert.equal(result.receipt?.url, listUrl);
  assert.deepEqual(client.trace, ['list', 'record:published']);
});
