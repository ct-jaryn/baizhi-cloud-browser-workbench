import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../contracts/index.ts';
import type { Principal } from '../contracts/index.ts';
import { accessScopes } from '../contracts/access-history.ts';
import type { AccessRequest, AccessScope, AccessStatus, BrowserObserverIdentity } from '../contracts/access-history.ts';

const browserKey = /^jaryn_key_[a-f0-9]{64}$/;
const browserToken = /^jaryn_agent_[a-f0-9]{64}$/;
const observerKey = /^jaryn_observer_key_[a-f0-9]{64}$/;
const observerToken = /^jaryn_observer_[a-f0-9]{64}$/;
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const ACTOR_PREFIX = 'external-';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const secret = (prefix: string) => prefix + randomBytes(32).toString('hex');

export interface EnrollmentKey { keyId: string; label: string; createdAt: string; scope?: AccessScope; revokedAt?: string }
export interface AccessPoll { requestId: string; status: AccessStatus; expiresAt: string; scope?: AccessScope }

type KeyRow = { id: string; org_id: string; label: string; scope: AccessScope; created_at: Date; revoked_at: Date | null };
type RequestRow = {
  id: string; key_id: string; org_id: string; name: string; status: AccessStatus; scope: AccessScope;
  created_at: Date; request_expires_at: Date; access_expires_at: Date | null;
  decided_at: Date | null; last_seen_at: Date | null; revoked_at: Date | null;
};
type Action = 'key.created' | 'key.revoked' | 'connection.requested' | 'connection.approved' | 'connection.rejected' | 'connection.revoked';

const requestProjection = `r.id, r.key_id, k.org_id, k.scope, r.name, r.created_at, r.request_expires_at,
  r.access_expires_at, r.decided_at, r.last_seen_at, coalesce(r.revoked_at, k.revoked_at) AS revoked_at,
  CASE WHEN k.revoked_at IS NOT NULL THEN 'revoked'
    WHEN r.status = 'pending' AND r.request_expires_at <= clock_timestamp() THEN 'expired'
    WHEN r.status = 'approved' AND r.access_expires_at <= clock_timestamp() THEN 'expired'
    ELSE r.status END AS status`;
const requestsJoin = 'FROM cloud_access_requests r JOIN cloud_enrollment_keys k ON k.id = r.key_id';

function scopedView(scope: AccessScope) {
  return scope === 'browser_observer' ? { scope } : {};
}

function tokenScope(value: string): AccessScope | undefined {
  if (typeof value !== 'string') return;
  if (browserToken.test(value)) return 'browser';
  if (observerToken.test(value)) return 'browser_observer';
}

function keyView(row: KeyRow): EnrollmentKey {
  return { keyId: row.id, label: row.label, createdAt: row.created_at.toISOString(), ...scopedView(row.scope),
    ...(row.revoked_at ? { revokedAt: row.revoked_at.toISOString() } : {}) };
}

function pollView(row: RequestRow): AccessPoll {
  return { requestId: row.id, status: row.status, expiresAt: (row.access_expires_at ?? row.request_expires_at).toISOString(),
    ...scopedView(row.scope) };
}

function requestView(row: RequestRow): AccessRequest {
  return { ...pollView(row), keyId: row.key_id, name: row.name, wasApproved: row.access_expires_at !== null, createdAt: row.created_at.toISOString(),
    ...(row.decided_at ? { decidedAt: row.decided_at.toISOString() } : {}),
    ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at.toISOString() } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at.toISOString() } : {}) };
}

function validText(value: string, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 120 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new AppError('invalid_args', `请输入 1 到 120 字符的${field}。`, 400);
  }
  return value.trim();
}

async function audit(client: PoolClient, orgId: string, actorId: string, action: Action, keyId: string, requestId?: string) {
  await client.query(`INSERT INTO cloud_access_audit (org_id, actor_id, action, key_id, request_id)
    VALUES ($1,$2,$3,$4,$5)`, [orgId, actorId, action, keyId, requestId]);
}

async function transact<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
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

// All mutating requests take the enrollment key lock before a connection row.
// Authentication takes a compatible shared key lock before renewing one row.
async function lockRequest(client: PoolClient, orgId: string, requestId: string): Promise<RequestRow | undefined> {
  const key = await client.query<KeyRow>(`SELECT k.* ${requestsJoin}
    WHERE k.org_id = $1 AND r.id = $2 FOR UPDATE OF k`, [orgId, requestId]);
  if (!key.rows.length) return undefined;
  const result = await client.query<RequestRow>(`SELECT ${requestProjection} ${requestsJoin}
    WHERE k.org_id = $1 AND r.id = $2`, [orgId, requestId]);
  return result.rows[0];
}

export class ExternalAccess {
  private pool: Pool;

  constructor(pool: Pool) { this.pool = pool; }

  async createKey(orgId: string, label: string, actorId = 'admin', scope: AccessScope = 'browser'): Promise<EnrollmentKey & { apiKey: string }> {
    const safeLabel = validText(label, '密钥名称');
    if (!accessScopes.includes(scope)) throw new AppError('invalid_args', '接入密钥的权限范围无效。', 400);
    const apiKey = secret(scope === 'browser' ? 'jaryn_key_' : 'jaryn_observer_key_');
    return transact(this.pool, async client => {
      const inserted = await client.query<KeyRow>(`INSERT INTO cloud_enrollment_keys (id, org_id, label, key_digest, scope)
        VALUES ($1,$2,$3,$4,$5) RETURNING id, org_id, label, scope, created_at, revoked_at`,
      [randomUUID(), orgId, safeLabel, digest(apiKey), scope]);
      const row = inserted.rows[0];
      await audit(client, orgId, actorId, 'key.created', row.id);
      return { ...keyView(row), apiKey };
    });
  }

  async listKeys(orgId: string): Promise<EnrollmentKey[]> {
    const result = await this.pool.query<KeyRow>(`SELECT id, org_id, label, scope, created_at, revoked_at FROM cloud_enrollment_keys
      WHERE org_id = $1 ORDER BY revoked_at NULLS FIRST, created_at DESC, id`, [orgId]);
    return result.rows.map(keyView);
  }

  async revokeKey(orgId: string, keyId: string, actorId = 'admin'): Promise<boolean> {
    if (!ID.test(keyId)) return false;
    return transact(this.pool, async client => {
      const key = await client.query<KeyRow>(`SELECT id, revoked_at FROM cloud_enrollment_keys
        WHERE org_id = $1 AND id = $2 FOR UPDATE`, [orgId, keyId]);
      if (!key.rows.length) return false;
      if (key.rows[0].revoked_at) return true;
      await client.query('UPDATE cloud_enrollment_keys SET revoked_at = clock_timestamp() WHERE id = $1', [keyId]);
      await client.query(`UPDATE cloud_access_requests SET status = 'revoked', revoked_at = clock_timestamp()
        WHERE key_id = $1 AND status IN ('pending','approved')`, [keyId]);
      await audit(client, orgId, actorId, 'key.revoked', keyId);
      return true;
    });
  }

  async request(apiKey: string, name: string): Promise<AccessPoll & { accessToken: string; status: 'pending' }> {
    const invalidKey = () => new AppError('invalid_api_key', '接入密钥无效或已撤销。', 401);
    if (typeof apiKey !== 'string') throw invalidKey();
    const scope = browserKey.test(apiKey) ? 'browser' : observerKey.test(apiKey) ? 'browser_observer' : undefined;
    if (!scope) throw invalidKey();
    const safeName = validText(name, '助手名称');
    return transact(this.pool, async client => {
      const keys = await client.query<KeyRow>(`SELECT id, org_id FROM cloud_enrollment_keys
        WHERE key_digest = $1 AND scope = $2 AND revoked_at IS NULL FOR UPDATE`, [digest(apiKey), scope]);
      const key = keys.rows[0];
      if (!key) throw invalidKey();
      const recent = await client.query<{ count: number }>(`SELECT count(*)::integer AS count FROM cloud_access_requests
        WHERE key_id = $1 AND request_expires_at > clock_timestamp()`, [key.id]);
      if (recent.rows[0].count >= 20) throw new AppError('access_requests_full', '接入申请过多，请稍后再试。', 429);
      const accessToken = secret(scope === 'browser' ? 'jaryn_agent_' : 'jaryn_observer_');
      const result = await client.query<RequestRow>(`INSERT INTO cloud_access_requests (id, key_id, name, token_digest)
        VALUES ($1,$2,$3,$4) RETURNING id, request_expires_at`, [randomUUID(), key.id, safeName, digest(accessToken)]);
      const row = result.rows[0];
      await audit(client, key.org_id, ACTOR_PREFIX + row.id, 'connection.requested', key.id, row.id);
      return { requestId: row.id, accessToken, status: 'pending', expiresAt: row.request_expires_at.toISOString(), ...scopedView(scope) };
    });
  }

  async poll(accessToken: string, requestId: string): Promise<AccessPoll | null> {
    const scope = tokenScope(accessToken);
    if (!scope || !ID.test(requestId)) return null;
    const result = await this.pool.query<RequestRow>(`SELECT ${requestProjection} ${requestsJoin}
      WHERE r.id = $1 AND r.token_digest = $2 AND k.scope = $3`, [requestId, digest(accessToken), scope]);
    return result.rows[0] ? pollView(result.rows[0]) : null;
  }

  async listRequests(orgId: string): Promise<AccessRequest[]> {
    const result = await this.pool.query<RequestRow>(`WITH requests AS (
      SELECT ${requestProjection} ${requestsJoin} WHERE k.org_id = $1
    ), history AS (
      SELECT * FROM requests WHERE status NOT IN ('pending','approved') ORDER BY created_at DESC, id LIMIT 200
    ), visible AS (
      SELECT * FROM requests WHERE status IN ('pending','approved') UNION ALL SELECT * FROM history
    ) SELECT * FROM visible ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, created_at DESC, id`, [orgId]);
    return result.rows.map(requestView);
  }

  async findTaskConnection(orgId: string, requestId: string): Promise<{ connection: AccessRequest; actorId: string } | null> {
    if (!ID.test(requestId)) return null;
    const { rows: [row] } = await this.pool.query<RequestRow>(`SELECT ${requestProjection} ${requestsJoin}
      WHERE k.org_id=$1 AND r.id=$2 AND r.access_expires_at IS NOT NULL AND k.scope='browser'`, [orgId, requestId]);
    return row ? { connection: requestView(row), actorId: ACTOR_PREFIX + row.id } : null;
  }

  async decide(orgId: string, requestId: string, approve: boolean, actorId = 'admin'): Promise<AccessRequest | null> {
    if (!ID.test(requestId)) return null;
    return transact(this.pool, async client => {
      const current = await lockRequest(client, orgId, requestId);
      if (!current) return null;
      const status = approve ? 'approved' : 'rejected';
      if (current.status === status) return requestView(current);
      if (current.status !== 'pending') return null;
      const result = await client.query<RequestRow>(`UPDATE cloud_access_requests SET status = $2, decided_at = statement_timestamp(),
        access_expires_at = CASE WHEN $2 = 'approved' THEN statement_timestamp() + interval '30 days' ELSE NULL END
        WHERE id = $1 AND request_expires_at > clock_timestamp() RETURNING *`, [requestId, status]);
      if (!result.rows.length) return null;
      await audit(client, orgId, actorId, approve ? 'connection.approved' : 'connection.rejected', current.key_id, requestId);
      return requestView({ ...result.rows[0], scope: current.scope });
    });
  }

  async authenticate(accessToken: string): Promise<Principal | undefined> {
    const identity = await this.#authenticate(accessToken, 'browser');
    return identity && { ...identity, role: 'external' };
  }

  authenticateBrowserObserver(accessToken: string): Promise<BrowserObserverIdentity | undefined> {
    return this.#authenticate(accessToken, 'browser_observer');
  }

  async #authenticate(accessToken: string, scope: AccessScope): Promise<BrowserObserverIdentity | undefined> {
    if (tokenScope(accessToken) !== scope) return;
    return transact(this.pool, async client => {
      const result = await client.query<RequestRow>(`SELECT r.id, k.org_id ${requestsJoin}
        WHERE r.token_digest = $1 AND r.status = 'approved' AND r.access_expires_at > clock_timestamp()
          AND k.scope = $2 AND k.revoked_at IS NULL FOR SHARE OF k`, [digest(accessToken), scope]);
      const row = result.rows[0];
      if (!row) return undefined;
      const updated = await client.query(`UPDATE cloud_access_requests
        SET last_seen_at = statement_timestamp(), access_expires_at = statement_timestamp() + interval '30 days'
        WHERE id = $1 AND status = 'approved' AND access_expires_at > clock_timestamp()`, [row.id]);
      if (updated.rowCount) return { orgId: row.org_id, actorId: ACTOR_PREFIX + row.id };
      return undefined;
    });
  }

  async isActiveActor(orgId: string, actorId: string): Promise<boolean> {
    const requestId = actorId.slice(ACTOR_PREFIX.length);
    if (!actorId.startsWith(ACTOR_PREFIX) || !ID.test(requestId)) return false;
    const result = await this.pool.query(`SELECT 1 ${requestsJoin} WHERE k.org_id = $1 AND r.id = $2
      AND r.status = 'approved' AND r.access_expires_at > clock_timestamp() AND k.scope = 'browser' AND k.revoked_at IS NULL`, [orgId, requestId]);
    return Boolean(result.rowCount);
  }

  async revokeConnection(orgId: string, requestId: string, actorId = 'admin', expectedKeyId?: string): Promise<boolean> {
    if (!ID.test(requestId)) return false;
    return transact(this.pool, async client => {
      const row = await lockRequest(client, orgId, requestId);
      if (!row?.access_expires_at || expectedKeyId && row.key_id !== expectedKeyId) return false;
      if (row.status === 'revoked') return true;
      await client.query("UPDATE cloud_access_requests SET status = 'revoked', revoked_at = clock_timestamp() WHERE id = $1", [requestId]);
      await audit(client, orgId, actorId, 'connection.revoked', row.key_id, requestId);
      return true;
    });
  }

  async sweep(): Promise<void> {
    await this.pool.query(`DELETE FROM cloud_access_requests WHERE
      coalesce(revoked_at, access_expires_at, decided_at, request_expires_at) < clock_timestamp() - interval '90 days'`);
    await this.pool.query(`DELETE FROM cloud_enrollment_keys k WHERE revoked_at < clock_timestamp() - interval '90 days'
      AND NOT EXISTS (SELECT 1 FROM cloud_access_requests r WHERE r.key_id = k.id)`);
    await this.pool.query("DELETE FROM cloud_access_audit WHERE created_at < clock_timestamp() - interval '90 days'");
  }
}
