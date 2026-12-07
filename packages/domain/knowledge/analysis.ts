import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { ClaimedJob, KnowledgeAnalysis, Principal, TaskStatus } from '../../contracts/index.ts';

export const KNOWLEDGE_ANALYSIS_MAX_TEXT = 50_000;

type AnalysisInput = { requestId: string; text: string; modelId?: string; modelRevision?: number };
type AnalysisRow = {
  task_id: string;
  project_id: string;
  input_hash: string;
  status: TaskStatus;
  organized_text: string | null;
  created_at: Date;
  expires_at: Date;
  expired: boolean;
  error_code: string | null;
};
type WorkerRow = {
  analysis_id: string | null;
  started: boolean;
  organized: boolean;
  expired: boolean;
  model_id: string | null;
  model_revision: number | null;
  source_text: string | null;
};

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const errorCode = /^[a-z][a-z0-9_]{1,75}$/;
const missing = () => new AppError('knowledge_analysis_not_found', '未找到 AI 整理记录。', 404);
const expired = () => new AppError('knowledge_analysis_expired', 'AI 整理已过期，请重新提交。', 409);
const leaseLost = () => new AppError('lease_lost', '当前整理任务的执行租约已变化。', 409);
const unconfirmed = () => new AppError('knowledge_analysis_unconfirmed', '原模型请求已发出，整理结果待核对。', 409);
const validText = (text: string) => Boolean(text && text.length <= KNOWLEDGE_ANALYSIS_MAX_TEXT && !text.includes('\0') && text.isWellFormed());

const projection = `SELECT a.task_id,a.project_id,a.input_hash,a.organized_text,a.created_at,a.expires_at,t.status,
  a.expires_at<=clock_timestamp() AS expired,j.result->>'code' AS error_code
  FROM cloud_knowledge_analyses a JOIN cloud_tasks t ON t.id=a.task_id AND t.org_id=a.org_id
  JOIN cloud_jobs j ON j.task_id=t.id AND j.request_id='internal:knowledge-analysis'`;

function assertAdmin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', 'AI 整理限工作区管理员使用。', 403);
}

function view(row: AnalysisRow): KnowledgeAnalysis {
  const text = row.expired ? null : row.organized_text;
  return {
    id: row.task_id,
    status: row.expired ? 'expired' : text ? 'ready' : row.status === 'done' ? 'unknown' : row.status,
    createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(),
    ...(text ? { text } : {}),
    ...(row.error_code && errorCode.test(row.error_code) ? { errorCode: row.error_code } : {}),
  };
}

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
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

async function workerRow(db: Pool | PoolClient, job: ClaimedJob, lock = false) {
  if (job.kind !== 'knowledge_analysis' || job.task.purpose !== 'knowledge_analysis') throw leaseLost();
  const { rows: [row] } = await db.query<WorkerRow>(`
    SELECT a.task_id AS analysis_id,a.started_at IS NOT NULL AS started,a.organized_text IS NOT NULL AS organized,
      a.expires_at<=clock_timestamp() AS expired,a.model_id,a.model_revision${lock ? ',a.source_text' : ''}
    FROM cloud_tasks t LEFT JOIN cloud_knowledge_analyses a ON a.task_id=t.id AND a.org_id=t.org_id
    JOIN cloud_jobs j ON j.id=$6 AND j.task_id=t.id AND j.kind='knowledge_analysis'
    WHERE t.id=$1 AND t.org_id=$2 AND t.actor_id=$3 AND t.worker_id=$4 AND t.fence=$5
      AND t.lease_until>clock_timestamp() AND t.status='running' AND j.status='running' AND t.purpose='knowledge_analysis'
    ${lock ? 'FOR UPDATE OF t' : ''}`, [job.taskId, job.orgId, job.actorId, job.workerId, job.fence, job.id]);
  if (!row) throw leaseLost();
  if (!row.analysis_id) throw missing();
  return row;
}

async function assertNotStopping(client: PoolClient, job: ClaimedJob) {
  const stopping = await client.query(`SELECT 1 FROM cloud_jobs WHERE task_id=$1 AND kind='close' AND status IN ('queued','running')`, [job.taskId]);
  if (stopping.rowCount) throw new AppError('task_cancelled', 'AI 整理已请求停止。', 409);
}

export class KnowledgeAnalysisStore {
  private readonly pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  async create(principal: Principal, projectId: string, input: AnalysisInput, resolveModel: (db: PoolClient) => Promise<void>) {
    assertAdmin(principal);
    if (!UUID.test(projectId)) throw missing();
    const text = input.text.trim();
    const modelId = input.modelId?.toLowerCase();
    const revision = input.modelRevision;
    if (!validText(text) || !UUID.test(input.requestId) || (modelId !== undefined) !== (revision !== undefined) ||
      (modelId !== undefined && !UUID.test(modelId)) || (revision !== undefined && (!Number.isInteger(revision) || revision <= 0 || revision > 2_147_483_647))) {
      throw new AppError('invalid_args', '正文、请求编号或模型版本无效。');
    }
    const hash = createHash('sha256').update(JSON.stringify([text, modelId ?? null, revision ?? null])).digest('hex');
    const key = 'internal:knowledge-analysis:' + input.requestId.toLowerCase();
    return transaction(this.pool, async client => {
      const project = await client.query(`SELECT 1 FROM cloud_knowledge_groups WHERE id=$1 AND org_id=$2 AND kind='project' FOR SHARE`,
        [projectId, principal.orgId]);
      if (!project.rowCount) throw new AppError('knowledge_not_found', '未找到知识项目。', 404);
      const id = randomUUID();
      const task = await client.query(`INSERT INTO cloud_tasks(id,org_id,actor_id,idempotency_key,title,goal,mode,purpose,status)
        VALUES($1,$2,$3,$4,'知识文档 AI 整理','生成待确认的知识文档整理预览。','external','knowledge_analysis','queued')
        ON CONFLICT(org_id,actor_id,idempotency_key) DO NOTHING`, [id, principal.orgId, principal.actorId, key]);
      if (!task.rowCount) {
        const { rows: [prior] } = await client.query<AnalysisRow>(`${projection} WHERE t.org_id=$1 AND t.actor_id=$2 AND t.idempotency_key=$3`,
          [principal.orgId, principal.actorId, key]);
        if (!prior) throw expired();
        if (prior.project_id !== projectId.toLowerCase() || prior.input_hash !== hash) {
          throw new AppError('idempotency_conflict', '原请求编号已关联其他正文、模型或项目。', 409);
        }
        return view(prior);
      }
      await resolveModel(client);
      await client.query(`INSERT INTO cloud_knowledge_analyses(task_id,project_id,org_id,input_hash,source_text,model_id,model_revision)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [id, projectId, principal.orgId, hash, text, modelId ?? null, revision ?? null]);
      const jobId = randomUUID();
      await client.query(`INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload)
        VALUES($1,$2,'knowledge_analysis','internal:knowledge-analysis','{}'::jsonb)`, [jobId, id]);
      await client.query(`INSERT INTO cloud_task_events(task_id,type,data) VALUES
        ($1,'task.created','{"status":"queued","mode":"external","purpose":"knowledge_analysis"}'::jsonb),
        ($1,'job.queued',jsonb_build_object('jobId',$2::uuid,'kind','knowledge_analysis'))`, [id, jobId]);
      const { rows: [analysis] } = await client.query<AnalysisRow>(`${projection} WHERE a.task_id=$1`, [id]);
      return view(analysis);
    });
  }

  async get(principal: Principal, projectId: string, analysisId: string) {
    assertAdmin(principal);
    if (!UUID.test(projectId) || !UUID.test(analysisId)) throw missing();
    const { rows: [row] } = await this.pool.query<AnalysisRow>(`${projection}
      WHERE a.org_id=$1 AND t.actor_id=$2 AND a.project_id=$3 AND a.task_id=$4`, [principal.orgId, principal.actorId, projectId, analysisId]);
    if (!row) throw missing();
    return view(row);
  }

  async readForWorker(job: ClaimedJob) {
    const row = await workerRow(this.pool, job);
    if (row.expired && !row.started) throw expired();
    return { started: row.started, organized: row.organized, modelId: row.model_id, modelRevision: row.model_revision };
  }

  async beginAnalysis(job: ClaimedJob): Promise<string> {
    return transaction(this.pool, async client => {
      const row = await workerRow(client, job, true);
      if (row.started || row.source_text === null) throw unconfirmed();
      if (row.expired) throw expired();
      await assertNotStopping(client, job);
      const changed = await client.query(`UPDATE cloud_knowledge_analyses SET started_at=clock_timestamp(),source_text=NULL WHERE task_id=$1`, [job.taskId]);
      if (!changed.rowCount) throw missing();
      return row.source_text;
    });
  }

  async recordAnalysis(job: ClaimedJob, content: string) {
    const text = content.trim();
    if (!validText(text)) throw new AppError('knowledge_analysis_output_invalid', '模型返回的正文无效。', 409);
    await transaction(this.pool, async client => {
      const row = await workerRow(client, job, true);
      if (row.expired) throw expired();
      if (!row.started || row.organized) throw leaseLost();
      await assertNotStopping(client, job);
      const changed = await client.query(`UPDATE cloud_knowledge_analyses SET organized_text=$2,
        expires_at=clock_timestamp()+interval '1 hour' WHERE task_id=$1`, [job.taskId, text]);
      if (!changed.rowCount) throw missing();
      await client.query(`INSERT INTO cloud_task_events(task_id,type,data) VALUES($1,'task.knowledge_analysis.ready','{}'::jsonb)`, [job.taskId]);
    });
  }

  async pruneExpired(limit = 100) {
    await this.pool.query(`WITH expired AS (SELECT a.task_id FROM cloud_knowledge_analyses a
      WHERE a.expires_at<=clock_timestamp()
      ORDER BY a.expires_at,a.task_id LIMIT $1 FOR UPDATE OF a SKIP LOCKED)
      DELETE FROM cloud_knowledge_analyses a USING expired WHERE a.task_id=expired.task_id`, [limit]);
  }
}
