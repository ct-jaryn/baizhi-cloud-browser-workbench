// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import type { MediumEditorProbe, MediumPublishingPort } from '../../../browser/medium-publishing.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { classifyPublicationReceipt } from '../evidence.ts';
import type { PublicationReceipt } from '../evidence.ts';
import type { ClaimOptions, PreSubmitBaseline, SubmissionState, TrustedPreparation } from '../store/store.ts';
import { executeMediumSubmission, verifyMediumSubmission } from './medium.ts';

type Probe = Awaited<ReturnType<MediumPublishingPort['inspect']>>['probe'];
type List = Extract<Probe, { kind: 'list' }>;
const draftId = 'f012345678ab', oldId = 'bf0123456789', authorId = 'fixture_writer';
const editorUrl = `https://medium.com/p/${draftId}/edit`, listUrl = 'https://medium.com/me/stories/public';
const receiptUrl = `https://medium.com/p/${draftId}/submission`;
const permalink = `https://medium.com/@${authorId}/original-story-${draftId}`;
const topics = ['Engineering', 'Browser automation'];
const draft = { title: 'Original story', body: 'First paragraph.\r\n\r\n  Second paragraph.\r\nSoft break.', bodyFormat: 'plain' as const };
const submissionId = 'original-permit', taskId = 'original-task', verificationTaskId = 'verification-task';
const editorTargetId = 'original-target';
const submitJob = { kind: 'publication', taskId, task: { purpose: 'publication' } } as ClaimedJob;
const verifyJob = { kind: 'publication_verify', taskId: verificationTaskId, task: { purpose: 'publication_receipt' } } as ClaimedJob;
const article = { articleId: draftId, authorId, title: draft.title, url: permalink };
const oldArticle = { ...article, articleId: oldId, url: `https://medium.com/@${authorId}/previous-story-${oldId}` };

function fixture(options: { panel?: Partial<MediumEditorProbe>; changed?: Partial<MediumEditorProbe>;
  afterBaselinePanel?: Partial<MediumEditorProbe>; afterClickPanel?: Partial<MediumEditorProbe>;
  noAcceptance?: boolean; noList?: boolean; unavailableBaseline?: boolean; baselineItems?: List['items']; receiptItems?: List['items']; verifyProof?: Probe;
  lostClaim?: boolean; afterClick?: () => void; staleFence?: boolean; switchTargetAt?: 'before_claim' | 'after_claim' | 'after_click' } = {}) {
  const trace: string[] = [];
  const unknownReasons: Array<string | undefined> = [];
  let state: SubmissionState = 'authorized';
  let baseline: PreSubmitBaseline | null = null, dispatchedAt: string | null = null, expectedPlatformArticleId: string | null = null;
  let receipt: PublicationReceipt | null = null;
  let clicked = false;
  let verifying = false;
  let expectedPublication: string | null = null, expectedPaywall = false;
  const editor = (): MediumEditorProbe => ({ kind: 'editor', authorId, url: editorUrl, title: draft.title,
    body: draft.body.replace(/\r\n/g, '\n'), observedAt: Date.now(), blocking: false, draftId, saved: true, panelOpen: true,
    personalPublic: true, publishable: true, target: { kind: 'personal' }, paywalled: false, paywallVisible: false,
    topics, finalLabel: 'Publish now', ...options.panel });
  const project = () => ({ id: submissionId, taskId, verificationTaskId, draftId: 'fixture-original', accountId: 'fixture-account',
    contentRevision: 4, platformId: 'medium', content: draft, state, baseline, dispatchedAt, expectedPlatformArticleId,
    receipt, recovery: null, authorId, accountArchived: false, preparationTargetId: editorTargetId, platformDraftId: draftId,
    expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const store = {
    async readForWorker(_job: ClaimedJob, _id: string, flags?: { beforeWrite?: boolean }) {
      if (flags?.beforeWrite) {
        trace.push('native fence');
        if (options.staleFence) throw new AppError('lease_lost', 'lease lost', 409);
      }
      return project();
    },
    async claimSubmission(_job: ClaimedJob, _id: string, observation: TrustedPreparation, permit: ClaimOptions) {
      trace.push('claim');
      assert.deepEqual(observation.medium, { draftId, targetId: editorTargetId, topics,
        publication: expectedPublication, paywalled: expectedPaywall });
      assert.ok(observation.finalControl?.ref);
      assert.equal(permit.platformArticleId, draftId);
      assert.equal(state, 'authorized');
      baseline = permit.baseline;
      expectedPlatformArticleId = permit.platformArticleId ?? null;
      state = 'dispatching';
      dispatchedAt = new Date().toISOString();
      if (options.lostClaim) throw new Error('lost SQL acknowledgement');
      return { tabId: observation.tabId, ref: observation.finalControl.ref };
    },
    async markUnknown(_job: ClaimedJob, _id: string, reason?: string) {
      unknownReasons.push(reason);
      if (state === 'dispatching') state = 'unknown';
      return project();
    },
    async recordObservation(_job: ClaimedJob, _id: string, observation: Parameters<typeof classifyPublicationReceipt>[1]) {
      assert.ok(baseline && dispatchedAt);
      receipt = classifyPublicationReceipt({ articleId: 'fixture-original', attemptId: submissionId, contentVersion: 4,
        authorId, title: draft.title, platformId: 'medium', baseline, dispatchedAt: Date.parse(dispatchedAt),
        expectedPlatformArticleId: draftId, expectedPlatformDraftId: draftId }, observation);
      assert.notEqual(receipt.status, 'unknown');
      state = receipt.status;
      trace.push(`record:${state}`);
      return project();
    },
  } as unknown as Parameters<typeof executeMediumSubmission>[0];
  const browser: MediumPublishingPort = {
    async inspect(tabId) {
      if (tabId === 1) {
        trace.push('editor');
        if (clicked && !options.noAcceptance) return { probe: { kind: 'acceptance', url: receiptUrl,
          authorId, title: draft.title, articleId: draftId, observedAt: Date.now(), text: 'Your story has been published and sent!' } };
        const afterBaseline = trace.includes('list') ? options.afterBaselinePanel : undefined;
        const probe = { ...editor(), ...(clicked ? options.afterClickPanel : afterBaseline) };
        return probe.blocking ? { probe } : { probe, finalRef: 'final-control' };
      }
      trace.push('list');
      if (verifying && options.verifyProof) return { probe: options.verifyProof };
      const items = (verifying || clicked && !options.noList) ? options.receiptItems ?? [article, oldArticle] : options.baselineItems ?? [oldArticle];
      return { probe: { kind: 'list', url: listUrl, authorId, observedAt: Date.now(), ready: clicked || verifying || !options.unavailableBaseline, items } };
    },
    async prepareDraft() { throw new Error('submission cannot prepare a replacement draft'); },
    async dispatch(tabId, ref, verify, _signal, beforeClick) {
      assert.equal(tabId, 1);
      assert.equal(ref, 'final-control');
      if (!verify({ ...editor(), ...options.changed })) return 'not_dispatched';
      await beforeClick?.();
      trace.push('click');
      clicked = true;
      options.afterClick?.();
      return 'verified_dispatch';
    },
  };
  function execute(job = submitJob, extra: { publication?: string; paywalled?: boolean } = {}) {
    expectedPublication = extra.publication?.trim() || null;
    expectedPaywall = extra.paywalled === true;
    return executeMediumSubmission(store, browser, job, { editorTabId: 1, editorTargetId, listTabId: 2, submissionId, topics,
      publication: extra.publication, paywalled: extra.paywalled,
      async readEditorTarget() {
        if (options.switchTargetAt === 'before_claim' || options.switchTargetAt === 'after_claim' && state === 'dispatching' ||
          options.switchTargetAt === 'after_click' && clicked) return 'replacement-target';
        return editorTargetId;
      },
      async beforeDispatch() { trace.push('returned control'); }, async refreshList() { trace.push('refresh'); } });
  }
  function verify() {
    verifying = true;
    if (state === 'authorized') {
      dispatchedAt = new Date(Date.now() - 250).toISOString();
      baseline = { authorId, capturedAt: Date.now() - 500, articleIds: [oldId] };
      expectedPlatformArticleId = draftId;
      state = 'unknown';
    }
    return verifyMediumSubmission(store, browser, verifyJob, { submissionId, tabId: 2 });
  }
  return { trace, unknownReasons, execute, verify, project };
}

test('Medium spends one use for the original personal draft and settles only in the original Published list', async () => {
  const client = fixture();
  const delivered = await client.execute();
  assert.equal(delivered.state, 'published');
  assert.equal(delivered.receipt?.url, permalink);
  assert.deepEqual(client.project().baseline?.articleIds, [oldId]);
  assert.deepEqual(client.trace, ['returned control', 'editor', 'list', 'editor', 'claim', 'native fence', 'click', 'editor',
    'record:submitted', 'refresh', 'list', 'record:published']);
});

test('Medium keeps a genuine original acceptance submitted until Published list supports it', async () => {
  const client = fixture({ noList: true });
  const accepted = await client.execute();
  assert.equal(accepted.state, 'submitted');
  assert.equal(accepted.receipt?.platformArticleId, draftId);
  assert.equal(client.trace.filter(event => event === 'click').length, 1);
  assert.equal(client.trace.includes('record:published'), false);
});

test('Medium rejects a different title, body, topics, setting, and a known already-published draft before claim', async () => {
  const panels: Partial<MediumEditorProbe>[] = [{ title: 'Other title' }, { body: 'Other body' }, { topics: ['Another'] },
    { publishable: false }, { panelOpen: false }, { saved: false }];
  for (const panel of panels) {
    const client = fixture({ panel });
    await assert.rejects(client.execute(), { code: 'submission_preflight_failed' });
    assert.equal(client.trace.includes('claim'), false);
  }
  const prior = fixture({ baselineItems: [article] });
  await assert.rejects(prior.execute(), { code: 'submission_evidence_unbound' });
  assert.equal(prior.trace.includes('click'), false);
});

test('Medium reports original editor warnings before claiming submission, including warnings before the Published baseline', async () => {
  for (const siteIssue of ['medium_rate_limited', 'medium_save_failed'] as const) {
    const client = fixture({ panel: { blocking: true, siteIssue }, unavailableBaseline: true });
    await assert.rejects(client.execute(), { code: siteIssue });
    assert.deepEqual(client.trace, ['returned control', 'editor']);
    assert.equal(client.project().state, 'authorized');
    assert.deepEqual(client.unknownReasons, []);
  }
  const newWarning = fixture({ afterBaselinePanel: { blocking: true, siteIssue: 'medium_rate_limited' } });
  await assert.rejects(newWarning.execute(), { code: 'medium_rate_limited' });
  assert.deepEqual(newWarning.trace, ['returned control', 'editor', 'list', 'editor']);
  assert.equal(newWarning.project().state, 'authorized');
  assert.deepEqual(newWarning.unknownReasons, []);
});

test('Medium ignores editor warnings from another target, draft or author, or stale observations', async () => {
  const warning = { blocking: true, siteIssue: 'medium_rate_limited' } as const;
  const clients = [fixture({ panel: warning, switchTargetAt: 'before_claim' }),
    fixture({ panel: { ...warning, url: `https://medium.com/p/${oldId}/edit` } }),
    fixture({ panel: { ...warning, draftId: oldId } }),
    fixture({ panel: { ...warning, authorId: 'other_writer' } }),
    fixture({ panel: { ...warning, observedAt: Date.now() - 120_000 } })];
  for (const client of clients) {
    await assert.rejects(client.execute(), { code: 'submission_preflight_failed' });
    assert.ok(!client.trace.includes('claim') && !client.trace.includes('click'));
    assert.deepEqual(client.unknownReasons, []);
  }
});

test('Medium accepts an original publication target and paywall only when both match the frozen settings', async () => {
  const publicationTarget = { target: { kind: 'publication' as const, name: 'Better Writing' }, personalPublic: false };
  const delivered = await fixture({ panel: publicationTarget }).execute(submitJob, { publication: 'Better Writing' });
  assert.equal(delivered.state, 'published');
  assert.equal(delivered.dispatch, 'verified_dispatch');

  const paywalled = await fixture({ panel: { ...publicationTarget, paywalled: true, paywallVisible: true } })
    .execute(submitJob, { publication: 'Better Writing', paywalled: true });
  assert.equal(paywalled.state, 'published');

  for (const [panel, extra] of [
    [{ ...publicationTarget, target: { kind: 'publication' as const, name: 'Another Publication' } }, { publication: 'Better Writing' }],
    [publicationTarget, { publication: 'Better Writing', paywalled: true }],
    [{ ...publicationTarget, paywalled: false, paywallVisible: true }, { publication: 'Better Writing', paywalled: true }],
    [{ target: { kind: 'personal' as const } }, { publication: 'Better Writing' }],
  ] as const) {
    const client = fixture({ panel });
    await assert.rejects(client.execute(submitJob, extra), { code: 'submission_preflight_failed' });
    assert.equal(client.trace.includes('claim'), false);
  }
});

test('Medium never replays a lost permit, changed editor, or lost database fence', async () => {
  const cases = [fixture({ lostClaim: true }), fixture({ staleFence: true }), fixture({ changed: { panelOpen: false } }),
    fixture({ switchTargetAt: 'after_claim' })];
  for (const client of cases) {
    const delivered = await client.execute();
    assert.equal(delivered.state, 'unknown');
    assert.equal(delivered.dispatch, 'not_dispatched');
    assert.equal(client.trace.includes('click'), false);
    await assert.rejects(client.execute({ ...submitJob, recovered: true }), { code: 'submission_permit_unavailable' });
    assert.equal(client.trace.filter(event => event === 'claim').length, 1);
  }
});

test('Medium does not accept success from a replacement tab, but the same-ID owner list can reconcile', async () => {
  const client = fixture({ switchTargetAt: 'after_click' });
  assert.equal((await client.execute()).state, 'published');
  assert.equal(client.trace.includes('record:submitted'), false);
  assert.equal(client.trace.filter(event => event === 'click').length, 1);
});

test('Medium preserves an original editor warning after clicking once and leaves the result open for read-only verification', async () => {
  const siteIssue = 'medium_rate_limited';
  const client = fixture({ noAcceptance: true, noList: true, afterClickPanel: { blocking: true, siteIssue } });
  const delivered = await client.execute();
  assert.equal(delivered.state, 'unknown');
  assert.equal(delivered.siteIssue, siteIssue);
  assert.equal(delivered.receipt, null);
  assert.ok(client.trace.includes('refresh'));
  assert.deepEqual(client.unknownReasons, [siteIssue]);
  await assert.rejects(client.execute(), { code: 'submission_permit_unavailable' });
  const verified = await client.verify();
  assert.equal(verified.state, 'published');
  assert.equal(verified.dispatch, 'read_only');
  assert.equal(verified.receipt?.url, permalink);
  assert.equal(client.trace.filter(event => event === 'claim').length, 1);
  assert.equal(client.trace.filter(event => event === 'click').length, 1);
});

test('Medium does not save an editor warning from a replacement tab, draft, or author after clicking', async () => {
  const options = { noAcceptance: true, noList: true };
  const warning = { blocking: true, siteIssue: 'medium_rate_limited' } as const;
  const clients = [fixture({ ...options, switchTargetAt: 'after_click', afterClickPanel: warning }),
    fixture({ ...options, afterClickPanel: { ...warning, url: `https://medium.com/p/${oldId}/edit`, draftId: oldId } }),
    fixture({ ...options, afterClickPanel: { ...warning, authorId: 'other_writer' } })];
  await Promise.all(clients.map(async client => {
    const delivered = await client.execute();
    assert.equal(delivered.state, 'unknown');
    assert.equal(delivered.siteIssue, undefined);
    assert.deepEqual(client.unknownReasons, [undefined]);
    assert.equal(client.trace.filter(event => event === 'click').length, 1);
  }));
});

test('Medium prefers the original Published entry to an editor warning and does not mark the submission unknown', async () => {
  const client = fixture({ noAcceptance: true, afterClickPanel: { blocking: true, siteIssue: 'medium_save_failed' } });
  const delivered = await client.execute();
  assert.equal(delivered.state, 'published');
  assert.equal(delivered.receipt?.url, permalink);
  assert.equal(delivered.siteIssue, undefined);
  assert.deepEqual(client.unknownReasons, []);
  assert.equal(client.trace.filter(event => event === 'click').length, 1);
});

test('Medium preserves the single dispatch when the native acknowledgement is lost after the click', async () => {
  const client = fixture({ afterClick() { throw new Error('lost navigation acknowledgement'); } });
  const delivered = await client.execute();
  assert.equal(delivered.dispatch, 'unknown');
  assert.equal(delivered.state, 'published');
  assert.equal(client.trace.filter(event => event === 'click').length, 1);
});

test('Medium read-only recovery uses exact owner, draft ID, title, and personal Published permalink', async () => {
  const verified = fixture({ receiptItems: [oldArticle, article] });
  assert.equal((await verified.verify()).state, 'published');
  assert.deepEqual(verified.trace, ['list', 'record:published']);
  const unlisted = fixture({ verifyProof: { kind: 'article', ...article, observedAt: Date.now() } });
  const sameTitleWrongId = fixture({ receiptItems: [oldArticle] });
  const wrongAuthor = fixture({ receiptItems: [{ ...article, url: permalink.replace(`@${authorId}`, '@somebody_else') }] });
  for (const client of [unlisted, sameTitleWrongId, wrongAuthor]) {
    assert.equal((await client.verify()).state, 'unknown');
    assert.ok(client.trace.every(event => event === 'list'));
  }
});
