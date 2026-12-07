// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import type { CnblogsEditorProbe, CnblogsListProbe, CnblogsPublishingPort } from '../../../browser/cnblogs-publishing.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { cnblogsPublicPostUrl } from '../../../contracts/publishing-settings.ts';
import { classifyPublicationReceipt } from '../evidence.ts';
import type { PublicationReceipt } from '../evidence.ts';
import type { ClaimOptions, PreSubmitBaseline, SubmissionState, TrustedPreparation } from '../store/store.ts';
import { executeCnblogsSubmission, verifyCnblogsSubmission } from './cnblogs.ts';

const authorId = 'fixtureOperator';
const newPost = '19240968', earlierPost = '19240969', latestPost = '19240970';
const submissionId = 'fixture-cnblogs-submission', taskId = 'fixture-cnblogs-task', verificationTaskId = 'fixture-cnblogs-verify';
const listUrl = 'https://i.cnblogs.com/posts', editorUrl = `${listUrl}/edit`;
const draft = { title: '原稿标题', body: '## 原 Markdown\r\n\r\n![原图](https://example.test/image.png)\r\n\r\n    缩进', bodyFormat: 'markdown' as const };
const submitJob = { kind: 'publication', taskId, task: { purpose: 'publication' } } as ClaimedJob;
const verifyJob = { kind: 'publication_verify', taskId: verificationTaskId, task: { purpose: 'publication_receipt' } } as ClaimedJob;
type Row = CnblogsListProbe['items'][number];
const row = (articleId: string, status: Row['status'] = 'published', fields: Partial<Row> = {}): Row => ({
  articleId, authorId, title: draft.title, status, postedAt: Date.now(), ...fields,
});

function fixture(options: { saved?: boolean; initial?: Row[]; late?: Row[]; receiptRows?: Row[];
  changed?: Partial<CnblogsEditorProbe>; afterClaim?: Partial<CnblogsEditorProbe>; lostClaim?: boolean;
  beforeClick?: () => void } = {}) {
  const seen: string[] = [];
  let state: SubmissionState = 'authorized';
  let baseline: PreSubmitBaseline | null = null;
  let dispatchedAt: string | null = null;
  let receipt: PublicationReceipt | null = null;
  let expectedPlatformArticleId: string | null = null;
  let latest = false, clicked = false, verifying = false;
  const prepared = (): CnblogsEditorProbe => ({ kind: 'editor', url: options.saved ? `${editorUrl}/${newPost}` : editorUrl, authorId,
    observedAt: Date.now(), title: draft.title, body: draft.body.replace(/\r\n/g, '\n'), blocking: false,
    ...(options.saved ? { draftId: newPost, finalLabel: '发布草稿' } : { finalLabel: '发布' }), ...options.changed });
  const project = () => ({ id: submissionId, taskId, verificationTaskId, draftId: 'fixture-frozen-draft', contentRevision: 2,
    content: draft, state, receipt, baseline, dispatchedAt, authorId, platformId: 'cnblogs', accountArchived: false, recovery: null,
    expectedPlatformArticleId, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const store = {
    async readForWorker(_job: ClaimedJob, _id: string, flags?: { beforeWrite?: boolean }) {
      if (flags?.beforeWrite) { seen.push('native fence'); options.beforeClick?.(); }
      return project();
    },
    async claimSubmission(_job: ClaimedJob, _id: string, observation: TrustedPreparation, claim: ClaimOptions) {
      assert.ok(observation.finalControl?.ref);
      seen.push(`claim:${observation.finalControl.label}`);
      assert.equal(observation.cnblogsDraftId, claim.platformArticleId);
      assert.equal(state, 'authorized');
      state = 'dispatching';
      baseline = claim.baseline;
      expectedPlatformArticleId = claim.platformArticleId ?? null;
      dispatchedAt = new Date().toISOString();
      if (options.lostClaim) throw new Error('synthetic commit acknowledgement failure');
      return { tabId: observation.tabId, ref: observation.finalControl.ref };
    },
    async markUnknown() { state = 'unknown'; return project(); },
    async recordObservation(_job: ClaimedJob, _id: string, observation: Parameters<typeof classifyPublicationReceipt>[1]) {
      assert.ok(dispatchedAt && baseline);
      receipt = classifyPublicationReceipt({ platformId: 'cnblogs', articleId: 'fixture-frozen-draft', attemptId: submissionId,
        contentVersion: 2, authorId, title: draft.title, dispatchedAt: Date.parse(dispatchedAt), baseline,
        expectedPlatformArticleId: expectedPlatformArticleId ?? undefined }, observation);
      assert.notEqual(receipt.status, 'unknown');
      state = receipt.status;
      seen.push(`record:${state}`);
      return project();
    },
  } as unknown as Parameters<typeof executeCnblogsSubmission>[0];
  const browser: CnblogsPublishingPort = {
    async inspect(tabId) {
      if (tabId === 1) { seen.push('editor'); return { probe: prepared(), finalRef: 'native-final-ref' }; }
      seen.push('list');
      const items = clicked || verifying ? options.receiptRows ?? [row(newPost)] : latest
        ? options.late ?? [row(latestPost, 'draft')] : options.initial ?? [row(earlierPost)];
      return { probe: { kind: 'list', url: listUrl, authorId, observedAt: Date.now(), ready: true, items } };
    },
    async prepareDraft(tabId, input) {
      assert.equal(tabId, 1);
      assert.deepEqual(input.draft, draft);
      assert.deepEqual(input.previousArticleIds, (options.initial ?? [row(earlierPost)]).map(item => item.articleId));
      await input.beforeMutation();
      input.assertWriteWindow?.();
      seen.push('prepare');
      return prepared();
    },
    async dispatch(tabId, ref, verify, _signal, beforeClick) {
      assert.equal(tabId, 1);
      assert.equal(ref, 'native-final-ref');
      if (!verify({ ...prepared(), ...options.afterClaim })) return 'not_dispatched';
      await beforeClick?.();
      seen.push('click');
      clicked = true;
      return 'verified_dispatch';
    },
  };
  const execute = (job = submitJob) => executeCnblogsSubmission(store, browser, job, { submissionId, editorTabId: 1, listTabId: 2,
    async beforeMutation() { seen.push('guard prepare'); }, async beforeDispatch() { seen.push('guard dispatch'); },
    async refreshList() { latest = true; seen.push('refresh'); } });
  const verify = (expected?: string) => {
    verifying = true;
    state = 'unknown';
    dispatchedAt = new Date(Date.now() - 300).toISOString();
    baseline = { authorId, capturedAt: Date.now() - 750, articleIds: [earlierPost] };
    expectedPlatformArticleId = expected ?? null;
    return verifyCnblogsSubmission(store, browser, verifyJob, { submissionId, tabId: 2 });
  };
  return { execute, verify, seen, project };
}

test('Cnblogs authorizes only the original auto-saved draft and preserves the two complete baseline snapshots', async () => {
  const client = fixture({ saved: true, late: [row(latestPost), row(newPost, 'draft')],
    receiptRows: [row(newPost, 'published', { postedAt: undefined, url: cnblogsPublicPostUrl(authorId, newPost)! })] });
  const done = await client.execute();
  assert.equal(done.state, 'published');
  assert.equal(done.receipt?.url, cnblogsPublicPostUrl(authorId, newPost));
  assert.equal(client.project().expectedPlatformArticleId, newPost);
  assert.deepEqual(client.project().baseline?.articleIds, [earlierPost, latestPost]);
  assert.deepEqual(client.seen, ['list', 'guard prepare', 'prepare', 'guard dispatch', 'refresh', 'list', 'editor',
    'claim:发布草稿', 'native fence', 'click', 'refresh', 'list', 'record:published']);
});

test('Cnblogs rejects a pre-existing draft ID and a late row whose title or draft status changed', async () => {
  for (const options of [{ initial: [row(newPost, 'draft')] }, { late: [row(newPost, 'published')] },
    { late: [row(newPost, 'draft', { title: '其他标题' })] }]) {
    const client = fixture({ saved: true, ...options });
    await assert.rejects(client.execute(), { code: 'submission_preflight_failed' });
    assert.equal(client.seen.some(event => event.startsWith('claim:') || event === 'click'), false);
  }
});

test('Cnblogs refuses the 发布草稿 control without an independently minted draft ID', async () => {
  const client = fixture({ changed: { finalLabel: '发布草稿' } });
  await assert.rejects(client.execute(), { code: 'submission_preflight_failed' });
  assert.equal(client.seen.some(event => event.startsWith('claim:') || event === 'click'), false);
});

test('Cnblogs compares exact Markdown source, and a changed final target after claim cannot click', async () => {
  const client = fixture({ changed: { body: draft.body.replace(/\r\n/g, '\n').replace('    缩进', '缩进') } });
  await assert.rejects(client.execute(), { code: 'submission_preflight_failed' });
  assert.equal(client.seen.some(event => event.startsWith('claim:')), false);
  const replaced = fixture({ afterClaim: { url: `${editorUrl}/${newPost}`, draftId: newPost, finalLabel: '发布草稿' } });
  assert.equal((await replaced.execute()).state, 'unknown');
  assert.equal(replaced.seen.includes('click'), false);
});

test('Cnblogs never clicks after lease loss or an ambiguous permit acknowledgement', async () => {
  for (const client of [fixture({ beforeClick() { throw new AppError('lease_lost', 'lease lost', 409); } }), fixture({ lostClaim: true })]) {
    const result = await client.execute();
    assert.equal(result.state, 'unknown');
    assert.equal(result.dispatch, 'not_dispatched');
    assert.equal(client.seen.includes('click'), false);
    await assert.rejects(client.execute({ ...submitJob, recovered: true }), { code: 'submission_permit_unavailable' });
    assert.equal(client.seen.filter(event => event.startsWith('claim:')).length, 1);
  }
});

test('Cnblogs does not attach an older same-title row omitted by an earlier partial page', async () => {
  const client = fixture({ receiptRows: [row(earlierPost), row(newPost, 'published', { postedAt: Date.now() - 3_600_000 }),
    row(latestPost, 'published', { postedAt: undefined })] });
  const result = await client.verify();
  assert.equal(result.state, 'unknown');
  assert.equal(result.dispatch, 'read_only');
  assert.deepEqual(client.seen, ['list', 'list', 'list', 'list']);
});

test('Cnblogs requires a uniquely identified explicit outcome, allowing known-ID review with missing seconds', async () => {
  const ambiguous = fixture({ receiptRows: [row(newPost), row(latestPost, 'draft')] });
  assert.equal((await ambiguous.verify()).state, 'unknown');
  for (const state of ['submitted', 'rejected'] as const) {
    const client = fixture({ receiptRows: [row(latestPost), row(newPost, state, { postedAt: undefined })] });
    const result = await client.verify(newPost);
    assert.equal(result.state, state);
    assert.equal(result.receipt?.platformArticleId, newPost);
    assert.deepEqual(client.seen, ['list', `record:${state}`]);
  }
});
