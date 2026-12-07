import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { listAccountIdentityPlatforms, readAccountIdentity } from '../identity.ts';

function visibleLink(href: string, name: string, accountRegion = true) {
  return { href, innerText: name, getClientRects: () => [{}], getAttribute: () => '',
    closest: (selector: string) => accountRegion && !selector.startsWith('article') && !selector.startsWith('#blogTitle') ? {} : null };
}

function pageFixture(url: string, document: Record<string, unknown>) {
  return { url: () => url, evaluate: async (expression: string): Promise<unknown> => runInNewContext(expression, { URL, location: new URL(url), document }) };
}

test('reject wrong sites before DOM evaluation and report the platform of a recognized page', async () => {
  const fake = (url: string) => ({ url: () => url, evaluate: () => assert.fail('wrong host must not evaluate') });
  const wrongHost = await readAccountIdentity(fake('https://mp.toutiao.com.evil.example/path'), 1);
  assert.equal(wrongHost.ok, false);
  if (!wrongHost.ok) assert.equal(wrongHost.code, 'identity_wrong_site');
  const http = await readAccountIdentity(fake('http://mp.toutiao.com/path'), 1);
  assert.equal(http.ok, false);
  const other = await readAccountIdentity(fake('https://x.com/home?session=fixture-secret'), 1, 'csdn');
  if (other.ok) assert.fail('wrong platform');
  assert.equal(other.evidence?.observedPlatformId, 'x');
  assert.doesNotMatch(JSON.stringify(other), /fixture-secret/);
});

test('fixed extracts recognize the supported logged-in regions and stable public identities', async () => {
  const stable = [
    ['toutiao', 'https://mp.toutiao.com/profile_v4/', 'https://www.toutiao.com/c/user/token/Owner/', 'token/Owner'],
    ['csdn', 'https://www.csdn.net/', 'https://blog.csdn.net/user_fixture', 'user_fixture'],
    ['weibo', 'https://weibo.com/', 'https://weibo.com/u/123456', '123456'],
    ['baijiahao', 'https://baijiahao.baidu.com/builder/rc/content', 'https://author.baidu.com/home?app_id=123456', '123456'],
    ['juejin', 'https://juejin.cn/editor/drafts', 'https://juejin.cn/user/123456', '123456'],
    ['bilibili', 'https://member.bilibili.com/platform/upload-manager/opus', 'https://space.bilibili.com/123456', '123456'],
    ['medium', 'https://medium.com/me/stories/public', 'https://medium.com/@name_fixture', 'name_fixture'],
    ['cnblogs', 'https://i.cnblogs.com/posts', 'https://www.cnblogs.com/name_fixture', 'name_fixture'],
  ];
  for (const [id, url, profile, userId] of stable) {
    const page = pageFixture(url, { querySelectorAll: (selector: string) => selector === 'a[href]'
      ? [visibleLink(profile, '登录账号'), visibleLink(profile.replace(userId, '999999'), '内容作者', false)] : [],
    body: { innerText: '' } });
    const result = await readAccountIdentity(page, 2, id);
    if (!result.ok) assert.fail(`${id}: ${result.code}`);
    assert.equal(result.identity.platformId, id);
    assert.equal(result.identity.userId, userId);
    assert.equal(result.identity.name, '登录账号');
    assert.equal(result.identity.identityGrade, 'stable_id');
  }
  const node = { innerText: '大鱼账号名', getClientRects: () => [{}] };
  const area = { innerText: '大鱼号 ID：123456', getClientRects: () => [{}], querySelector: () => node, querySelectorAll: () => [] };
  const dayu = await readAccountIdentity(pageFixture('https://mp.dayu.com/dashboard/contents', {
    querySelectorAll: (selector: string) => selector === 'a[href]' ? [] : [area], body: { innerText: '' },
  }), 2, 'dayu');
  if (!dayu.ok) assert.fail(dayu.code);
  assert.equal(dayu.identity.userId, '123456');
  assert.equal(listAccountIdentityPlatforms().length, 11);
});

test('X uses fixed account menu evidence and remains page-observable', async () => {
  const region = { getClientRects: () => [{}], hasAttribute: () => false, getAttribute: () => '', closest: () => null,
    parentElement: null, querySelectorAll: () => [] };
  const control = { nodeType: 1, tagName: 'BUTTON', getClientRects: () => [{}], hasAttribute: () => false,
    getAttribute: () => '', matches: (selector: string) => selector.startsWith('button'),
    closest: (selector: string) => selector.startsWith('header') ? region : null, parentElement: region,
    childNodes: [{ nodeType: 3, nodeValue: 'Fixture X\n@fixture_handle' }], querySelectorAll: () => [] };
  const page = pageFixture('https://x.com/home', { querySelectorAll: (selector: string) => selector.startsWith('[aria-label=') ? [control] : [],
    body: { innerText: '', children: [control] }, readyState: 'complete' });
  const result = await readAccountIdentity(page, 1, 'x');
  if (!result.ok) assert.fail(result.code);
  assert.equal(result.identity.identityGrade, 'page_observable');
  assert.equal(result.identity.userId, '');
  assert.equal(result.identity.handle, '@fixture_handle');
  assert.equal(result.identity.stable, false);
});

test('identity result is discarded when navigation races the read', async () => {
  let current = 'https://mp.toutiao.com/profile_v4/';
  const result = await readAccountIdentity({ url: () => current, evaluate: async () => {
    const url = current;
    current = 'https://mp.toutiao.com/profile_v4/articles';
    return { url, identity: { name: '原页面账号', userId: '123456' } };
  } }, 1);
  assert.deepEqual(result, { ok: false, code: 'identity_probe_failed', text: '账号身份读取未完成，请核对当前页面' });
});

test('an avatar-only signed-in observation cannot verify an account and conflicting IDs fail closed', async () => {
  const avatar = { getClientRects: () => [{}], getAttribute: () => 'https://i.example/bfs/face/fixture.png',
    closest: (selector: string) => selector.startsWith('article') ? null : {} };
  const page = pageFixture('https://member.bilibili.com/platform/upload-manager/opus', {
    querySelectorAll: (selector: string) => selector.startsWith('img') ? [avatar] : [], body: { innerText: '创作中心' },
  });
  const unreadable = await readAccountIdentity(page, 1, 'bilibili');
  if (unreadable.ok) assert.fail('avatar did not prove account identity');
  assert.equal(unreadable.code, 'identity_unreadable');
  assert.deepEqual(unreadable.evidence, { signedIn: true });

  const duplicate = await readAccountIdentity(pageFixture('https://mp.toutiao.com/profile_v4/', {
    querySelectorAll: () => [visibleLink('https://www.toutiao.com/c/user/123/', '账号甲'), visibleLink('https://www.toutiao.com/c/user/456/', '账号乙')],
  }), 1);
  if (duplicate.ok) assert.fail('two visible accounts cannot confirm one identity');
  assert.equal(duplicate.code, 'identity_ambiguous');
});
