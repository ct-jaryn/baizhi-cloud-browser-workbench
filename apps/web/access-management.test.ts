import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccessRequest } from '../../packages/contracts/access-history.ts';
import { browserControlExecutable, browserControlFixture } from './test-support/browser-controls.ts';

test('the workbench grants read-only browser operations separately from ordinary browser access', {
  skip: !browserControlExecutable && 'set JARYN_BROWSER_TEST_EXECUTABLE to a local Chrome executable',
  timeout: 30_000,
}, async t => {
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  const keys: { keyId: string; label: string; scope?: 'browser_observer'; createdAt: string }[] = [
    { keyId: 'browser-key', label: '现有浏览器密钥', createdAt },
  ];
  const browser: AccessRequest = { requestId: 'browser-client', keyId: 'browser-key', name: '浏览器助手', status: 'approved',
    wasApproved: true, createdAt, expiresAt };
  const observer: AccessRequest = { requestId: 'observer-client', keyId: 'observer-key', name: '运维监控助手', status: 'pending',
    wasApproved: false, createdAt, expiresAt, scope: 'browser_observer' };
  const requests = [browser];
  const { page } = await browserControlFixture(t, 'access', async (route, url) => {
    const request = route.request();
    if (url.pathname === '/api/mcp/keys' && request.method() === 'GET') return route.fulfill({ json: { keys } });
    if (url.pathname === '/api/mcp/keys' && request.method() === 'POST') {
      if (keys.length === 1) {
        assert.deepEqual(request.postDataJSON(), { label: '容量与释放监控', scope: 'browser_observer' });
        const key = { keyId: observer.keyId, label: '容量与释放监控', scope: 'browser_observer' as const, createdAt };
        keys.push(key);
        requests.push(observer);
        return route.fulfill({ status: 201, json: { ...key, apiKey: 'jaryn_observer_key_' + 'a'.repeat(64) } });
      }
      assert.deepEqual(request.postDataJSON(), { label: '另一个操作助手' });
      const key = { keyId: 'next-browser-key', label: '另一个操作助手', createdAt };
      keys.push(key);
      return route.fulfill({ status: 201, json: { ...key, apiKey: 'jaryn_key_' + 'b'.repeat(64) } });
    }
    if (url.pathname === '/api/agent/requests') return route.fulfill({ json: { requests } });
    if (url.pathname === '/api/agent/requests/' + observer.requestId) {
      assert.equal(request.method(), 'POST');
      assert.deepEqual(request.postDataJSON(), { approve: true });
      Object.assign(observer, { status: 'approved', wasApproved: true, decidedAt: createdAt });
      return route.fulfill({ json: { ok: true, request: observer } });
    }
    assert.equal(url.pathname, '/api/agent/approved/' + observer.requestId);
    assert.equal(request.method(), 'DELETE');
    Object.assign(observer, { status: 'revoked', revokedAt: createdAt });
    return route.fulfill({ json: { ok: true } });
  });

  const row = (name: string) => page.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) });
  const create = page.getByRole('button', { name: '创建申请密钥', exact: true });
  const scope = page.getByLabel('接入范围');
  await row('现有浏览器密钥').getByText('浏览器操作', { exact: false }).waitFor();
  await create.click();
  assert.equal(await scope.inputValue(), 'browser');
  await scope.selectOption('browser_observer');
  await page.getByLabel('密钥名称').fill('容量与释放监控');
  await page.getByRole('button', { name: '创建密钥', exact: true }).click();
  const secret = page.getByRole('dialog', { name: '保存申请密钥' });
  await secret.getByText(new URL(page.url()).origin + '/mcp/admin', { exact: true }).waitFor();
  await secret.getByRole('button', { name: '完成', exact: true }).click();
  await row('容量与释放监控').getByText('浏览器运维（只读）', { exact: false }).waitFor();
  const observerRow = row(observer.name);
  await observerRow.getByText('浏览器运维（只读）', { exact: false }).waitFor();
  await observerRow.getByRole('button', { name: '批准 ' + observer.name }).click();
  const approval = page.getByRole('dialog', { name: '批准接入' });
  await approval.getByText(/通过 \/mcp\/admin 读取本工作区/).waitFor();
  await approval.getByRole('button', { name: '确认批准接入' }).click();
  await page.getByRole('button', { name: '已批准', exact: true }).click();
  await observerRow.getByText(new URL(page.url()).origin + '/mcp/admin', { exact: true }).waitFor();
  assert.equal(await observerRow.getByRole('button', { name: /查看任务/ }).count(), 0);
  await row(browser.name).getByRole('button', { name: '查看任务 ' + browser.name }).waitFor();

  await observerRow.getByRole('button', { name: '撤销身份 ' + observer.name }).click();
  await page.getByRole('dialog', { name: '撤销身份' }).getByRole('button', { name: '确认撤销身份' }).click();
  await page.getByRole('button', { name: '历史', exact: true }).click();
  await observerRow.getByText('已撤销', { exact: true }).waitFor();
  assert.equal(await observerRow.getByRole('button', { name: /查看任务/ }).count(), 0);

  await create.click();
  assert.equal(await scope.inputValue(), 'browser');
  await page.getByLabel('密钥名称').fill('另一个操作助手');
  await page.getByRole('button', { name: '创建密钥', exact: true }).click();
  await secret.getByLabel('新建申请密钥').waitFor();
  assert.equal(await secret.getByText(/\/mcp\/admin/).count(), 0);
});
