import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DeploymentRecoveryError, openPrivateFile } from './deployment-archive.ts';

const sslOptions: Record<string, string> = {
  sslmode: 'PGSSLMODE', sslcert: 'PGSSLCERT', sslkey: 'PGSSLKEY', sslrootcert: 'PGSSLROOTCERT',
};
const toolError = (name: string) => new DeploymentRecoveryError('deployment_pg_tool_failed',
  `${name} 执行失败，请检查 PostgreSQL 客户端、连接设置和目标权限。`);
const badUrl = () => new DeploymentRecoveryError('deployment_database_url', 'DATABASE_URL 须指定直连 PostgreSQL 的主机、用户和数据库。');

export function clientEnvironment(connectionString?: string) {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, LC_ALL: 'C', PGCONNECT_TIMEOUT: '5' };
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'DYLD_LIBRARY_PATH', 'LD_LIBRARY_PATH']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (!connectionString) return env;
  try {
    const url = new URL(connectionString);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || url.pathname.length < 2 ||
        url.hash || [...url.searchParams.keys()].some(key => !Object.hasOwn(sslOptions, key) && key !== 'options')) throw badUrl();
    Object.assign(env, {
      PGHOST: url.hostname.replace(/^\[|\]$/g, ''), PGPORT: url.port || '5432',
      PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
      PGDATABASE: decodeURIComponent(url.pathname.slice(1)), PGSSLMODE: 'prefer',
    });
    // Using sslmode=verify-full on both clients preserves hostname and CA validation.
    for (const [option, name] of Object.entries(sslOptions)) {
      if (url.searchParams.has(option)) env[name] = url.searchParams.get(option)!;
    }
    if (url.searchParams.has('options')) env.PGOPTIONS = url.searchParams.get('options')!;
    return env;
  } catch { throw badUrl(); }
}

export function databaseArgument(name: string) {
  return "--dbname=dbname='" + name.replace(/[\\']/g, character => '\\' + character) + "'";
}

type RunOptions = { env: NodeJS.ProcessEnv; signal: AbortSignal; capture?: boolean };
type PgProgram = 'pg_dump' | 'pg_restore' | 'psql';
function pgBinary(name: PgProgram) {
  const binary = process.env.PG_BIN_DIR?.trim();
  if (binary && !isAbsolute(binary)) throw new DeploymentRecoveryError('deployment_pg_bin', 'PG_BIN_DIR 须为 PostgreSQL 客户端的绝对目录。');
  return binary ? resolve(binary, name + (process.platform === 'win32' ? '.exe' : '')) : name;
}

export async function pgTool(name: PgProgram, args: string[], { env, signal, capture }: RunOptions): Promise<string> {
  signal.throwIfAborted();
  const path = pgBinary(name);
  return new Promise((resolve, reject) => {
    const child = spawn(path, args, { env, signal, windowsHide: true, stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'] });
    let size = 0, failed = false;
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) { failed = true; child.kill(); }
      else chunks.push(chunk);
    });
    child.once('error', () => { failed = true; });
    child.once('close', code => {
      if (signal.aborted) reject(signal.reason);
      else if (failed || code !== 0) reject(toolError(name));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

export async function pgToolMajor(name: PgProgram, signal: AbortSignal) {
  const version = await pgTool(name, ['--version'], { env: clientEnvironment(), signal, capture: true });
  const major = Number(/PostgreSQL\) (\d+)/.exec(version)?.[1]);
  if (!Number.isInteger(major)) throw toolError(name);
  return major;
}

export async function archiveToc(dump: string, schema: string, signal: AbortSignal) {
  const contents = await pgTool('pg_restore', ['--list', dump], { env: clientEnvironment(), signal, capture: true });
  const schemaEntries = contents.split('\n').filter(line => /^\d+; \d+ \d+ SCHEMA - /.test(line));
  const definition = schemaEntries.find(line => new RegExp(`^\\d+; \\d+ \\d+ SCHEMA - ${schema} `).test(line));
  if (!definition || schemaEntries.length !== 1 || !/^;\s+Format: CUSTOM$/m.test(contents) ||
      !contents.split('\n').some(line => line.includes(` TABLE ${schema} cloud_tasks `))) {
    throw new DeploymentRecoveryError('invalid_deployment_dump', 'PostgreSQL 归档未包含清单中指定的工作台结构。');
  }
  // The empty target already has this schema and its own owner/privileges.
  return contents.split('\n').filter(line => line !== definition).join('\n');
}

function exitStatus(child: ReturnType<typeof spawn>) {
  return new Promise<boolean>(resolve => {
    child.once('error', () => {});
    child.once('close', status => resolve(status === 0));
  });
}

export async function importDatabaseDump(dump: string, expected: { bytes: number; sha256: string }, toc: string,
  env: NodeJS.ProcessEnv, signal: AbortSignal, begin: string, complete: string) {
  signal.throwIfAborted();
  const renderBinary = pgBinary('pg_restore'), applyBinary = pgBinary('psql');
  const { handle, size } = await openPrivateFile(dump);
  let render: ReturnType<typeof spawn> | undefined, apply: ReturnType<typeof spawn> | undefined;
  let renderDone: Promise<boolean> | undefined, applyDone: Promise<boolean> | undefined;
  let reading: Promise<boolean> | undefined;
  try {
    if (size !== expected.bytes) throw new DeploymentRecoveryError('deployment_archive_integrity', '归档文件大小已变化。');
    render = spawn(renderBinary, ['--format=custom', '--exit-on-error', '--no-owner', '--no-privileges',
      '--use-list=' + toc, '--file=-'], { env: clientEnvironment(), signal, windowsHide: true, stdio: ['pipe','pipe','ignore'] });
    renderDone = exitStatus(render);
    apply = spawn(applyBinary, ['--no-psqlrc', '--no-password', '--set=ON_ERROR_STOP=1', '--file=-',
      databaseArgument(env.PGDATABASE!)], { env, signal, windowsHide: true, stdio: ['pipe','ignore','ignore'] });
    applyDone = exitStatus(apply);
    const sha = createHash('sha256');
    let bytes = 0;
    const hashStream = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > expected.bytes) return callback(new Error('archive_size'));
      sha.update(chunk);
      callback(null, chunk);
    } });
    const source = render.stdout!;
    const loaded = renderDone, verified = reading = pipeline(handle.createReadStream({ autoClose: false }), hashStream, render.stdin!, { signal })
      .then(() => true, () => false);
    async function* statements() {
      yield begin;
      for await (const chunk of source) yield chunk;
      if (!await loaded) throw toolError('pg_restore');
      if (!await verified || bytes !== expected.bytes || sha.digest('hex') !== expected.sha256) {
        throw new DeploymentRecoveryError('deployment_archive_integrity', '数据库文件与归档校验值不一致。');
      }
      // Only send the commit once the exact archived bytes have been read
      // and pg_restore has generated the complete script successfully.
      yield complete;
    }
    await pipeline(Readable.from(statements()), apply.stdin!, { signal });
    if (!await applyDone) throw toolError('psql');
  } catch (error) {
    render?.kill();
    apply?.kill();
    signal.throwIfAborted();
    throw error instanceof DeploymentRecoveryError ? error : toolError('psql');
  } finally {
    await Promise.allSettled([renderDone, applyDone, reading]);
    await handle.close();
  }
}
