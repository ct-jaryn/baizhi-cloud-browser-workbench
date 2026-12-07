import { constants } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const assetIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AssetObjects {
  put(id: string, bytes: Buffer): Promise<void>;
  read(id: string, maxBytes: number): Promise<Buffer>;
  remove(id: string): Promise<void>;
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

async function syncDirectory(directory: string) {
  if (process.platform === 'win32') return; // Node cannot open directories on Windows.
  const handle = await open(directory, constants.O_RDONLY);
  try { await handle.sync(); }
  finally { await handle.close(); }
}

/** An immutable private object volume shared by the API and its workers. */
export class DiskAssetObjects implements AssetObjects {
  private root: string;
  private initializing?: Promise<void>;

  constructor(directory: string) {
    if (!directory.trim()) throw new Error('素材存储目录不能为空。');
    this.root = resolve(directory);
  }

  private ready() {
    this.initializing ??= (async () => {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const stat = await lstat(this.root);
      if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
        throw new Error('素材存储目录必须是当前部署私有的真实目录。');
      }
    })().catch(error => { this.initializing = undefined; throw error; });
    return this.initializing;
  }

  private filename(id: string, staged = false): string {
    if (!assetIdPattern.test(id)) throw new Error('素材对象标识无效。');
    return join(this.root, id.toLowerCase() + (staged ? '.part' : ''));
  }

  async put(id: string, bytes: Buffer): Promise<void> {
    await this.ready();
    const staged = this.filename(id, true), final = this.filename(id);
    const file = await open(staged, 'wx', 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    // An exclusive link publishes fully written bytes without replacing any
    // existing immutable object. The durable janitor intent covers both paths.
    await link(staged, final);
    await unlink(staged);
    await syncDirectory(this.root);
  }

  async read(id: string, maxBytes: number): Promise<Buffer> {
    await this.ready();
    const file = await open(this.filename(id), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes) throw new Error('素材对象大小异常。');
      const bytes = Buffer.alloc(maxBytes + 1);
      let used = 0;
      while (used < bytes.length) {
        const { bytesRead } = await file.read(bytes, used, bytes.length - used, null);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used > maxBytes) throw new Error('素材对象大小异常。');
      return bytes.subarray(0, used);
    } finally {
      await file.close();
    }
  }

  async remove(id: string): Promise<void> {
    await this.ready();
    for (const filename of [this.filename(id), this.filename(id, true)]) {
      await unlink(filename).catch(error => { if (!missing(error)) throw error; });
    }
    await syncDirectory(this.root);
  }
}
