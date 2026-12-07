import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from 'pg';
import { AppError } from '../packages/contracts/index.ts';
import { acquireDeploymentLock } from '../packages/storage/deployment-lock.ts';
import { assertEmptyDeploymentTarget, inspectDeploymentState, prepareRestoredDeployment } from '../packages/storage/deployment-state.ts';
import type { RestoredDeployment } from '../packages/storage/deployment-state.ts';
import { DeploymentSecretError, verifyDeploymentSecrets } from '../packages/storage/deployment-secrets.ts';
import {
  DeploymentRecoveryError, assertEmptyObjectTarget, assertRestoredInventory, assertRestoredObjectTarget, assertSeparateDirectories, backupObjects,
  deploymentArchiveFormat, deploymentSchemaName, describeDatabaseDump, dumpName, plannedDirectory,
  publishDeploymentManifest, readObjectInventory, restoreObjects, verifyDeploymentArchive,
} from '../packages/storage/deployment-archive.ts';
import type { DeploymentArchive } from '../packages/storage/deployment-archive.ts';
import { archiveToc, clientEnvironment, databaseArgument, importDatabaseDump, pgTool, pgToolMajor } from '../packages/storage/deployment-postgres.ts';

type Lock = Awaited<ReturnType<typeof acquireDeploymentLock>>;
type Verified = Awaited<ReturnType<typeof verifyDeploymentArchive>>;
type RestoreLocation = { nonce: string; objectDirectory: string | null; result?: RestoredDeployment };
type Marker = { archive_id: string; archive_digest: string; phase: 'restoring' | 'loaded' | 'complete'; receipt: RestoreLocation | null };
const usage = `用法
  npm run deployment:backup -- --output <新归档目录>
  npm run deployment:verify -- --archive <归档目录>
  npm run deployment:restore -- --archive <归档目录>
`;
const recoverable = () => new DeploymentRecoveryError('deployment_restore_pending', '目标数据库已有一场尚未完成的恢复，请用原归档续跑。');
const badTarget = () => new DeploymentRecoveryError('deployment_target_not_empty', '目标数据库已经恢复过，请为另一份归档使用新的专用数据库。');
const lockLost = () => new DeploymentRecoveryError('deployment_lock_lost', '部署维护锁已丢失，本次操作已经停止。');

function argumentsFor(argv: string[]) {
  const [action, flag, location] = argv;
  if (action === '--help' || action === '-h' || !action) return;
  if (argv.length !== 3 || !location || !(action === 'backup' && flag === '--output' ||
    (action === 'restore' || action === 'verify') && flag === '--archive')) {
    throw new DeploymentRecoveryError('deployment_invalid_args', usage.trim());
  }
  return { action, location };
}

function report(result: object) {
  console.log(JSON.stringify(result, null, 2));
}

function schemaName(lock: Lock) {
  const schema = lock.schemaName;
  if (!deploymentSchemaName.test(schema) || schema.startsWith('pg_') || ['information_schema','jaryn_recovery'].includes(schema)) {
    throw new DeploymentRecoveryError('deployment_unsupported_schema', '请使用普通独立的工作台数据库结构。');
  }
  return schema;
}

async function serverMajor(client: Client) {
  const { rows: [row] } = await client.query<{ major: number }>("SELECT current_setting('server_version_num')::int/10000 AS major");
  return row.major;
}

async function readMarker(client: Client, schema: string) {
  const { rows: [registry] } = await client.query<{ exists: boolean }>("SELECT to_regclass('jaryn_recovery.restore_state') IS NOT NULL AS exists");
  if (!registry.exists) return undefined;
  const { rows: [row] } = await client.query<Marker>(`SELECT archive_id,archive_digest,phase,receipt
    FROM jaryn_recovery.restore_state WHERE schema_name=$1`, [schema]);
  return row;
}

async function tx<T>(client: Client, work: () => Promise<T>, options = '') {
  await client.query('BEGIN' + options);
  try {
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

async function createMarker(client: Client, schema: string, archive: Verified, location: RestoreLocation) {
  await tx(client, async () => {
    await assertEmptyDeploymentTarget(client);
    await client.query('CREATE SCHEMA IF NOT EXISTS jaryn_recovery');
    await client.query(`CREATE TABLE IF NOT EXISTS jaryn_recovery.restore_state (
      schema_name text PRIMARY KEY,
      archive_id uuid NOT NULL,
      archive_digest text NOT NULL CHECK (archive_digest ~ '^[a-f0-9]{64}$'),
      phase text NOT NULL CHECK (phase IN ('restoring','loaded','complete')),
      receipt jsonb,
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    await client.query(`INSERT INTO jaryn_recovery.restore_state(schema_name,archive_id,archive_digest,phase,receipt)
      VALUES($1,$2,$3,'restoring',$4::jsonb)`, [schema, archive.manifest.id, archive.archiveDigest, JSON.stringify(location)]);
  });
}

async function whileLocked<T>(lock: Lock, control: AbortController, work: () => Promise<T>) {
  await lock.assertHeld();
  let pending = Promise.resolve();
  const timer = setInterval(() => {
    pending = pending.then(async () => {
      if (control.signal.aborted) return;
      await lock.assertHeld().catch(() => control.abort(lockLost()));
    });
  }, 2000).unref();
  try {
    const result = await work();
    control.signal.throwIfAborted();
    return result;
  } finally {
    clearInterval(timer);
    await pending;
  }
}

function sameMajor(server: number, client: number, archived = server) {
  if (server !== client || server !== archived) {
    throw new DeploymentRecoveryError('deployment_postgres_version', '数据库服务、归档与 PostgreSQL 客户端须使用相同主版本。');
  }
}

async function backup(lock: Lock, output: string, objects: string | undefined, env: NodeJS.ProcessEnv, control: AbortController) {
  const { client } = lock, { signal } = control;
  const schema = schemaName(lock), marker = await readMarker(client, schema);
  if (marker && marker.phase !== 'complete') throw recoverable();
  const postgresMajor = await serverMajor(client);
  sameMajor(postgresMajor, await pgToolMajor('pg_dump', signal));
  const root = await plannedDirectory(output);
  assertSeparateDirectories(root, objects);
  await mkdir(root, { mode: 0o700 }).catch(() => {
    throw new DeploymentRecoveryError('deployment_output_unavailable', '归档目录必须是新的私有目录，请确认上级目录可写。');
  });
  let published = false;
  try {
    const manifest = await tx(client, async (): Promise<DeploymentArchive> => {
      const { blockers } = await inspectDeploymentState(client);
      if (blockers.length) throw new DeploymentRecoveryError('deployment_not_quiescent',
        '工作队列或云资源仍待收尾。', { blockers });
      const requiredKeys = await verifyDeploymentSecrets(client);
      const inventory = await readObjectInventory(client);
      const { rows: [row] } = await client.query<{ snapshot: string }>('SELECT pg_export_snapshot() AS snapshot');
      const dump = join(root, dumpName);
      await whileLocked(lock, control, () => pgTool('pg_dump', [
        '--no-password', '--format=custom', '--no-owner', '--no-privileges', `--schema="${schema}"`,
        `--exclude-table-data="${schema}".cloud_automation_goal_polishes`,
        `--exclude-table-data="${schema}".cloud_worker_runtime`,
        '--snapshot=' + row.snapshot, '--file=' + dump, databaseArgument(env.PGDATABASE!),
      ], { env, signal }));
      await chmod(dump, 0o600);
      const placement = marker?.receipt?.objectDirectory ? { archiveId: marker.archive_id, nonce: marker.receipt.nonce } : undefined;
      await whileLocked(lock, control, () => backupObjects(objects, join(root, 'objects'), inventory, signal, placement));
      const database = await whileLocked(lock, control, () => describeDatabaseDump(dump, signal));
      return { format: deploymentArchiveFormat, version: 1, id: randomUUID(), createdAt: new Date().toISOString(),
        schema, postgresMajor, database, requiredKeys, objects: inventory.objects };
    }, ' ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await lock.assertHeld();
    signal.throwIfAborted();
    await publishDeploymentManifest(root, manifest);
    published = true;
    return { archiveId: manifest.id, schema, postgresMajor, objectCount: manifest.objects.length, requiredKeys: manifest.requiredKeys };
  } finally {
    if (!published) await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function restore(lock: Lock, archive: Verified, objects: string | undefined, env: NodeJS.ProcessEnv, control: AbortController) {
  const { client } = lock, { signal } = control;
  const { manifest, archiveDigest } = archive, schema = schemaName(lock);
  assertSeparateDirectories(archive.root, objects);
  if (manifest.schema !== schema) throw new DeploymentRecoveryError('deployment_restore_schema', '目标结构名必须与归档一致。');
  sameMajor(await serverMajor(client), await pgToolMajor('pg_restore', signal), manifest.postgresMajor);
  sameMajor(manifest.postgresMajor, await pgToolMajor('psql', signal));
  const existing = await readMarker(client, schema);
  const objectDirectory = objects ?? null;
  const location: RestoreLocation = existing?.receipt ?? { nonce: randomUUID(), objectDirectory };
  if (existing) {
    if (existing.archive_id !== manifest.id || existing.archive_digest !== archiveDigest) {
      throw existing.phase === 'complete' ? badTarget() : recoverable();
    }
    if (!existing.receipt || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(location.nonce) ||
        location.objectDirectory !== objectDirectory) {
      throw new DeploymentRecoveryError('deployment_restore_location', '续跑须使用原目标对象目录及恢复记录。');
    }
    if (existing.phase === 'complete' && location.result) {
      await assertRestoredObjectTarget(objects, { archiveId: manifest.id, nonce: location.nonce });
      return { ...location.result, archiveId: manifest.id, replayed: true };
    }
  }
  for (const key of manifest.requiredKeys) if (Buffer.byteLength(process.env[key]?.trim() ?? '') < 32) throw new DeploymentSecretError(key, 'missing');
  const toc = await archiveToc(archive.dump, schema, signal);
  if (!existing) {
    await assertEmptyObjectTarget(objects, manifest.objects.length > 0);
    await createMarker(client, schema, archive, location);
  }
  await whileLocked(lock, control, () => restoreObjects(objects, archive, signal, location.nonce, Boolean(existing)));
  await lock.assertHeld();
  signal.throwIfAborted();
  if (existing?.phase !== 'loaded') {
    await assertEmptyDeploymentTarget(client);
    const temporary = await mkdtemp(join(tmpdir(), 'jaryn-recovery-toc-'));
    try {
      const path = join(temporary, 'toc.list');
      await writeFile(path, toc, { mode: 0o600, flag: 'wx' });
      // The database client checks the unique target row on its own session,
      // before executing any dump statement. The same transaction records load.
      const scope = `schema_name='${schema}' AND archive_id='${manifest.id}' AND archive_digest='${archiveDigest}'
        AND phase='restoring' AND receipt->>'nonce'='${location.nonce}'`;
      const begin = `BEGIN;
        DO $jaryn$ BEGIN
          IF current_schema() IS DISTINCT FROM '${schema}' OR NOT EXISTS (
            SELECT 1 FROM jaryn_recovery.restore_state WHERE ${scope} FOR UPDATE
          ) THEN RAISE EXCEPTION 'bad deployment recovery destination'; END IF;
        END $jaryn$;
      `;
      const complete = `\nUPDATE jaryn_recovery.restore_state SET phase='loaded',updated_at=clock_timestamp() WHERE ${scope};\nCOMMIT;\n`;
      await whileLocked(lock, control, () => importDatabaseDump(archive.dump, manifest.database, path, env, signal, begin, complete));
    } finally { await rm(temporary, { recursive: true, force: true }).catch(() => {}); }
  }
  await lock.assertHeld();
  signal.throwIfAborted();
  const receipt = await tx(client, async () => {
    assertRestoredInventory(manifest, (await readObjectInventory(client)).objects);
    const requiredKeys = await verifyDeploymentSecrets(client);
    if (requiredKeys.join(',') !== manifest.requiredKeys.join(',')) {
      throw new DeploymentRecoveryError('deployment_inventory_keys', '归档中的加密配置清单与数据库不一致。');
    }
    const applied = await prepareRestoredDeployment(client);
    const { rowCount } = await client.query(`UPDATE jaryn_recovery.restore_state
      SET phase='complete',receipt=jsonb_set(receipt,'{result}',$4::jsonb),updated_at=clock_timestamp()
      WHERE schema_name=$1 AND archive_id=$2 AND archive_digest=$3 AND phase='loaded'`,
    [schema, manifest.id, archiveDigest, JSON.stringify(applied)]);
    if (rowCount !== 1) throw recoverable();
    signal.throwIfAborted();
    return applied;
  });
  return { ...receipt, archiveId: manifest.id, replayed: false };
}

async function main(argv: string[], control: AbortController) {
  const args = argumentsFor(argv);
  if (!args) { console.log(usage.trim()); return; }
  process.umask(0o077);
  const { action, location } = args, { signal } = control;
  const archive = action === 'backup' ? undefined : await verifyDeploymentArchive(location, signal);
  if (action === 'verify' && archive) {
    const { manifest } = archive;
    sameMajor(manifest.postgresMajor, await pgToolMajor('pg_restore', signal));
    await archiveToc(archive.dump, manifest.schema, signal);
    report({ archiveId: manifest.id, schema: manifest.schema, postgresMajor: manifest.postgresMajor,
      objectCount: manifest.objects.length, requiredKeys: manifest.requiredKeys, verified: true });
    return;
  }
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new DeploymentRecoveryError('deployment_database_url', '请配置 DATABASE_URL。');
  const env = clientEnvironment(connectionString);
  const locationOfObjects = process.env.ASSET_OBJECT_DIRECTORY?.trim();
  const objects = locationOfObjects ? await plannedDirectory(locationOfObjects) : undefined;
  const lock = await acquireDeploymentLock(connectionString, { exclusive: true, onLost: () => control.abort(lockLost()) });
  try {
    const { rows: [database] } = await lock.client.query<{ name: string; login: string }>(
      'SELECT current_database() AS name,session_user::text AS login');
    env.PGDATABASE = database.name;
    env.PGUSER = database.login;
    report(archive ? await restore(lock, archive, objects, env, control) : await backup(lock, location, objects, env, control));
  }
  finally { await lock.close(); }
}

const controller = new AbortController();
function interrupt() { controller.abort(new DeploymentRecoveryError('deployment_interrupted', '维护操作已中断。')); }
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
try {
  await main(process.argv.slice(2), controller);
} catch (error) {
  const failure = error instanceof DeploymentRecoveryError ? { code: error.code, message: error.message, ...error.detail }
    : error instanceof DeploymentSecretError ? { code: 'deployment_secret_invalid', message: error.message }
    : error instanceof AppError ? { code: error.code, message: error.message }
    : { code: 'deployment_recovery_failed', message: '部署维护未完成，请检查私有目录、数据库权限和当前维护状态。' };
  console.error(JSON.stringify(failure));
  process.exitCode = 1;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
