import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { BrowserStatus, ClaimedJob, KnowledgeWebPreview, Principal, TaskStatus } from '../../contracts/index.ts';
import { knowledgePreviewProxyId, knowledgePreviewUrl, KNOWLEDGE_PREVIEW_MAX_TEXT, KNOWLEDGE_PREVIEW_MAX_TITLE } from './web-preview-policy.ts';

type PreviewRow = {
  task_id: string;
  project_id: string;
  input_url: string;
  started_at: Date | null;
  captured_at: Date | null;
  created_at: Date;
  expires_at: Date;
  expired: boolean;
  status: TaskStatus;
  title: string | null;
  body: string | null;
  source_url: string | null;
  truncated: boolean | null;
  browser_status: BrowserStatus | null;
  error_code: string | null;
};

type Capture = { title: string; text: string; sourceUrl: string; truncated: boolean };
const identifier = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const requestKey = /^[A-Za-z0-9._:-]{8,128}$/;
const taskTitle = '网页导入预览';
const taskGoal = '在独立云浏览器中读取公开网页正文。';
const missing = () => new AppError('knowledge_preview_not_found', '未找到网页预览。', 404);
const expired = () => new AppError('knowledge_preview_expired', '网页预览已过期，请重新读取网页。', 409);
const leaseLost = () => new AppError('lease_lost', '当前预览的执行租约已变化。', 409);
const errorCode = /^[a-z][a-z_0-9]{1,75}$/;

const projection = `SELECT p.*,t.status,b.status AS browser_status,j.result->>'code' AS error_code,
  p.expires_at<=clock_timestamp() AS expired
  FROM cloud_knowledge_web_previews p JOIN cloud_tasks t ON t.id=p.task_id AND t.org_id=p.org_id
  LEFT JOIN cloud_browser_runs b ON b.task_id=t.id
  LEFT JOIN cloud_jobs j ON j.task_id=t.id AND j.request_id='internal:knowledge-preview'`;

function assertAdmin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '网页预览由工作区管理员操作。', 403);
}

function view(row: PreviewRow): KnowledgeWebPreview {
  const capture = !row.expired && row.title !== null && row.body !== null && row.source_url !== null
    ? { title: row.title, text: row.body, sourceUrl: row.source_url, truncated: row.truncated === true } : undefined;
  const status = row.expired ? 'expired' : capture ? 'ready' : row.status === 'done' ? 'unknown' : row.status;
  return {
    id: row.task_id, taskId: row.task_id, status,
    sourceOrigin: new URL(capture?.sourceUrl ?? row.input_url).origin,
    createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(),
    ...(row.browser_status ? { browser: { status: row.browser_status } } : {}),
    ...capture,
    ...(row.error_code && errorCode.test(row.error_code) ? { errorCode: row.error_code } : {}),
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

async function get(pool: Pool | PoolClient, principal: Principal, projectId: string, previewId: string) {
  return (await pool.query<PreviewRow>(`${projection}
    WHERE p.org_id=$1 AND t.actor_id=$2 AND p.project_id=$3 AND p.task_id=$4`,
  [principal.orgId, principal.actorId, projectId, previewId])).rows[0];
}

async function workerPreview(client: Pool | PoolClient, job: ClaimedJob, previewId: string, lock = false) {
  if (job.task.purpose !== 'knowledge_preview' || job.kind !== 'knowledge_preview' || previewId !== job.taskId) throw leaseLost();
  const { rows: [row] } = await client.query<Pick<PreviewRow, 'input_url' | 'started_at' | 'captured_at' | 'expired'> & {
    preview_id: string | null; egress_line_id: string; browser_ready: boolean;
  }>(`
    SELECT p.task_id AS preview_id,p.input_url,p.started_at,p.captured_at,p.expires_at<=clock_timestamp() AS expired,t.egress_line_id,
      coalesce(b.status='ready' AND b.slot IS NOT NULL AND b.session_id IS NOT NULL AND NOT b.stop_requested
        AND b.profile_id IS NULL AND b.egress_line_id=t.egress_line_id AND b.expires_at>clock_timestamp(),false) AS browser_ready
    FROM cloud_tasks t LEFT JOIN cloud_knowledge_web_previews p ON t.id=p.task_id AND t.org_id=p.org_id
    LEFT JOIN cloud_browser_runs b ON b.task_id=t.id
    JOIN cloud_jobs j ON j.id=$6 AND j.task_id=t.id AND j.kind='knowledge_preview'
    WHERE t.id=$1 AND t.org_id=$2 AND t.actor_id=$3 AND t.worker_id=$4 AND t.fence=$5
      AND t.lease_until>clock_timestamp() AND t.status='running' AND j.status='running'
      AND t.purpose='knowledge_preview' AND t.profile_id IS NULL
    ${lock ? 'FOR UPDATE OF t' : ''}`, [previewId, job.orgId, job.actorId, job.workerId, job.fence, job.id]);
  if (!row || !knowledgePreviewProxyId(row.egress_line_id)) throw leaseLost();
  if (!row.preview_id) throw missing();
  return row;
}

async function assertNoClose(client: PoolClient, taskId: string) {
  const pending = await client.query(`SELECT 1 FROM cloud_jobs WHERE task_id=$1 AND kind='close' AND status IN ('queued','running')`, [taskId]);
  if (pending.rowCount) throw new AppError('task_cancelled', '网页预览已请求停止。', 409);
}

export class KnowledgePreviewStore {
  private readonly pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  async create(principal: Principal, projectId: string, input: { url: string; requestId: string }, proxyId?: string | null) {
    assertAdmin(principal);
    if (!identifier.test(projectId)) throw missing();
    if (typeof input.requestId !== 'string' || !requestKey.test(input.requestId)) {
      throw new AppError('invalid_args', '请提供稳定的网页预览请求编号。');
    }
    const url = knowledgePreviewUrl(input.url).href;
    const key = 'internal:knowledge-web-preview:' + input.requestId;
    const egressLine = knowledgePreviewProxyId(proxyId);
    return transaction(this.pool, async client => {
      const project = await client.query(`SELECT 1 FROM cloud_knowledge_groups WHERE id=$1 AND org_id=$2 AND kind='project' FOR SHARE`,
        [projectId, principal.orgId]);
      if (!project.rowCount) throw new AppError('knowledge_not_found', '未找到知识项目。', 404);
      const taskId = randomUUID();
      const inserted = await client.query(`INSERT INTO cloud_tasks(id,org_id,actor_id,idempotency_key,title,goal,mode,purpose,status,egress_line_id)
        VALUES($1,$2,$3,$4,$5,$6,'external','knowledge_preview','queued',$7) ON CONFLICT(org_id,actor_id,idempotency_key) DO NOTHING`,
      [taskId, principal.orgId, principal.actorId, key, taskTitle, taskGoal, egressLine]);
      if (!inserted.rowCount) {
        const { rows: [prior] } = await client.query<PreviewRow>(`${projection}
          WHERE t.org_id=$1 AND t.actor_id=$2 AND t.idempotency_key=$3`, [principal.orgId, principal.actorId, key]);
        if (!prior) throw expired();
        if (prior.project_id !== projectId.toLowerCase() || prior.input_url !== url) {
          throw new AppError('idempotency_conflict', '原请求编号已关联其他网页或项目。', 409);
        }
        return { preview: view(prior), created: false };
      }
      if (!egressLine) {
        throw new AppError('knowledge_web_unavailable', '部署尚未配置网页预览使用的受控百智云 HTTPS 代理。', 503);
      }
      await client.query(`INSERT INTO cloud_knowledge_web_previews(task_id,project_id,org_id,input_url)
        VALUES($1,$2,$3,$4)`, [taskId, projectId, principal.orgId, url]);
      const jobId = randomUUID();
      await client.query(`INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload)
        VALUES($1,$2,'knowledge_preview','internal:knowledge-preview',jsonb_build_object('previewId',$2::uuid))`, [jobId, taskId]);
      await client.query(`INSERT INTO cloud_task_events(task_id,type,data) VALUES
        ($1,'task.created','{"status":"queued","mode":"external","purpose":"knowledge_preview"}'::jsonb),
        ($1,'job.queued',jsonb_build_object('jobId',$2::uuid,'kind','knowledge_preview'))`, [taskId, jobId]);
      const preview = await get(client, principal, projectId, taskId);
      if (!preview) throw missing();
      return { preview: view(preview), created: true };
    });
  }

  async get(principal: Principal, projectId: string, previewId: string) {
    assertAdmin(principal);
    if (!identifier.test(projectId) || !identifier.test(previewId)) throw missing();
    const row = await get(this.pool, principal, projectId, previewId);
    if (!row) throw missing();
    return view(row);
  }

  async readForWorker(job: ClaimedJob, previewId: string) {
    const row = await workerPreview(this.pool, job, previewId);
    if (row.expired && !row.started_at) throw expired();
    return { url: row.input_url, egressLineId: row.egress_line_id, started: Boolean(row.started_at), captured: Boolean(row.captured_at) };
  }

  async beginCapture(job: ClaimedJob, previewId: string) {
    await transaction(this.pool, async client => {
      const preview = await workerPreview(client, job, previewId, true);
      if (preview.expired) throw expired();
      if (!preview.browser_ready) throw new AppError('cloud_browser_not_ready', '原网页预览会话不可用。', 409);
      if (preview.started_at) throw new AppError('knowledge_preview_unconfirmed', '原网页读取已发出，结果待核对。', 409);
      await assertNoClose(client, job.taskId);
      const changed = await client.query('UPDATE cloud_knowledge_web_previews SET started_at=clock_timestamp() WHERE task_id=$1', [previewId]);
      if (!changed.rowCount) throw missing();
    });
  }

  async recordCapture(job: ClaimedJob, previewId: string, capture: Capture) {
    const title = capture.title.trim(), text = capture.text.trim();
    const url = knowledgePreviewUrl(capture.sourceUrl);
    url.search = '';
    url.hash = '';
    if (!title || title.length > KNOWLEDGE_PREVIEW_MAX_TITLE || !text || text.length > KNOWLEDGE_PREVIEW_MAX_TEXT ||
        title.includes('\0') || text.includes('\0') || typeof capture.truncated !== 'boolean') {
      throw new AppError('knowledge_preview_content_unsupported', '抓取结果超出知识预览支持的范围。', 409);
    }
    await transaction(this.pool, async client => {
      const preview = await workerPreview(client, job, previewId, true);
      if (preview.expired) throw expired();
      if (!preview.browser_ready) throw new AppError('cloud_browser_not_ready', '原网页预览会话不可用。', 409);
      if (!preview.started_at || preview.captured_at) throw leaseLost();
      await assertNoClose(client, job.taskId);
      const changed = await client.query(`UPDATE cloud_knowledge_web_previews SET captured_at=clock_timestamp(),
        expires_at=clock_timestamp()+interval '1 hour',title=$2,body=$3,source_url=$4,truncated=$5 WHERE task_id=$1`,
      [previewId, title, text, url.href, capture.truncated]);
      if (!changed.rowCount) throw missing();
      await client.query(`INSERT INTO cloud_task_events(task_id,type,data) VALUES($1,'task.knowledge_preview.ready','{}'::jsonb)`, [previewId]);
    });
  }

  async pruneExpired(limit = 100) {
    await this.pool.query(`WITH expired AS (SELECT p.task_id FROM cloud_knowledge_web_previews p JOIN cloud_tasks t ON t.id=p.task_id
      WHERE p.expires_at<=clock_timestamp() AND t.status IN ('done','failed','unknown','cancelled')
      ORDER BY p.expires_at,p.task_id LIMIT $1 FOR UPDATE OF p SKIP LOCKED)
      DELETE FROM cloud_knowledge_web_previews p USING expired WHERE p.task_id=expired.task_id`, [limit]);
  }
}
