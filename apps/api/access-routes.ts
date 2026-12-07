import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { accessScopes, CONNECTION_TASK_MAX_LIMIT, CONNECTION_TASK_PAGE_SIZE, CONNECTION_TASK_STATUSES } from '../../packages/contracts/access-history.ts';
import { TASK_LIST_CURSOR_PATTERN } from '../../packages/contracts/task-list.ts';
import type { Repository } from '../../packages/storage/index.ts';
import type { ExternalAccess } from '../../packages/storage/access.ts';

function adminPrincipal(principal: Principal | undefined) {
  if (principal?.role !== 'admin') throw new AppError('permission_denied', '请使用工作台管理员身份管理外部接入。', 403);
  return principal;
}
const label = z.string().trim().min(1).max(120);
const historyFields = new Set(['status', 'limit', 'before']);
const invalidHistory = () => new AppError('invalid_args', '接入任务列表的筛选或游标无效。', 400);

export async function accessRoutes({
  access, repo, url, pathname, method, principal, bearer, body,
}: {
  access: ExternalAccess;
  repo: Pick<Repository, 'listConnectionTasks'>;
  url: URL;
  pathname: string;
  method?: string;
  principal: Principal | undefined;
  bearer: string;
  body(): Promise<unknown>;
}) {
  if (pathname === '/api/agent/connect' && method === 'POST') {
    const { name } = z.object({ name: label }).parse(await body());
    const request = await access.request(bearer, name);
    return { status: 202, data: { ...request, pollUrl: '/api/agent/connect/' + request.requestId } };
  }
  const poll = /^\/api\/agent\/connect\/([\da-f-]+)$/i.exec(pathname);
  if (poll && method === 'GET') {
    const result = await access.poll(bearer, poll[1]);
    if (!result) throw new AppError('access_not_found', '接入申请不存在或凭据已失效。', 404);
    return { status: 200, data: result };
  }
  if (pathname === '/api/mcp/keys') {
    const admin = adminPrincipal(principal);
    if (method === 'GET') return { status: 200, data: { keys: await access.listKeys(admin.orgId) } };
    if (method === 'POST') {
      const { label: keyLabel, scope } = z.object({ label: label.default('外部助手'), scope: z.enum(accessScopes).optional() }).parse(await body());
      return { status: 201, data: await access.createKey(admin.orgId, keyLabel, admin.actorId, scope) };
    }
  }
  const key = /^\/api\/mcp\/keys\/([\da-f-]+)$/i.exec(pathname);
  if (key && method === 'DELETE') {
    const admin = adminPrincipal(principal);
    if (!await access.revokeKey(admin.orgId, key[1], admin.actorId)) throw new AppError('key_not_found', '接入密钥不存在。', 404);
    return { status: 200, data: { ok: true } };
  }
  if ((pathname === '/api/agent/requests' || pathname === '/api/agent/approved') && method === 'GET') {
    const admin = adminPrincipal(principal);
    const requests = await access.listRequests(admin.orgId);
    return pathname.endsWith('/approved')
      ? { status: 200, data: { connections: requests.filter(entry => entry.status === 'approved') } }
      : { status: 200, data: { requests } };
  }
  const history = /^\/api\/agent\/requests\/([\da-f-]+)\/tasks$/i.exec(pathname);
  if (history && method === 'GET') {
    const admin = adminPrincipal(principal);
    const params = url.searchParams;
    if ([...params.keys()].some(name => !historyFields.has(name) || params.getAll(name).length > 1)) throw invalidHistory();
    const rawStatus = params.get('status') ?? 'all';
    const status = CONNECTION_TASK_STATUSES.find(value => value === rawStatus);
    const rawLimit = params.get('limit');
    const limit = rawLimit === null ? CONNECTION_TASK_PAGE_SIZE : Number(rawLimit);
    const before = params.get('before') ?? undefined;
    if (!status || (rawLimit !== null && (!/^[1-9]\d{0,2}$/.test(rawLimit) || limit > CONNECTION_TASK_MAX_LIMIT)) ||
        (before !== undefined && !TASK_LIST_CURSOR_PATTERN.test(before))) throw invalidHistory();
    const found = await access.findTaskConnection(admin.orgId, history[1]);
    if (!found) throw new AppError('access_not_found', '未找到可查看任务记录的接入身份。', 404);
    const page = await repo.listConnectionTasks(admin, found.actorId, { status, limit, before });
    return { status: 200, data: { connection: found.connection, ...page } };
  }
  const decision = /^\/api\/agent\/requests\/([\da-f-]+)$/i.exec(pathname);
  if (decision && method === 'POST') {
    const admin = adminPrincipal(principal);
    const { approve } = z.object({ approve: z.boolean() }).parse(await body());
    const request = await access.decide(admin.orgId, decision[1], approve, admin.actorId);
    if (!request) throw new AppError('access_not_found', '接入申请不存在、已过期或已处理。', 404);
    return { status: 200, data: { ok: true, request } };
  }
  const connection = /^\/api\/agent\/approved\/([\da-f-]+)(?:\/([\da-f-]+))?$/i.exec(pathname);
  if (connection && method === 'DELETE') {
    const admin = adminPrincipal(principal);
    const [, keyOrRequest, requestId] = connection;
    if (!await access.revokeConnection(admin.orgId, requestId ?? keyOrRequest, admin.actorId, requestId ? keyOrRequest : undefined)) {
      throw new AppError('access_not_found', '连接不存在。', 404);
    }
    return { status: 200, data: { ok: true } };
  }
  return null;
}
