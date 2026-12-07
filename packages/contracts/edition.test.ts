import assert from 'node:assert/strict';
import test from 'node:test';

import { appFeatures, editionLabel, featureDisabledMessage, readAppEdition, resolveAppEdition } from '../../packages/contracts/edition.ts';

test('默认按内部自用形态，只有显式 full 才打开商业化能力', () => {
  assert.equal(readAppEdition(undefined), 'internal');
  assert.equal(readAppEdition(''), 'internal');
  assert.equal(readAppEdition('internal'), 'internal');
  assert.equal(readAppEdition(' FULL '), 'full');
  assert.equal(readAppEdition('something-else'), 'internal');
  assert.equal(resolveAppEdition(process.env.NOT_SET_APP_EDITION), 'internal');
});

test('能力开关按形态成套切换', () => {
  assert.deepEqual(appFeatures('internal'), { billing: false, onboarding: false, migration: false });
  assert.deepEqual(appFeatures('full'), { billing: true, onboarding: true, migration: true });
  // 返回副本：调用方改动不影响后续判定。
  const features = appFeatures('internal');
  features.billing = true;
  assert.equal(appFeatures('internal').billing, false);
});

test('每种形态都有可读标签和关闭说明', () => {
  assert.equal(editionLabel('internal'), '内部自用');
  assert.equal(editionLabel('full'), '完整版');
  for (const feature of ['billing', 'onboarding', 'migration'] as const) {
    assert.ok(featureDisabledMessage(feature).length > 0);
  }
  // MCP 关闭的是审批流，不是 MCP 本身，说明里要说清替代方式。
  assert.match(featureDisabledMessage('onboarding'), /MCP/);
});
