import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { ClaimedJob, MemoryTidyChange, MemoryTidyPlan, Principal, TaskStatus } from '../../contracts/index.ts';
import { MAX_GROUP_BYTES, MAX_ITEMS } from './index.ts';
import { memoryTidyChanges } from './memory-tidy-plan.ts';
import type { MemoryTidySource } from './memory-tidy-plan.ts';

type Input = { requestId: string; itemIds?: string[]; modelId?: string; modelRevision?: number };
type Memory = MemoryTidySource & { createdAt: string };
type Receipt = {
  changes: MemoryTidyChange[];
  before: Record<string, Memory | null>;
  applied?: Record<string, number | null>;
};
type PlanRow = {
  task_id: string; group_id: string; request_hash: string; item_ids: string[] | null; scope_size: number; change_count: number;
  status: TaskStatus; error_code: string | null; receipt?: Receipt | null; expired: boolean;
  created_at: Date; expires_at: Date; prepared_at: Date | null; applied_at: Date | null; undone_at: Date | null;
};
type WorkerRow = {
  plan_id: string | null; started: boolean; prepared: boolean; expired: boolean;
  model_id: string | null; model_revision: number | null; source?: Memory[] | null;
};

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const safeCode = /^[a-z][a-z0-9_]{1,75}$/;
const historyLimit = 200;
const missing = () => new AppError('memory_tidy_not_found', '未找到记忆整理记录。', 404);
const expired = () => new AppError('memory_tidy_expired', '记忆整理预览已过期，请重新整理。', 409);
const leaseLost = () => new AppError('lease_lost', '原记忆整理任务的执行租约已变化。', 409);
const unconfirmed = () => new AppError('memory_tidy_unconfirmed', '原模型请求已登记，整理结果待核对。', 409);
const stale = () => new AppError('memory_tidy_stale', '整理涉及的记忆已有修改，请查看最新版本。', 409);
const tooLarge = () => new AppError('memory_tidy_input_too_large', '选中的记忆总量过大，请缩小整理范围。', 409);
const dependencies = (change: MemoryTidyChange) => [change.mergeInto, ...(change.derivedFrom ?? [])].filter(id => id !== undefined);

const planColumns = `p.task_id,p.group_id,p.request_hash,p.item_ids,p.scope_size,p.change_count,p.created_at,p.expires_at,
  p.prepared_at,p.applied_at,p.undone_at,p.expires_at<=clock_timestamp() AS expired,t.status,j.result->>'code' AS error_code`;
const planTables = `FROM cloud_memory_tidy_plans p JOIN cloud_tasks t ON t.id=p.task_id AND t.org_id=p.org_id
  JOIN cloud_jobs j ON j.task_id=t.id AND j.request_id='internal:memory-tidy'`;

function assertAdmin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '记忆整理限工作区管理员使用。', 403);
}

function view(plan: PlanRow): MemoryTidyPlan {
  let status: MemoryTidyPlan['status'];
  if (plan.undone_at) status = 'undone';
  else if (plan.applied_at) status = 'applied';
  else if (plan.expired && (plan.prepared_at || plan.status === 'queued' || plan.status === 'running')) status = 'expired';
  else if (plan.prepared_at) status = 'preview';
  else status = plan.status === 'done' ? 'unknown' : plan.status;
  const receipt = status !== 'expired' ? plan.receipt : null;
  const references = receipt ? [...new Set(receipt.changes.flatMap(dependencies))].flatMap(id => {
    const previous = receipt.before[id];
    return previous ? [{ id, title: previous.title, content: previous.content }] : [];
  }) : [];
  return {
    id: plan.task_id, status, createdAt: plan.created_at.toISOString(), expiresAt: plan.expires_at.toISOString(),
    scopeSize: plan.scope_size, changeCount: plan.change_count,
    ...(plan.item_ids ? { itemIds: plan.item_ids } : {}),
    ...(plan.applied_at ? { appliedAt: plan.applied_at.toISOString() } : {}),
    ...(plan.undone_at ? { undoneAt: plan.undone_at.toISOString() } : {}),
    ...(receipt ? { changes: receipt.changes } : {}),
    ...(references.length ? { references } : {}),
    ...(plan.error_code && safeCode.test(plan.error_code) ? { errorCode: plan.error_code } : {}),
  };
}

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function getGroup(db: PoolClient, principal: Principal, groupId: string, lock: 'SHARE' | 'UPDATE') {
  if (!UUID.test(groupId)) throw missing();
  const group = await db.query(`SELECT 1 FROM cloud_knowledge_groups WHERE org_id=$1 AND id=$2 AND kind='memory' FOR ${lock}`,
    [principal.orgId, groupId]);
  if (!group.rowCount) throw new AppError('knowledge_not_found', '未找到长期记忆分组。', 404);
}

async function groupItems(db: PoolClient, orgId: string, groupId: string, ids: string[] | null = null) {
  const { rows } = await db.query<Memory>(`SELECT id,title,content,revision,
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt" FROM cloud_knowledge_items
    WHERE org_id=$1 AND group_id=$2 AND kind='memory' AND ($3::uuid[] IS NULL OR id=ANY($3::uuid[])) ORDER BY id`,
  [orgId, groupId, ids]);
  return rows;
}

async function planById(db: Pool | PoolClient, orgId: string, groupId: string, id: string, lock = false) {
  const { rows: [row] } = await db.query<PlanRow>(`SELECT ${planColumns},p.receipt ${planTables}
    WHERE p.org_id=$1 AND p.group_id=$2 AND p.task_id=$3${lock ? ' FOR UPDATE OF p' : ''}`, [orgId, groupId, id]);
  if (!row) throw missing();
  return row;
}

async function workerRow(db: Pool | PoolClient, job: ClaimedJob, lock = false) {
  if (job.kind !== 'memory_tidy' || job.task.purpose !== 'memory_tidy') throw leaseLost();
  const { rows: [row] } = await db.query<WorkerRow>(`
    SELECT p.task_id AS plan_id,p.started_at IS NOT NULL AS started,p.prepared_at IS NOT NULL AS prepared,
      p.expires_at<=clock_timestamp() AS expired,p.model_id,p.model_revision${lock ? ',p.source' : ''}
    FROM cloud_tasks t LEFT JOIN cloud_memory_tidy_plans p ON p.task_id=t.id AND p.org_id=t.org_id
    JOIN cloud_jobs j ON j.id=$6 AND j.task_id=t.id AND j.kind='memory_tidy'
    WHERE t.id=$1 AND t.org_id=$2 AND t.actor_id=$3 AND t.worker_id=$4 AND t.fence=$5
      AND t.lease_until>clock_timestamp() AND t.status='running' AND j.status='running' AND t.purpose='memory_tidy'
    ${lock ? 'FOR UPDATE OF t' : ''}`, [job.taskId, job.orgId, job.actorId, job.workerId, job.fence, job.id]);
  if (!row) throw leaseLost();
  if (!row.plan_id) throw missing();
  return row;
}

async function assertNotStopping(db: PoolClient, job: ClaimedJob) {
  const stopping = await db.query(`SELECT 1 FROM cloud_jobs WHERE task_id=$1 AND kind='close' AND status IN ('queued','running')`, [job.taskId]);
  if (stopping.rowCount) throw new AppError('task_cancelled', '记忆整理已请求停止。', 409);
}

function decisionState(receipt: Receipt, items: Memory[], action: 'apply' | 'undo') {
  const current = new Map(items.map(item => [item.id, item]));
  const changes = new Map(receipt.changes.map(change => [change.id, change]));
  const undoing = action === 'undo';
  for (const [id, previous] of Object.entries(receipt.before)) {
    const present = current.get(id);
    const change = changes.get(id);
    if (undoing && !change) continue;
    const expected = undoing && change ? change.after : previous;
    const revision = undoing ? receipt.applied?.[id] : previous?.revision ?? null;
    if (!expected) {
      if (present || revision !== null) throw stale();
    } else if (!present || revision !== present.revision || expected.title !== present.title || expected.content !== present.content ||
      (previous && present.createdAt !== previous.createdAt)) {
      throw stale();
    }
  }
  const contents = new Map(items.map(item => [item.id, item.content]));
  for (const change of receipt.changes) {
    const desired = undoing ? receipt.before[change.id] : change.after;
    if (desired) contents.set(change.id, desired.content);
    else contents.delete(change.id);
  }
  if (contents.size > MAX_ITEMS || [...contents.values()].reduce((total, text) => total + Buffer.byteLength(text), 0) > MAX_GROUP_BYTES) {
    throw new AppError('memory_tidy_limit', '应用此整理会超过记忆分组的条目或容量上限。', 409);
  }
  return current;
}

export class MemoryTidyStore {
  private readonly pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  async create(principal: Principal, groupId: string, input: Input, resolveModel: (db: PoolClient) => Promise<void>) {
    assertAdmin(principal);
    const itemIds = input.itemIds?.map(id => id.toLowerCase()).sort() ?? null;
    const modelId = input.modelId?.toLowerCase();
    const revision = input.modelRevision;
    if (!UUID.test(input.requestId) || itemIds && (itemIds.length < 1 || itemIds.length > MAX_ITEMS ||
      new Set(itemIds).size !== itemIds.length || itemIds.some(id => !UUID.test(id))) ||
      (modelId !== undefined) !== (revision !== undefined) || (modelId !== undefined && !UUID.test(modelId)) ||
      (revision !== undefined && (!Number.isInteger(revision) || revision < 1 || revision > 2_147_483_647))) {
      throw new AppError('invalid_args', '整理范围、请求编号或模型版本无效。');
    }
    const requestHash = createHash('sha256').update(JSON.stringify([itemIds, modelId ?? null, revision ?? null])).digest('hex');
    const key = 'internal:memory-tidy:' + input.requestId.toLowerCase();
    return transaction(this.pool, async db => {
      await getGroup(db, principal, groupId, 'SHARE');
      const id = randomUUID();
      const inserted = await db.query(`INSERT INTO cloud_tasks(id,org_id,actor_id,idempotency_key,title,goal,mode,purpose,status)
        VALUES($1,$2,$3,$4,'长期记忆整理','为选定记忆生成待确认的整理计划。','external','memory_tidy','queued')
        ON CONFLICT(org_id,actor_id,idempotency_key) DO NOTHING`, [id, principal.orgId, principal.actorId, key]);
      if (!inserted.rowCount) {
        const { rows: [prior] } = await db.query<PlanRow>(`SELECT ${planColumns},p.receipt ${planTables}
          WHERE t.org_id=$1 AND t.actor_id=$2 AND t.idempotency_key=$3`, [principal.orgId, principal.actorId, key]);
        if (!prior) throw expired();
        if (prior.group_id !== groupId.toLowerCase() || prior.request_hash !== requestHash) {
          throw new AppError('idempotency_conflict', '原请求编号已关联其他分组、范围或模型。', 409);
        }
        return view(prior);
      }
      const source = await groupItems(db, principal.orgId, groupId, itemIds);
      if (itemIds && source.length !== itemIds.length) throw new AppError('memory_tidy_source_invalid', '所选记忆已删除或不属于此分组。', 409);
      if (!source.length) throw new AppError('memory_tidy_empty', '此分组暂无可整理的记忆。', 409);
      const snapshot = JSON.stringify(source);
      if (source.length > MAX_ITEMS || Buffer.byteLength(snapshot) > MAX_GROUP_BYTES) throw tooLarge();
      await resolveModel(db);
      await db.query(`INSERT INTO cloud_memory_tidy_plans(task_id,org_id,group_id,request_hash,item_ids,scope_size,model_id,model_revision,source)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`, [id, principal.orgId, groupId, requestHash, itemIds, source.length, modelId ?? null, revision ?? null, snapshot]);
      const jobId = randomUUID();
      await db.query(`INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload) VALUES($1,$2,'memory_tidy','internal:memory-tidy','{}'::jsonb)`, [jobId, id]);
      await db.query(`INSERT INTO cloud_task_events(task_id,type,data) VALUES
        ($1,'task.created','{"status":"queued","mode":"external","purpose":"memory_tidy"}'::jsonb),
        ($1,'job.queued',jsonb_build_object('jobId',$2::uuid,'kind','memory_tidy'))`, [id, jobId]);
      return view(await planById(db, principal.orgId, groupId, id));
    });
  }

  async list(principal: Principal, groupId: string) {
    assertAdmin(principal);
    return transaction(this.pool, async db => {
      await getGroup(db, principal, groupId, 'SHARE');
      const { rows } = await db.query<PlanRow>(`SELECT ${planColumns} ${planTables}
        WHERE p.org_id=$1 AND p.group_id=$2 ORDER BY p.created_at DESC,p.task_id DESC LIMIT $3`, [principal.orgId, groupId, historyLimit]);
      return rows.map(view);
    });
  }

  async get(principal: Principal, groupId: string, id: string) {
    assertAdmin(principal);
    if (!UUID.test(groupId) || !UUID.test(id)) throw missing();
    return view(await planById(this.pool, principal.orgId, groupId, id));
  }

  async readForWorker(job: ClaimedJob) {
    const row = await workerRow(this.pool, job);
    if (row.expired && !row.started) throw expired();
    return { started: row.started, prepared: row.prepared, modelId: row.model_id, modelRevision: row.model_revision };
  }

  async begin(job: ClaimedJob): Promise<MemoryTidySource[]> {
    return transaction(this.pool, async db => {
      const row = await workerRow(db, job, true);
      if (row.expired) throw expired();
      if (row.started) throw unconfirmed();
      if (!row.source) throw missing();
      await assertNotStopping(db, job);
      const changed = await db.query(`UPDATE cloud_memory_tidy_plans SET started_at=clock_timestamp() WHERE task_id=$1`, [job.taskId]);
      if (!changed.rowCount) throw missing();
      return row.source.map(({ id, title, content, revision }) => ({ id, title, content, revision }));
    });
  }

  async record(job: ClaimedJob, proposal: unknown) {
    await transaction(this.pool, async db => {
      const row = await workerRow(db, job, true);
      if (row.expired) throw expired();
      if (!row.started || row.prepared) throw leaseLost();
      if (!row.source) throw missing();
      await assertNotStopping(db, job);
      const changes = memoryTidyChanges(row.source, proposal);
      const source = new Map(row.source.map(item => [item.id, item]));
      const involved = new Set(changes.flatMap(change => [change.id, ...dependencies(change)]));
      const before = Object.fromEntries([...involved].map(id => [id, source.get(id) ?? null]));
      const receipt: Receipt = { changes, before };
      const content = JSON.stringify(receipt);
      if (changes.length > 200 || Buffer.byteLength(content) > MAX_GROUP_BYTES) throw tooLarge();
      const changed = await db.query(`UPDATE cloud_memory_tidy_plans SET source=NULL,receipt=$2::jsonb,change_count=$3,
        prepared_at=clock_timestamp(),expires_at=clock_timestamp()+interval '24 hours' WHERE task_id=$1`, [job.taskId, content, changes.length]);
      if (!changed.rowCount) throw missing();
      await db.query(`INSERT INTO cloud_task_events(task_id,type,data) VALUES($1,'task.memory_tidy.preview',jsonb_build_object('changeCount',$2::int))`,
        [job.taskId, changes.length]);
    });
  }

  async decide(principal: Principal, groupId: string, id: string, action: 'apply' | 'undo') {
    assertAdmin(principal);
    if (!UUID.test(id)) throw missing();
    if (action !== 'apply' && action !== 'undo') throw new AppError('invalid_args', '记忆整理确认动作无效。');
    return transaction(this.pool, async db => {
      await getGroup(db, principal, groupId, 'UPDATE');
      const row = await planById(db, principal.orgId, groupId, id, true);
      const status = view(row).status;
      const undoing = action === 'undo';
      if (status === (undoing ? 'undone' : 'applied')) return view(row);
      if (!undoing && status === 'expired') throw expired();
      const receipt = row.receipt;
      if (status !== (undoing ? 'applied' : 'preview') || !receipt) {
        throw new AppError('memory_tidy_state_changed', '整理状态已变化，当前无法执行此确认。', 409);
      }
      const current = decisionState(receipt, await groupItems(db, principal.orgId, groupId), action);
      if (!undoing) receipt.applied = Object.fromEntries(Object.entries(receipt.before).map(([id, before]) => [id, before?.revision ?? null]));
      for (const change of receipt.changes) {
        const previous = receipt.before[change.id];
        const desired = undoing ? previous : change.after;
        const present = current.get(change.id);
        let newRevision: number | null = null;
        if (!desired) {
          if (present) await db.query('DELETE FROM cloud_knowledge_items WHERE id=$1 AND group_id=$2', [change.id, groupId]);
        } else if (present) {
          newRevision = present.revision + 1;
          await db.query(`UPDATE cloud_knowledge_items SET title=$2,content=$3,revision=$4,updated_at=greatest(updated_at,clock_timestamp())
            WHERE id=$1 AND group_id=$5`, [change.id, desired.title, desired.content, newRevision, groupId]);
        } else {
          newRevision = undoing && previous ? previous.revision + 1 : 1;
          await db.query(`INSERT INTO cloud_knowledge_items(id,group_id,org_id,kind,title,content,revision,created_at,updated_at)
            VALUES($1,$2,$3,'memory',$4,$5,$6,coalesce($7::timestamptz,clock_timestamp()),greatest($7::timestamptz,clock_timestamp()))`,
          [change.id, groupId, principal.orgId, desired.title, desired.content, newRevision, undoing ? previous?.createdAt : null]);
        }
        if (receipt.applied && !undoing) receipt.applied[change.id] = newRevision;
      }
      if (receipt.changes.length) await db.query('UPDATE cloud_knowledge_groups SET updated_at=greatest(updated_at,clock_timestamp()) WHERE id=$1', [groupId]);
      if (undoing) {
        await db.query('UPDATE cloud_memory_tidy_plans SET undone_at=clock_timestamp() WHERE task_id=$1', [id]);
      } else {
        await db.query('UPDATE cloud_memory_tidy_plans SET applied_at=clock_timestamp(),receipt=$2::jsonb WHERE task_id=$1', [id, JSON.stringify(receipt)]);
      }
      await db.query(`INSERT INTO cloud_task_events(task_id,type,data) VALUES($1,$2,jsonb_build_object('actorId',$3::text,'changeCount',$4::int))`,
        [id, undoing ? 'task.memory_tidy.undone' : 'task.memory_tidy.applied', principal.actorId, receipt.changes.length]);
      return view(await planById(db, principal.orgId, groupId, id));
    });
  }

  async maintain(limit = 100) {
    await this.pool.query(`WITH due AS (
      SELECT p.task_id FROM cloud_memory_tidy_plans p JOIN cloud_tasks t ON p.task_id=t.id
      WHERE p.applied_at IS NULL AND ((p.source IS NOT NULL AND t.status IN ('done','failed','cancelled','unknown'))
        OR (p.expires_at<=clock_timestamp() AND (p.source IS NOT NULL OR p.receipt IS NOT NULL)))
      ORDER BY p.expires_at,p.task_id LIMIT $1 FOR UPDATE OF p SKIP LOCKED)
      UPDATE cloud_memory_tidy_plans p SET source=NULL,receipt=NULL FROM due WHERE p.task_id=due.task_id`, [limit]);
    await this.pool.query(`WITH ranked AS (
      SELECT p.task_id,row_number() OVER (PARTITION BY p.org_id ORDER BY p.created_at DESC,p.task_id DESC) AS position
      FROM cloud_memory_tidy_plans p JOIN cloud_tasks t ON p.task_id=t.id WHERE t.status IN ('done','failed','cancelled','unknown')
    ), due AS (
      SELECT p.task_id FROM cloud_memory_tidy_plans p JOIN ranked r ON p.task_id=r.task_id
      WHERE r.position>$1 ORDER BY p.created_at,p.task_id LIMIT $2 FOR UPDATE OF p SKIP LOCKED)
      DELETE FROM cloud_memory_tidy_plans p USING due WHERE p.task_id=due.task_id`, [historyLimit, limit]);
  }
}
