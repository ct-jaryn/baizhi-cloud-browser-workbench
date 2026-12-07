import assert from 'node:assert/strict';
import test from 'node:test';
import { BILIBILI_EDITOR_FRAME_URL, BILIBILI_EDITOR_URL, BILIBILI_LIST_FRAME_URL, BILIBILI_LIST_URL,
  DAYU_EDITOR_URL, DAYU_LIST_URL } from '../../contracts/publishing-settings.ts';
import { classifyPublicationReceipt, editorAllowed, getPublishingAdapter, listPublishingPlatforms, publicationBodyFingerprint, publicationCompletion,
  validatePublicationDraft, validateSubmissionPreparation, weiboReceiptBodyFingerprint } from './index.ts';
import type { PreparedEditorObservation, PublicationObservation, SubmissionBinding, SubmissionPreparation } from './index.ts';

test('retain writable adapter scopes and historical/cloud statuses separately', () => {
  const platforms = listPublishingPlatforms();
  assert.deepEqual(platforms.filter(item => item.availability === 'browser_adapter' && item.content === 'article').map(item => item.id),
    ['toutiao', 'csdn', 'baijiahao', 'juejin', 'dayu', 'bilibili', 'medium', 'cnblogs']);
  assert.equal(getPublishingAdapter('weibo')?.content, 'short_post');
  assert.equal(getPublishingAdapter('x')?.content, 'short_post');
  assert.equal(platforms.find(platform => platform.id === 'x')?.availability, 'browser_adapter');
  assert.equal(getPublishingAdapter('toutiao')?.baseline, 'verified');
  assert.equal(getPublishingAdapter('toutiao')?.cloud, 'pending');
  for (const [id, expected] of [['maimai', 'identity_only'], ['mock', 'fixture']]) {
    assert.equal(getPublishingAdapter(id), null);
    assert.equal(platforms.find(platform => platform.id === id)?.availability, expected);
  }
  const bili = getPublishingAdapter('bilibili')!;
  assert.equal(editorAllowed(bili, bili.editor.url, 'https://member.bilibili.com/york/read-editor'), true);
  assert.equal(editorAllowed(bili, bili.editor.url, 'https://member.bilibili.com.evil.test/york/read-editor'), false);
  assert.equal(editorAllowed(bili, 'https://member.bilibili.com/platform/upload/video/'), false);
  assert.equal(editorAllowed(bili, bili.editor.url, BILIBILI_EDITOR_FRAME_URL + '?draft=1'), false);
  assert.equal(editorAllowed(bili, bili.editor.url + '?mode=video', BILIBILI_EDITOR_FRAME_URL), false);
  assert.equal(editorAllowed(bili, bili.editor.url.replace('https:', 'http:')), false);
  assert.equal(editorAllowed(bili, bili.editor.url.replace('.com', '.com:444')), false);
});

const scope = { articleId: 'article-1', attemptId: 'attempt-2', contentVersion: 3 };
const time = { dispatchedAt: 2_000, observedAt: 2_100 };

test('Juejin acceptance binds the original saved draft and never claims a public post from a same-title list', () => {
  const draftId = '7012345678912345670', postId = '7012345678912345671', oldPostId = '7012345678912345672', authorId = '123456';
  const binding: SubmissionBinding = { ...scope, ...time, authorId, platformId: 'juejin', title: '原稿标题',
    expectedPlatformDraftId: draftId, baseline: { authorId, capturedAt: 1_000, articleIds: [oldPostId] } };
  const receipt: PublicationObservation = { ...scope, authorId, observedAt: time.observedAt, origin: 'browser_probe',
    url: `https://juejin.cn/editor/drafts/${draftId}/published`, text: '发布成功',
    juejin: { kind: 'acceptance', draftId, articleId: postId } };
  assert.equal(classifyPublicationReceipt(binding, receipt).status, 'submitted');
  assert.equal(classifyPublicationReceipt(binding, receipt).platformArticleId, postId);
  const noArticle = classifyPublicationReceipt(binding, { ...receipt, juejin: { kind: 'acceptance', draftId } });
  assert.equal(noArticle.status, 'submitted');
  assert.equal(noArticle.platformArticleId, undefined);
  for (const invalid of [
    { ...receipt, juejin: undefined }, { ...receipt, url: receipt.url.replace(draftId, '456789') },
    { ...receipt, url: receipt.url + '?redirect=1' }, { ...receipt, url: receipt.url.replace('juejin.cn', 'juejin.cn.test') },
    { ...receipt, text: '正文提及发布成功的步骤' }, { ...receipt, authorId: '234567' },
    { ...receipt, juejin: { kind: 'acceptance' as const, draftId, articleId: oldPostId } },
    { ...receipt, url: `https://juejin.cn/user/${authorId}/posts`, listItems: [
      { status: '已发布', title: binding.title, articleId: postId, url: `https://juejin.cn/post/${postId}` },
    ] },
  ]) assert.equal(classifyPublicationReceipt(binding, invalid).status, 'unknown');
  const article: PublicationObservation = { ...receipt, url: `https://juejin.cn/post/${postId}`, title: binding.title,
    juejin: { kind: 'article', articleId: postId } };
  assert.equal(classifyPublicationReceipt(binding, article).status, 'unknown');
  const bound = { ...binding, expectedPlatformArticleId: postId };
  assert.equal(classifyPublicationReceipt(bound, article).status, 'published');
  assert.equal(classifyPublicationReceipt(bound, { ...article, title: '看起来相似' }).status, 'unknown');
});

test('prepared submission must retain exact scope, body, author, metadata and user intent', () => {
  const input: SubmissionPreparation = { ...scope, platformId: 'csdn', authorId: 'account-A', intent: 'publish', publishAuthorized: true,
    draft: { title: 'Fixture title', body: '```py\n  return x\n```', bodyFormat: 'markdown' } };
  const observed: PreparedEditorObservation = { ...scope, origin: 'browser_probe', url: 'https://editor.csdn.net/md/', authorId: 'account-A',
    title: input.draft.title, body: input.draft.body, fieldChecks: [{ field: 'tags', required: true, state: 'present' }],
    finalControl: { label: '发布文章', verifiedInContext: true, ref: 'ref-fixture' } };
  assert.deepEqual(validateSubmissionPreparation(input, observed), { ok: true, issues: [] });
  const bad = validateSubmissionPreparation({ ...input, publishAuthorized: false }, { ...observed,
    authorId: 'account-B', contentVersion: 2, body: '```py\nreturn x\n```',
    fieldChecks: [{ field: 'tags', required: true, state: 'unreadable' }, { field: 'category', required: true, state: 'missing' }],
    finalControl: { label: '发布文章', verifiedInContext: false, ref: 'ref-fixture' } });
  assert.deepEqual(bad.issues.map(({ code, field }) => `${code}/${field}`), [
    'publish_authorization_required/intent', 'attempt_unbound/attempt', 'author_unbound/author', 'verify_failed/body',
    'required_field_unreadable/tags', 'required_field_missing/category', 'final_control_unverified/submit',
  ]);
  assert.equal(validatePublicationDraft('baijiahao', { title: '测试稿件', body: '正文', bodyFormat: 'plain' }).issues[0].field, 'cover');
  assert.equal(validatePublicationDraft('toutiao', { title: '测试稿件', body: '# 原始 Markdown', bodyFormat: 'plain' }).ok, false);
});

test('Cnblogs submission binds the preserved Markdown to the ordered official image links', () => {
  const refs = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
  const cnblogsImages = [
    { ref: refs[0], markdown: '![甲](https://img2024.cnblogs.com/blog/123/202611/first.png =120x80)' },
    { ref: refs[1], markdown: '![乙](https://img2024.cnblogs.com/blog/123/202611/second.jpg)' },
  ];
  const body = '# 原文\n\n    保留缩进\n';
  const input: SubmissionPreparation = { ...scope, platformId: 'cnblogs', authorId: 'fixtureOperator', intent: 'publish', publishAuthorized: true,
    draft: { title: '随笔', body: body.replaceAll('\n', '\r\n'), bodyFormat: 'markdown', imageRefs: refs, imageRequirement: 'required' } };
  const observed: PreparedEditorObservation = { ...scope, origin: 'browser_probe', url: 'https://i.cnblogs.com/posts/edit',
    authorId: input.authorId, title: input.draft.title, fieldChecks: [], observedImageRefs: refs, cnblogsImages,
    body: body + '\n\n' + cnblogsImages.map(image => image.markdown).join('\n\n'),
    finalControl: { label: '发布', verifiedInContext: true, ref: 'native-ref' } };
  assert.equal(validateSubmissionPreparation(input, observed).ok, true);
  for (const variant of [
    { ...observed, body },
    { ...observed, body: observed.body!.replace('    保留', '保留') },
    { ...observed, cnblogsImages: undefined },
    { ...observed, cnblogsImages: cnblogsImages.slice().reverse() },
    { ...observed, cnblogsImages: [{ ...cnblogsImages[0], markdown: cnblogsImages[0].markdown.replace('.cnblogs.com', '.cnblogs.com.invalid') }, cnblogsImages[1]] },
    { ...observed, observedImageRefs: [refs[1], refs[0]] },
  ]) assert.equal(validateSubmissionPreparation(input, variant).ok, false);
});

test('only new author-bound exact list evidence or recognized original acceptance proves publication', () => {
  const base: SubmissionBinding = { ...scope, ...time, platformId: 'csdn', authorId: 'coder-A', title: '同一文章',
    baseline: { authorId: 'coder-A', capturedAt: 1_000, articleIds: ['123456'] } };
  const observation: PublicationObservation = { ...scope, observedAt: time.observedAt, origin: 'browser_probe', authorId: 'coder-A',
    url: 'https://mp.csdn.net/mp_blog/manage/article',
    listItems: [{ title: '同一文章', status: '已发布', articleId: '123456' }, { title: '同一文章', status: '审核中', articleId: '234567' }] };
  const accepted = classifyPublicationReceipt(base, observation);
  assert.equal(accepted.status, 'submitted');
  assert.equal(accepted.platformArticleId, '234567');
  assert.equal(publicationCompletion(accepted).pendingReview, true);
  assert.equal(publicationCompletion(accepted).published, false);
  assert.equal(classifyPublicationReceipt(base, { ...observation, authorId: 'coder-B' }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...observation, contentVersion: 2 }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...observation, url: 'https://mp.csdn.net.evil.test/mp_blog/manage/article' }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...observation, listItems: [] }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...observation,
    url: 'https://editor.csdn.net/md/', text: '保存成功，发布成功', listItems: [] }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...observation,
    url: 'https://mp.csdn.net/mp_blog/creation/success/234567', text: '发布成功！正在审核中', title: base.title }).status, 'submitted');
  assert.equal(classifyPublicationReceipt(base, { ...observation, listItems: [
    { title: base.title, status: '已发布', articleId: '234567' }, { title: base.title, status: '已发布', articleId: '345678' },
  ] }).reason, 'receipt_ambiguous');
});

test('Toutiao requires the original baseline and full body proof at the same-author article ID', () => {
  const authorId = '9999999999', articleId = '7688637939592610342', priorId = '7688637939592610338';
  const bodyHash = publicationBodyFingerprint('第一段正文\n\n第二段正文。');
  const base: SubmissionBinding = { ...scope, ...time, authorId, platformId: 'toutiao', title: '原稿件全文', bodyHash,
    baseline: { authorId, capturedAt: 1_000, articleIds: [priorId] } };
  const originalUrl = 'https://mp.toutiao.com/profile_v4/graphic/articles';
  const item = { authorId, articleId, title: base.title, status: '已发布', bodyHash, url: `https://www.toutiao.com/article/${articleId}/` };
  const observation: PublicationObservation = { ...scope, authorId, url: originalUrl, observedAt: time.observedAt, origin: 'browser_probe', listItems: [item] };
  const receipt = classifyPublicationReceipt(base, observation);
  assert.equal(receipt.status, 'published');
  assert.equal(receipt.url, item.url);
  assert.ok(receipt.evidence.includes('full_body_hash'));
  for (const invalid of [
    { ...item, bodyHash: undefined }, { ...item, bodyHash: publicationBodyFingerprint('其他正文') },
    { ...item, bodyHash: undefined, bodyHashVariants: [bodyHash] }, { ...item, authorId: undefined },
    { ...item, authorId: 'different' }, { ...item, title: ' 原稿件全文' }, { ...item, url: item.url + '?source=x' },
    { ...item, url: item.url.replace(articleId, priorId) }, { ...item, url: item.url.replace('.com/', '.com.evil.test/') },
    { ...item, articleId: priorId, url: item.url.replace(articleId, priorId) },
  ]) assert.equal(classifyPublicationReceipt(base, { ...observation, listItems: [invalid] }).status, 'unknown');
  assert.equal(classifyPublicationReceipt({ ...base, baseline: undefined, expectedPlatformArticleId: articleId }, observation).status, 'unknown');
  assert.equal(classifyPublicationReceipt({ ...base, expectedPlatformArticleId: priorId }, observation).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...observation, url: originalUrl + '?status=published' }).status, 'unknown');
});

test('Weibo requires the original account, fresh post time, permalink, full body and image count', () => {
  const bodyHash = weiboReceiptBodyFingerprint('仅用 于核验的完整文本');
  assert.notEqual(bodyHash, weiboReceiptBodyFingerprint('仅用于 核验的完整文本'));
  assert.equal(bodyHash, weiboReceiptBodyFingerprint('仅用\n于核验的完整文本'));
  const base: SubmissionBinding = { ...scope, dispatchedAt: time.dispatchedAt, platformId: 'weibo', title: '', authorId: '123456', bodyHash,
    imageCount: 2, baseline: { authorId: '123456', capturedAt: 1_000, articleIds: [] } };
  const actual = { ...scope, observedAt: time.observedAt, origin: 'browser_probe' as const, authorId: '123456', url: 'https://weibo.com/u/123456' };
  const card = { authorId: '123456', url: 'https://weibo.com/123456/Abc1234', articleId: 'Abc1234', status: '已发布',
    bodyHash, imageCount: 2, publishedAt: 2_000 };
  assert.equal(classifyPublicationReceipt(base, { ...actual, listItems: [card] }).status, 'published');
  assert.equal(classifyPublicationReceipt(base, { ...actual, listItems: [{ ...card, publishedAt: undefined }] }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...actual, listItems: [{ ...card, publishedAt: 1_000 }] }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...actual, observedAt: 200_000, listItems: [{ ...card, publishedAt: 180_000 }] }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...actual, listItems: [{ ...card, imageCount: 1 }] }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...actual, listItems: [{ ...card, url: 'https://weibo.com/234567/Abc1234' }] }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...actual, origin: 'fixture', listItems: [card] }).status, 'unknown');
  const simulated = classifyPublicationReceipt({ ...base, platformId: 'mock' }, { ...actual, origin: 'fixture', fixtureState: 'published' });
  assert.deepEqual(publicationCompletion(simulated), { businessCompleted: false, published: false, pendingReview: false, receiptPending: false, simulated: true });
});

test('Cnblogs requires an original backend row and distinguishes a newly bound draft ID from an unproven new row', () => {
  const authorId = 'fixtureoperator', articleId = '16240968', title = '原题  保留中间空格';
  const base: SubmissionBinding = { ...scope, ...time, platformId: 'cnblogs', authorId, title,
    baseline: { authorId, capturedAt: 1_000, articleIds: ['15999999'] } };
  const url = 'https://www.cnblogs.com/fixtureoperator/p/16240968.html';
  const row = { authorId, title, articleId, status: 'published', url, publishedAt: time.dispatchedAt };
  const observation: PublicationObservation = { ...scope, authorId, title, observedAt: time.observedAt,
    origin: 'browser_probe', url: 'https://i.cnblogs.com/posts', listItems: [row] };
  assert.equal(classifyPublicationReceipt(base, observation).url, url);
  const noLink = classifyPublicationReceipt(base, { ...observation, listItems: [{ ...row, url: undefined }] });
  assert.equal(noLink.status, 'published');
  assert.equal(noLink.url, observation.url);
  assert.equal(classifyPublicationReceipt(base, { ...observation, url }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...observation, url: observation.url + '?status=published' }).status, 'unknown');
  assert.equal(classifyPublicationReceipt({ ...base, baseline: undefined }, observation).status, 'unknown');
  for (const item of [{ ...row, authorId: 'otherblog' }, { ...row, title: '原题 保留中间空格' }, { ...row, publishedAt: 1_000 },
    { ...row, status: 'draft' }, { ...row, url: 'https://www.cnblogs.com/otherblog/p/16240968.html' }]) {
    assert.equal(classifyPublicationReceipt(base, { ...observation, listItems: [item] }).status, 'unknown');
  }
  const pending = { ...row, status: 'submitted', publishedAt: undefined, url: undefined };
  assert.equal(classifyPublicationReceipt(base, { ...observation, listItems: [pending] }).status, 'unknown');
  const bound = { ...base, expectedPlatformArticleId: articleId };
  assert.equal(classifyPublicationReceipt(bound, { ...observation, listItems: [pending] }).status, 'submitted');
  assert.equal(classifyPublicationReceipt(bound, { ...observation, listItems: [{ ...pending, status: 'rejected' }] }).status, 'rejected');
  assert.equal(classifyPublicationReceipt({ ...bound, baseline: { ...base.baseline!, articleIds: [articleId] } }, observation).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...observation, listItems: [row, { ...row, articleId: '16240969', url: undefined }] }).status, 'unknown');
});

test('Medium confirms the original ID from its acceptance screen or exact authored Published listing', () => {
  const articleId = 'abc012345678', authorId = 'fixture-writer', title = 'Frozen original title';
  const base: SubmissionBinding = { ...scope, ...time, platformId: 'medium', authorId, title, expectedPlatformArticleId: articleId,
    baseline: { authorId, capturedAt: 1_000, articleIds: ['123456abcdef'] } };
  const actual = { ...scope, authorId, observedAt: time.observedAt, origin: 'browser_probe' as const };
  const url = `https://medium.com/@${authorId}/frozen-original-title-${articleId}`;
  const accept: PublicationObservation = { ...actual, url: `https://medium.com/p/${articleId}/submission`,
    text: 'Your story has been published and sent!', medium: { kind: 'acceptance', articleId } };
  assert.equal(classifyPublicationReceipt(base, accept).status, 'submitted');
  assert.equal(classifyPublicationReceipt(base, { ...accept, text: 'Draft saved' }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...accept, url: accept.url + '?' }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...accept, url, title, medium: { kind: 'article', articleId } }).status, 'unknown');
  const item = { articleId, authorId, title, url, status: 'Published' };
  const list: PublicationObservation = { ...actual, url: 'https://medium.com/me/stories', medium: { kind: 'published_list', articleId }, listItems: [item] };
  assert.equal(classifyPublicationReceipt(base, list).url, url);
  assert.equal(classifyPublicationReceipt(base, { ...list, url: list.url + '?tab=posts-published' }).url, url);
  assert.equal(classifyPublicationReceipt(base, { ...list, url: list.url + '?tab=posts-published&x=1' }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...list, url: list.url + '/unlisted' }).status, 'unknown');
  for (const invalid of [{ ...item, url: url + '#' }, { ...item, url: url.replace(authorId, 'another-writer') },
    { ...item, title: 'Another title' }, { ...item, status: 'Draft' }, { ...item, authorId: 'another-writer' }]) {
    assert.equal(classifyPublicationReceipt(base, { ...list, listItems: [invalid] }).status, 'unknown');
  }
  assert.equal(classifyPublicationReceipt(base, { ...list, listItems: [item, item] }).status, 'unknown');
  assert.equal(classifyPublicationReceipt({ ...base, baseline: { ...base.baseline!, articleIds: [articleId] } }, list).status, 'unknown');
});

test('Baijiahao requires the own list, original dispatch article ID and explicit status', () => {
  const authorId = '16240968777777', articleId = '16240968000001', title = '冻结的百家号图文标题';
  const base: SubmissionBinding = { ...scope, ...time, platformId: 'baijiahao', authorId, title, expectedPlatformArticleId: articleId,
    baseline: { authorId, capturedAt: 1_000, articleIds: ['16240968999999'] } };
  const list = 'https://baijiahao.baidu.com/builder/rc/content';
  const actual = { ...scope, authorId, observedAt: time.observedAt, origin: 'browser_probe' as const, url: list };
  const row = { articleId, authorId, title, status: '审核中', publishedAt: time.dispatchedAt };
  const accepted = classifyPublicationReceipt(base, { ...actual, listItems: [row] });
  assert.equal(accepted.status, 'submitted');
  assert.equal(accepted.platformArticleId, articleId);
  assert.equal(accepted.url, list);
  assert.equal(classifyPublicationReceipt({ ...base, expectedPlatformArticleId: undefined }, { ...actual, listItems: [row] }).status, 'unknown');
  const toast = { ...actual, url: 'https://baijiahao.baidu.com/builder/rc/clue?from=news', text: '文章发布成功' };
  assert.equal(classifyPublicationReceipt(base, toast).status, 'unknown');
  assert.equal(classifyPublicationReceipt(base, { ...actual, url: list + '?filter=all', listItems: [row] }).status, 'unknown');
  for (const item of [{ ...row, authorId: '99999999' }, { ...row, title: '其他文章' }, { ...row, publishedAt: 1_000 },
    { ...row, articleId: '16240968000002' }, { ...row, status: '草稿' }]) {
    assert.equal(classifyPublicationReceipt(base, { ...actual, listItems: [item] }).status, 'unknown');
  }
  assert.equal(classifyPublicationReceipt(base, { ...actual, listItems: [row, row] }).status, 'unknown');
  assert.equal(classifyPublicationReceipt({ ...base, baseline: { ...base.baseline!, articleIds: [articleId] } },
    { ...actual, listItems: [row] }).status, 'unknown');
  assert.equal(classifyPublicationReceipt({ ...base, expectedPlatformArticleId: articleId }, {
    ...actual, listItems: [{ ...row, publishedAt: undefined, status: '已发布', url: 'https://example.invalid/unbound' }],
  }).url, list);
});

test('Dayu counts a first-party owned work only after an original work ID was bound', () => {
  const authorId = '21987654321', articleId = '345678987654321', title = '大鱼号冻结的图文标题';
  const binding: SubmissionBinding = { ...scope, ...time, platformId: 'dayu', authorId, title, expectedPlatformArticleId: articleId,
    baseline: { authorId, capturedAt: 1000, articleIds: ['345678987654309'] } };
  const work = { articleId, authorId, title, status: '审核中', publishedAt: time.dispatchedAt };
  const list: PublicationObservation = { ...scope, authorId, observedAt: time.observedAt, origin: 'browser_probe',
    url: DAYU_LIST_URL, listItems: [work] };
  const accepted = classifyPublicationReceipt(binding, list);
  assert.equal(accepted.status, 'submitted');
  assert.equal(accepted.url, DAYU_LIST_URL);
  assert.equal(classifyPublicationReceipt({ ...binding, expectedPlatformArticleId: undefined }, list).status, 'unknown');
  assert.equal(classifyPublicationReceipt(binding, { ...list, url: DAYU_EDITOR_URL, text: '确认发表' }).status, 'unknown');
  for (const observed of [{ ...list, url: DAYU_LIST_URL + '?filter=all' }, { ...list, listItems: [work, work] },
    ...[{ ...work, authorId: undefined }, { ...work, title: '同作者其他稿件' }, { ...work, status: '草稿' }].map(item => ({
      ...list, listItems: [item],
    }))]) {
    assert.equal(classifyPublicationReceipt(binding, observed).status, 'unknown');
  }
  const published = classifyPublicationReceipt(binding, { ...list,
    listItems: [{ ...work, status: '已发布', url: 'https://example.invalid/unverified' }] });
  assert.equal(published.status, 'published');
  assert.equal(published.platformArticleId, articleId);
  assert.equal(published.url, DAYU_LIST_URL);
});

test('Bilibili distinguishes original modal, known-ID owner list and author-bound public Opus', () => {
  const authorId = '346746046', articleId = '867530900001', editorTargetId = 'fixture-original-bili-frame', title = '同一稿件标题';
  const url = 'https://www.bilibili.com/opus/' + articleId;
  const binding: SubmissionBinding = { ...scope, ...time, platformId: 'bilibili', authorId, title,
    baseline: { authorId, capturedAt: 1000, articleIds: [], bilibili: { editorTargetId, acceptanceAbsent: true } } };
  const scopeObservation = { ...scope, authorId, observedAt: time.observedAt, origin: 'browser_probe' as const };
  const acceptance: PublicationObservation = { ...scopeObservation, url: BILIBILI_EDITOR_URL, title,
    bilibili: { kind: 'acceptance', articleId, editorTargetId, receiptSource: 'modal_link', articleUrl: url } };
  const accepted = classifyPublicationReceipt(binding, acceptance);
  assert.equal(accepted.status, 'submitted');
  assert.equal(accepted.platformArticleId, articleId);
  assert.equal(accepted.url, url);
  const native = classifyPublicationReceipt(binding, { ...acceptance,
    bilibili: { kind: 'acceptance', articleId, editorTargetId, receiptSource: 'native_create' } });
  assert.equal(native.status, 'submitted');
  assert.equal(native.platformArticleId, articleId);
  assert.equal(native.url, undefined);
  assert.equal(classifyPublicationReceipt(binding, { ...acceptance, bilibili: undefined,
    text: '你的专栏已提交成功 点击查看' }).status, 'unknown');
  assert.equal(classifyPublicationReceipt({ ...binding, baseline: undefined }, acceptance).status, 'unknown');
  for (const proof of [{ articleUrl: url.replace('/opus/', '/read/cv') }, { articleUrl: url + '?source=external' },
    { editorTargetId: 'unrelated-editor' }, { articleId: '867530900002' }]) {
    assert.equal(classifyPublicationReceipt(binding, { ...acceptance,
      bilibili: { kind: 'acceptance', articleId, editorTargetId, receiptSource: 'modal_link', articleUrl: url, ...proof } }).status, 'unknown');
  }
  const bound = { ...binding, expectedPlatformArticleId: articleId };
  const row = { articleId, authorId, title, status: '已发布', url };
  const list: PublicationObservation = { ...scopeObservation, url: BILIBILI_LIST_URL,
    bilibili: { kind: 'list', contentFrameUrl: BILIBILI_LIST_FRAME_URL }, listItems: [row] };
  assert.equal(classifyPublicationReceipt(binding, list).status, 'unknown');
  assert.equal(classifyPublicationReceipt(bound, list).url, url);
  assert.equal(classifyPublicationReceipt(bound, { ...list, listItems: [row, { ...row, title: '不应去重后通过' }] }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(bound, { ...list, bilibili: { kind: 'list', contentFrameUrl: BILIBILI_EDITOR_FRAME_URL } }).status, 'unknown');
  const article: PublicationObservation = { ...scopeObservation, url, title, bilibili: { kind: 'article', articleId } };
  assert.equal(classifyPublicationReceipt(bound, article).status, 'published');
  assert.equal(classifyPublicationReceipt(bound, { ...article, authorId: '1' }).status, 'unknown');
  assert.equal(classifyPublicationReceipt(bound, { ...article, url: 'https://www.bilibili.com/read/cv' + articleId }).status, 'unknown');
});
