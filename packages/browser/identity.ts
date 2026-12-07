import { BROWSER_IDENTITY_PLATFORMS, CSDN_IDENTITY_EXTRACTOR, CSDN_IDENTITY_HOSTS, CSDN_LIST_URL,
  PLATFORM_IDENTITY_EXTRACTOR, TOUTIAO_IDENTITY_EXTRACTOR, X_IDENTITY_EXTRACTOR, X_ACCOUNT_IDENTITY_PLATFORM } from './identity/extractors.ts';
import type { ExtractorPlatform } from './identity/extractors.ts';

export type BrowserIdentity = {
  platformId: string;
  name: string;
  userId: string;
  url: string;
  tabId: number;
  source: 'browser_tool';
  observedAt: number;
} & ({ stable: true; identityGrade: 'stable_id'; handle?: string } | {
  stable: false; identityGrade: 'page_observable'; warningCode: 'identity_id_not_exposed'; handle?: string;
});

type IdentityPage = { url(): string; evaluate(expression: string): Promise<unknown> };
type IdentityResult = { ok: true; identity: BrowserIdentity } | {
  ok: false; code: string; text: string; evidence?: Record<string, unknown>; recovery?: string;
};

const TOUTIAO = { id: 'toutiao', label: '头条号', hosts: ['mp.toutiao.com'], listUrl: 'https://mp.toutiao.com/profile_v4/' };
const CSDN = { id: 'csdn', label: 'CSDN', hosts: CSDN_IDENTITY_HOSTS, listUrl: CSDN_LIST_URL };
const PLATFORMS: readonly ExtractorPlatform[] = [TOUTIAO, CSDN, ...BROWSER_IDENTITY_PLATFORMS, X_ACCOUNT_IDENTITY_PLATFORM];
const requiresStableId = new Set(['csdn', 'weibo', 'cnblogs', 'maimai']);
const ERRORS: Readonly<Record<string, string>> = Object.freeze({
  identity_login_required: '所选浏览器尚未登录该平台，或登录已过期',
  identity_ambiguous: '页面出现多个账号身份，无法确定当前登录账号',
  identity_unreadable: '当前页面没有可读取的登录账号身份',
  identity_name_missing: '已读取账号 ID，但页面没有账号名称',
  identity_id_not_exposed: '页面显示登录账号名称，但未公开所需的稳定账号 ID',
  identity_page_not_loaded: '账号页面尚未加载完成，请等待后重试只读核验',
  identity_probe_failed: '账号身份读取未完成，请核对当前页面',
});

export function listAccountIdentityPlatforms() {
  return PLATFORMS.map(({ id, label, hosts, listUrl }) => ({ id, label, hosts: [...hosts], listUrl }));
}

function fixedExpression(spec: ExtractorPlatform) {
  const extractor = spec.id === 'toutiao' ? TOUTIAO_IDENTITY_EXTRACTOR : spec.id === 'csdn' ? CSDN_IDENTITY_EXTRACTOR
    : spec.id === 'x' ? X_IDENTITY_EXTRACTOR : PLATFORM_IDENTITY_EXTRACTOR;
  return `({url:location.href,identity:(${extractor})(${JSON.stringify(spec)})})`;
}

function httpsPage(value: unknown) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch { return null; }
}

const pageLabel = (url: URL) => `${url.origin}${url.pathname}`.slice(0, 2048);
const normalized = (value: unknown) => typeof value === 'string' ? value.trim() : '';

function wrongSite(spec: ExtractorPlatform, url: URL | null): IdentityResult {
  const actual = url && PLATFORMS.find(item => item.hosts.includes(url.hostname));
  const recovery = actual && actual.id !== spec.id
    ? `如需读取当前 ${actual.label}，请显式传 platformId=${actual.id}。建议账号页 ${actual.listUrl}`
    : `请打开 ${spec.listUrl}，使用 platformId=${spec.id} 重试只读核验。`;
  return { ok: false, code: 'identity_wrong_site', text: `当前页面与所选平台 ${spec.label} 不匹配。${recovery}`, recovery,
    evidence: { requestedPlatformId: spec.id, expectedUrl: spec.listUrl, observedUrl: url ? pageLabel(url) : '',
      ...(actual ? { observedPlatformId: actual.id } : {}) } };
}

function failure(code: string, signedIn = false): IdentityResult {
  const safeCode = Object.hasOwn(ERRORS, code) ? code : 'identity_unreadable';
  return { ok: false, code: safeCode, text: ERRORS[safeCode], ...(signedIn ? { evidence: { signedIn: true } } : {}) };
}

function stableAccountId(platform: string, id: string) {
  if (platform === 'medium') return /^[A-Za-z0-9_.-]{1,100}$/.test(id);
  if (platform === 'csdn') return /^[A-Za-z0-9_-]{1,100}$/.test(id);
  if (platform === 'cnblogs') return /^[A-Za-z][A-Za-z0-9_-]{0,50}$/.test(id);
  if (platform === 'maimai') return /^[A-Za-z0-9_-]{1,100}$/.test(id);
  return /^(?:\d+|token\/[A-Za-z0-9_-]+)$/.test(id);
}

export async function readAccountIdentity(page: IdentityPage, tabId: number, requestedPlatform?: unknown): Promise<IdentityResult> {
  const id = typeof requestedPlatform === 'string' ? requestedPlatform || 'toutiao' : requestedPlatform === undefined ? 'toutiao' : '';
  const spec = PLATFORMS.find(platform => platform.id === id);
  if (!spec) return { ok: false, code: 'adapter_not_implemented', text: '该平台尚未支持直接读取登录身份' };
  const before = httpsPage(page.url());
  if (!before || !spec.hosts.includes(before.hostname)) return wrongSite(spec, before);
  let value: unknown;
  try { value = await page.evaluate(fixedExpression(spec)); } catch { return failure('identity_probe_failed'); }
  const after = httpsPage(page.url());
  if (!after || !spec.hosts.includes(after.hostname)) return wrongSite(spec, after);
  if (!value || typeof value !== 'object') return failure('identity_probe_failed');
  const result = value as { url?: unknown; identity?: { name?: unknown; userId?: unknown; handle?: unknown; code?: unknown; signedIn?: unknown } };
  const observed = httpsPage(result.url);
  if (!observed || observed.origin !== after.origin || observed.pathname !== after.pathname ||
      before.origin !== after.origin || before.pathname !== after.pathname) return failure('identity_probe_failed');
  const name = normalized(result.identity?.name), userId = normalized(result.identity?.userId);
  const handle = id === 'x' ? normalized(result.identity?.handle) : '';
  const sourceCode = normalized(result.identity?.code);
  if (result.identity?.code === 'identity_wrong_site') return wrongSite(spec, after);
  if (id === 'x' && !userId && (!/^@[A-Za-z0-9_]{1,15}$/.test(handle) || sourceCode && sourceCode !== 'identity_id_not_exposed')) {
    return failure('identity_unreadable');
  }
  if (name.length > 200 || userId.length > 1024) return failure('identity_unreadable');
  const record = { platformId: id, name, url: pageLabel(after), tabId, source: 'browser_tool' as const, observedAt: Date.now() };
  if (name && !userId && !requiresStableId.has(id) && (!sourceCode || sourceCode === 'identity_id_not_exposed')) {
    return { ok: true, identity: { ...record, userId: '', ...(id === 'x' ? { handle } : {}),
      stable: false, identityGrade: 'page_observable', warningCode: 'identity_id_not_exposed' } };
  }
  const code = sourceCode || (!name && !userId ? 'identity_unreadable' : !name ? 'identity_name_missing' : !userId ? 'identity_id_not_exposed' : '');
  if (code) return failure(code, code === 'identity_unreadable' && !name && !userId && result.identity?.signedIn === true);
  if (!stableAccountId(id, userId)) return failure('identity_unreadable');
  return { ok: true, identity: { ...record, userId, ...(handle ? { handle } : {}), stable: true, identityGrade: 'stable_id' } };
}
