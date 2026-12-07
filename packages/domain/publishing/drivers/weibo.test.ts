// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import type { WeiboEditorProbe, WeiboListProbe, WeiboPublishingPort } from '../../../browser/weibo-publishing.ts';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';
import type { PublicationObservation } from '../index.ts';
import type { PreSubmitBaseline, SubmissionState } from '../store/store.ts';
import { executeWeiboSubmission, verifyWeiboSubmission } from './weibo.ts';

const authorId = '123456';
const submissionId = 'fixture-submission';
const taskId = 'fixture-task';
const verificationTaskId = 'fixture-verify';
const listUrl = `https://weibo.com/u/${authorId}`;
const body = '这是测试微博正文。第一行\n第二行 #测试#';
const imageRefs = ['fixture-image'];
const oldPost = 'oldPost1';
const newPost = 'newPost1';
const item = (articleId: string, fields: Partial<WeiboListProbe['items'][number]> = {}) => ({ articleId, authorId,
  url: `https://weibo.com/${authorId}/${articleId}`, body, imageCount: 1, publishedAt: Date.now(), ...fields });
const submitJob = { kind: 'publication', taskId, task: { purpose: 'publication' } } as ClaimedJob;
const verifyJob = { kind: 'publication_verify', taskId: verificationTaskId, task: { purpose: 'publication_receipt' } } as ClaimedJob;

function fixture(options: { staleFence?: boolean; changedBody?: boolean; lostClaim?: boolean; unavailableBaseline?: boolean;
  candidateItems?: WeiboListProbe['items']; firstRead?: Partial<WeiboListProbe>; nativeAckLost?: boolean; stopAfterClaim?: () => void } = {}) {
  const seen: string[] = [];
  const fixedBody = options.changedBody ? '另一篇微博正文' : body;
  const editor = (): WeiboEditorProbe => ({ kind: 'editor', url: 'https://weibo.com/', authorId, observedAt: Date.now(),
    body: fixedBody, imageRefs, blocking: false });
  let state: SubmissionState = 'authorized';
  let baseline: PreSubmitBaseline | null = null;
  let dispatchedAt: string | null = null;
  let receipt: { platformArticleId: string } | null = null;
  let observation: PublicationObservation | null = null;
  let clicked = false;
  let forcedReceiptList = false;
  let expectedPlatformArticleId: string | null = null;
  const opened = new Set<string>();
  const project = () => ({ id: submissionId, draftId: 'fixture-draft', contentRevision: 3, state, taskId, verificationTaskId,
    accountArchived: false, authorId, platformId: 'weibo', expiresAt: new Date(Date.now() + 60_000).toISOString(),
    content: { title: '', body, bodyFormat: 'plain' as const, imageRefs }, baseline, dispatchedAt, receipt, recovery: null,
    expectedPlatformArticleId });
  const store = {
    async readForWorker(_job: ClaimedJob, _id: string, flags?: { beforeWrite?: boolean }) {
      if (flags?.beforeWrite) {
        seen.push('fence');
        if (options.staleFence) throw new AppError('lease_lost', 'lease lost', 409);
      }
      return project();
    },
    async claimSubmission(_job: unknown, _id: string, prepared: { tabId: number; finalControl: { ref: string; label: string } },
      optionsClaim: { baseline: PreSubmitBaseline }) {
      assert.equal(prepared.finalControl.label, '发送');
      seen.push('claim');
      baseline = optionsClaim.baseline;
      dispatchedAt = new Date().toISOString();
      state = 'dispatching';
      options.stopAfterClaim?.();
      if (options.lostClaim) throw new Error('synthetic COMMIT acknowledgement loss');
      return { tabId: prepared.tabId, ref: prepared.finalControl.ref };
    },
    async markUnknown() {
      seen.push('mark unknown');
      state = 'unknown';
      return project();
    },
    async recordObservation(_job: ClaimedJob, _id: string, next: PublicationObservation) {
      const match = next.listItems?.find(candidate => candidate.articleId === newPost);
      assert.ok(match);
      seen.push('record');
      observation = next;
      state = 'published';
      receipt = { platformArticleId: match.articleId! };
      return project();
    },
  } as unknown as Parameters<typeof executeWeiboSubmission>[0];
  const browser: WeiboPublishingPort = {
    async inspect(tabId) {
      if (tabId === 1) return { probe: editor(), finalRef: 'fixed-send-ref' };
      seen.push('list');
      const items = clicked || forcedReceiptList ? (options.candidateItems ?? [item(newPost), item(oldPost)]).map(candidate =>
        opened.has(candidate.articleId) ? { ...candidate, body, collapsedPrefix: undefined } : candidate) : [item(oldPost)];
      return { probe: { kind: 'list', ready: !options.unavailableBaseline, url: listUrl, authorId, observedAt: Date.now(), items,
        ...(!clicked && !forcedReceiptList ? options.firstRead : {}) } };
    },
    async prepareDraft(tabId, input) {
      assert.equal(tabId, 1);
      assert.deepEqual(input.draft.imageRefs, imageRefs);
      await input.beforeMutation();
      input.assertWriteWindow?.();
      seen.push('prepare');
      return editor();
    },
    async dispatch(tabId, ref, verify, _signal, beforeClick) {
      assert.equal(tabId, 1);
      assert.equal(ref, 'fixed-send-ref');
      if (!verify(editor())) return 'not_dispatched';
      await beforeClick?.();
      seen.push('click');
      clicked = true;
      if (options.nativeAckLost) throw new Error('synthetic click acknowledgement loss');
      return 'verified_dispatch';
    },
    async expand(tabId, owner, articleId) {
      assert.equal(tabId, 2);
      assert.equal(owner, authorId);
      seen.push(`expand ${articleId}`);
      opened.add(articleId);
      return true;
    },
  };
  const submission = (overrides: Partial<Parameters<typeof executeWeiboSubmission>[3]> = {}, job = submitJob) =>
    executeWeiboSubmission(store, browser, job, { submissionId, editorTabId: 1, listTabId: 2,
      async beforeMutation() { seen.push('before prepare'); }, async beforeDispatch() { seen.push('before dispatch'); },
      async refreshList() { seen.push('refresh'); }, ...overrides });
  const beginVerify = (optionsVerify: { baseline?: PreSubmitBaseline; noBaseline?: boolean; expected?: string } = {}) => {
    state = 'unknown';
    dispatchedAt = new Date(Date.now() - 500).toISOString();
    baseline = optionsVerify.noBaseline ? null : optionsVerify.baseline ?? { authorId, capturedAt: Date.now() - 1000, articleIds: [oldPost] };
    expectedPlatformArticleId = optionsVerify.expected ?? null;
    forcedReceiptList = true;
  };
  const verify = () => verifyWeiboSubmission(store, browser, verifyJob, { submissionId, tabId: 2 });
  return { seen, observation: () => observation, submission, beginVerify, verify };
}

test('Weibo captures the original author baseline before composing and fences one native click', async () => {
  const client = fixture({ candidateItems: [item(oldPost), item(newPost, { body: null, collapsedPrefix: '这是测试微博正文…' })] });
  const result = await client.submission();
  assert.equal(result.state, 'published');
  assert.equal(result.dispatch, 'verified_dispatch');
  assert.deepEqual(client.seen, ['list', 'before prepare', 'prepare', 'before dispatch', 'refresh', 'list', 'claim', 'fence', 'click', 'refresh',
    'list', `expand ${newPost}`, 'list', 'record']);
  assert.equal(client.observation()?.listItems?.length, 1);
  assert.equal(client.observation()?.listItems?.[0]?.url, `https://weibo.com/${authorId}/${newPost}`);
});

test('Weibo never clicks if the account baseline or exact composer contents changed', async () => {
  const foreign = fixture({ firstRead: { authorId: '998877' } });
  await assert.rejects(foreign.submission(), { code: 'submission_evidence_unbound' });
  assert.deepEqual(foreign.seen, ['list', 'list', 'list', 'list']);
  const changed = fixture({ changedBody: true });
  await assert.rejects(changed.submission(), { code: 'submission_preflight_failed' });
  assert.equal(changed.seen.includes('claim'), false);
});

test('Weibo spends the permit safely across lost claim acknowledgement, lease loss, and deadline expiry', async () => {
  let expired = false;
  const cases = [fixture({ lostClaim: true }), fixture({ staleFence: true }), fixture({ stopAfterClaim: () => { expired = true; } })];
  for (const client of cases) {
    const outcome = await client.submission({ assertWriteWindow() { if (expired) throw new Error('synthetic deadline'); } });
    assert.equal(outcome.state, 'unknown');
    assert.equal(client.seen.filter(event => event === 'claim').length, 1);
    assert.equal(client.seen.includes('click'), false);
    await assert.rejects(client.submission({}, { ...submitJob, recovered: true }), { code: 'submission_permit_unavailable' });
    assert.equal(client.seen.includes('click'), false);
  }
});

test('Weibo verifies an ambiguous native acknowledgement through the original list without clicking again', async () => {
  const client = fixture({ nativeAckLost: true });
  const outcome = await client.submission();
  assert.equal(outcome.dispatch, 'unknown');
  assert.equal(outcome.state, 'published');
  assert.equal(client.seen.filter(event => event === 'click').length, 1);
});

test('Weibo bound read-only verification excludes old IDs, wrong photos and wrong article IDs', async () => {
  const client = fixture({ candidateItems: [item(oldPost), item(newPost), item('newPost2', { imageCount: 2 })] });
  client.beginVerify({ expected: newPost });
  const outcome = await client.verify();
  assert.equal(outcome.dispatch, 'read_only');
  assert.equal(outcome.state, 'published');
  assert.deepEqual(client.seen, ['list', 'record']);
  const prior = fixture({ candidateItems: [item(oldPost), item(newPost, { imageCount: 2 }), item('newPost2', { body: '别的正文' })] });
  prior.beginVerify();
  assert.equal((await prior.verify()).state, 'unknown');
  const missing = fixture();
  missing.beginVerify({ noBaseline: true, expected: newPost });
  await assert.rejects(missing.verify(), { code: 'submission_receipt_unavailable' });
});

test('Weibo expands at most three plausible folded posts without trusting ambiguous matches', async () => {
  const client = fixture({ candidateItems: [1, 2, 3, 4, 5].map(index => item(`newPost${index}`,
    { body: null, collapsedPrefix: '这是测试微博正文…' })).concat([item('unrelated', { body: null, collapsedPrefix: '无关' })]) });
  client.beginVerify();
  assert.equal((await client.verify()).state, 'unknown');
  assert.deepEqual(client.seen.filter(event => event.startsWith('expand')), ['expand newPost1', 'expand newPost2', 'expand newPost3']);
  assert.equal(client.seen.includes('record'), false);
  assert.equal(client.seen.includes('click'), false);
});

test('Weibo ignores older, untimed and delayed posts that were missing from the visible baseline', async () => {
  const client = fixture({ candidateItems: [item(newPost, { publishedAt: Date.now() - 60 * 60_000 }),
    item('noTime123', { publishedAt: undefined, body: null, collapsedPrefix: '这是测试微博正文…' }),
    item('future123', { publishedAt: Date.now() + 3 * 60_000 })] });
  client.beginVerify();
  assert.equal((await client.verify()).state, 'unknown');
  assert.equal(client.seen.includes('record'), false);
  assert.deepEqual(client.seen.filter(event => event.startsWith('expand')), []);
});
