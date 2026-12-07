// SPDX-License-Identifier: AGPL-3.0-only
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';

const ROW_ID = 'default';
const AAD = Buffer.from('jaryn:capybrowser-credential:v1');
const KEY_LABEL = 'jaryn:capybrowser-credential-key:v1';

export type BrowserCredentialSource = 'database' | 'environment';

export type BrowserCredentialView = {
  configured: boolean;
  /** 当前生效来源；都未配置时省略。 */
  source?: BrowserCredentialSource;
  /** 页面保存的版本；使用环境变量时为 0。 */
  revision: number;
  /** 页面保存后最近一次成功核对凭据的时间。 */
  verifiedAt?: string;
  /** 核对 /me 得到的账号标识（脱敏文本）。 */
  account?: string;
  /** 环境变量里是否另有凭据（页面保存后仍保留，用于清除后回退）。 */
  environmentConfigured: boolean;
  /** 是否允许页面管理：需要部署配置 BROWSER_SETTINGS_SECRET。 */
  manageable: boolean;
};

export type ResolvedBrowserCredential = {
  apiKey: string;
  source: BrowserCredentialSource;
  revision: number;
  verifiedAt?: Date;
  account?: string;
};

type Row = {
  api_key_encrypted: string;
  verified_at: Date | null;
  verified_account: string | null;
  updated_by: string;
  updated_at: Date;
  revision: number;
};

export const browserCredentialKey = (secret: string) => {
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) {
    throw new AppError('browser_credential_secret_invalid', 'BROWSER_SETTINGS_SECRET 至少需要 32 字节。', 503);
  }
  return createHmac('sha256', secret).update(KEY_LABEL).digest();
};

const invalidKey = () => new AppError('browser_credential_invalid', '请填写有效的百智云 API Key。', 400);
const unmanageable = () => new AppError('browser_credential_unmanageable',
  '部署未配置 BROWSER_SETTINGS_SECRET，暂时不能从页面保存云浏览器凭据。', 503);

/** 只接受百智云控制台签发的可打印 Key，不接受空白或控制字符。 */
export function normalizeBrowserApiKey(value: unknown) {
  if (typeof value !== 'string') throw invalidKey();
  const key = value.trim();
  if (key.length < 16 || key.length > 4096 || !/^[\x21-\x7e]+$/.test(key)) throw invalidKey();
  return key;
}

/**
 * Deployment-level CapyBrowser credential, stored encrypted so the API key
 * never appears in backups or logs. The environment variable stays supported:
 * database wins while present, and clearing the row falls back to the env.
 */
export class BrowserCredentialStore {
  readonly #pool: Pool;
  readonly #envKey: string | undefined;
  readonly #key: Buffer | undefined;

  constructor(pool: Pool, options: { envKey?: string; encryptionKey?: Buffer } = {}) {
    this.#pool = pool;
    const env = options.envKey?.trim();
    this.#envKey = env && env.length ? env : undefined;
    this.#key = options.encryptionKey;
  }

  get manageable() {
    return Boolean(this.#key);
  }

  async current(): Promise<ResolvedBrowserCredential | null> {
    const row = await this.#row();
    if (row) {
      const apiKey = this.#decrypt(row);
      if (apiKey) {
        return { apiKey, source: 'database', revision: row.revision,
          ...(row.verified_at ? { verifiedAt: row.verified_at } : {}), ...(row.verified_account ? { account: row.verified_account } : {}) };
      }
    }
    return this.#envKey ? { apiKey: this.#envKey, source: 'environment', revision: 0 } : null;
  }

  async view(): Promise<BrowserCredentialView> {
    const row = await this.#row();
    const base = { environmentConfigured: Boolean(this.#envKey), manageable: this.manageable };
    if (row) {
      return { configured: Boolean(this.#key && this.#decrypt(row)) || Boolean(this.#envKey), source: 'database',
        revision: row.revision, ...(row.verified_at ? { verifiedAt: row.verified_at.toISOString() } : {}),
        ...(row.verified_account ? { account: row.verified_account } : {}), ...base };
    }
    return this.#envKey
      ? { configured: true, source: 'environment', revision: 0, ...base }
      : { configured: false, revision: 0, ...base };
  }

  /** Verify against the provider first, then store the encrypted key. */
  async save(principal: Principal, apiKey: string, verify: (key: string) => Promise<string | undefined>) {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '仅工作区管理员可以修改云浏览器凭据。', 403);
    if (!this.#key) throw unmanageable();
    const key = normalizeBrowserApiKey(apiKey);
    const account = await verify(key);
    await this.#write(client => client.query<Row>(`INSERT INTO cloud_browser_credentials
        (id, api_key_encrypted, verified_at, verified_account, updated_by, revision)
        VALUES ($1,$2,clock_timestamp(),$3,$4,1)
        ON CONFLICT (id) DO UPDATE SET api_key_encrypted=EXCLUDED.api_key_encrypted, verified_at=EXCLUDED.verified_at,
          verified_account=EXCLUDED.verified_account, updated_by=EXCLUDED.updated_by,
          revision=cloud_browser_credentials.revision+1, updated_at=clock_timestamp()
        RETURNING *`, [ROW_ID, this.#encrypt(key), account ?? null, principal.actorId]), principal, 'browser.credential.saved');
    return this.view();
  }

  async clear(principal: Principal) {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '仅工作区管理员可以清除云浏览器凭据。', 403);
    if (!this.#key) throw unmanageable();
    await this.#write(client => client.query('DELETE FROM cloud_browser_credentials WHERE id=$1', [ROW_ID]), principal, 'browser.credential.cleared');
    return this.view();
  }

  async #write<T>(work: (client: PoolClient) => Promise<T>, principal: Principal, action: string) {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query(`INSERT INTO cloud_operations_audit (org_id, actor_id, action, detail)
        VALUES ($1,$2,$3,$4::jsonb)`, [principal.orgId, principal.actorId, action, JSON.stringify({ source: 'database' })]);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  async #row(): Promise<Row | null> {
    const { rows: [row] } = await this.#pool.query<Row>(
      'SELECT * FROM cloud_browser_credentials WHERE id=$1', [ROW_ID]);
    return row ?? null;
  }

  #encrypt(value: string) {
    if (!this.#key) throw unmanageable();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    cipher.setAAD(AAD);
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
  }

  #decrypt(row: Row) {
    if (!this.#key) return null;
    try {
      const raw = Buffer.from(row.api_key_encrypted, 'base64url');
      if (raw.length < 12 + 16 + 1) return null;
      const decipher = createDecipheriv('aes-256-gcm', this.#key, raw.subarray(0, 12));
      decipher.setAAD(AAD);
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    } catch { return null; }
  }
}

/** 账号标识只用于显示，不返回完整主体信息。 */
export function maskBrowserAccount(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().replace(/[\u0000-\u001f\u007f]/g, '');
  if (!text) return undefined;
  return text.length <= 80 ? text : text.slice(0, 77) + '…';
}
