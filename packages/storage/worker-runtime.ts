import type { Pool } from 'pg';
import { AppError } from '../contracts/index.ts';
import { WORKER_RUNTIME_FRESH_SECONDS } from '../contracts/worker-runtime.ts';
import type { BrowserWorkerRuntime } from '../contracts/worker-runtime.ts';

export const workerClaimCapacitySql = `(EXISTS (
  SELECT 1 FROM cloud_browser_runs b WHERE b.task_id = t.id AND b.slot IS NOT NULL
) OR EXISTS (
  SELECT 1 FROM cloud_jobs j WHERE j.task_id = t.id AND j.status = 'running'
))`;

export const jobPriority = "CASE WHEN j.status='running' THEN 0 WHEN j.kind='close' THEN 1 ELSE 2 END";
export const browserWaitJoin = `LEFT JOIN LATERAL (
  SELECT j.status,j.browser_wait_reason,j.available_at FROM cloud_jobs j
  WHERE j.task_id=t.id AND j.status IN ('queued','running') AND (t.status IN ('queued','running') OR j.kind='close')
  ORDER BY ${jobPriority},j.seq LIMIT 1
) waiting ON waiting.status='queued'`;

type WorkerReport = {
  connectionLimit: number;
  activeJobs: number;
  browserConfigured: boolean;
};

type RuntimeRow = {
  observed_at: Date | string;
  last_heartbeat_at: Date | string | null;
  online_workers: number | string;
  browser_workers: number | string;
  accepting_browser_workers: number | string;
  browser_connection_limit: number | string;
  available_browser_connections: number | string;
  workspace_waiting_for_capacity: number | string;
  workspace_release_pending: number | string;
};

const iso = (value: Date | string) => new Date(value).toISOString();
const count = (value: number | string) => Number(value);

function validReport(workerId: string, report: WorkerReport): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(workerId) &&
    Number.isSafeInteger(report.connectionLimit) && report.connectionLimit >= 1 && report.connectionLimit <= 100 &&
    Number.isSafeInteger(report.activeJobs) && report.activeJobs >= 0 &&
    typeof report.browserConfigured === 'boolean';
}

export class WorkerRuntimeStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async report(workerId: string, report: WorkerReport): Promise<void> {
    if (!validReport(workerId, report)) throw new AppError('invalid_args', 'Worker 心跳参数无效。', 400);

    await this.pool.query(`DELETE FROM cloud_worker_runtime
      WHERE coalesce(stopped_at,last_heartbeat_at) < clock_timestamp() - interval '24 hours'`);
    await this.pool.query(`INSERT INTO cloud_worker_runtime
      (worker_id,connection_limit,active_jobs,browser_configured)
      VALUES ($1,$2,$3,$4)
      ON CONFLICT (worker_id) DO UPDATE SET
        last_heartbeat_at=clock_timestamp(),
        connection_limit=EXCLUDED.connection_limit,
        active_jobs=EXCLUDED.active_jobs,
        browser_configured=EXCLUDED.browser_configured
      WHERE cloud_worker_runtime.stopped_at IS NULL`,
    [workerId, report.connectionLimit, report.activeJobs, report.browserConfigured]);
  }

  async withdraw(workerId: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(workerId)) throw new AppError('invalid_args', 'Worker 标识无效。', 400);
    await this.pool.query(`UPDATE cloud_worker_runtime SET stopped_at=clock_timestamp()
      WHERE worker_id=$1 AND stopped_at IS NULL`, [workerId]);
  }

  async get(orgId: string): Promise<BrowserWorkerRuntime> {
    const result = await this.pool.query<RuntimeRow>(`WITH observed AS (
        SELECT clock_timestamp() AS observed_at
      ), current_workers AS (
        SELECT w.worker_id,w.last_heartbeat_at,w.connection_limit,w.active_jobs,w.browser_configured,
          greatest(w.active_jobs,coalesce(leases.used,0)) AS used_connections
        FROM cloud_worker_runtime w
        LEFT JOIN LATERAL (
          SELECT count(*)::integer AS used
          FROM cloud_tasks t
          WHERE t.worker_id=w.worker_id AND t.lease_until>clock_timestamp()
            AND ${workerClaimCapacitySql}
        ) leases ON true
        CROSS JOIN observed
        WHERE w.stopped_at IS NULL
          AND w.last_heartbeat_at > observed.observed_at - make_interval(secs => $2::integer)
      ), summary AS (
        SELECT count(*)::integer AS online_workers,
          count(*) FILTER (WHERE browser_configured)::integer AS browser_workers,
          count(*) FILTER (WHERE browser_configured AND greatest(connection_limit-used_connections,0)>0)::integer
            AS accepting_browser_workers,
          coalesce(sum(connection_limit) FILTER (WHERE browser_configured),0)::integer AS browser_connection_limit,
          coalesce(sum(greatest(connection_limit-used_connections,0)) FILTER (WHERE browser_configured),0)::integer
            AS available_browser_connections
        FROM current_workers
      ), last_seen AS (
        SELECT max(last_heartbeat_at) AS last_heartbeat_at FROM cloud_worker_runtime
      ), waiting AS (
        SELECT count(*)::integer AS total
        FROM (
          SELECT DISTINCT t.id
          FROM cloud_jobs candidate
          JOIN cloud_tasks t ON t.id=candidate.task_id
          WHERE t.org_id=$1 AND candidate.status='queued' AND candidate.browser_wait_reason='browser_capacity'
        ) candidate_tasks
        JOIN cloud_tasks t ON t.id=candidate_tasks.id
        ${browserWaitJoin}
        WHERE t.org_id=$1 AND waiting.browser_wait_reason='browser_capacity'
      ), releases AS (
        SELECT count(*)::integer AS total
        FROM cloud_browser_runs b JOIN cloud_tasks t ON t.id=b.task_id
        WHERE t.org_id=$1 AND b.slot IS NOT NULL AND b.status='release_pending'
      )
      SELECT observed.observed_at,last_seen.last_heartbeat_at,summary.online_workers,summary.browser_workers,
        summary.accepting_browser_workers,summary.browser_connection_limit,summary.available_browser_connections,
        waiting.total AS workspace_waiting_for_capacity,releases.total AS workspace_release_pending
      FROM observed CROSS JOIN summary CROSS JOIN last_seen CROSS JOIN waiting CROSS JOIN releases`, [orgId, WORKER_RUNTIME_FRESH_SECONDS]);

    const row = result.rows[0];
    return {
      observedAt: iso(row.observed_at),
      lastHeartbeatAt: row.last_heartbeat_at ? iso(row.last_heartbeat_at) : null,
      onlineWorkers: count(row.online_workers),
      browserWorkers: count(row.browser_workers),
      acceptingBrowserWorkers: count(row.accepting_browser_workers),
      browserConnectionLimit: count(row.browser_connection_limit),
      availableBrowserConnections: count(row.available_browser_connections),
      workspaceWaitingForCapacity: count(row.workspace_waiting_for_capacity),
      workspaceReleasePending: count(row.workspace_release_pending),
    };
  }
}
