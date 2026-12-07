import assert from 'node:assert/strict';
import test from 'node:test';
import type { Task } from '../../packages/contracts/index.ts';
import { browserControlExecutable, browserControlFixture, controlRevision, controlTaskId } from './test-support/browser-controls.ts';

test('a paused task checks original human control and egress on open before allowing resume', {
  skip: !browserControlExecutable && 'set JARYN_BROWSER_TEST_EXECUTABLE to a local Chrome executable',
  timeout: 30_000,
}, async t => {
  const base = '/api/tasks/' + controlTaskId;
  const expiresAt = Date.now() + 180_000;
  let controlState: 'unavailable' | 'human' | 'agent' = 'unavailable';
  const original = { lineId: 'original', version: 4, additionalFeeCentipoints: 0 };
  const switched = { lineId: 'target', version: 5, additionalFeeCentipoints: 0 };
  let egressState: 'unavailable' | 'uncertain' | 'confirmed' = 'unavailable';
  let egressReads = 0;
  let handoffReads = 0;
  let resumeRequests = 0;
  const initialEgressRead = Promise.withResolvers<void>();
  t.after(() => initialEgressRead.resolve());
  const { page } = await browserControlFixture(t, 'task', async (route, url) => {
    const request = route.request();
    if (url.pathname === base + '/events') {
      assert.equal(request.method(), 'GET');
      await route.fulfill({ contentType: 'text/event-stream', body: ': fixture events\n\n' });
      return;
    }
    if (url.pathname === base + '/verification') {
      assert.equal(request.method(), 'GET');
      await route.fulfill({ json: { verification: null } });
      return;
    }
    if (url.pathname === base + '/browser/handoff') {
      assert.equal(request.method(), 'GET');
      handoffReads++;
      if (controlState === 'unavailable') {
        await route.fulfill({ status: 503, json: { error: { message: '当前接管状态暂时无法查询。' } } });
        return;
      }
      const active = controlState === 'human';
      await route.fulfill({ json: {
        available: true, revision: controlRevision, operation: null, closing: false,
        human: { status: active ? 'in_progress' : 'completed', sessionStatus: 'ready', controlState,
          sessionExpiresAt: expiresAt, expiresAt: active ? expiresAt : null, ...(active ? { expiryKind: 'operation_deadline' } : {}) },
      } });
      return;
    }
    if (url.pathname === base + '/browser/egress') {
      assert.equal(request.method(), 'GET');
      egressReads++;
      if (egressState === 'unavailable') {
        await initialEgressRead.promise;
        await route.fulfill({ status: 503, json: { error: { message: '当前出口状态暂时无法查询。' } } });
        return;
      }
      const egressConfirmed = egressState === 'confirmed';
      await route.fulfill({ json: {
        taskId: controlTaskId, available: true, revision: controlRevision,
        egress: { sessionStatus: 'ready', status: egressConfirmed ? 'confirmed' : 'unknown',
          lastConfirmed: egressConfirmed ? switched : original, creation: original, operation: null },
        operation: { requestId: 'fixture-egress-switch', expectedVersion: original.version, targetLineId: switched.lineId,
          status: egressConfirmed ? 'applied' : 'unknown', previous: original,
          confirmed: egressConfirmed ? switched : null, updatedAt: new Date().toISOString() },
      } });
      return;
    }
    assert.equal(url.pathname, base + '/resume');
    assert.equal(controlState, 'agent');
    assert.equal(egressState, 'confirmed');
    assert.equal(request.method(), 'POST');
    const payload = request.postDataJSON();
    assert.equal(payload.expectedRevision, controlRevision);
    assert.match(payload.requestId, /^[!-~]{8,128}$/);
    resumeRequests++;
    await route.fulfill({ json: { execution: { phase: 'resuming', revision: controlRevision + 1, updatedAt: new Date().toISOString() } } });
  });

  const resume = page.getByRole('button', { name: '恢复执行', exact: true });
  const refresh = page.getByRole('button', { name: '查询人工接管状态', exact: true });
  await resume.waitFor();
  assert.equal(await resume.isDisabled(), true);
  await page.getByRole('button', { name: '读取中…', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '停止任务', exact: true }).isEnabled(), true);
  initialEgressRead.resolve();
  await page.getByRole('alert').filter({ hasText: '当前接管状态暂时无法查询。' }).waitFor();
  await page.getByRole('alert').filter({ hasText: '当前出口状态暂时无法查询。' }).waitFor();
  assert.equal(await resume.isDisabled(), true);
  assert.equal(handoffReads, 1);
  assert.equal(egressReads, 1);

  controlState = 'agent';
  await refresh.click();
  await page.getByRole('status').filter({ hasText: '已交还' }).waitFor();
  assert.equal(await resume.isDisabled(), true);

  controlState = 'human';
  egressState = 'uncertain';
  await page.reload();
  await page.getByRole('status').filter({ hasText: '人工操作中' }).waitFor();
  await page.getByRole('status').filter({ hasText: '切换结果待核对 · 目标 target' }).waitFor();
  assert.equal(handoffReads, 3);
  assert.equal(egressReads, 2);
  assert.equal(await page.getByRole('button', { name: '结束人工接管', exact: true }).isDisabled(), true);
  assert.equal(await resume.isDisabled(), true);
  assert.equal(await refresh.isEnabled(), true);
  assert.equal(resumeRequests, 0);

  controlState = 'agent';
  await refresh.click();
  await page.getByRole('status').filter({ hasText: '已交还' }).waitFor();
  assert.equal(handoffReads, 4);
  assert.equal(await resume.isDisabled(), true);
  egressState = 'confirmed';
  await page.getByRole('button', { name: '查看出口线路', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '当前确认线路 target · 版本 5' }).waitFor();
  assert.equal(egressReads, 3);
  assert.equal(await resume.isEnabled(), true);
  await resume.click();
  await page.getByText('正在恢复', { exact: true }).waitFor();
  assert.equal(resumeRequests, 1);
});

test('the workbench distinguishes an outstanding create receipt from original release and billing', {
  skip: !browserControlExecutable && 'set JARYN_BROWSER_TEST_EXECUTABLE to a local Chrome executable',
  timeout: 30_000,
}, async t => {
  const now = new Date().toISOString();
  const releases: Pick<Task, 'browser' | 'browserWait'>[] = [
    { browser: { status: 'release_pending', billingStatus: 'reserved' }, browserWait: { reason: 'release_confirmation', awaitingCreateReceipt: true } },
    { browser: { status: 'release_pending', billingStatus: 'reserved' }, browserWait: { reason: 'release_confirmation', retryAt: now } },
    { browser: { status: 'released', billingStatus: 'settling' } },
  ];
  const events = [
    { type: 'task.deferred', data: { reason: 'release_confirmation', awaitingCreateReceipt: true } },
    { type: 'browser.create_receipt_recovered', data: {} },
    { type: 'browser.updated', data: { status: 'released' } },
  ];
  let phase = 0;
  const { page } = await browserControlFixture(t, 'release', async (route, url) => {
    const base = '/api/tasks/' + controlTaskId;
    assert.equal(route.request().method(), 'GET');
    if (url.pathname === base) {
      await route.fulfill({ json: { task: {
        id: controlTaskId, title: '网页操作已完成', goal: '核对原会话释放', mode: 'external', status: 'done',
        createdAt: now, updatedAt: now, ...releases[phase],
      } satisfies Task } });
      return;
    }
    if (url.pathname === base + '/attempts') {
      await route.fulfill({ json: { rootId: controlTaskId, currentTaskId: controlTaskId, attempts: [
        { taskId: controlTaskId, attempt: 1, status: 'done', createdAt: now, updatedAt: now, browser: releases[phase].browser },
      ] } });
      return;
    }
    assert.equal(url.pathname, base + '/events');
    const id = String(phase + 1);
    const body = `retry: 500\nid: ${id}\ndata: ${JSON.stringify({ ...events[phase], id, createdAt: now })}\n\n`;
    await route.fulfill({ contentType: 'text/event-stream', body });
  });

  await page.getByText('已完成', { exact: true }).waitFor();
  await page.getByRole('status').filter({ hasText: '等待原云浏览器创建回执。收到原会话编号后，系统会继续核对释放。' }).waitFor();
  await page.getByRole('list', { name: '最新事件在前' }).getByText('等待原云浏览器创建回执', { exact: true }).waitFor();
  await page.getByText('释放待确认', { exact: true }).waitFor();
  await page.getByText('已预留', { exact: true }).waitFor();

  phase = 1;
  await page.getByText('已找回原云浏览器启动回执', { exact: true }).waitFor();
  await page.getByRole('status').filter({ hasText: '等待确认原云浏览器释放。系统会继续核对原会话。' }).waitFor();
  await page.getByText('释放待确认', { exact: true }).waitFor();
  await page.getByText('已预留', { exact: true }).waitFor();

  phase = 2;
  await page.getByText('已释放', { exact: true }).waitFor();
  await page.getByText('结算中', { exact: true }).waitFor();
  assert.equal(await page.getByRole('status').filter({ hasText: '等待确认原云浏览器释放' }).count(), 0);
});

test('the task detail displays ordered assistant reports separately from browser release', {
  skip: !browserControlExecutable && 'set JARYN_BROWSER_TEST_EXECUTABLE to a local Chrome executable',
  timeout: 30_000,
}, async t => {
  const { page } = await browserControlFixture(t, 'report', async (route, url) => {
    const base = '/api/tasks/' + controlTaskId;
    if (url.pathname === base + '/attempts') {
      await route.fulfill({ status: 503, json: { error: { message: '暂时无法读取运行轮次。' } } });
      return;
    }
    assert.equal(url.pathname, base + '/events');
    await route.fulfill({ contentType: 'text/event-stream', body: ': fixture events\n\n' });
  });

  const report = page.getByRole('region', { name: '外部助手自报结果' });
  await report.waitFor();
  const items = report.getByRole('listitem');
  assert.equal(await items.count(), 2);
  assert.match(await items.nth(0).innerText(), /第一项结果.*已完成.*https:\/\/example\.test\/first.*外部助手读回了原页面/s);
  assert.match(await items.nth(1).innerText(), /第二项结果.*结果待确认/s);
  assert.equal(await report.getByRole('link').count(), 0);
  await page.getByText('外部任务第 2 轮', { exact: true }).waitFor();
  assert.match(await page.getByRole('link', { name: '查看首轮记录' }).getAttribute('href') ?? '', /91a8fde3-b418-40ab-96c3-48fcebbf7782$/);
  await page.getByText('已释放', { exact: true }).waitFor();
});

test('the workbench navigates physical attempt history and scopes downloads, events and stopping to that attempt', {
  skip: !browserControlExecutable && 'set JARYN_BROWSER_TEST_EXECUTABLE to a local Chrome executable',
  timeout: 30_000,
}, async t => {
  const rootId = '91a8fde3-b418-40ab-96c3-48fcebbf7782';
  const currentTaskId = 'ed980a28-0518-44ad-b436-9b54c9592fcc';
  const now = new Date().toISOString();
  const attempts = [
    { taskId: currentTaskId, attempt: 3, status: 'running', browser: { status: 'ready' } },
    { taskId: controlTaskId, attempt: 2, status: 'failed', browser: { status: 'released' } },
    { taskId: rootId, attempt: 1, status: 'cancelled', browser: { status: 'released' } },
  ].map(attempt => ({ ...attempt, createdAt: now, updatedAt: now }));
  let firstUnavailable = true;
  const eventReads = new Set<string>();
  let downloadReads = 0;
  let stopCalls = 0;
  const { page } = await browserControlFixture(t, 'report', async (route, url) => {
    const request = route.request();
    const [, , , taskId, kind] = url.pathname.split('/');
    assert.ok(attempts.some(attempt => attempt.taskId === taskId));
    if (kind === 'attempts') {
      assert.equal(request.method(), 'GET');
      if (taskId === rootId && firstUnavailable) {
        await route.fulfill({ status: 503, json: { error: { message: '暂时无法读取首轮历史。' } } });
      } else {
        await route.fulfill({ json: { rootId, currentTaskId, attempts } });
      }
      return;
    }
    if (kind === 'events') {
      assert.equal(request.method(), 'GET');
      eventReads.add(taskId);
      await route.fulfill({ contentType: 'text/event-stream', body: ': fixture events\n\n' });
      return;
    }
    if (url.pathname === `/api/tasks/${currentTaskId}/browser/downloads`) {
      assert.equal(request.method(), 'GET');
      downloadReads++;
      await route.fulfill({ json: { downloads: [{ id: 'fixture-download', filename: '第三轮原文件.txt', state: 'ready',
        downloadPath: `/api/tasks/${currentTaskId}/browser/downloads/fixture-download` }] } });
      return;
    }
    assert.equal(url.pathname, `/api/tasks/${currentTaskId}/finish`);
    assert.equal(request.method(), 'POST');
    assert.equal(request.postDataJSON().status, 'cancelled');
    stopCalls++;
    await route.fulfill({ json: { ok: true, pending: true, task: { id: currentTaskId, status: 'running' } } });
  });
  page.setDefaultTimeout(8_000);

  const history = page.getByRole('navigation', { name: '任务运行轮次' });
  const selected = history.locator('[aria-current="page"]');
  await selected.filter({ hasText: '第 2 轮' }).waitFor();
  const links = history.getByRole('link');
  assert.deepEqual(await links.evaluateAll(items => items.map(item => item.getAttribute('href'))),
    [`#/tasks/${currentTaskId}`, `#/tasks/${controlTaskId}`, `#/tasks/${rootId}`]);
  assert.match(await links.nth(0).innerText(), /第 3 轮.*当前轮/s);
  assert.match(await selected.innerText(), /第 2 轮.*失败.*浏览器 · 已释放/s);

  await links.nth(2).click();
  await page.getByText('首轮结果保存在原任务。', { exact: true }).waitFor();
  await page.getByRole('alert').filter({ hasText: '暂时无法读取首轮历史。' }).waitFor();
  assert.ok(page.url().endsWith(`#/tasks/${rootId}`));
  firstUnavailable = false;
  await page.getByRole('button', { name: '重新读取运行轮次' }).click();
  await selected.filter({ hasText: '第 1 轮' }).waitFor();
  assert.equal(await page.getByRole('alert').filter({ hasText: '暂时无法读取首轮历史。' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '停止任务', exact: true }).count(), 0);

  await links.nth(0).click();
  await selected.filter({ hasText: '第 3 轮' }).waitFor();
  assert.ok(page.url().endsWith(`#/tasks/${currentTaskId}`));
  await page.getByRole('button', { name: '查看下载文件' }).click();
  const download = page.getByRole('link', { name: '第三轮原文件.txt' });
  await download.waitFor();
  assert.equal(await download.getAttribute('href'), `/api/tasks/${currentTaskId}/browser/downloads/fixture-download`);
  await page.getByRole('button', { name: '停止任务', exact: true }).click();
  await page.getByRole('button', { name: '确认停止', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已发送停止请求，正在等待停止与释放回执。' }).waitFor();
  assert.equal(downloadReads, 1);
  assert.equal(stopCalls, 1);
  assert.deepEqual(eventReads, new Set([controlTaskId, rootId, currentTaskId]));

  await page.goBack();
  await selected.filter({ hasText: '第 1 轮' }).waitFor();
  assert.equal(await page.getByText('第三轮原文件.txt', { exact: true }).count(), 0);
});
