import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { BROWSER_DEPLOYMENT_LIMIT, DEFAULT_CAPYBROWSER_PROVIDER_LIMIT } from '../packages/contracts/browser-capacity.ts';
import { DEFAULT_WORKER_CONNECTIONS } from '../packages/contracts/index.ts';
import { API_DB_POOL_SIZE, isCliEntryPoint, workerDatabasePoolSize } from '../packages/contracts/runtime.ts';

const service = z.object({
  scale: z.number().int().nonnegative().optional(),
  deploy: z.object({ replicas: z.number().int().nonnegative().optional() }).optional(),
  environment: z.record(z.string(), z.string().nullable()).default({}),
  command: z.array(z.string()).nullish(),
  ports: z.array(z.object({ published: z.string().optional() })).optional(),
});
const composeSchema = z.object({
  services: z.object({ api: service, worker: service, postgres: service, migrate: service.optional() }),
});
type Service = z.infer<typeof service>;

class CapacityConfigError extends Error {}

function replicas({ scale, deploy }: Service, name: string) {
  if (scale !== undefined && deploy?.replicas !== undefined && scale !== deploy.replicas) {
    throw new CapacityConfigError(`Compose 的 ${name} 副本数配置不一致。`);
  }
  return scale ?? deploy?.replicas ?? 1;
}

function appSetting(name: string, value: string | null | undefined, fallback: number, max: number) {
  const parsed = value == null ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new CapacityConfigError(`${name} 须为 1 到 ${max} 的整数。`);
  }
  return parsed;
}

function postgresConnections(command: string[] | null | undefined) {
  if (command?.[0] !== 'postgres') {
    throw new CapacityConfigError('无法核对 Compose 的 postgres 启动参数。');
  }
  const settings = new Map<string, string>();
  for (let i = 1; i < command.length; i++) {
    const arg = command[i];
    const assignment = arg === '-c' ? command[++i] : arg.startsWith('-c') ? arg.slice(2)
      : arg.startsWith('--') ? arg.slice(2).replaceAll('-', '_') : undefined;
    const separator = assignment?.indexOf('=') ?? -1;
    if (assignment && separator > 0) settings.set(assignment.slice(0, separator), assignment.slice(separator + 1));
  }
  const read = (name: string, minimum: number) => {
    const text = settings.get(name);
    const value = Number(text);
    if (!text || !/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < minimum) {
      throw new CapacityConfigError(`无法读取 postgres 的 ${name}，请在启动参数中明确配置。`);
    }
    return value;
  };
  const maxConnections = read('max_connections', 1);
  const reservedConnections = read('reserved_connections', 0);
  const superuserReservedConnections = read('superuser_reserved_connections', 0);
  if (reservedConnections + superuserReservedConnections >= maxConnections) {
    throw new CapacityConfigError('PostgreSQL 的保留连接总数必须小于 max_connections。');
  }
  return { maxConnections, reservedConnections, superuserReservedConnections };
}

function composeDatabase(environment: Service['environment']) {
  const value = environment.DATABASE_URL;
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const { host, port, options } = Object.fromEntries(url.searchParams);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || (host || url.hostname) !== 'postgres' ||
        (port || url.port || '5432') !== '5432' || url.pathname.length < 2) return undefined;
    return JSON.stringify([decodeURI(url.pathname.slice(1)), options || environment.PGOPTIONS || '']);
  } catch {
    return undefined;
  }
}

export function inspectComposeCapacity(config: unknown, target = BROWSER_DEPLOYMENT_LIMIT) {
  if (!Number.isSafeInteger(target) || target < 1 || target > BROWSER_DEPLOYMENT_LIMIT) {
    throw new CapacityConfigError(`目标并发须为 1 到 ${BROWSER_DEPLOYMENT_LIMIT} 的整数。`);
  }
  const parsed = composeSchema.safeParse(config);
  if (!parsed.success) throw new CapacityConfigError('Compose 配置须包含可读取的 api、worker 和 postgres 服务。');
  const { api, worker, postgres, migrate } = parsed.data.services;
  const apiReplicas = replicas(api, 'api');
  const workerReplicas = replicas(worker, 'worker');
  const apiPoolSize = appSetting('API_DB_POOL_SIZE', api.environment.API_DB_POOL_SIZE,
    API_DB_POOL_SIZE.default, API_DB_POOL_SIZE.max);
  const connectionsPerReplica = appSetting('WORKER_CONNECTIONS', worker.environment.WORKER_CONNECTIONS,
    DEFAULT_WORKER_CONNECTIONS, BROWSER_DEPLOYMENT_LIMIT);
  const workerPoolSize = workerDatabasePoolSize(connectionsPerReplica);
  const providerLimitFor = (item: Service) => appSetting('CAPYBROWSER_PROVIDER_LIMIT',
    item.environment.CAPYBROWSER_PROVIDER_LIMIT, DEFAULT_CAPYBROWSER_PROVIDER_LIMIT, BROWSER_DEPLOYMENT_LIMIT);
  const apiProviderLimit = providerLimitFor(api);
  const workerProviderLimit = providerLimitFor(worker);
  const apiBrowserKey = api.environment.CAPYBROWSER_API_KEY?.trim();
  const workerBrowserKey = worker.environment.CAPYBROWSER_API_KEY?.trim();
  const database = composeDatabase(api.environment);
  const workerSlots = workerReplicas * connectionsPerReplica;
  const workerSlotsAfterOneLost = Math.max(0, workerSlots - connectionsPerReplica);
  const connectionBudget = postgresConnections(postgres.command);
  // Each API and Worker process also holds a dedicated maintenance-lock connection.
  const applicationConnections = apiReplicas * (apiPoolSize + 1) + workerReplicas * (workerPoolSize + 1);
  if (!Number.isSafeInteger(applicationConnections) || !Number.isSafeInteger(workerSlots)) {
    throw new CapacityConfigError('Compose 副本数超出可计算范围。');
  }
  const remainingConnections = connectionBudget.maxConnections - connectionBudget.reservedConnections -
    connectionBudget.superuserReservedConnections - applicationConnections;
  const configuredSessions = apiReplicas && apiBrowserKey && workerBrowserKey
    ? Math.min(workerSlots, BROWSER_DEPLOYMENT_LIMIT, apiProviderLimit, workerProviderLimit) : 0;

  const issues: string[] = [];
  if (apiReplicas < 1) issues.push('api_unavailable');
  if (apiReplicas > 1 && api.ports?.some(port => port.published && /^\d+$/.test(port.published) && port.published !== '0')) {
    issues.push('api_published_port_conflict');
  }
  if (replicas(postgres, 'postgres') !== 1 || !database || database !== composeDatabase(worker.environment) ||
      (migrate && database !== composeDatabase(migrate.environment))) {
    issues.push('database_connections_mismatch');
  }
  if (!apiBrowserKey || !workerBrowserKey) issues.push('provider_key_missing');
  else if (apiBrowserKey !== workerBrowserKey) issues.push('provider_key_mismatch');
  else if (!/^[\x21-\x7e]+$/.test(apiBrowserKey)) issues.push('provider_key_invalid');
  if (apiProviderLimit !== workerProviderLimit) issues.push('provider_limit_mismatch');
  if (configuredSessions < target) issues.push('browser_capacity_below_target');
  if (remainingConnections < 0) issues.push('postgres_connections_insufficient');

  return {
    target, configuredSessions, workerSlots, workerSlotsAfterOneLost,
    api: { replicas: apiReplicas, poolSize: apiPoolSize, providerLimit: apiProviderLimit },
    worker: { replicas: workerReplicas, connectionsPerReplica, poolSize: workerPoolSize, providerLimit: workerProviderLimit },
    postgres: { ...connectionBudget, applicationConnections, remainingConnections },
    providerVerification: 'required' as const, issues,
  };
}

function renderCompose(files: string[], envFile?: string) {
  const args = [
    ...files.flatMap(file => ['--file', file]),
    ...(envFile !== undefined ? ['--env-file', envFile] : []),
    'config', '--format', 'json',
  ];
  const options = { encoding: 'utf8' as const, timeout: 20_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };
  let rendered = spawnSync('docker', ['compose', ...args], options);
  if (rendered.error && (rendered.error as NodeJS.ErrnoException).code === 'ENOENT') {
    rendered = spawnSync('docker-compose', args, options);
  }
  // Resolved Compose output and errors may contain the full environment.
  if (rendered.status !== 0) {
    throw new CapacityConfigError('无法渲染 Compose 配置，请确认已安装 Docker Compose 且配置文件有效。');
  }
  try {
    return JSON.parse(rendered.stdout) as unknown;
  } catch {
    throw new CapacityConfigError('Compose 未返回有效的 JSON 配置。');
  }
}

function main() {
  let args;
  try {
    args = parseArgs({ options: {
      target: { type: 'string', default: String(BROWSER_DEPLOYMENT_LIMIT) },
      file: { type: 'string', short: 'f', multiple: true, default: [] },
      'env-file': { type: 'string' },
    } }).values;
  } catch {
    throw new CapacityConfigError('用法 npm run deployment:capacity -- [--target 并发数] [--env-file 文件] [-f Compose文件]。');
  }
  const report = inspectComposeCapacity(renderCompose(args.file, args['env-file']), Number(args.target));
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (report.issues.length) process.exitCode = 2;
}

if (isCliEntryPoint(import.meta)) {
  try { main(); }
  catch (error) {
    process.stderr.write((error instanceof CapacityConfigError ? error.message : '容量预检未完成。') + '\n');
    process.exitCode = 1;
  }
}
