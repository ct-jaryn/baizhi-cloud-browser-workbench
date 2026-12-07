import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import { TASK_LIST_CURSOR_PATTERN, TASK_LIST_DEFAULT_LIMIT, TASK_LIST_MAX_LIMIT, TASK_LIST_MAX_QUERY_LENGTH, TASK_LIST_STATUSES } from '../../packages/contracts/task-list.ts';
import type { Repository } from '../../packages/storage/index.ts';

const fields = new Set(['q', 'status', 'limit', 'before']);
const invalid = () => new AppError('invalid_args', '任务搜索参数有误。', 400);

export function searchTasks(repo: Pick<Repository, 'listTaskPage'>, principal: Principal, url: URL) {
  const params = url.searchParams;
  if ([...params.keys()].some(name => !fields.has(name) || params.getAll(name).length > 1)) throw invalid();

  const rawQuery = params.get('q') ?? '';
  const query = rawQuery.trim();
  const requestedStatus = params.get('status') ?? 'all';
  const status = TASK_LIST_STATUSES.find(value => value === requestedStatus);
  const rawLimit = params.get('limit');
  const limit = rawLimit === null ? TASK_LIST_DEFAULT_LIMIT : Number(rawLimit);
  if (!status || query.length > TASK_LIST_MAX_QUERY_LENGTH || !rawQuery.isWellFormed() || /[\x00-\x1f\x7f]/.test(rawQuery) ||
      rawLimit !== null && (!/^[1-9]\d{0,2}$/.test(rawLimit) || limit > TASK_LIST_MAX_LIMIT)) throw invalid();

  const before = params.get('before');
  if (before !== null && !TASK_LIST_CURSOR_PATTERN.test(before)) throw invalid();
  return repo.listTaskPage(principal, { status, limit, ...(query ? { query } : {}), ...(before ? { before } : {}) });
}
