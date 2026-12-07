import { isIPv4 } from 'node:net';

const DEFAULT_TIMEOUT_MS = 75_000;
export class ConfigurationError extends Error {}

function configuredEndpoint(value) {
  const raw = value?.trim() ?? '';
  if (!/^https?:\/\//i.test(raw) || /[\u0000-\u0020\u007f\\?#]/.test(raw) || raw.split('/')[2].includes('@')) {
    throw new ConfigurationError('请设置完整的 JARYN_MCP_URL，地址须省去用户名、密码、查询和锚点。');
  }
  let url;
  try { url = new URL(raw); }
  catch { throw new ConfigurationError('JARYN_MCP_URL 格式无效。'); }
  const host = url.hostname;
  const loopback = host === 'localhost' || host === 'localhost.' || host === '[::1]' || isIPv4(host) && host.startsWith('127.');
  if (url.username || url.password || url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new ConfigurationError('JARYN_MCP_URL 须使用 HTTPS，回环地址可使用 HTTP。');
  }
  return url;
}

export function configuration(env, { allowObserver = false } = {}) {
  const endpoint = configuredEndpoint(env.JARYN_MCP_URL);
  const token = env.JARYN_MCP_ACCESS_TOKEN?.trim() ?? '';
  if (!/^jaryn_agent_[a-f0-9]{64}$/.test(token) && !(allowObserver && /^jaryn_observer_[a-f0-9]{64}$/.test(token))) {
    throw new ConfigurationError('请在 JARYN_MCP_ACCESS_TOKEN 中填写获批的 Baizhi 工作台外部访问令牌。');
  }
  const timeout = Number(env.JARYN_MCP_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeout) || timeout < 1_000 || timeout > 300_000) {
    throw new ConfigurationError('JARYN_MCP_TIMEOUT_MS 须为 1000 至 300000 之间的整数。');
  }
  return { endpoint, token, timeout };
}
