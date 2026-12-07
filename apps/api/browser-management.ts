import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import { CapyBrowserError } from '../../packages/browser/index.ts';
import type { CapyBrowser } from '../../packages/browser/index.ts';

type Data = Record<string, unknown>;
const record = (value: unknown): Data => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
const text = (value: unknown) => typeof value === 'string' ? value : undefined;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const bool = (value: unknown) => typeof value === 'boolean' ? value : undefined;

function entries(value: unknown, alternate: string) {
  if (Array.isArray(value)) return value.map(record);
  const data = record(value), items = data.items ?? data[alternate];
  if (!Array.isArray(items)) throw new AppError('cloud_browser_invalid_response', '百智云返回的列表格式无效。', 502);
  return items.map(record);
}

function labelled(value: unknown, wrapper: string) {
  const outer = record(value), data = record(outer[wrapper] ?? outer);
  const id = text(data.id) ?? text(data[wrapper + '_id']);
  const name = text(data.name);
  if (!id || !name) throw new AppError('cloud_browser_invalid_response', '百智云资源缺少有效标识。', 502);
  return { id, name, data };
}

function profile(value: unknown) {
  const { id, name, data } = labelled(value, 'profile');
  return { id, name, status: text(data.status), timezone: text(data.timezone), egressLineId: text(data.egress_line_id), currentVersion: count(data.current_version) };
}

function proxy(value: unknown) {
  const { id, name, data } = labelled(value, 'proxy');
  const protocol = text(data.protocol), host = text(data.host), port = count(data.port);
  if (!protocol || !host || !port || !['http', 'https', 'socks5'].includes(protocol)) {
    throw new AppError('cloud_browser_invalid_response', '百智云代理数据格式无效。', 502);
  }
  return { id, name, protocol, host, port, status: text(data.last_test) ?? text(data.status), hasAuth: bool(data.has_auth) ?? bool(data.auth_configured) };
}

function test(value: unknown) {
  const outer = record(value), data = record(outer.result ?? outer);
  return { ok: bool(data.ok) ?? bool(data.reachable), status: text(data.status), latencyMs: count(data.latency_ms) ?? count(data.elapsed_ms) };
}

const label = z.string().trim().min(1).max(128);
const resourceId = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const profileFields = z.object({ name: label, timezone: z.string().trim().max(128).optional() });
const proxyFields = {
  name: label, protocol: z.enum(['http', 'https', 'socks5']), host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535),
};
const proxyInput = z.union([
  z.object({ ...proxyFields, authAction: z.literal('replace'), username: z.string().min(1).max(1024), password: z.string().min(1).max(1024) }).strict(),
  z.object({ ...proxyFields, authAction: z.enum(['preserve', 'clear']).optional() }).strict(),
]);

export function providerFailure(error: unknown): never {
  if (error instanceof CapyBrowserError) {
    const status = error.uncertain ? 502 : [400, 403, 404, 409, 410, 429].includes(error.httpStatus ?? 0) ? error.httpStatus : 502;
    throw new AppError(error.code, error.message, status);
  }
  throw error;
}

export async function browserManagement(provider: CapyBrowser, method: string | undefined, url: URL, body: () => Promise<unknown>,
  { reservedProxyId }: { reservedProxyId?: string } = {}) {
  const path = url.pathname.slice('/api/browser/'.length);
  const match = /^(profiles|proxies)(?:\/([^/]+)(?:\/(test|test-draft))?)?$/.exec(path);
  try {
    if (path === 'pricing' && method === 'GET') {
      const billing = record(await provider.pricing());
      return { status: 200, data: { pricing: {
        startCentipoints: count(record(billing.start_fee).centipoints),
        runtimeCentipointsPerMinute: count(record(billing.runtime_rate).centipoints_per_minute),
        pricingVersion: text(billing.pricing_version),
      } } };
    }
    if (path === 'egress' && method === 'GET') {
      const lines = entries(await provider.listEgress(), 'lines').map(value => {
        const { id, name, data } = labelled(value, 'line');
        return { id, name, description: text(data.description), available: bool(data.enabled) ?? bool(data.available),
          additionalFeeCentipoints: count(data.additional_fee_centipoints), pricingVersion: text(data.pricing_version) };
      });
      return { status: 200, data: { lines } };
    }
    if (path === 'usage' && method === 'GET') {
      const rows = entries(await provider.listUsage({ page: 1, pageSize: 50 }), 'usage');
      return { status: 200, data: { usage: rows.map(row => {
        const billing = record(row.billing);
        return { id: text(row.session_id), startedAt: text(row.ready_at), endedAt: text(row.ended_at),
          endedReason: text(row.ended_reason), durationMs: count(row.duration_ms), billingStatus: text(billing.status),
          actualChargeCentipoints: count(billing.actual_charge_centipoints) };
      }) } };
    }
    if (path === 'usage/summary' && method === 'GET') {
      const query = z.object({ since: z.iso.datetime({ offset: true }), until: z.iso.datetime({ offset: true }) }).parse({
        since: url.searchParams.get('since'), until: url.searchParams.get('until'),
      });
      if (Date.parse(query.since) >= Date.parse(query.until)) throw new AppError('invalid_args', '用量查询起始时间须早于结束时间。');
      const summary = await provider.usageSummary(query.since, query.until);
      return { status: 200, data: { summary } };
    }
    if (!match) return null;
    const [, resource, rawId, action] = match;
    const id = rawId ? resourceId.parse(rawId) : undefined;
    if (resource === 'proxies' && id && id === reservedProxyId &&
        (method === 'PATCH' || method === 'DELETE' || method === 'POST' && action === 'test-draft')) {
      throw new AppError('knowledge_preview_proxy_reserved', '网页预览的专用代理由部署配置管理。', 409);
    }
    const page = z.coerce.number().int().min(1).max(10_000).parse(url.searchParams.get('page') ?? '1');
    const pageSize = z.coerce.number().int().min(1).max(100).parse(url.searchParams.get('pageSize') ?? '50');
    if (resource === 'profiles' && !action) {
      if (method === 'GET' && !id) return { status: 200, data: { profiles: entries(await provider.listProfiles({ page, pageSize }), 'profiles').map(profile) } };
      if (method === 'POST' && !id) return { status: 201, data: { profile: profile(await provider.createProfile(profileFields.parse(await body()))) } };
      if (method === 'GET' && id) return { status: 200, data: { profile: profile(await provider.getProfile(id)) } };
      if (method === 'PATCH' && id) {
        const patch = profileFields.partial().extend({ egressLineId: resourceId.optional() }).parse(await body());
        if (!Object.keys(patch).length) throw new AppError('invalid_args', '请提供需要更新的浏览器配置。');
        return { status: 200, data: { profile: profile(await provider.updateProfile(id, patch)) } };
      }
      if (method === 'DELETE' && id) { await provider.deleteProfile(id); return { status: 204 }; }
    }
    if (resource === 'proxies') {
      if (method === 'POST' && id === 'test' && !action) return { status: 200, data: { test: test(await provider.testProxyDraft(proxyInput.parse(await body()))) } };
      if (method === 'POST' && id && action === 'test') return { status: 200, data: { test: test(await provider.testProxy(id)) } };
      if (method === 'POST' && id && action === 'test-draft') return { status: 200, data: { test: test(await provider.testProxyDraft(proxyInput.parse(await body()), id)) } };
      if (!action) {
        if (method === 'GET' && !id) return { status: 200, data: { proxies: entries(await provider.listProxies({ page, pageSize }), 'proxies').map(proxy) } };
        if (method === 'POST' && !id) return { status: 201, data: { proxy: proxy(await provider.createProxy(proxyInput.parse(await body()))) } };
        if (method === 'GET' && id) return { status: 200, data: { proxy: proxy(await provider.getProxy(id)) } };
        if (method === 'PATCH' && id) return { status: 200, data: { proxy: proxy(await provider.updateProxy(id, proxyInput.parse(await body()))) } };
        if (method === 'DELETE' && id) { await provider.deleteProxy(id); return { status: 204 }; }
      }
    }
    return null;
  } catch (error) { return providerFailure(error); }
}
