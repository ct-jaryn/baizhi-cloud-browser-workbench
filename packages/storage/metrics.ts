import type { Pool } from 'pg';
import { BROWSER_DEPLOYMENT_LIMIT } from '../contracts/browser-capacity.ts';
import { WORKER_RUNTIME_FRESH_SECONDS } from '../contracts/worker-runtime.ts';

export type DeploymentMetrics = {
  observedAt: string;
  tasks: { status: string; count: number }[];
  jobs: { kind: string; status: string; count: number }[];
  slots: { used: number; limit: number };
  runs: { status: string; count: number }[];
  releasePending: number;
  createUnconfirmed: number;
  unownedSlots: number;
  unsettledRuns: number;
  waitingForCapacity: number;
  workers: { online: number; accepting: number; configured: number };
};

type Row = {
  observed_at: Date | string;
  task_status: string | null; task_count: number | string | null;
  job_kind: string | null; job_status: string | null; job_count: number | string | null;
  run_status: string | null; run_count: number | string | null;
  slots_used: number | string | null;
  release_pending: number | string | null;
  create_unconfirmed: number | string | null;
  unowned_slots: number | string | null;
  unsettled_runs: number | string | null;
  waiting_capacity: number | string | null;
  workers_online: number | string | null;
  workers_accepting: number | string | null;
  workers_configured: number | string | null;
};

const number = (value: number | string | null) => Number(value ?? 0);

/**
 * One read-only snapshot for deployment monitoring. Every metric is a gauge:
 * counts are intentionally not cached between scrapes so an operator sees the
 * queue, slot and billing state of the same instant.
 */
export async function readDeploymentMetrics(pool: Pool): Promise<DeploymentMetrics> {
  const { rows } = await pool.query<Row>(`WITH observed AS (
      SELECT clock_timestamp() AS observed_at
    ), task_counts AS (
      SELECT status, count(*)::integer AS count FROM cloud_tasks GROUP BY status
    ), job_counts AS (
      SELECT kind, status, count(*)::integer AS count FROM cloud_jobs
      WHERE status IN ('queued','running') GROUP BY kind, status
    ), run_counts AS (
      SELECT status, count(*)::integer AS count FROM cloud_browser_runs GROUP BY status
    ), totals AS (
      SELECT
        (SELECT count(*) FROM cloud_browser_runs WHERE slot IS NOT NULL) AS slots_used,
        (SELECT count(*) FROM cloud_browser_runs WHERE slot IS NOT NULL AND status='release_pending') AS release_pending,
        (SELECT count(*) FROM cloud_browser_runs
          WHERE slot IS NOT NULL AND create_dispatched AND session_id IS NULL) AS create_unconfirmed,
        -- A slot nothing can progress: no worker lease and no queued work.
        (SELECT count(*) FROM cloud_browser_runs b
          WHERE b.slot IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM cloud_tasks t WHERE t.id=b.task_id AND t.lease_until > clock_timestamp()
          ) AND NOT EXISTS (
            SELECT 1 FROM cloud_jobs j WHERE j.task_id=b.task_id AND j.status IN ('queued','running')
          )) AS unowned_slots,
        -- Released or failed without a settled/waived charge is still a bill gap.
        (SELECT count(*) FROM cloud_browser_runs
          WHERE slot IS NULL AND coalesce(billing_status,'') NOT IN ('settled','waived')) AS unsettled_runs,
        -- 与工作台运行状态一致：处于 browser_capacity 等待的作业都计入，
        -- 不区分是否已到下一次重试时间。
        (SELECT count(*) FROM cloud_jobs j
          WHERE j.status='queued' AND j.browser_wait_reason='browser_capacity') AS waiting_capacity,
        (SELECT count(*) FROM cloud_worker_runtime
          WHERE stopped_at IS NULL AND last_heartbeat_at > clock_timestamp() - make_interval(secs => $1::integer)
            AND browser_configured) AS workers_online,
        (SELECT count(*) FROM cloud_worker_runtime w
          WHERE w.stopped_at IS NULL AND w.last_heartbeat_at > clock_timestamp() - make_interval(secs => $1::integer)
            AND w.browser_configured
            AND w.connection_limit > greatest(w.active_jobs, coalesce((
              SELECT count(*) FROM cloud_tasks t WHERE t.worker_id=w.worker_id AND t.lease_until > clock_timestamp()
                AND EXISTS (SELECT 1 FROM cloud_browser_runs b WHERE b.task_id=t.id AND b.slot IS NOT NULL)
            ),0))) AS workers_accepting,
        (SELECT count(*) FROM cloud_worker_runtime WHERE stopped_at IS NULL) AS workers_configured
    )
    SELECT observed.observed_at,
      task_counts.status AS task_status, task_counts.count AS task_count,
      job_counts.kind AS job_kind, job_counts.status AS job_status, job_counts.count AS job_count,
      run_counts.status AS run_status, run_counts.count AS run_count,
      totals.slots_used, totals.release_pending, totals.create_unconfirmed, totals.unowned_slots,
      totals.unsettled_runs, totals.waiting_capacity,
      totals.workers_online, totals.workers_accepting, totals.workers_configured
    FROM observed
    LEFT JOIN task_counts ON true
    LEFT JOIN job_counts ON true
    LEFT JOIN run_counts ON true
    CROSS JOIN totals`, [WORKER_RUNTIME_FRESH_SECONDS]);

  const tasks = new Map<string, number>();
  const jobs = new Map<string, { kind: string; status: string; count: number }>();
  const runs = new Map<string, number>();
  let slotsUsed = 0, releasePending = 0, createUnconfirmed = 0, unownedSlots = 0, unsettledRuns = 0;
  let waitingForCapacity = 0, online = 0, accepting = 0, configured = 0;
  let observedAt = new Date().toISOString();
  for (const row of rows) {
    observedAt = new Date(row.observed_at).toISOString();
    if (row.task_status) tasks.set(row.task_status, number(row.task_count));
    if (row.job_kind && row.job_status) {
      jobs.set(`${row.job_kind}:${row.job_status}`, { kind: row.job_kind, status: row.job_status, count: number(row.job_count) });
    }
    if (row.run_status) runs.set(row.run_status, number(row.run_count));
    slotsUsed = number(row.slots_used);
    releasePending = number(row.release_pending);
    createUnconfirmed = number(row.create_unconfirmed);
    unownedSlots = number(row.unowned_slots);
    unsettledRuns = number(row.unsettled_runs);
    waitingForCapacity = number(row.waiting_capacity);
    online = number(row.workers_online);
    accepting = number(row.workers_accepting);
    configured = number(row.workers_configured);
  }
  return {
    observedAt,
    tasks: [...tasks.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([status, count]) => ({ status, count })),
    jobs: [...jobs.values()].sort((a, b) => (a.kind + a.status).localeCompare(b.kind + b.status)),
    slots: { used: slotsUsed, limit: BROWSER_DEPLOYMENT_LIMIT },
    runs: [...runs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([status, count]) => ({ status, count })),
    releasePending, createUnconfirmed, unownedSlots, unsettledRuns, waitingForCapacity,
    workers: { online, accepting, configured },
  };
}
