import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';

import type { BrowserSearchEngine } from '../../contracts/internal-browser-search.ts';
export type { BrowserSearchEngine } from '../../contracts/internal-browser-search.ts';
export type BrowserSearchSettings = {
  enabled: boolean;
  engine: BrowserSearchEngine;
  revision: number;
  updatedAt: string | null;
};

type SearchSettingsUpdate = Pick<BrowserSearchSettings, 'enabled' | 'engine'> & { expectedRevision: number };
type SettingsRow = Pick<BrowserSearchSettings, 'enabled' | 'engine' | 'revision'> & { updated_at: Date };

function view(row: SettingsRow | undefined): BrowserSearchSettings {
  if (!row) return { enabled: false, engine: 'bing', revision: 0, updatedAt: null };
  return { enabled: row.enabled, engine: row.engine, revision: row.revision, updatedAt: row.updated_at.toISOString() };
}

export async function lockBrowserSearchSettings(db: PoolClient, orgId: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`cloud_workspace_browser_search:${orgId}`]);
}

export async function readBrowserSearchSettings(db: Pool | PoolClient, orgId: string): Promise<BrowserSearchSettings> {
  const { rows: [row] } = await db.query<SettingsRow>(`SELECT enabled,engine,revision,updated_at
    FROM cloud_workspace_browser_search WHERE org_id=$1`, [orgId]);
  return view(row);
}

export class BrowserSearchSettingsStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  get(orgId: string): Promise<BrowserSearchSettings> {
    return readBrowserSearchSettings(this.pool, orgId);
  }

  async update(principal: Principal, { enabled, engine, expectedRevision }: SearchSettingsUpdate): Promise<BrowserSearchSettings> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '工作区联网搜索由管理员设置。', 403);
    if (typeof enabled !== 'boolean' || engine !== 'bing' && engine !== 'baidu' ||
        !Number.isInteger(expectedRevision) || expectedRevision < 0 || expectedRevision > 2_147_483_647) {
      throw new AppError('invalid_args', '工作区联网搜索设置或版本无效。', 400);
    }

    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await lockBrowserSearchSettings(db, principal.orgId);
      const current = await readBrowserSearchSettings(db, principal.orgId);
      if (current.revision !== expectedRevision) {
        throw new AppError('workspace_browser_search_changed', '工作区联网搜索设置已更新，请刷新后重试。', 409);
      }

      let result = current;
      if (current.enabled !== enabled || current.engine !== engine) {
        const revision = current.revision + 1;
        const { rows: [saved] } = await db.query<SettingsRow>(`INSERT INTO cloud_workspace_browser_search (org_id,enabled,engine,revision)
          VALUES ($1,$2,$3,$4) ON CONFLICT (org_id) DO UPDATE SET enabled=EXCLUDED.enabled,engine=EXCLUDED.engine,
          revision=EXCLUDED.revision,updated_at=clock_timestamp() RETURNING enabled,engine,revision,updated_at`,
        [principal.orgId, enabled, engine, revision]);
        await db.query(`INSERT INTO cloud_operations_audit (org_id,actor_id,action,detail) VALUES ($1,$2,'browser.search.updated',$3)`,
          [principal.orgId, principal.actorId, JSON.stringify({ previousEnabled: current.enabled, previousEngine: current.engine,
            previousRevision: current.revision, enabled, engine, revision })]);
        result = view(saved);
      }

      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
  }
}
