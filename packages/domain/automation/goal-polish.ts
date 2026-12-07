import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';

export type GoalPolishInput = { requestId: string; goal: string; modelId?: string; modelRevision?: number };
export type GoalPolishView = {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'unknown';
  suggestion?: string;
  code?: string;
};
export type GoalPolishClaim = {
  id: string; orgId: string; actorId: string; workerId: string; goal: string;
  modelId: string | null; modelRevision: number | null;
};
type ViewRow = { id: string; status: GoalPolishView['status']; suggestion: string | null; code: string | null; expired: boolean };
type ClaimRow = { id: string; org_id: string; actor_id: string; goal: string; model_id: string | null; model_revision: number | null };
type Outcome = { status: 'done'; suggestion: string } | { status: 'failed' | 'unknown'; code: string };

const workspaceQueueLimit = 4;
const fields = 'id,status,suggestion,code,deadline_at <= clock_timestamp() AS expired';
const scope = 'org_id=$1 AND actor_id=$2 AND id=$3';
const missing = () => new AppError('goal_polish_not_found', '润色请求不存在或已过期。', 404);
const claimArgs = (claim: GoalPolishClaim) => [claim.orgId, claim.actorId, claim.id, claim.workerId];
const claimed = scope + " AND worker_id=$4 AND status='running' AND deadline_at > clock_timestamp()";

function requireAdmin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '仅工作区管理员可润色自动化计划。', 403);
}

function view(row: ViewRow): GoalPolishView {
  if (row.expired && row.status === 'queued') return { id: row.id, status: 'failed', code: 'goal_polish_expired' };
  if (row.expired && row.status === 'running') return { id: row.id, status: 'unknown', code: 'goal_polish_unconfirmed' };
  return { id: row.id, status: row.status, ...(row.suggestion === null ? {} : { suggestion: row.suggestion }),
    ...(row.code === null ? {} : { code: row.code }) };
}

export class GoalPolishStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async create(principal: Principal, input: GoalPolishInput, validate: (client: PoolClient) => Promise<void>): Promise<GoalPolishView> {
    requireAdmin(principal);
    const goal = input.goal.trim();
    const modelId = input.modelId?.toLowerCase() ?? null;
    const revision = input.modelRevision ?? null;
    const digest = createHash('sha256').update(JSON.stringify([goal, modelId, revision])).digest('hex');
    const key = [principal.orgId, principal.actorId, input.requestId];
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // One lock covers both replay and the workspace queue admission check.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`cloud_goal_polish:${principal.orgId}`]);
      const { rows: [prior] } = await client.query<ViewRow & { input_digest: string; retained: boolean }>(
        `SELECT ${fields},input_digest,retain_until > clock_timestamp() AS retained
          FROM cloud_automation_goal_polishes WHERE ${scope}`, key);
      let result: ViewRow;
      if (prior) {
        if (!prior.retained) throw missing();
        if (prior.input_digest !== digest) throw new AppError('idempotency_conflict', '该编号已用于另一条润色请求。', 409);
        result = prior;
      } else {
        const { rows: [active] } = await client.query<{ count: number }>(`SELECT count(*)::int AS count
          FROM cloud_automation_goal_polishes WHERE org_id=$1 AND status IN ('queued','running')
            AND deadline_at > clock_timestamp()`, [principal.orgId]);
        if (active.count >= workspaceQueueLimit) throw new AppError('goal_polish_queue_full', '已有多条任务目标等待润色，请稍后再试。', 429);
        await validate(client);
        const { rows } = await client.query<ViewRow>(`INSERT INTO cloud_automation_goal_polishes
          (org_id,actor_id,id,input_digest,goal,model_id,model_revision) VALUES ($1,$2,$3,$4,$5,$6,$7)
          RETURNING ${fields}`, [...key, digest, goal, modelId, revision]);
        result = rows[0];
      }
      await client.query('COMMIT');
      return view(result);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  async get(principal: Principal, id: string): Promise<GoalPolishView> {
    requireAdmin(principal);
    const { rows: [row] } = await this.pool.query<ViewRow>(`SELECT ${fields} FROM cloud_automation_goal_polishes
      WHERE ${scope} AND retain_until > clock_timestamp()`, [principal.orgId, principal.actorId, id]);
    if (!row) throw missing();
    return view(row);
  }

  async claim(workerId: string): Promise<GoalPolishClaim | null> {
    const { rows: [row] } = await this.pool.query<ClaimRow>(`WITH next AS (
      SELECT org_id,actor_id,id FROM cloud_automation_goal_polishes
      WHERE status='queued' AND deadline_at > clock_timestamp()
      ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
    ) UPDATE cloud_automation_goal_polishes p SET status='running', worker_id=$1,
        deadline_at=clock_timestamp() + interval '90 seconds'
      FROM next WHERE (p.org_id,p.actor_id,p.id)=(next.org_id,next.actor_id,next.id)
      RETURNING p.id,p.org_id,p.actor_id,p.goal,p.model_id,p.model_revision`, [workerId]);
    return row ? { id: row.id, orgId: row.org_id, actorId: row.actor_id, goal: row.goal, workerId,
      modelId: row.model_id, modelRevision: row.model_revision } : null;
  }

  async isClaimCurrent(claim: GoalPolishClaim): Promise<boolean> {
    const result = await this.pool.query(`SELECT 1 FROM cloud_automation_goal_polishes WHERE ${claimed}`, claimArgs(claim));
    return Boolean(result.rowCount);
  }

  async complete(claim: GoalPolishClaim, outcome: Outcome): Promise<boolean> {
    const result = await this.pool.query(`UPDATE cloud_automation_goal_polishes
      SET status=$5, suggestion=$6, code=$7, goal=NULL, worker_id=NULL WHERE ${claimed}`,
    [...claimArgs(claim), outcome.status, outcome.status === 'done' ? outcome.suggestion : null,
      outcome.status === 'done' ? null : outcome.code]);
    return result.rowCount === 1;
  }

  async maintain(): Promise<void> {
    await this.pool.query(`UPDATE cloud_automation_goal_polishes
      SET status=CASE WHEN status='queued' THEN 'failed' ELSE 'unknown' END,
          code=CASE WHEN status='queued' THEN 'goal_polish_expired' ELSE 'goal_polish_unconfirmed' END,
          goal=NULL, worker_id=NULL
      WHERE status IN ('queued','running') AND deadline_at <= clock_timestamp()`);
    await this.pool.query('DELETE FROM cloud_automation_goal_polishes WHERE retain_until <= clock_timestamp()');
  }
}
