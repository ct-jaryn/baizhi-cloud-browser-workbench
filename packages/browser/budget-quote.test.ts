import assert from 'node:assert/strict';
import test from 'node:test';
import { quoteBrowserEgress, quoteBrowserRun } from './budget-quote.ts';

const standardPricing = {
  pricing_version: 'runtime-v1', unit: 'point', centipoints_per_point: 100,
  start_fee: { centipoints: 100 }, runtime_rate: { centipoints_per_minute: 100 },
  metering: {
    charge_starts_when: 'session_ready', charge_stops_when: 'first_accepted_stop_or_session_deadline',
    waits_and_handoffs_billed: true, post_stop_cleanup_billed: false, expiry_stops_at_deadline: true,
    duration_resolution: 'millisecond', rounding: 'nearest_centipoint',
  },
  egress: { pricing_version: 'trial-v1', specified_line_additional_fee_centipoints: 0 },
};
const route = { id: 'default', enabled: true, pricing_version: 'trial-v1', additional_fee_centipoints: 0 };

function provider() {
  return {
    pricing: async () => standardPricing,
    listEgress: async () => ({ items: [route, { ...route, id: 'other-line' }] }),
    getProfile: async (id: string) => ({ id, egress_line_id: 'other-line' }),
    getProxy: async (id: string) => ({ id, protocol: 'https' }),
  };
}

test('the current tariff is rounded up on the actual duration and freezes the effective Profile line', async () => {
  const source = provider();
  const costs = { estimateCentipoints: 202, pricingVersion: 'runtime-v1', egressPricingVersion: 'trial-v1' };
  assert.deepEqual(await quoteBrowserRun(source, { maxSeconds: 61 }), { ...costs, egressLineId: 'default' });
  assert.deepEqual(await quoteBrowserRun(source, { maxSeconds: 61, profileId: 'fixture-profile' }), { ...costs, egressLineId: 'other-line' });
  let profileReads = 0;
  const explicit = { ...source, async getProfile(id: string) { profileReads++; return source.getProfile(id); } };
  assert.deepEqual(await quoteBrowserRun(explicit, { maxSeconds: 61, profileId: 'fixture-profile', egressLineId: 'default' }),
    { ...costs, egressLineId: 'default' });
  assert.equal(profileReads, 0);
  assert.equal(await quoteBrowserRun({ ...source, getProfile: async () => ({ id: 'unknown', egress_line_id: 'default' }) },
    { maxSeconds: 61, profileId: 'fixture-profile' }), undefined);
});

test('the estimate requires current compatible metering and a single available matching tariff', async () => {
  const source = provider();
  for (const items of [[{ ...route, pricing_version: 'stale-v1' }], [{ ...route, enabled: false }], [route, route],
    [{ ...route, additional_fee_centipoints: 99 }], []]) {
    assert.equal(await quoteBrowserRun({ ...source, listEgress: async () => ({ items }) }, { maxSeconds: 900 }), undefined);
  }
  const unknownCost = { ...source, pricing: async () => ({ ...standardPricing,
    metering: { ...standardPricing.metering, post_stop_cleanup_billed: true } }) };
  assert.equal(await quoteBrowserRun(unknownCost, { maxSeconds: 900 }), undefined);
  const denied = new AbortController();
  denied.abort(new Error('fixture-cancel'));
  await assert.rejects(quoteBrowserRun({ ...source, pricing: async () => { throw denied.signal.reason; } },
    { maxSeconds: 900 }, denied.signal), { message: 'fixture-cancel' });
});

test('the target quote supports matching platform fees and confirms personal proxy identity', async () => {
  const source = provider();
  const paid = {
    ...source,
    pricing: async () => ({ ...standardPricing, egress: { ...standardPricing.egress, specified_line_additional_fee_centipoints: 10 } }),
    listEgress: async () => ({ items: [{ ...route, id: 'other-line', additional_fee_centipoints: 10 }] }),
  };
  assert.deepEqual(await quoteBrowserEgress(paid, 'other-line'), { pricingVersion: 'trial-v1', additionalFeeCentipoints: 10 });
  assert.equal((await quoteBrowserRun(paid, { maxSeconds: 60, egressLineId: 'other-line' }))?.estimateCentipoints, 210);
  assert.deepEqual(await quoteBrowserEgress(source, 'prx_owned'), { pricingVersion: 'trial-v1', additionalFeeCentipoints: 0 });
  assert.equal(await quoteBrowserEgress({ ...source, getProxy: async () => ({ id: 'prx_other', protocol: 'https' }) }, 'prx_owned'), undefined);
});
