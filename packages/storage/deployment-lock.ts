import { Client } from 'pg';
import { AppError } from '../contracts/index.ts';
import { assertRestoredObjectTarget } from './deployment-archive.ts';

const namespace = 47292031;
const probeIntervalMs = 2000;
const probeTimeoutMs = 2500;

const unavailable = () => new AppError('deployment_lock_unavailable', '无法取得部署维护锁，请检查数据库连接和工作区结构。', 503);
const lostLock = () => new AppError('deployment_lock_lost', '部署维护锁连接已失效。', 503);

type DeploymentLockOptions = { exclusive?: boolean; onLost?: () => void; objects?: { directory?: string } };

async function withProbeDeadline<T>(query: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([query, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(unavailable()), probeTimeoutMs).unref();
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function acquireDeploymentLock(connectionString: string, options: DeploymentLockOptions = {}) {
  let client: Client;
  try {
    client = new Client({ connectionString, connectionTimeoutMillis: 5000, keepAlive: true, keepAliveInitialDelayMillis: 2500 });
  } catch {
    throw unavailable();
  }

  let closing: Promise<void> | undefined;
  let pulse: NodeJS.Timeout | undefined;
  let acquired = false, lost = false;
  const close = () => {
    clearTimeout(pulse);
    closing ??= client.end().catch(() => {});
    return closing;
  };
  const onLost = () => {
    if (closing || lost) return;
    lost = true;
    try {
      if (acquired) options.onLost?.();
    } finally {
      void close();
    }
  };
  client.on('error', onLost);
  client.once('end', onLost);

  try {
    await client.connect();
    const lockFunction = options.exclusive ? 'pg_try_advisory_lock' : 'pg_try_advisory_lock_shared';
    // PostgreSQL scopes advisory locks by database. A name-based key also survives schema recreation.
    const result = await withProbeDeadline(client.query<{ pid: number; schema_name: string | null; key: number | null; acquired: boolean | null }>(`
      SELECT pg_catalog.pg_backend_pid() AS pid, schema_name, schema_key AS key,
        pg_catalog.${lockFunction}($1::integer, schema_key) AS acquired
      FROM (SELECT pg_catalog.current_schema()::text AS schema_name,
        pg_catalog.hashtext(pg_catalog.current_schema()::text) AS schema_key) AS target`, [namespace]));
    const initial = result.rows[0];
    if (lost || !initial?.schema_name || initial.key === null) throw unavailable();
    if (!initial.acquired) throw new AppError('deployment_lock_busy', '当前部署正在运行或维护，请确认进程状态后重试。', 409);
    if (!options.exclusive) {
      const registry = await withProbeDeadline(client.query<{ exists: boolean }>(`
        SELECT pg_catalog.to_regclass('jaryn_recovery.restore_state') IS NOT NULL AS exists`));
      if (registry.rows[0]?.exists) {
        const { rows: [restore] } = await withProbeDeadline(client.query<{
          phase: string; archive_id: string; object_directory: string | null; nonce: string | null;
        }>(`SELECT phase,archive_id,receipt->>'objectDirectory' AS object_directory,receipt->>'nonce' AS nonce
          FROM jaryn_recovery.restore_state WHERE schema_name=$1`, [initial.schema_name]));
        if (restore && restore.phase !== 'complete') throw new AppError('deployment_restore_pending', '当前工作区有待完成的部署恢复。', 409);
        if (restore?.object_directory && options.objects) {
          const directory = options.objects.directory;
          try {
            if (!directory || !restore.nonce) throw new Error('restore_placement');
            await assertRestoredObjectTarget(directory, { archiveId: restore.archive_id, nonce: restore.nonce });
          } catch { throw new AppError('deployment_restore_location', '当前对象目录与已恢复的数据库不匹配。', 409); }
        }
      }
    }
    if (lost) throw unavailable();
    acquired = true;

    const assertHeld = async () => {
      if (closing || lost) throw lostLock();
      let held: boolean | undefined;
      try {
        const probe = await withProbeDeadline(client.query<{ held: boolean }>(`
          SELECT pg_catalog.pg_backend_pid() = $1 AND EXISTS (
            SELECT 1 FROM pg_catalog.pg_locks WHERE locktype='advisory' AND pid=$1
              AND classid=$2::integer::oid AND objid=$3::integer::oid AND objsubid=2 AND mode=$4 AND granted
          ) AS held`, [initial.pid, namespace, initial.key, options.exclusive ? 'ExclusiveLock' : 'ShareLock']));
        held = probe.rows[0]?.held;
      } catch (error) {
        // 探测超时或数据库短暂繁忙不代表锁已丢失：下一轮再核对。
        // 只有连接本身报错（'error' 事件已触发 onLost）才认定为丢失。
        if (error instanceof AppError && error.code === 'deployment_lock_unavailable') return;
        onLost();
        throw lostLock();
      }
      if (closing || lost) throw lostLock();
      if (!held) {
        onLost();
        throw lostLock();
      }
    };
    await assertHeld();
    // Runtime clients own this connection. Exclusive callers can check between their own commands.
    if (!options.exclusive) {
      const schedule = () => {
        if (closing || lost) return;
        pulse = setTimeout(() => { void assertHeld().then(schedule, () => {}); }, probeIntervalMs).unref();
      };
      schedule();
    }
    return { client, schemaName: initial.schema_name, close, assertHeld };
  } catch (error) {
    await close();
    throw error instanceof AppError ? error : unavailable();
  }
}
