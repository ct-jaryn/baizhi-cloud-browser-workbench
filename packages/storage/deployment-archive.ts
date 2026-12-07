import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Client } from 'pg';
import { z } from 'zod';
import type { DeploymentSecretName } from './deployment-secrets.ts';

export const deploymentArchiveFormat = 'jaryn-cloud-deployment';
export const dumpName = 'database.dump';
const manifestName = 'manifest.json';
const placementName = '.jaryn-recovery.json';
const maxManifestBytes = 32 * 1024 * 1024;
export const deploymentSchemaName = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const fileDigest = z.strictObject({ bytes: z.number().int().min(1), sha256: digest });
const entry = fileDigest.extend({ id: z.string().regex(idPattern) });
const keyNames = z.enum(['MODEL_SETTINGS_SECRET', 'TASK_EXECUTION_SECRET', 'EXTERNAL_KB_ENCRYPTION_KEY'] satisfies DeploymentSecretName[]);
const manifestSchema = z.strictObject({
  format: z.literal(deploymentArchiveFormat), version: z.literal(1), id: z.uuid(),
  createdAt: z.iso.datetime({ precision: 3 }), schema: z.string().regex(deploymentSchemaName),
  postgresMajor: z.number().int().min(15).max(99), database: fileDigest,
  requiredKeys: z.array(keyNames).max(3), objects: z.array(entry),
}).refine(data => new Set(data.requiredKeys).size === data.requiredKeys.length &&
  data.objects.every((item, index) => index === 0 || data.objects[index - 1].id < item.id));

export type DeploymentArchive = z.infer<typeof manifestSchema>;
type ObjectEntry = DeploymentArchive['objects'][number];
type FileDigest = DeploymentArchive['database'];
type Placement = { archiveId: string; nonce: string };

export class DeploymentRecoveryError extends Error {
  readonly code: string;
  readonly detail?: object;

  constructor(code: string, message: string, detail?: object) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

const invalidArchive = () => new DeploymentRecoveryError('invalid_deployment_archive', '归档格式、文件清单或权限不正确。');
const badObjects = () => new DeploymentRecoveryError('deployment_object_invalid', '私有对象目录有缺失、损坏或清单以外的文件。');
const badTarget = () => new DeploymentRecoveryError('deployment_target_objects_occupied', '目标对象目录包含无法与本归档对应的内容。');
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const privateMode = (mode: number) => process.platform === 'win32' || (mode & 0o077) === 0;
const sameFile = (a: FileDigest, b: FileDigest) => a.bytes === b.bytes && a.sha256 === b.sha256;
const dataHash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const isWithin = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path));
};

export async function plannedDirectory(path: string) {
  const absolute = resolve(path);
  return join(await realpath(dirname(absolute)), basename(absolute));
}

export function assertSeparateDirectories(archive: string, objects?: string) {
  if (objects && (isWithin(archive, objects) || isWithin(objects, archive))) {
    throw new DeploymentRecoveryError('deployment_paths_overlap', '归档目录与对象目录必须相互独立。');
  }
}

async function privateDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || !privateMode(stat.mode)) throw invalidArchive();
  return realpath(path);
}

export async function openPrivateFile(path: string) {
  const entry = await lstat(path);
  if (!entry.isFile() || !privateMode(entry.mode)) throw invalidArchive();
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !privateMode(stat.mode) || stat.dev !== entry.dev || stat.ino !== entry.ino) throw invalidArchive();
    return { handle, size: stat.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function syncDirectory(directory: string) {
  if (process.platform === 'win32') return;
  const handle = await open(directory, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function transferFile(source: string, signal: AbortSignal, expected?: FileDigest, target?: string): Promise<FileDigest> {
  signal.throwIfAborted();
  const { handle: input, size } = await openPrivateFile(source);
  let output;
  try {
    if (expected && expected.bytes !== size) throw badObjects();
    if (target) output = await open(target, 'wx', 0o600);
    const sha = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytes = 0;
    for (;;) {
      signal.throwIfAborted();
      const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      bytes += bytesRead;
      if (bytes > size) throw badObjects();
      const chunk = buffer.subarray(0, bytesRead);
      sha.update(chunk);
      if (output) await output.writeFile(chunk);
    }
    const result = { bytes, sha256: sha.digest('hex') };
    if (!bytes || bytes !== size || expected && !sameFile(expected, result)) throw badObjects();
    if (output) await output.sync();
    return result;
  } finally {
    try { await output?.close(); } finally { await input.close(); }
  }
}

export async function describeDatabaseDump(path: string, signal: AbortSignal) {
  const { handle } = await openPrivateFile(path);
  try { await handle.sync(); } finally { await handle.close(); }
  return transferFile(path, signal);
}

export async function readObjectInventory(db: Pick<Client, 'query'>) {
  const { rows } = await db.query<ObjectEntry>(`SELECT * FROM (SELECT id::text,size AS bytes,sha256 FROM cloud_asset_items
    UNION ALL SELECT object_id::text,object_size,object_sha256 FROM cloud_external_kb_items WHERE object_id IS NOT NULL) inventory
    ORDER BY id COLLATE "C"`);
  const { rows: stale } = await db.query<{ id: string }>(`SELECT id::text FROM cloud_asset_garbage
    UNION SELECT id::text FROM cloud_external_kb_garbage`);
  const garbage = new Set(stale.map(row => row.id));
  const objects: ObjectEntry[] = [];
  for (const row of rows) {
    const object = entry.safeParse(row);
    if (!object.success || garbage.has(row.id) || objects.at(-1)?.id === row.id) throw badObjects();
    objects.push(object.data);
  }
  return { objects, garbage };
}

async function verifyPlacementFile(root: string, expected: Placement) {
  const { handle, size } = await openPrivateFile(join(root, placementName));
  try {
    if (size < 1 || size > 512) throw badTarget();
    const bytes = Buffer.alloc(size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, null);
    if (bytesRead !== size) throw badTarget();
    const placement: unknown = JSON.parse(bytes.toString('utf8', 0, size));
    if (!placement || typeof placement !== 'object' || Object.keys(placement).length !== 2 ||
        !('archiveId' in placement) || !('nonce' in placement) ||
        placement.archiveId !== expected.archiveId || placement.nonce !== expected.nonce) throw badTarget();
  } finally { await handle.close(); }
}

export async function backupObjects(source: string | undefined, target: string, inventory: Awaited<ReturnType<typeof readObjectInventory>>, signal: AbortSignal, placement?: Placement) {
  await mkdir(target, { mode: 0o700 });
  if (!source) {
    if (placement || inventory.objects.length) throw badObjects();
    return;
  }
  try {
    await privateDirectory(source);
    if (placement) await verifyPlacementFile(source, placement).catch(() => { throw badObjects(); });
    const known = new Set(inventory.objects.map(item => item.id));
    for (const file of await readdir(source)) {
      if (known.has(file) || (file === placementName && placement)) continue;
      const id = file.endsWith('.part') ? file.slice(0, -5) : file;
      if (!inventory.garbage.has(id)) throw badObjects();
      const { handle } = await openPrivateFile(join(source, file));
      await handle.close();
    }
    for (const object of inventory.objects) await transferFile(join(source, object.id), signal, object, join(target, object.id));
  } catch (error) {
    signal.throwIfAborted();
    if (isMissing(error) && !placement && !inventory.objects.length) return;
    throw error instanceof DeploymentRecoveryError ? error : badObjects();
  }
  await syncDirectory(target);
}

export async function publishDeploymentManifest(root: string, manifest: DeploymentArchive) {
  if (!manifestSchema.safeParse(manifest).success) throw invalidArchive();
  const encoded = Buffer.from(JSON.stringify(manifest), 'utf8');
  if (encoded.length > maxManifestBytes) throw invalidArchive();
  const temporary = join(root, '.manifest.part');
  const handle = await open(temporary, 'wx', 0o600);
  try { await handle.writeFile(encoded); await handle.sync(); } finally { await handle.close(); }
  await link(temporary, join(root, manifestName));
  await unlink(temporary);
  await syncDirectory(root);
  await syncDirectory(dirname(root));
}

export async function verifyDeploymentArchive(location: string, signal: AbortSignal) {
  try {
    const root = await privateDirectory(location);
    const files = await readdir(root);
    if (files.sort().join(',') !== `${dumpName},${manifestName},objects`) throw invalidArchive();
    const { handle, size } = await openPrivateFile(join(root, manifestName));
    let bytes: Buffer;
    try {
      if (size < 1 || size > maxManifestBytes) throw invalidArchive();
      bytes = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const result = await handle.read(bytes, offset, bytes.length - offset, null);
        if (!result.bytesRead) break;
        offset += result.bytesRead;
      }
      if (offset !== size) throw invalidArchive();
      bytes = bytes.subarray(0, size);
    } finally { await handle.close(); }
    const parsed = manifestSchema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    if (!parsed.success) throw invalidArchive();
    const manifest = parsed.data, objectRoot = await privateDirectory(join(root, 'objects')), dump = join(root, dumpName);
    const objectNames = (await readdir(objectRoot)).sort();
    if (objectNames.length !== manifest.objects.length || manifest.objects.some((entry, index) => entry.id !== objectNames[index])) throw invalidArchive();
    await transferFile(dump, signal, manifest.database);
    for (const item of manifest.objects) await transferFile(join(objectRoot, item.id), signal, item);
    return { root, dump, objectRoot, manifest, archiveDigest: dataHash(bytes) };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DeploymentRecoveryError && error.code === 'deployment_object_invalid') {
      throw new DeploymentRecoveryError('deployment_archive_integrity', '归档文件的长度或 SHA-256 与清单不一致。');
    }
    throw invalidArchive();
  }
}

export function assertRestoredInventory(manifest: DeploymentArchive, actual: ObjectEntry[]) {
  if (actual.length !== manifest.objects.length || manifest.objects.some((item, index) => item.id !== actual[index].id || !sameFile(item, actual[index]))) {
    throw new DeploymentRecoveryError('deployment_restore_inventory', '恢复后的数据库对象清单与备份不一致。');
  }
}

export async function assertEmptyObjectTarget(target: string | undefined, needsObjects: boolean) {
  if (!target) {
    if (needsObjects) throw badTarget();
    return;
  }
  try {
    await privateDirectory(target);
    if ((await readdir(target)).length) throw badTarget();
  } catch (error) {
    if (!isMissing(error)) throw badTarget();
  }
}

export async function assertRestoredObjectTarget(target: string | undefined, placement: Placement) {
  if (!target) return;
  try {
    await privateDirectory(target);
    await verifyPlacementFile(target, placement);
  } catch { throw badTarget(); }
}

async function markPlacement(root: string, expected: Placement, files: string[], resumed: boolean) {
  const staged = `.jaryn-placement-${expected.nonce}.part`;
  if (files.includes(placementName)) return verifyPlacementFile(root, expected);
  if (files.some(file => !resumed || file !== staged)) throw badTarget();
  const path = join(root, staged);
  if (files.includes(staged)) {
    const { handle } = await openPrivateFile(path);
    await handle.close();
    await unlink(path);
  }
  const handle = await open(path, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(expected)); await handle.sync(); } finally { await handle.close(); }
  try { await link(path, join(root, placementName)); } finally { await unlink(path); }
  await syncDirectory(root);
}

export async function restoreObjects(target: string | undefined, archive: Awaited<ReturnType<typeof verifyDeploymentArchive>>,
  signal: AbortSignal, nonce: string, allowResume: boolean) {
  if (!target) {
    if (archive.manifest.objects.length) throw badTarget();
    return;
  }
  try {
    await mkdir(target, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
    await privateDirectory(target);
    const files = await readdir(target);
    if (!allowResume && files.length) throw badTarget();
    await markPlacement(target, { archiveId: archive.manifest.id, nonce }, files, allowResume);
    const entries = new Map(archive.manifest.objects.map(item => [item.id, item]));
    const present = new Set<string>();
    const garbage: string[] = [];
    const prefix = `.jaryn-restore-${nonce}-`;
    for (const name of await readdir(target)) {
      if (name === placementName) continue;
      const object = entries.get(name);
      if (object) {
        await transferFile(join(target, name), signal, object);
        present.add(name);
      } else if (name === `.jaryn-placement-${nonce}.part` || name.startsWith(prefix) && entries.has(name.slice(prefix.length))) {
        const { handle } = await openPrivateFile(join(target, name));
        await handle.close();
        garbage.push(name);
      } else throw badTarget();
    }
    for (const name of garbage) await unlink(join(target, name));
    for (const item of archive.manifest.objects) {
      if (present.has(item.id)) continue;
      const staged = join(target, prefix + item.id);
      try {
        await transferFile(join(archive.objectRoot, item.id), signal, item, staged);
        signal.throwIfAborted();
        await link(staged, join(target, item.id));
      } finally { await unlink(staged).catch(error => { if (!isMissing(error)) throw error; }); }
    }
    await syncDirectory(target);
    await syncDirectory(dirname(target));
  } catch (error) {
    signal.throwIfAborted();
    throw error instanceof DeploymentRecoveryError && error.code === 'deployment_target_objects_occupied' ? error : badTarget();
  }
}
