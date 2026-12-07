import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkDouyinCommentDuplicate, createDouyinCommentState, douyinCommentStateSchema, isDouyinCommentInput,
  isDouyinCommentSendControl, observeDouyinReadPage, parseDouyinCommentState, preflightDouyinCommentSend, recordDouyinCommentInput,
  recordDouyinCommentSend, recordDouyinCommentTargets, recordDouyinDocumentLoad, settleDouyinCommentReadback,
} from './douyin-comments.ts';
import type { DouyinCommentPageObservation, DouyinCommentReadback, DouyinCommentState, DouyinCommentTargetInfo } from './douyin-comments.ts';

const videoId = '7300000000000000001';
const otherVideoId = '7300000000000000002';
const videoUrl = `https://www.douyin.com/video/${videoId}`;
const comment = '这个转场节奏卡得太准了，学到了';
const tabId = 7;
const docId = 'doc-original';
const feedUrl = 'https://www.douyin.com/?recommend=1';
const target = (overrides: Partial<DouyinCommentTargetInfo> = {}): DouyinCommentTargetInfo => ({
  documentId: docId, url: videoUrl, tagName: 'TEXTAREA', placeholder: '留下你的精彩评论吧', ...overrides,
});

function observe(state: DouyinCommentState, value: Partial<DouyinCommentPageObservation> = {}) {
  const page = { tabId, documentId: docId, url: videoUrl, videoId, ...value };
  observeDouyinReadPage(state, page);
  return settleDouyinCommentReadback(state, { ...page, commentsLoaded: true, comments: [] });
}

function typeComment(state: DouyinCommentState, text = comment, inputTarget = target()) {
  return recordDouyinCommentInput(state, { tabId, text, targetInfo: inputTarget });
}

function sendComment(state: DouyinCommentState, { action = 'enter' as 'click' | 'enter', documentId: currentDoc = docId,
  url = videoUrl } = {}) {
  if (action === 'click') {
    const ref = 'g-fixture:e-send';
    recordDouyinCommentTargets(state, {
      tabId, documentId: currentDoc, url,
      elements: [{ ref, tag: 'button', name: '发表评论' }],
    });
    return recordDouyinCommentSend(state, {
      tabId, documentId: currentDoc, url, action, ref, successfulReceipt: true,
      targetInfo: { documentId: currentDoc, url, tagName: 'BUTTON', dataE2e: 'comment-send' },
    });
  }
  return recordDouyinCommentSend(state, {
    tabId, documentId: currentDoc, url, action, submit: true, successfulReceipt: true,
    inputTarget: target({ documentId: currentDoc, url }),
  });
}

function load(state: DouyinCommentState, currentDoc: string, url = videoUrl, currentVideo = videoId) {
  return recordDouyinDocumentLoad(state, { tabId, documentId: currentDoc, url, videoId: currentVideo });
}

function readback(state: DouyinCommentState, overrides: Partial<DouyinCommentReadback> = {}) {
  return settleDouyinCommentReadback(state, {
    tabId, documentId: docId, url: videoUrl, videoId, commentsLoaded: true, comments: [comment], ...overrides,
  });
}

function makePending(state = createDouyinCommentState(), text = comment) {
  observe(state);
  assert.equal(typeComment(state, text), 'tracked');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId }), 'allowed');
  const result = sendComment(state);
  assert.equal(result.status, 'pending');
  return { state, pendingId: result.status === 'pending' ? result.pendingId : 0 };
}

test('recognizes only Douyin/TikTok text controls with comment labels', () => {
  assert.equal(isDouyinCommentInput(target()), true);
  assert.equal(isDouyinCommentInput(target({ tagName: 'DIV', isContentEditable: true, placeholder: undefined, ariaLabel: 'Comment' })), true);
  assert.equal(isDouyinCommentInput(target({ url: 'https://www.tiktok.com/@user/video/1234567890', tagName: 'INPUT', name: 'comment' })), true);
  assert.equal(isDouyinCommentInput(target({ url: 'https://douyin.com.evil.invalid/video/7300000000000000001' })), false);
  assert.equal(isDouyinCommentInput(target({ tagName: 'BUTTON', dataE2e: 'comment-send' })), false);
  assert.equal(isDouyinCommentInput(target({ tagName: 'INPUT', placeholder: 'Search comments' })), false);
  assert.equal(isDouyinCommentSendControl({ documentId: docId, url: videoUrl, tagName: 'BUTTON', dataE2e: 'comment-send' }), true);
  assert.equal(isDouyinCommentSendControl({ documentId: docId, url: videoUrl, tagName: 'BUTTON', ariaLabel: 'Like' }), false);
  assert.equal(isDouyinCommentSendControl({ documentId: docId, url: videoUrl, tagName: 'BUTTON', ariaLabel: 'Comment' }), false);
  assert.equal(isDouyinCommentSendControl({ documentId: docId, url: videoUrl, tagName: 'button', name: 'Post comment' }), true);
});

test('tracks a bounded comment candidate and registers a pending send without counting it as success', () => {
  const state = createDouyinCommentState();
  assert.equal(parseDouyinCommentState(state).version, 1);
  assert.equal(observeDouyinReadPage(state, { tabId, documentId: docId, url: feedUrl, videoId }), true);
  observe(state);
  assert.equal(typeComment(state, `${comment} [赞]🙂 学到了`), 'tracked');
  const pending = sendComment(state);
  assert.equal(pending.status, 'pending');
  assert.equal(state.pending.length, 1);
  assert.equal(state.pending[0].contentId, `douyin:${videoId}`);
  assert.equal(state.pending[0].needle, `${comment} [赞]🙂 学到了`.replace(/\s+/g, ''));
  assert.ok([...state.pending[0].text].length <= 120);
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId }), 'pending');
  assert.equal(state.recentComments.length, 0, 'a click receipt alone is not durable confirmation');
  assert.equal(recordDouyinCommentInput(state, { tabId, text: 'x'.repeat(50_001), targetInfo: target() }), 'invalid_text');
  assert.equal(recordDouyinCommentInput(state, { tabId, text: 'x'.repeat(1201), targetInfo: target() }), 'invalid_text');
});

test('click preflight requires a current recognized comment-send ref and records only a successful receipt', () => {
  const state = createDouyinCommentState();
  observe(state);
  assert.equal(typeComment(state), 'tracked');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId, ref: 'g-fixture:e-like' }), 'unrecognized_control');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId }), 'allowed', 'Enter preflight does not require a button ref');

  const refs = recordDouyinCommentTargets(state, {
    tabId, documentId: docId, url: videoUrl,
    elements: [
      { ref: 'g-fixture:e-like', tag: 'button', name: '赞' },
      { ref: 'g-fixture:e-send', tag: 'button', name: '发表评论' },
      { ref: 'g-fixture:e-post', tag: 'button', name: 'Post comment' },
    ],
  });
  assert.deepEqual(refs, ['g-fixture:e-send', 'g-fixture:e-post']);
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId, ref: 'g-fixture:e-like' }), 'not_send_control');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId, ref: 'g-fixture:e-unknown' }), 'unrecognized_control');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId, ref: 'g-fixture:e-send' }), 'allowed');
  assert.equal(sendComment(state, { action: 'click' }).status, 'pending');

  recordDouyinCommentTargets(state, {
    tabId, documentId: docId, url: videoUrl,
    elements: [{ ref: 'g-fixture:e-like-new', tag: 'button', name: '赞' }],
  });
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId, ref: 'g-fixture:e-send' }), 'unrecognized_control');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId, ref: 'g-fixture:e-like-new' }), 'not_send_control');
});

test('recognizes bounded site markers and fails closed on unlabeled submit-like refs', () => {
  const state = createDouyinCommentState();
  observe(state);
  assert.equal(typeComment(state), 'tracked');
  const refs = recordDouyinCommentTargets(state, {
    tabId, documentId: docId, url: videoUrl,
    elements: [
      { ref: 'g-fixture:e-plain-send', tag: 'button', name: '发送' },
      { ref: 'g-fixture:e-marked-send', tag: 'span', tabIndex: 0, dataE2e: 'comment-post' },
      { ref: 'g-fixture:e-unknown-button', tag: 'button' },
      { ref: 'g-fixture:e-like', tag: 'button', name: '赞' },
    ],
  });
  assert.deepEqual(refs, ['g-fixture:e-plain-send', 'g-fixture:e-marked-send']);
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId, ref: 'g-fixture:e-plain-send' }), 'allowed');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId, ref: 'g-fixture:e-marked-send' }), 'allowed');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId, ref: 'g-fixture:e-unknown-button' }), 'unrecognized_control');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId, ref: 'g-fixture:e-like' }), 'not_send_control');
});

test('requires a new document and the same loaded video before confirming a comment', () => {
  const { state, pendingId } = makePending();
  assert.equal(load(state, docId).status, 'same_document');
  assert.equal(readback(state)[0].status, 'document_not_fresh');

  const refreshedDoc = 'doc-refreshed';
  assert.equal(load(state, refreshedDoc).status, 'new_document');
  const notLoaded = readback(state, { documentId: refreshedDoc, commentsLoaded: false, comments: [] });
  assert.deepEqual(notLoaded, [{ pendingId, status: 'not_loaded', failure: false, text: comment }]);
  assert.equal(state.pending.length, 1);

  const confirmed = readback(state, { documentId: refreshedDoc });
  assert.deepEqual(confirmed, [{ pendingId, status: 'confirmed', failure: false, text: comment }]);
  assert.equal(state.pending.length, 0);
  assert.equal(state.recentComments.length, 1);
  assert.equal(checkDouyinCommentDuplicate(state, comment), 'confirmed');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId }), 'confirmed');
});

test('the same document cannot become fresh when its tab ID changes during recovery', () => {
  const { state } = makePending();
  const outcome = readback(state, { tabId: 99, documentId: docId });
  assert.equal(outcome[0].status, 'document_not_fresh');
  assert.equal(state.pending.length, 1);
});

test('a comment sharing only a common prefix cannot confirm the submitted body', () => {
  const body = '这次云浏览器的会话启动、网页操作和任务完成后的释放过程都被清楚地串成了完整闭环';
  const sharedPrefix = [...body].slice(0, 24).join('');
  const otherComment = `${sharedPrefix}，这是另一条正文不同的评论。`;
  const { state } = makePending(createDouyinCommentState(), body);
  const refreshedDoc = 'doc-prefix-only';
  load(state, refreshedDoc);
  const result = readback(state, { documentId: refreshedDoc, comments: [otherComment] });
  assert.equal(result[0].status, 'missing');
  assert.equal(result[0].failure, true);
  assert.equal(state.pending[0].failureCounted, true);
});

test('requires a loaded baseline for the same detail document and rejects an already visible body', () => {
  const state = createDouyinCommentState();
  assert.equal(typeComment(state), 'tracked');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId }), 'baseline_unknown');
  readback(state, { url: feedUrl, comments: [] });
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId }), 'baseline_unknown');
  readback(state, { comments: [comment] });
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId }), 'baseline_present');
  assert.equal(sendComment(state).status, 'untracked');
  assert.equal(state.pending.length, 0);
});

test('a restored send without a baseline and a larger row with the same body remain unresolved', () => {
  const { state } = makePending();
  assert.equal(readback(state, { documentId: 'doc-context', comments: [`其他用户 ${comment}`] })[0].status, 'unreadable');
  const restored = parseDouyinCommentState(state);
  delete restored.pending[0].baselineKnown;
  const outcomes = readback(restored, { documentId: 'doc-restored' });
  assert.equal(outcomes[0].status, 'unreadable');
  assert.equal(restored.pending.length, 1);
  assert.equal(restored.recentComments.length, 0);
});

test('wrong or unidentified videos and short text do not create false failures', () => {
  const { state, pendingId } = makePending();
  const refreshedDoc = 'doc-wrong-video';
  load(state, refreshedDoc, `https://www.douyin.com/video/${otherVideoId}`, otherVideoId);
  assert.deepEqual(readback(state, {
    documentId: refreshedDoc, url: `https://www.douyin.com/video/${otherVideoId}`, videoId: otherVideoId, comments: [],
  }), [{ pendingId, status: 'wrong_video', failure: false, text: comment }]);

  const unknownDoc = 'doc-unknown-video';
  recordDouyinDocumentLoad(state, { tabId, documentId: unknownDoc, url: feedUrl });
  assert.deepEqual(readback(state, { documentId: unknownDoc, url: feedUrl, videoId: undefined, comments: [] }),
    [{ pendingId, status: 'identity_unknown', failure: false, text: comment }]);

  const short = createDouyinCommentState();
  observe(short);
  assert.equal(typeComment(short, '好看'), 'tracked');
  const shortSend = sendComment(short);
  assert.equal(shortSend.status, 'pending');
  assert.deepEqual(readback(short, { documentId: 'doc-short-unknown', url: feedUrl, videoId: undefined, comments: [] }), [
    { pendingId: shortSend.status === 'pending' ? shortSend.pendingId : 0, status: 'identity_unknown', failure: false, text: '好看' },
  ]);
});

test('counts one missing result only after same-video comments are loaded and blocks its retry', () => {
  const { state, pendingId } = makePending();
  const refreshedDoc = 'doc-missing';
  load(state, refreshedDoc);
  const missing = readback(state, { documentId: refreshedDoc, comments: [] });
  assert.deepEqual(missing, [{ pendingId, status: 'missing', failure: true, text: comment }]);
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId }), 'failed');

  assert.deepEqual(readback(state, { documentId: refreshedDoc, comments: [] }),
    [{ pendingId, status: 'missing', failure: false, text: comment }]);
  assert.equal(typeComment(state, comment, target({ documentId: refreshedDoc })), 'duplicate_failed');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: refreshedDoc }), 'failed');
  assert.equal(sendComment(state, { documentId: refreshedDoc }).status, 'duplicate_failed');

  assert.deepEqual(readback(state, { documentId: refreshedDoc, comments: [comment] }),
    [{ pendingId, status: 'document_dirty', failure: false, text: comment }]);
  const laterDoc = 'doc-after-failed-retry';
  load(state, laterDoc);
  assert.deepEqual(readback(state, { documentId: laterDoc, comments: [comment] }),
    [{ pendingId, status: 'confirmed', failure: false, text: comment }]);
  assert.equal(state.recentComments.length, 1);
});

test('one-to-five-character comments and emoji-only text require exact normalized readback', () => {
  const shortComments = ['好', '真好看', '这里很赞', '真的太棒啦', '[表情]', '🙂'];
  for (const [index, shortComment] of shortComments.entries()) {
    const { state, pendingId } = makePending(createDouyinCommentState(), shortComment);
    const retryDoc = `doc-short-retry-${index}`;
    assert.equal(typeComment(state, shortComment, target({ documentId: retryDoc })), 'duplicate_pending');
    assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: retryDoc }), 'pending');

    const refreshedDoc = `doc-short-exact-${index}`;
    load(state, refreshedDoc);
    const nearMatch = shortComment === '[表情]' ? `加${shortComment}油` : `请看${shortComment}的内容`;
    assert.deepEqual(readback(state, { documentId: refreshedDoc, comments: [nearMatch] }), [
      { pendingId, status: 'unreadable', failure: false, text: shortComment },
    ]);
    assert.deepEqual(readback(state, { documentId: refreshedDoc, comments: [shortComment] }), [
      { pendingId, status: 'confirmed', failure: false, text: shortComment },
    ]);
  }
});

test('a confirmed short comment is included in exact-text duplicate protection', () => {
  const short = '好看';
  const { state, pendingId } = makePending(createDouyinCommentState(), short);
  const refreshedDoc = 'doc-short-confirmed';
  load(state, refreshedDoc);
  assert.deepEqual(readback(state, { documentId: refreshedDoc, comments: [short] }), [
    { pendingId, status: 'confirmed', failure: false, text: short },
  ]);
  assert.equal(checkDouyinCommentDuplicate(state, short), 'confirmed');
  assert.equal(typeComment(state, short, target({ documentId: 'doc-short-retry' })), 'duplicate_confirmed');
});

test('whitespace changes do not bypass exact comment duplicate protection', () => {
  const original = 'Spacing is part of the same comment';
  const { state } = makePending(createDouyinCommentState(), original);
  assert.equal(checkDouyinCommentDuplicate(state, 'Spacing  is part of the same comment'), 'pending');
});

test('a repeated pending body invalidates the refreshed document and preflight blocks the send', () => {
  const { state, pendingId } = makePending();
  const refreshedDoc = 'doc-retyped';
  load(state, refreshedDoc);
  assert.equal(typeComment(state, comment, target({ documentId: refreshedDoc })), 'duplicate_pending');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: refreshedDoc }), 'pending');
  assert.equal(sendComment(state, { documentId: refreshedDoc }).status, 'duplicate_pending');
  assert.deepEqual(readback(state, { documentId: refreshedDoc, comments: [] }),
    [{ pendingId, status: 'document_dirty', failure: false, text: comment }]);
});

test('limits probes to three per document while a new document gets its own probe allowance', () => {
  const { state, pendingId } = makePending();
  const refreshedDoc = 'doc-probe-limit';
  load(state, refreshedDoc);
  for (let count = 1; count <= 3; count++) {
    assert.deepEqual(readback(state, { documentId: refreshedDoc, commentsLoaded: false, comments: [] }),
      [{ pendingId, status: 'not_loaded', failure: false, text: comment }]);
  }
  assert.deepEqual(readback(state, { documentId: refreshedDoc, commentsLoaded: true, comments: [comment] }),
    [{ pendingId, status: 'probe_limit', failure: false, text: comment }]);

  const nextDoc = 'doc-probe-limit-next';
  load(state, nextDoc);
  assert.deepEqual(readback(state, { documentId: nextDoc }),
    [{ pendingId, status: 'confirmed', failure: false, text: comment }]);
});

test('confirmed and pending queues stay bounded and successful actions wait for refresh', () => {
  const state = createDouyinCommentState();
  observe(state);
  for (let index = 0; index < 11; index++) {
    observe(state);
    const text = `Unique confirmed comment number ${index}`;
    assert.equal(typeComment(state, text), 'tracked');
    assert.equal(sendComment(state).status, 'pending');
    const refreshedDoc = `doc-confirmed-${index}`;
    load(state, refreshedDoc);
    assert.deepEqual(readback(state, { documentId: refreshedDoc, comments: [text] }), [
      { pendingId: index + 1, status: 'confirmed', failure: false, text },
    ]);
  }
  assert.equal(state.recentComments.length, 10);
  assert.equal(checkDouyinCommentDuplicate(state, 'Unique confirmed comment number 0'), undefined);
  assert.equal(checkDouyinCommentDuplicate(state, 'Unique confirmed comment number 10'), 'confirmed');

  for (let index = 0; index < 7; index++) {
    observe(state);
    const text = `Unique pending comment number ${index}`;
    assert.equal(typeComment(state, text), 'tracked');
    assert.equal(sendComment(state).status, index < 6 ? 'pending' : 'capacity');
  }
  assert.equal(state.pending.length, 6);
  assert.equal(parseDouyinCommentState(state).pending.length, 6);
  assert.equal(douyinCommentStateSchema.safeParse({ ...state, unexpected: true }).success, false);
});

test('pending-capacity preflight refuses new sends without evicting unresolved records', () => {
  const state = createDouyinCommentState();
  observe(state);
  const originalIds: number[] = [];
  for (let index = 0; index < 6; index++) {
    assert.equal(typeComment(state, `Unresolved pending comment ${index}`), 'tracked');
    const result = sendComment(state);
    assert.equal(result.status, 'pending');
    if (result.status === 'pending') originalIds.push(result.pendingId);
  }
  assert.equal(state.pending.length, 6);
  assert.equal(typeComment(state, 'Seventh unresolved pending comment'), 'tracked');
  assert.equal(preflightDouyinCommentSend(state, { tabId, documentId: docId }), 'capacity');
  assert.equal(sendComment(state).status, 'capacity');
  assert.deepEqual(state.pending.map(pending => pending.id), originalIds);
});
