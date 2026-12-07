import type { DeploymentMetrics } from '../../packages/storage/metrics.ts';

const escapeLabel = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

const header = (name: string, type: 'gauge' | 'counter', help: string) =>
  `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n`;

/** Prometheus text exposition (version 0.0.4) for the deployment snapshot. */
export function renderMetrics(metrics: DeploymentMetrics): string {
  const lines: string[] = [];
  lines.push(header('jaryn_metrics_observed_at_seconds', 'gauge', '采集快照的 Unix 时间（秒）。'));
  lines.push(`jaryn_metrics_observed_at_seconds ${Math.floor(Date.parse(metrics.observedAt) / 1000)}\n`);

  lines.push(header('jaryn_tasks', 'gauge', '按状态统计的任务数。'));
  for (const task of metrics.tasks) lines.push(`jaryn_tasks{status="${escapeLabel(task.status)}"} ${task.count}`);
  lines.push('');

  lines.push(header('jaryn_jobs_pending', 'gauge', '按类型和状态统计的未完成作业数。'));
  for (const job of metrics.jobs) {
    lines.push(`jaryn_jobs_pending{kind="${escapeLabel(job.kind)}",status="${escapeLabel(job.status)}"} ${job.count}`);
  }
  lines.push('');

  lines.push(header('jaryn_browser_slots_used', 'gauge', '当前仍占用的云浏览器名额。'));
  lines.push(`jaryn_browser_slots_used ${metrics.slots.used}\n`);
  lines.push(header('jaryn_browser_slots_limit', 'gauge', '部署允许的最大云浏览器名额。'));
  lines.push(`jaryn_browser_slots_limit ${metrics.slots.limit}\n`);

  lines.push(header('jaryn_browser_runs', 'gauge', '按状态统计的浏览器运行记录数。'));
  for (const run of metrics.runs) lines.push(`jaryn_browser_runs{status="${escapeLabel(run.status)}"} ${run.count}`);
  lines.push('');

  lines.push(header('jaryn_browser_release_pending', 'gauge', '仍在等待供应商确认释放的原会话数。'));
  lines.push(`jaryn_browser_release_pending ${metrics.releasePending}\n`);
  lines.push(header('jaryn_browser_create_unconfirmed', 'gauge', '已派发创建但缺少原会话编号的运行数。'));
  lines.push(`jaryn_browser_create_unconfirmed ${metrics.createUnconfirmed}\n`);
  lines.push(header('jaryn_browser_unowned_slots', 'gauge', '既无 Worker 租约也无排队作业、无法自行推进的名额数。'));
  lines.push(`jaryn_browser_unowned_slots ${metrics.unownedSlots}\n`);
  lines.push(header('jaryn_browser_unsettled_runs', 'gauge', '已结束但缺少扣费或免单回执的运行数。'));
  lines.push(`jaryn_browser_unsettled_runs ${metrics.unsettledRuns}\n`);
  lines.push(header('jaryn_browser_waiting_capacity', 'gauge', '正在等待浏览器名额的作业数。'));
  lines.push(`jaryn_browser_waiting_capacity ${metrics.waitingForCapacity}\n`);

  lines.push(header('jaryn_workers_online', 'gauge', '近期心跳且配置了云浏览器的 Worker 数。'));
  lines.push(`jaryn_workers_online ${metrics.workers.online}\n`);
  lines.push(header('jaryn_workers_accepting', 'gauge', '仍有余量接单的云浏览器 Worker 数。'));
  lines.push(`jaryn_workers_accepting ${metrics.workers.accepting}\n`);
  lines.push(header('jaryn_workers_configured', 'gauge', '未声明停止的全部 Worker 数。'));
  lines.push(`jaryn_workers_configured ${metrics.workers.configured}\n`);
  return lines.join('\n');
}
