import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';

const COOKIE = 'jaryn_web_session';
const LIFETIME = 8 * 3600;
const DEFAULT_APP_TOKEN_TTL = 8 * 3600;
const digest = (value: string) => createHash('sha256').update(value).digest();
const matches = (left: string, right: string) => timingSafeEqual(digest(left), digest(right));
export const bearerFrom = (req: IncomingMessage) => /^Bearer +([^ ]+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const signature = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest('base64url');

/** 极简 HS256：只用于短寿命的内部令牌，格式与 ops 的交接令牌一致。 */
function issueToken(secret: string, payload: Record<string, unknown>, ttl: number) {
  const now = Math.floor(Date.now() / 1000);
  const head = encode({ alg: 'HS256', typ: 'JWT' });
  const body = encode({ ...payload, iat: now, exp: now + ttl });
  const data = `${head}.${body}`;
  return `${data}.${signature(secret, data)}`;
}

function verifyToken(token: string, secret: string) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [head, body, actual] = parts;
  // 签名覆盖原始 head，仍显式拒绝非 HS256，避免将来换成非对称密钥时
  // 被 "alg: none" 一类的降级令牌绕过。
  try {
    const header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (header.alg !== 'HS256') return null;
  } catch {
    return null;
  }
  const expected = signature(secret, `${head}.${body}`);
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function createAuth({ password, signingKey, externalToken, secure, publicOrigin, opsSecret, opsProduct, opsScope, appTokenTtl = DEFAULT_APP_TOKEN_TTL }: {
  password: string; signingKey: string; externalToken?: string; secure: boolean; publicOrigin?: string;
  /** 与 baizhi-ops BFF 的 SESSION_SECRET 相同；为空则关闭统一工作台登录。 */
  opsSecret?: string;
  /** 交接令牌里必须出现的产品 slug 与 scope。 */
  opsProduct?: string; opsScope?: string;
  appTokenTtl?: number;
}) {
  if (password.length < 12 || signingKey.length < 32 || externalToken && externalToken.length < 24) {
    throw new Error('请配置足够长度的管理员密码、会话签名密钥和外部访问令牌。');
  }
  if (opsSecret && opsSecret.length < 32) throw new Error('OPS_SESSION_SECRET 至少需要 32 字节。');

  const orgId = 'default';
  const admin: Principal = { orgId, actorId: 'admin', role: 'admin' };
  const sign = (payload: string) => signature(signingKey, payload);
  const authCookie = (ticket: string, age: number) => `${COOKIE}=${ticket}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;

  function checkOrigin(req: IncomingMessage) {
    const origin = req.headers.origin;
    if (!origin) return;
    const expected = publicOrigin || `${secure ? 'https' : 'http'}://${req.headers.host ?? ''}`;
    if (origin !== expected) throw new AppError('origin_forbidden', '请求来源与工作台地址不一致。', 403);
  }

  /** 嵌入模式下发给前端的短期 Bearer；API 请求优先用它。 */
  function issueAppToken() {
    return issueToken(signingKey, { sub: 'admin', orgId, actorId: 'admin', role: 'admin', typ: 'app' }, appTokenTtl);
  }

  /**
   * 同站子域（ops.example.com / browser.example.com）下再补一个会话 Cookie：
   * `<img>`、`<a download>` 这类浏览器原生请求带不了 Authorization，只能靠它。
   * API 请求仍优先用 Bearer；Cookie 只是兜底。
   */
  function appCookie() {
    const expires = String(Date.now() + appTokenTtl * 1000);
    return authCookie(`${expires}.${sign(expires)}`, appTokenTtl);
  }

  function principal(req: IncomingMessage): Principal | undefined {
    const bearer = bearerFrom(req);
    if (bearer) {
      if (bearer.startsWith('jaryn_observer_')) return undefined;
      if (externalToken && matches(bearer, externalToken)) {
        return { orgId, actorId: 'external-' + digest(externalToken).toString('hex').slice(0, 24), role: 'external' };
      }
      const payload = verifyToken(bearer, signingKey);
      if (payload?.typ === 'app' && payload.role === 'admin' && payload.sub === 'admin') return admin;
      return undefined;
    }
    const cookie = req.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(COOKIE + '='));
    const ticket = cookie?.slice(COOKIE.length + 1);
    const [body, signature_, extra] = ticket?.split('.') ?? [];
    if (!body || !signature_ || extra || ticket!.length > 512 || !matches(signature_, sign(body))) return undefined;
    const expires = Number(body);
    return Number.isSafeInteger(expires) && expires > Date.now() ? admin : undefined;
  }

  /**
   * 用 ops 下发的 5 分钟交接令牌换本产品的 8 小时 Bearer。
   * 交接令牌只证明“这个人能进云浏览器工作台”，不携带其它产品权限。
   */
  function exchange(candidate: string) {
    if (!opsSecret) throw new AppError('ops_exchange_disabled', '统一工作台登录尚未配置。', 503);
    if (!candidate) throw new AppError('ops_token_required', '缺少统一工作台的交接令牌。', 401);
    const payload = verifyToken(candidate, opsSecret);
    if (!payload || payload.typ !== 'access') throw new AppError('ops_token_invalid', '交接令牌无效或已过期，请从工作台重新进入。', 401);

    const products = Array.isArray(payload.products) ? payload.products : [];
    const scopes = Array.isArray(payload.scopes) ? payload.scopes : [];
    if (opsProduct && !products.includes(opsProduct)) {
      throw new AppError('ops_token_forbidden', '该令牌没有云浏览器工作台的访问权限。', 403);
    }
    if (opsScope && !scopes.includes(opsScope)) {
      throw new AppError('ops_token_forbidden', '该账号缺少 cloud.use 权限。', 403);
    }

    return {
      token: issueAppToken(),
      expiresIn: appTokenTtl,
      cookie: appCookie(),
      user: { id: 'admin', username: 'admin', name: '管理员', title: '平台管理员', scopes, products },
    };
  }

  let failures = 0, retryAt = 0;
  return {
    principal,
    checkOrigin,
    exchange,
    startSession(candidate: string) {
      const now = Date.now();
      if (now >= retryAt) { failures = 0; retryAt = now + 60_000; }
      if (failures >= 20) throw new AppError('login_limited', '登录尝试过多，请稍后再试。', 429);
      if (!matches(candidate, password)) {
        failures++;
        throw new AppError('login_invalid', '密码不正确。', 401);
      }
      failures = 0;
      const expires = String(now + LIFETIME * 1000);
      return authCookie(`${expires}.${sign(expires)}`, LIFETIME);
    },
    endSession: () => authCookie('', 0),
  };
}
