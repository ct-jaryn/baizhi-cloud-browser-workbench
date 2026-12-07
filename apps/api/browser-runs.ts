import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { browserRunStatuses } from '../../packages/contracts/browser-runs.ts';
import { TASK_LIST_MAX_QUERY_LENGTH } from '../../packages/contracts/task-list.ts';
import type { Repository } from '../../packages/storage/index.ts';

const fields = new Set(['scope', 'cursor', 'q', 'status']);
const invalid = () => new AppError('invalid_args', '云浏览器运行列表的范围、筛选或游标无效。', 400);

export function browserRuns(repo: Pick<Repository, 'listBrowserRuns'>, principal: Principal, url: URL) {
  const params = url.searchParams;
  if ([...params.keys()].some(name => !fields.has(name) || params.getAll(name).length > 1)) throw invalid();
  const scope = params.get('scope') ?? 'current';
  const cursor = params.get('cursor') ?? undefined;
  if ((scope !== 'current' && scope !== 'history' && scope !== 'review') ||
      (scope !== 'history' && cursor !== undefined)) throw invalid();

  const rawQuery = params.get('q') ?? '';
  const query = rawQuery.trim();
  const requestedStatus = params.get('status') ?? 'all';
  const status = browserRunStatuses[scope].find(value => value === requestedStatus);
  if (query.length > TASK_LIST_MAX_QUERY_LENGTH || !rawQuery.isWellFormed() || /[\x00-\x1f\x7f]/.test(rawQuery) ||
      (requestedStatus !== 'all' && !status)) throw invalid();
  if (scope === 'review' && principal.role !== 'admin') {
    throw new AppError('permission_denied', '启动回执核对仅向工作区管理员开放。', 403);
  }
  return repo.listBrowserRuns(principal, { scope, cursor, ...(query ? { query } : {}), ...(status ? { status } : {}) });
}
