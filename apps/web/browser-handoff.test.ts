import assert from 'node:assert/strict';
import test from 'node:test';
import { browserControlExecutable, browserControlFixture, controlRevision, controlTaskId } from './test-support/browser-controls.ts';

const sessionExpiresAt = Date.now() + 30 * 60_000;
const enterBefore = Date.now() + 8 * 60_000;
const operationDeadline = Date.now() + 7 * 60_000;
const beginUrl = 'https://capybrowser.app.baizhi.cloud/handoff/fixture?key=fixture-begin-once';
const reissueUrl = 'https://capybrowser.app.baizhi.cloud/handoff/fixture?key=fixture-reissue-once';
const handoffPath = `/api/tasks/${controlTaskId}/browser/handoff`;

type HumanStatus = 'none' | 'waiting' | 'in_progress' | 'revoked';
type ControlState = 'agent' | 'human_action_pending' | 'human';
type Action = 'begin' | 'reissue' | 'revoke';
type Operation = {
  requestId: string;
  action: Action;
  status: 'applied' | 'unknown';
  updatedAt: string;
  resultStatus?: 'waiting' | 'revoked';
  controlState?: ControlState;
  expiresAt?: number;
  failureCode?: string;
};

function human(status: HumanStatus, controlState: ControlState) {
  const expiresAt = status === 'waiting' ? enterBefore : status === 'in_progress' ? operationDeadline : null;
  return {
    sessionStatus: 'ready', sessionExpiresAt, status, controlState, expiresAt,
    ...(status === 'waiting' ? { expiryKind: 'enter_before' } : {}),
    ...(status === 'in_progress' ? { expiryKind: 'operation_deadline' } : {}),
  };
}

function applied(action: Action, requestId: string, resultStatus: 'waiting' | 'revoked', controlState: ControlState,
  expiresAt?: number): Operation {
  return { requestId, action, status: 'applied', updatedAt: new Date().toISOString(), resultStatus, controlState,
    ...(expiresAt === undefined ? {} : { expiresAt }) };
}

function readData(status: HumanStatus, controlState: ControlState, operation: Operation | null) {
  return { taskId: controlTaskId, revision: controlRevision, available: true, closing: false,
    human: human(status, controlState), operation };
}

function readGate(text: string | null) {
  assert.ok(text, 'the control gate is rendered');
  return JSON.parse(text) as { revision: number; busy: boolean; resumeBlocked: boolean; mutationPending: boolean };
}

test('handoff link is consumed once, reissue preserves revision and expiry, and returned control clears the resume gate', {
  skip: !browserControlExecutable && 'set JARYN_BROWSER_TEST_EXECUTABLE to an installed Chrome executable', timeout: 30_000,
}, async t => {
  let reads = 0;
  let latest: Operation | null = null;
  const posts: Record<Action, Record<string, unknown>[]> = { begin: [], reissue: [], revoke: [] };

  const { page, context } = await browserControlFixture(t, 'handoff', async (route, url) => {
    assert.equal(url.pathname, handoffPath);
    const request = route.request();
    if (request.method() === 'GET') {
      reads++;
      if (reads === 1) return route.fulfill({ status: 200, json: readData('none', 'agent', null) });
      if (reads === 2) return route.fulfill({ status: 200, json: readData('waiting', 'human_action_pending', latest) });
      if (reads === 3) return route.fulfill({ status: 200, json: readData('in_progress', 'human', latest) });
      if (reads === 4) return route.fulfill({ status: 200, json: readData('revoked', 'agent', latest) });
      assert.fail(`unexpected handoff read ${reads}`);
    }

    assert.equal(request.method(), 'POST');
    const body = request.postDataJSON() as Record<string, unknown>;
    const action = body.action;
    assert.ok(action === 'begin' || action === 'reissue' || action === 'revoke');
    posts[action].push(body);
    assert.equal(body.expectedRevision, controlRevision);
    assert.match(String(body.requestId), /^[0-9a-f-]{36}$/i);

    if (action === 'begin') {
      assert.equal(reads, 1);
      assert.equal(body.expectedStatus, 'none');
      assert.equal('expectedExpiresAt' in body, false);
      latest = applied('begin', String(body.requestId), 'waiting', 'human_action_pending', enterBefore);
      return route.fulfill({ status: 200, json: { operation: latest, replayed: false, url: beginUrl } });
    }
    if (action === 'reissue') {
      assert.equal(reads, 2);
      assert.equal(body.expectedStatus, 'waiting');
      assert.equal(body.expectedExpiresAt, enterBefore);
      latest = applied('reissue', String(body.requestId), 'waiting', 'human_action_pending', enterBefore);
      return route.fulfill({ status: 200, json: { operation: latest, replayed: false, url: reissueUrl } });
    }

    assert.equal(reads, 3);
    assert.equal(body.expectedStatus, 'in_progress');
    assert.equal(body.expectedExpiresAt, operationDeadline);
    assert.equal(body.userRequested, true);
    latest = applied('revoke', String(body.requestId), 'revoked', 'agent');
    return route.fulfill({ status: 200, json: { operation: latest, replayed: false } });
  });

  const gate = page.getByTestId('control-gate');
  await page.getByRole('button', { name: '查询人工接管状态' }).click();
  await page.getByRole('button', { name: '发起人工接管' }).waitFor();
  await page.getByRole('button', { name: '发起人工接管' }).click();
  const firstLink = page.getByRole('link', { name: '打开一次性接管链接' });
  await firstLink.waitFor();
  assert.equal(await firstLink.getAttribute('href'), beginUrl);

  const firstPopupPromise = context.waitForEvent('page');
  await firstLink.click();
  const firstPopup = await firstPopupPromise;
  await firstPopup.waitForLoadState('domcontentloaded');
  assert.equal(firstPopup.url(), beginUrl);
  await firstPopup.close();
  await firstLink.waitFor({ state: 'detached' });

  await page.getByRole('button', { name: '查询人工接管状态' }).click();
  await page.getByRole('button', { name: '重新签发接管链接' }).waitFor();
  await page.getByRole('button', { name: '重新签发接管链接' }).click();
  const replacementLink = page.getByRole('link', { name: '打开一次性接管链接' });
  await replacementLink.waitFor();
  assert.equal(await replacementLink.getAttribute('href'), reissueUrl);
  assert.deepEqual(posts.begin.map(({ action, expectedRevision, expectedStatus, expectedExpiresAt }) =>
    ({ action, expectedRevision, expectedStatus, expectedExpiresAt })),
  [{ action: 'begin', expectedRevision: controlRevision, expectedStatus: 'none', expectedExpiresAt: undefined }]);
  assert.deepEqual(posts.reissue.map(({ action, expectedRevision, expectedStatus, expectedExpiresAt }) =>
    ({ action, expectedRevision, expectedStatus, expectedExpiresAt })),
  [{ action: 'reissue', expectedRevision: controlRevision, expectedStatus: 'waiting', expectedExpiresAt: enterBefore }]);
  assert.notEqual(posts.begin[0].requestId, posts.reissue[0].requestId, 'a successful issuance and its reissue use distinct request ids');

  const replacementPopupPromise = context.waitForEvent('page');
  await replacementLink.click();
  const replacementPopup = await replacementPopupPromise;
  await replacementPopup.waitForLoadState('domcontentloaded');
  assert.equal(replacementPopup.url(), reissueUrl);
  await replacementPopup.close();
  await replacementLink.waitFor({ state: 'detached' });

  await page.getByRole('button', { name: '查询人工接管状态' }).click();
  await page.getByText('人工操作中', { exact: false }).waitFor();
  await page.waitForFunction(() => {
    const node = document.querySelector('[data-testid="control-gate"]');
    if (!node?.textContent) return false;
    try { return JSON.parse(node.textContent).resumeBlocked === true; } catch { return false; }
  });
  assert.equal(readGate(await gate.textContent()).resumeBlocked, true);
  assert.equal(posts.revoke.length, 0, 'revocation requires an explicit confirmation click');

  await page.getByRole('button', { name: '结束人工接管' }).click();
  await page.getByRole('button', { name: '确认结束人工接管' }).waitFor();
  await page.getByRole('button', { name: '确认结束人工接管' }).click();
  assert.equal(posts.revoke.length, 1);
  assert.equal(readGate(await gate.textContent()).resumeBlocked, true, 'resume remains blocked until fresh provider state is read');

  await page.getByRole('button', { name: '查询人工接管状态' }).click();
  await page.getByText('已结束人工处理', { exact: true }).waitFor();
  await page.waitForFunction(() => {
    const node = document.querySelector('[data-testid="control-gate"]');
    if (!node?.textContent) return false;
    try { return JSON.parse(node.textContent).resumeBlocked === false; } catch { return false; }
  });
  const returnedGate = readGate(await gate.textContent());
  assert.equal(returnedGate.revision, controlRevision);
  assert.equal(returnedGate.resumeBlocked, false);
  assert.equal(posts.begin.length, 1);
  assert.equal(posts.reissue.length, 1);
  assert.equal(posts.revoke.length, 1);
});

test('an unknown begin receipt exposes no link, blocks resume, and requires a fresh read before recovery', {
  skip: !browserControlExecutable && 'set JARYN_BROWSER_TEST_EXECUTABLE to an installed Chrome executable', timeout: 30_000,
}, async t => {
  let reads = 0;
  let beginCount = 0;
  const unknown: Operation = { requestId: 'fixture-unknown-begin', action: 'begin', status: 'unknown',
    updatedAt: new Date().toISOString(), failureCode: 'task_handoff_unconfirmed' };
  const { page } = await browserControlFixture(t, 'handoff', async (route, url) => {
    assert.equal(url.pathname, handoffPath);
    const request = route.request();
    if (request.method() === 'GET') {
      reads++;
      if (reads === 1) return route.fulfill({ status: 200, json: readData('none', 'agent', null) });
      if (reads === 2) return route.fulfill({ status: 200, json: readData('waiting', 'human_action_pending', unknown) });
      assert.fail(`unexpected handoff read ${reads}`);
    }

    assert.equal(request.method(), 'POST');
    const body = request.postDataJSON() as Record<string, unknown>;
    assert.equal(body.action, 'begin');
    assert.equal(body.expectedRevision, controlRevision);
    assert.equal(body.expectedStatus, 'none');
    beginCount++;
    return route.fulfill({ status: 202, json: { operation: unknown, replayed: false,
      url: 'https://capybrowser.app.baizhi.cloud/handoff/fixture?key=uncertain' } });
  });

  const gate = page.getByTestId('control-gate');
  await page.getByRole('button', { name: '查询人工接管状态' }).click();
  await page.getByRole('button', { name: '发起人工接管' }).click();
  await page.getByText('操作结果待确认，请查询当前状态。', { exact: false }).waitFor();
  assert.equal(await page.getByRole('link', { name: '打开一次性接管链接' }).count(), 0);
  assert.equal(readGate(await gate.textContent()).resumeBlocked, true);
  assert.equal(beginCount, 1);

  await page.getByRole('button', { name: '查询人工接管状态' }).click();
  await page.getByRole('button', { name: '重新签发接管链接' }).waitFor();
  assert.equal(await page.getByRole('link', { name: '打开一次性接管链接' }).count(), 0);
  assert.equal(readGate(await gate.textContent()).resumeBlocked, true);
  assert.equal(beginCount, 1, 'an unknown result is never replayed as another begin');
});

test('a ready handoff needs a live original run deadline and locks again when it elapses', {
  skip: !browserControlExecutable && 'set JARYN_BROWSER_TEST_EXECUTABLE to an installed Chrome executable', timeout: 30_000,
}, async t => {
  let reads = 0;
  const { page } = await browserControlFixture(t, 'handoff', async (route, url) => {
    assert.equal(url.pathname, handoffPath);
    assert.equal(route.request().method(), 'GET');
    const result = readData('revoked', 'agent', null);
    const deadline = [null, Date.now() - 2000, Date.now() + 1600][reads++];
    return route.fulfill({ json: { ...result, human: { ...result.human, sessionExpiresAt: deadline } } });
  });
  const gate = page.getByTestId('control-gate');
  const lookup = page.getByRole('button', { name: '查询人工接管状态' });
  for (let index = 0; index < 2; index++) {
    await lookup.click();
    await lookup.waitFor();
    assert.equal(readGate(await gate.textContent()).resumeBlocked, true);
    assert.equal(await page.getByRole('button', { name: '发起人工接管' }).count(), 0);
  }
  await lookup.click();
  await page.getByRole('button', { name: '发起人工接管' }).waitFor();
  assert.equal(readGate(await gate.textContent()).resumeBlocked, false);
  await page.getByText('原会话运行期限已到，请查询最新状态。').waitFor();
  assert.equal(readGate(await gate.textContent()).resumeBlocked, true);
  assert.equal(await page.getByRole('button', { name: '发起人工接管' }).count(), 0);
  assert.equal(reads, 3);
});
