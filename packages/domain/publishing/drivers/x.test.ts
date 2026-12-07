// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TextPostPort } from '../../../browser/text-post.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import { classifyPublicationReceipt, publicationBodyFingerprint } from '../index.ts';
import type { PublicationObservation, PublicationReceipt } from '../index.ts';
import { executeXSubmission } from './x.ts';

const handle = 'fixture_writer', authorId = '1234567890', draftId = '1a2b3c4d', submissionId = 'x-permit';
const body = '今天核对 X 受控短帖。\n第二行保留。';
const job = { kind: 'publication', taskId: 'x-task', task: { purpose: 'publication' } } as ClaimedJob;

function fixture(overrides: { recovered?: boolean; badBody?: boolean; noNewPost?: boolean } = {}) {
  let state: 'authorized' | 'dispatching' | 'unknown' | 'published' = 'authorized';
  let clicked = false, dispatchedAt: string | null = null;
  let storedBaseline: { authorId: string; capturedAt: number; articleIds: string[] } | null = null;
  let receipt: PublicationReceipt | null = null;
  const trace: string[] = [];
  const entry = () => ({ id: submissionId, draftId, accountId: 'account', taskId: job.taskId, contentRevision: 2, state,
    authorizedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), dispatchedAt,
    receipt, verificationTaskId: null, recovery: null, manualReview: null,
    content: { title: '', body, bodyFormat: 'plain' as const }, platformId: 'x', authorId, accountHandle: handle,
    accountArchived: false, baseline: storedBaseline,
    expectedPlatformArticleId: null, preparationTargetId: null, platformDraftId: null });
  const baseline = () => ({ authorId, capturedAt: Date.now(), articleIds: ['111'] });
  const store = {
    async readForWorker(_job: ClaimedJob, _id: string, flags?: { beforeWrite?: boolean }) {
      if (flags?.beforeWrite) trace.push('fence');
      return entry();
    },
    async claimSubmission(_job: ClaimedJob, _id: string, observation: { finalControl?: { ref?: string } }, options: { baseline: { articleIds: string[] } }) {
      trace.push('claim');
      assert.equal(observation.finalControl?.ref, 'final');
      assert.deepEqual(options.baseline.articleIds, ['111']);
      state = 'dispatching';
      dispatchedAt = new Date().toISOString();
      storedBaseline = baseline();
      return { tabId: 8, ref: 'final' };
    },
    async markUnknown() {
      trace.push('unknown');
      state = 'unknown';
      return entry();
    },
    async recordObservation(_job: ClaimedJob, _id: string, observation: PublicationObservation) {
      const binding = { articleId: draftId, attemptId: submissionId, contentVersion: 2, authorId, title: '',
        platformId: 'x' as const, bodyHash: publicationBodyFingerprint(body), imageCount: 0,
        dispatchedAt: Date.parse(dispatchedAt!), baseline: baseline() };
      receipt = classifyPublicationReceipt(binding, observation);
      assert.equal(receipt.status, 'published');
      state = 'published';
      trace.push('record');
      return entry();
    },
  };
  const port: TextPostPort = {
    async open() { return 9; },
    async close() {},
    async editor() { return { body: overrides.badBody ? 'other' : body, length: overrides.badBody ? 5 : body.length, ref: 'editor' }; },
    async fill() { trace.push('fill'); },
    async submit() { return { ref: 'final', label: 'Post' }; },
    async posts() { return clicked && !overrides.noNewPost ? [{ id: '111', url: `https://x.com/${handle}/status/111`, text: '' },
      { id: '222', url: `https://x.com/${handle}/status/222`, text: body }] : [{ id: '111', url: `https://x.com/${handle}/status/111`, text: '' }]; },
    async click() { clicked = true; trace.push('click'); return 'clicked'; },
    async text() { return body; },
    async navigate() {},
    async url(tabId) { return tabId === 7 ? `https://x.com/${handle}` : 'https://x.com/compose/post'; },
    async tabs() { return [{ tabId: 7, url: `https://x.com/${handle}` }, { tabId: 8, url: 'https://x.com/compose/post' }]; },
  };
  const execute = () => executeXSubmission(store as unknown as Parameters<typeof executeXSubmission>[0], port,
    overrides.recovered ? { ...job, recovered: true } : job, {
    submissionId, editorTabId: 8, listTabId: 7, async beforeDispatch() { trace.push('dispatch'); } });
  return { execute, trace, state: () => state };
}

test('X spends one permit for the original composer and settles only a new status with the full body', async () => {
  const client = fixture();
  const result = await client.execute();
  assert.equal(result.state, 'published');
  assert.equal(result.dispatch, 'verified_dispatch');
  assert.deepEqual(client.trace, ['fill', 'dispatch', 'claim', 'fence', 'click', 'record']);
});

test('X refuses a changed composer or a missing new status instead of reporting a publish', async () => {
  const changed = fixture({ badBody: true });
  await assert.rejects(changed.execute(), { code: 'submission_preflight_failed' });
  assert.equal(changed.trace.includes('claim'), false);

  const missing = fixture({ noNewPost: true });
  const pending = await missing.execute();
  assert.equal(pending.state, 'unknown');
  assert.equal(pending.dispatch, 'verified_dispatch');
});

test('X never reuses a spent permit for a recovered job', async () => {
  await assert.rejects(fixture({ recovered: true }).execute(), { code: 'submission_permit_unavailable' });
});
