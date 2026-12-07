import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import { isModelUnitPrice, normalizeModelCny } from '../../contracts/model-pricing.ts';
import type { ModelPricing } from '../../contracts/model-pricing.ts';
import { ModelEndpointPolicy } from './endpoint.ts';
import type { ModelEndpointOptions } from './endpoint.ts';

export interface ModelConnectionInput {
  name: string;
  endpoint: string;
  model: string;
  apiKey?: string | null;
  vision?: boolean;
  maxContextTokens?: number;
  tokenBudget?: number;
  requestMaxTokens?: number;
  pricing?: ModelPricing | null;
}

export interface ModelConnection extends Required<Omit<ModelConnectionInput, 'apiKey' | 'pricing'>> {
  pricing?: ModelPricing;
  id: string;
  endpointId: string;
  credentialConfigured: boolean;
  selectable: boolean;
  archived: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ResolvedModelConnection {
  id: string; revision: number; url: string; key: string; model: string; vision: boolean;
  name?: string;
  pricing?: ModelPricing;
  maxContextTokens: number; tokenBudget: number; requestMaxTokens: number; fetchImpl: typeof fetch;
}

interface ConnectionRow {
  id: string; org_id: string; actor_id: string; name: string; endpoint: string; model: string; api_key_encrypted: string | null;
  vision: boolean; max_context_tokens: number; token_budget: number; request_max_tokens: number;
  input_cny_per_million: string | null; output_cny_per_million: string | null;
  archived: boolean; revision: number; created_at: Date; updated_at: Date;
}
interface SettingsOptions extends ModelEndpointOptions { encryptionKey?: string }

export const MODEL_LIMITS = {
  context: { min: 1024, max: 1_000_000, default: 128_000 },
  budget: { min: 1000, max: 500_000, default: 30_000 },
  output: { min: 1, max: 1600, default: 1600 },
} as const;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = (label: string) => new AppError('model_connection_invalid', label + '无效。', 400);
const missing = () => new AppError('model_connection_not_found', '模型连接不存在或不可用。', 404);
const stale = () => new AppError('model_connection_changed', '模型连接版本已变化，请刷新后再试。', 409);
const encryptionMissing = () => new AppError('model_settings_encryption_unavailable', '实例未配置可用的模型凭据加密。', 503);

type CredentialScope = Pick<ConnectionRow, 'id' | 'org_id' | 'endpoint'>;
const credentialAad = (row: CredentialScope) => Buffer.from(JSON.stringify([row.org_id, row.id, row.endpoint]));

export function modelCredentialKey(secret: string): Buffer {
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw encryptionMissing();
  return createHmac('sha256', secret).update('jaryn:model-connection-credentials:v1').digest();
}

export function decryptModelCredential(row: CredentialScope & Pick<ConnectionRow, 'api_key_encrypted'>, key?: Buffer): string {
  if (!row.api_key_encrypted || !key) throw encryptionMissing();
  try {
    const raw = Buffer.from(row.api_key_encrypted, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAAD(credentialAad(row));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch { throw encryptionMissing(); }
}

function admin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '模型连接由工作台管理员管理。', 403);
}
function id(raw: string) {
  if (typeof raw !== 'string' || !uuid.test(raw)) throw missing();
  return raw.toLowerCase();
}
function revision(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 2147483647) throw invalid('版本');
  return value;
}
function text(value: unknown, label: string, maximum: number) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value) || value.length > maximum * 2) throw invalid(label);
  const clean = value.trim();
  if (!clean || [...clean].length > maximum) throw invalid(label);
  return clean;
}
function integer(value: number, bounds: { min: number; max: number }, label: string) {
  if (!Number.isSafeInteger(value) || value < bounds.min || value > bounds.max) throw invalid(label);
  return value;
}
function boolean(value: boolean, label: string) {
  if (typeof value !== 'boolean') throw invalid(label);
  return value;
}
function rowPricing(row: ConnectionRow): ModelPricing | undefined {
  if (row.input_cny_per_million === null || row.output_cny_per_million === null) return undefined;
  return {
    inputCnyPerMillion: normalizeModelCny(String(row.input_cny_per_million)),
    outputCnyPerMillion: normalizeModelCny(String(row.output_cny_per_million)),
  };
}
function pricing(value: ModelConnectionInput['pricing'], previous?: ConnectionRow): ModelPricing | undefined {
  if (value === undefined) return previous ? rowPricing(previous) : undefined;
  if (value === null) return undefined;
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2 ||
      Object.keys(value).some(key => key !== 'inputCnyPerMillion' && key !== 'outputCnyPerMillion') ||
      !isModelUnitPrice(value.inputCnyPerMillion) || !isModelUnitPrice(value.outputCnyPerMillion)) {
    throw invalid('模型单价');
  }
  return {
    inputCnyPerMillion: normalizeModelCny(value.inputCnyPerMillion),
    outputCnyPerMillion: normalizeModelCny(value.outputCnyPerMillion),
  };
}
function settings(input: Partial<ModelConnectionInput>, previous?: ConnectionRow) {
  const maxContextTokens = integer(input.maxContextTokens === undefined ? previous?.max_context_tokens ?? MODEL_LIMITS.context.default
    : input.maxContextTokens, MODEL_LIMITS.context, '上下文长度');
  const tokenBudget = integer(input.tokenBudget === undefined ? previous?.token_budget ?? MODEL_LIMITS.budget.default
    : input.tokenBudget, MODEL_LIMITS.budget, '任务总预算');
  const requestMaxTokens = integer(input.requestMaxTokens === undefined ?
    previous?.request_max_tokens ?? Math.min(MODEL_LIMITS.output.default, tokenBudget, maxContextTokens - 1) :
    input.requestMaxTokens, MODEL_LIMITS.output, '单次输出上限');
  if (requestMaxTokens >= maxContextTokens || requestMaxTokens > tokenBudget) throw invalid('单次输出上限');
  return { name: text(input.name === undefined ? previous?.name : input.name, '连接名称', 120),
    model: text(input.model === undefined ? previous?.model : input.model, '模型名称', 256),
    vision: boolean(input.vision === undefined ? previous?.vision ?? false : input.vision, '图片理解开关'),
    maxContextTokens, tokenBudget, requestMaxTokens, pricing: pricing(input.pricing, previous) };
}

export class ModelSettingsRepository {
  private pool: Pool;
  private encryptionKey?: Buffer;
  private policy: ModelEndpointPolicy;

  constructor(pool: Pool, options: SettingsOptions) {
    this.pool = pool;
    this.policy = new ModelEndpointPolicy(options);
    if (options.encryptionKey !== undefined) this.encryptionKey = modelCredentialKey(options.encryptionKey);
  }

  private async transaction<T>(work: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  private encrypt(value: string | null | undefined, row: CredentialScope) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(value.trim())) throw invalid('模型 API 凭据');
    if (!this.encryptionKey) throw encryptionMissing();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    cipher.setAAD(credentialAad(row));
    const encrypted = Buffer.concat([cipher.update(value.trim(), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
  }

  private decrypt(row: ConnectionRow) {
    return decryptModelCredential(row, this.encryptionKey);
  }

  private selectable(row: ConnectionRow) {
    if (row.archived || !row.api_key_encrypted || !this.policy.permits(row.endpoint)) return false;
    try { return Boolean(this.decrypt(row)); } catch { return false; }
  }

  private view(row: ConnectionRow): ModelConnection {
    const pricing = rowPricing(row);
    return {
      id: row.id,
      endpointId: 'model_ep_' + createHash('sha256').update(row.endpoint).digest('hex').slice(0, 32),
      name: row.name, endpoint: row.endpoint, model: row.model, vision: row.vision,
      maxContextTokens: row.max_context_tokens, tokenBudget: row.token_budget, requestMaxTokens: row.request_max_tokens,
      ...(pricing ? { pricing } : {}),
      credentialConfigured: Boolean(row.api_key_encrypted), selectable: this.selectable(row), archived: row.archived, revision: row.revision,
      createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  private async row(db: Pool | PoolClient, orgId: string, connectionId: string, lock = false) {
    const { rows: [row] } = await db.query<ConnectionRow>(`SELECT * FROM cloud_model_connections WHERE org_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`,
      [orgId, id(connectionId)]);
    if (!row) throw missing();
    return row;
  }

  private updated(row: ConnectionRow, expectedRevision: number) {
    if (row.revision !== revision(expectedRevision)) throw stale();
    return row;
  }

  async list(principal: Principal): Promise<ModelConnection[]> {
    admin(principal);
    const { rows } = await this.pool.query<ConnectionRow>(`SELECT * FROM cloud_model_connections WHERE org_id=$1 ORDER BY archived, updated_at DESC, id`,
      [principal.orgId]);
    return rows.map(row => this.view(row));
  }

  async listSelectable(principal: Principal): Promise<ModelConnection[]> {
    return (await this.list(principal)).filter(row => row.selectable);
  }

  async hasSelectable(orgId: string): Promise<boolean> {
    const { rows } = await this.pool.query<ConnectionRow>(`SELECT * FROM cloud_model_connections
      WHERE org_id=$1 AND NOT archived AND api_key_encrypted IS NOT NULL`, [orgId]);
    return rows.some(row => this.selectable(row));
  }

  async get(principal: Principal, connectionId: string, db: Pool | PoolClient = this.pool, lock = false): Promise<ModelConnection> {
    admin(principal);
    return this.view(await this.row(db, principal.orgId, connectionId, lock));
  }

  async create(principal: Principal, input: ModelConnectionInput): Promise<ModelConnection> {
    admin(principal);
    const config = settings(input);
    const connection = { id: randomUUID(), org_id: principal.orgId, endpoint: this.policy.endpoint(text(input.endpoint, '模型地址', 2048)) };
    const key = this.encrypt(input.apiKey, connection);
    const { rows: [row] } = await this.pool.query<ConnectionRow>(`INSERT INTO cloud_model_connections
      (id,org_id,actor_id,name,endpoint,model,api_key_encrypted,vision,max_context_tokens,token_budget,request_max_tokens,
        input_cny_per_million,output_cny_per_million)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [connection.id, principal.orgId, principal.actorId, config.name, connection.endpoint, config.model, key, config.vision,
      config.maxContextTokens, config.tokenBudget, config.requestMaxTokens,
      config.pricing?.inputCnyPerMillion ?? null, config.pricing?.outputCnyPerMillion ?? null]);
    return this.view(row);
  }

  async patch(principal: Principal, connectionId: string, expectedRevision: number, input: Partial<ModelConnectionInput>): Promise<ModelConnection> {
    admin(principal);
    return this.transaction(async db => {
      const row = this.updated(await this.row(db, principal.orgId, connectionId, true), expectedRevision);
      const config = settings(input, row);
      const endpoint = input.endpoint === undefined ? row.endpoint : this.policy.endpoint(text(input.endpoint, '模型地址', 2048));
      if (row.api_key_encrypted && endpoint !== row.endpoint && input.apiKey === undefined) {
        throw new AppError('model_endpoint_credential_required', '更换模型地址时，请清除或重新录入模型 API 凭据。', 400);
      }
      const key = input.apiKey === undefined ? row.api_key_encrypted : this.encrypt(input.apiKey, { ...row, endpoint });
      const { rows: [updated] } = await db.query<ConnectionRow>(`UPDATE cloud_model_connections SET name=$3,endpoint=$4,
        model=$5,api_key_encrypted=$6,vision=$7,max_context_tokens=$8,token_budget=$9,request_max_tokens=$10,
        input_cny_per_million=$11,output_cny_per_million=$12,
        revision=revision+1,updated_at=clock_timestamp() WHERE org_id=$1 AND id=$2 RETURNING *`,
        [principal.orgId, row.id, config.name, endpoint, config.model, key, config.vision, config.maxContextTokens, config.tokenBudget,
          config.requestMaxTokens, config.pricing?.inputCnyPerMillion ?? null, config.pricing?.outputCnyPerMillion ?? null]);
      return this.view(updated);
    });
  }

  async archive(principal: Principal, connectionId: string, expectedRevision: number, archived = true): Promise<ModelConnection> {
    admin(principal);
    boolean(archived, '归档状态');
    return this.transaction(async db => {
      const row = this.updated(await this.row(db, principal.orgId, connectionId, true), expectedRevision);
      if (row.archived === archived) return this.view(row);
      const { rows: [updated] } = await db.query<ConnectionRow>(`UPDATE cloud_model_connections SET archived=$3,
        revision=revision+1,updated_at=clock_timestamp() WHERE org_id=$1 AND id=$2 RETURNING *`, [principal.orgId, row.id, archived]);
      return this.view(updated);
    });
  }

  async delete(principal: Principal, connectionId: string, expectedRevision: number): Promise<void> {
    admin(principal);
    await this.transaction(async db => {
      const row = this.updated(await this.row(db, principal.orgId, connectionId, true), expectedRevision);
      await db.query('DELETE FROM cloud_model_connections WHERE org_id=$1 AND id=$2', [principal.orgId, row.id]);
    });
  }

  /** Worker-only capability derived from the durable organization's configuration. */
  async resolveForRun(orgId: string, connectionId: string, expectedRevision?: number): Promise<ResolvedModelConnection> {
    const row = await this.row(this.pool, orgId, connectionId);
    if (expectedRevision !== undefined) this.updated(row, expectedRevision);
    if (row.archived || !row.api_key_encrypted) throw missing();
    const url = this.policy.endpoint(row.endpoint);
    const key = this.decrypt(row);
    const current = async () => Boolean((await this.pool.query(`SELECT 1 FROM cloud_model_connections
      WHERE org_id=$1 AND id=$2 AND revision=$3 AND endpoint=$4 AND NOT archived AND api_key_encrypted IS NOT NULL`,
    [orgId, row.id, row.revision, url])).rowCount);
    const pricing = rowPricing(row);
    return { id: row.id, revision: row.revision, name: row.name, url, key, model: row.model, vision: row.vision,
      ...(pricing ? { pricing } : {}),
      maxContextTokens: row.max_context_tokens, tokenBudget: row.token_budget, requestMaxTokens: row.request_max_tokens,
      fetchImpl: this.policy.guardedFetch(url, key, current) };
  }
}
