import { z } from 'zod';
import { MAX_WORKSPACE_BROWSER_CENTIPOINTS } from '../contracts/browser-budget.ts';
import type { BrowserBudgetQuote } from '../contracts/browser-budget.ts';
import type { CapyBrowser } from './capybrowser.ts';

type Provider = Pick<CapyBrowser, 'pricing' | 'listEgress' | 'getProfile' | 'getProxy'>;
type Run = { maxSeconds: number; profileId?: string; egressLineId?: string };
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const version = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
const amount = z.number().int().min(0).max(MAX_WORKSPACE_BROWSER_CENTIPOINTS);
const profileFields = z.object({ id: identifier, egress_line_id: identifier });
const profile = z.union([profileFields, z.object({ profile: profileFields }).transform(value => value.profile)]);
const lines = z.array(z.object({
  id: identifier, enabled: z.boolean(), pricing_version: version, additional_fee_centipoints: amount,
}));
const catalog = z.union([z.object({ items: lines }).transform(value => value.items),
  z.object({ lines }).transform(value => value.lines), lines]);
const proxyFields = z.object({ id: identifier, protocol: z.enum(['https', 'http', 'socks5']) });
const personalProxy = z.union([proxyFields, z.object({ proxy: proxyFields }).transform(value => value.proxy)]);
const rate = z.object({
  pricing_version: version, unit: z.literal('point'), centipoints_per_point: z.literal(100),
  start_fee: z.object({ centipoints: amount }), runtime_rate: z.object({ centipoints_per_minute: amount }),
  metering: z.object({
    charge_starts_when: z.literal('session_ready'), charge_stops_when: z.literal('first_accepted_stop_or_session_deadline'),
    waits_and_handoffs_billed: z.literal(true), post_stop_cleanup_billed: z.literal(false), expiry_stops_at_deadline: z.literal(true),
    duration_resolution: z.literal('millisecond'), rounding: z.literal('nearest_centipoint'),
  }),
  egress: z.object({ pricing_version: version, specified_line_additional_fee_centipoints: amount }),
});

async function effectiveLine(provider: Provider, run: Run, signal?: AbortSignal) {
  if (run.egressLineId) return identifier.parse(run.egressLineId);
  if (!run.profileId) return 'default';
  const preference = profile.parse(await provider.getProfile(run.profileId, signal));
  if (preference.id !== run.profileId) throw new Error('profile_quote_mismatch');
  return preference.egress_line_id;
}

async function egressFee(provider: Provider, pricing: z.infer<typeof rate>, lineId: string, signal?: AbortSignal) {
  const pricingVersion = pricing.egress.pricing_version;
  if (lineId.startsWith('prx_')) {
    // The documented personal-proxy tariff has no CapyBrowser surcharge.
    const proxy = personalProxy.parse(await provider.getProxy(lineId, signal));
    return proxy.id === lineId ? { additionalFeeCentipoints: 0, pricingVersion } : undefined;
  }
  const matches = catalog.parse(await provider.listEgress(signal)).filter(line => line.id === lineId);
  const [line] = matches;
  if (matches.length === 1 && line.enabled && line.pricing_version === pricingVersion &&
      line.additional_fee_centipoints === (lineId === 'default' ? 0 : pricing.egress.specified_line_additional_fee_centipoints)) {
    return { additionalFeeCentipoints: line.additional_fee_centipoints, pricingVersion };
  }
}

export async function quoteBrowserRun(provider: Provider, run: Run, signal?: AbortSignal): Promise<BrowserBudgetQuote | undefined> {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(5000);
  const requestSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
  try {
    const [pricing, egressLineId] = await Promise.all([
      provider.pricing(requestSignal).then(raw => rate.parse(raw)), effectiveLine(provider, run, requestSignal),
    ]);
    const egress = await egressFee(provider, pricing, egressLineId, requestSignal);
    requestSignal.throwIfAborted();
    if (!egress) return undefined;
    const runtime = (BigInt(pricing.runtime_rate.centipoints_per_minute) * BigInt(run.maxSeconds) + 59n) / 60n;
    const estimate = BigInt(pricing.start_fee.centipoints) + runtime + BigInt(egress.additionalFeeCentipoints);
    if (estimate > BigInt(MAX_WORKSPACE_BROWSER_CENTIPOINTS)) return undefined;
    return { estimateCentipoints: Number(estimate), egressLineId, pricingVersion: pricing.pricing_version,
      egressPricingVersion: egress.pricingVersion };
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

export async function quoteBrowserEgress(provider: Provider, lineId: string, signal?: AbortSignal) {
  try {
    const pricing = rate.parse(await provider.pricing(signal));
    return await egressFee(provider, pricing, identifier.parse(lineId), signal);
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}
