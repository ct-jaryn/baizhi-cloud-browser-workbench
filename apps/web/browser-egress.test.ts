import assert from 'node:assert/strict';
import test from 'node:test';
import type { EgressOperation, EgressRead, EgressReceipt, EgressSelection, EgressSnapshot, EgressSwitchInput } from '../../packages/domain/task-execution/egress.ts';
import type { EgressGate } from './src/browser-egress.tsx';
import { browserControlExecutable, browserControlFixture, controlRevision, controlTaskId } from './test-support/browser-controls.ts';

const egressPath = `/api/tasks/${controlTaskId}/browser/egress`;
const original = { lineId: 'original-line', version: 41, additionalFeeCentipoints: 0 };
const target = { lineId: 'target-line', version: 42, additionalFeeCentipoints: 250 };
const returned = { ...original, version: 43 };

const snapshot = (lastConfirmed: EgressSelection): EgressSnapshot => ({
  sessionStatus: 'ready', status: 'confirmed', lastConfirmed, creation: original, operation: null,
});

const read = (available: boolean, egress: EgressSnapshot | null, operation: EgressOperation | null = null): EgressRead => ({
  taskId: controlTaskId, revision: controlRevision, available, egress, operation,
});

const operation = (input: EgressSwitchInput, previous: EgressSelection, confirmed: EgressSelection | null): EgressOperation => ({
  requestId: input.requestId, targetLineId: input.egressLineId, expectedVersion: input.expectedVersion,
  status: confirmed ? 'applied' : 'unknown', previous, confirmed, updatedAt: '2026-11-19T01:00:00.000Z',
});

const options = {
  skip: !browserControlExecutable && 'set JARYN_BROWSER_TEST_EXECUTABLE to an isolated Chrome executable',
  timeout: 40_000,
};

for (const receipt of ['unknown', 'lost'] as const) {
  test(`Web egress stays gated when the switch receipt is ${receipt} until the same task confirms a new version`, options, async t => {
    let reads = 0;
    const switches: EgressSwitchInput[] = [];
    const reply = Promise.withResolvers<void>();
    const { page } = await browserControlFixture(t, 'egress', async (route, url) => {
      const method = route.request().method();
      if (url.pathname === '/api/browser/egress') {
        assert.equal(method, 'GET');
        return route.fulfill({ json: { lines: [
          { id: original.lineId, name: '原出口', available: true },
          { id: target.lineId, name: '测试出口', available: true, additionalFeeCentipoints: 250 },
          { id: 'offline-line', name: '离线出口', available: false },
        ] } });
      }
      if (url.pathname === '/api/browser/proxies') {
        assert.equal(method, 'GET');
        return route.fulfill({ json: { proxies: [
          { id: 'ready-proxy', name: '备用代理', status: 'ready' },
          { id: 'offline-proxy', name: '离线代理', status: 'failed' },
        ] } });
      }

      assert.equal(url.pathname, egressPath);
      assert.equal(url.search, '');
      if (method === 'GET') {
        reads++;
        if (reads === 1) return route.fulfill({ json: read(false, snapshot(original)) });
        if (reads === 2) return route.fulfill({ json: read(true, snapshot(original)) });
        if (reads === 3) {
          const uncertain = receipt === 'unknown' ? operation(switches[0], original, null) : null;
          return route.fulfill({ json: read(false, null, uncertain) });
        }
        assert.equal(reads, 4);
        return route.fulfill({ json: read(true, snapshot(target), operation(switches[0], original, target)) });
      }

      assert.equal(method, 'POST');
      const input = route.request().postDataJSON() as EgressSwitchInput;
      const first = switches.length === 0;
      assert.ok(switches.length < 2, 'a read or an ambiguous receipt must not replay the mutation');
      assert.match(input.requestId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
      assert.deepEqual(input, { requestId: input.requestId, expectedRevision: controlRevision,
        expectedVersion: first ? original.version : target.version, egressLineId: first ? target.lineId : original.lineId });
      if (!first) assert.notEqual(input.requestId, switches[0].requestId);
      switches.push(input);
      if (first) {
        await reply.promise;
        if (receipt === 'lost') {
          return route.fulfill({ status: 503, json: { error: { code: 'fixture_unavailable', message: '原切换响应未收到' } } });
        }
      }
      const result: EgressReceipt = first
        ? { replayed: false, operation: operation(input, original, null), egress: null }
        : { replayed: false, operation: operation(input, target, returned), egress: snapshot(returned) };
      return route.fulfill({ json: result });
    });

    const view = page.getByRole('button', { name: '查看出口线路', exact: true });
    const change = page.getByRole('button', { name: '切换出口线路', exact: true });
    const dialog = page.getByRole('dialog', { name: '切换当前云浏览器出口' });
    const selector = dialog.getByLabel('目标出口线路');
    const gate = page.getByTestId('control-gate');
    const expectGate = async (busy: boolean, mutationPending: boolean, unconfirmed: boolean) => {
      const expected: EgressGate = { revision: controlRevision, busy, mutationPending, unconfirmed };
      await gate.and(page.getByText(JSON.stringify(expected), { exact: true })).waitFor({ state: 'attached' });
    };

    await view.click();
    await page.getByText('当前会话暂时无法切换。请查询最新的线路和接管状态。', { exact: true }).waitFor();
    await change.waitFor({ state: 'hidden' });
    assert.equal(switches.length, 0);

    await view.click();
    await change.click();
    await dialog.getByText('原线路 original-line · 版本 41', { exact: true }).waitFor();
    await selector.locator('option[value="target-line"]').waitFor({ state: 'attached' });
    await selector.locator('option[value="ready-proxy"]').waitFor({ state: 'attached' });
    assert.deepEqual(await selector.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value)),
      ['', target.lineId, 'ready-proxy']);
    assert.equal(await dialog.getByRole('button', { name: '确认切换' }).isDisabled(), true);
    await selector.selectOption(target.lineId);
    await dialog.getByText('目录附加费报价 2.5 点，实际以账单为准。', { exact: true }).waitFor();
    try {
      await Promise.all([
        page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === egressPath),
        dialog.getByRole('button', { name: '确认切换' }).click(),
      ]);
      await expectGate(true, true, false);
    } finally {
      reply.resolve();
    }

    if (receipt === 'lost') await page.getByRole('alert').filter({ hasText: /^原切换响应未收到$/ }).waitFor();
    else await page.getByText('切换结果待核对 · 目标 target-line', { exact: true }).waitFor();
    await expectGate(false, receipt === 'lost', true);
    await page.getByText(/^上次确认线路 original-line · 版本 41/).waitFor();
    await change.waitFor({ state: 'hidden' });

    await view.click();
    await page.getByText('当前线路待核对', { exact: true }).waitFor();
    await expectGate(false, receipt === 'lost', true);
    assert.equal(switches.length, 1);

    await view.click();
    await page.getByText(/^当前确认线路 target-line · 版本 42/).waitFor();
    await page.getByText('出口切换已确认 · 目标 target-line', { exact: true }).waitFor();
    await expectGate(false, false, false);

    await change.click();
    await dialog.getByText('原线路 target-line · 版本 42', { exact: true }).waitFor();
    await selector.selectOption(original.lineId);
    await dialog.getByRole('button', { name: '确认切换' }).click();
    await page.getByText('出口切换已确认 · 目标 original-line', { exact: true }).waitFor();
    await expectGate(false, false, false);
    assert.equal(reads, 4);
    assert.equal(switches.length, 2);
  });
}
