import assert from 'node:assert/strict';
import test from 'node:test';
import { getSiteRules, getTaskMode, listSiteRules, listTaskModes, resolveSiteRules, resolveTaskMode } from './index.ts';

test('site rules and task modes include built-ins, X and music with source attribution', () => {
  const rules = listSiteRules();
  const modes = listTaskModes();
  assert.equal(rules.length, 18);
  assert.equal(new Set(rules.map(item => item.id)).size, rules.length);
  assert.equal(modes.length, 20);
  assert.equal(new Set(modes.map(item => item.id)).size, modes.length);
  assert.equal(rules.some(item => 'prompt' in item), false);
  assert.equal(getTaskMode('douyin')?.infiniteLoop, true);
  assert.match(getSiteRules('weibo')?.prompt || '', /微博写作要求/);
  assert.match(getSiteRules('x-post')?.source || '', /plugins\/x\/pack\.json$/);
  assert.match(getSiteRules('douyin-music')?.prompt || '', /专业模式/);
  assert.match(getSiteRules('x-post')?.externalNote || '', /当前.*权限/);
  assert.equal(getSiteRules('generic'), null);
});

test('matching honors actual hosts and paths instead of text and rejects lookalike sites', () => {
  assert.equal(resolveSiteRules({ url: 'https://www.csdn.net/', mode: 'csdn' })?.id, 'csdn');
  assert.equal(resolveSiteRules({ url: 'https://evilcsdn.net/', mode: 'csdn' }), null);
  assert.equal(resolveSiteRules({ url: 'https://csdn.net.example.com/', mode: 'csdn' }), null);
  assert.equal(resolveSiteRules({ url: 'https://csdn.net@untrusted.invalid/', mode: 'csdn' }), null);
  assert.equal(resolveSiteRules({ url: 'https://www.weibo.com/', mode: 'csdn' }), null);
  assert.equal(resolveSiteRules({ url: 'https://music.douyin.com/studio/create' })?.id, 'douyin-music');
  assert.equal(resolveSiteRules({ url: 'https://x.com/home' }), null);
  assert.equal(resolveSiteRules({ url: 'https://x.com/compose/post' })?.id, 'x-post');
  assert.equal(resolveSiteRules({ url: 'https://x.com/compose/post', mode: 'x' }), null);
  assert.equal(resolveSiteRules({ url: 'https://x.com/home', mode: 'x-post' })?.id, 'x-post');
  assert.equal(resolveSiteRules({ task: '发一篇 CSDN 文章' }), null);
  assert.equal(resolveSiteRules({ mode: 'csdn' })?.id, 'csdn');
});

test('read-only intent and independent verification status survive the migration', () => {
  assert.equal(resolveTaskMode({ task: '统计 CSDN 上我已发布的文章阅读量' }).id, '');
  assert.equal(resolveTaskMode({ task: '请即刻开始整理材料' }).id, '');
  assert.equal(resolveTaskMode({ task: '写一篇 CSDN 文章' }).id, 'csdn');
  assert.equal(resolveTaskMode({ url: 'https://twitter.com/home' }).id, 'x');
  assert.equal(resolveSiteRules({ url: 'https://editor.csdn.net/md/', task: '统计 CSDN 阅读量' }), null);
  assert.equal(resolveSiteRules({ mode: 'csdn', readOnly: true }), null);
  assert.deepEqual(getSiteRules('toutiao')?.verification, { baseline: 'verified', cloud: 'pending', scope: 'publishing' });
  assert.deepEqual(getSiteRules('cnblogs')?.verification, { baseline: 'adapted', cloud: 'pending', scope: 'publishing' });
  assert.deepEqual(getTaskMode('x')?.verification, { baseline: 'experimental', cloud: 'pending', scope: 'page_observable' });
  assert.equal(getSiteRules('maimai')?.verification.baseline, 'experimental');
  assert.equal(getSiteRules('zhihu')?.verification.baseline, 'guide_only');
});
