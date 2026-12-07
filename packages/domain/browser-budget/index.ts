import type { Pool, PoolClient } from 'pg';
import { MAX_WORKSPACE_BROWSER_CENTIPOINTS } from '../../contracts/browser-budget.ts';
import type { BrowserBudgetQuote, WorkspaceBrowserBudget } from '../../contracts/browser-budget.ts';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';

type SettingRow = { centipoint_limit: string | null; revision: number; updated_at: Date | null };
type BudgetRow = SettingRow & { month: string; settled_centipoints: string; reserved_centipoints: string; unpriced_runs: number };
type Scope = { orgId: string; createKey: string; createdAt: Date | string };

async function lockWorkspace(db: PoolClient, orgId: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`cloud_workspace_browser_budget:${orgId}`]);
}

async function readBudget(db: Pool | PoolClient, orgId: string): Promise<WorkspaceBrowserBudget> {
  const { rows: [row] } = await db.query<BudgetRow>(`WITH period AS (
    SELECT date_trunc('month',clock_timestamp() AT TIME ZONE 'UTC')::date AS month
  )
  SELECT to_char(period.month,'YYYY-MM') AS month, s.centipoint_limit::text, coalesce(s.revision,0) AS revision, s.updated_at,
    coalesce(m.settled_centipoints,0)::text AS settled_centipoints, coalesce(m.reserved_centipoints,0)::text AS reserved_centipoints,
    coalesce(m.unpriced_runs,0) AS unpriced_runs
  FROM period LEFT JOIN cloud_workspace_browser_budget s ON s.org_id=$1
    LEFT JOIN cloud_workspace_browser_budget_months m ON m.org_id=$1 AND m.month=period.month`, [orgId]);
  return {
    month: row.month, limitCentipoints: row.centipoint_limit === null ? null : Number(row.centipoint_limit),
    settledCentipoints: Number(row.settled_centipoints), reservedCentipoints: Number(row.reserved_centipoints),
    unpricedRuns: row.unpriced_runs, revision: row.revision, updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

function exhausted() {
  return new AppError('workspace_browser_budget_exhausted', '工作区当月百智云积分预算不足，请联系管理员调整额度。', 429);
}

function unpriced() {
  return new AppError('workspace_browser_budget_unpriced', '当前报价或当月在途费用无法确认，请先核对账单及出口计价。', 409);
}

export class BrowserBudgetStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async get(orgId: string): Promise<WorkspaceBrowserBudget> {
    return readBudget(this.pool, orgId);
  }

  async set(principal: Principal, expectedRevision: number, limitCentipoints: number | null): Promise<WorkspaceBrowserBudget> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '仅管理员可调整工作区百智云积分预算。', 403);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
        limitCentipoints !== null && (!Number.isSafeInteger(limitCentipoints) || limitCentipoints < 0 ||
          limitCentipoints > MAX_WORKSPACE_BROWSER_CENTIPOINTS)) {
      throw new AppError('invalid_args', '工作区百智云积分预算或版本无效。', 400);
    }
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await lockWorkspace(db, principal.orgId);
      const { rows: [current] } = await db.query<SettingRow>(`SELECT centipoint_limit::text,revision,updated_at
        FROM cloud_workspace_browser_budget WHERE org_id=$1`, [principal.orgId]);
      const previousLimit = current?.centipoint_limit == null ? null : Number(current.centipoint_limit);
      const previousRevision = current?.revision ?? 0;
      if (previousRevision !== expectedRevision) {
        throw new AppError('workspace_browser_budget_revision_conflict', '工作区百智云积分预算已更新，请刷新后重试。', 409);
      }
      if (previousLimit !== limitCentipoints) {
        const revision = previousRevision + 1;
        await db.query(`INSERT INTO cloud_workspace_browser_budget (org_id,centipoint_limit,revision) VALUES ($1,$2,$3)
          ON CONFLICT (org_id) DO UPDATE SET centipoint_limit=EXCLUDED.centipoint_limit,revision=EXCLUDED.revision,
            updated_at=clock_timestamp()`, [principal.orgId, limitCentipoints, revision]);
        await db.query(`INSERT INTO cloud_operations_audit (org_id,actor_id,action,detail)
          VALUES ($1,$2,'browser.budget.updated',$3)`, [principal.orgId, principal.actorId,
          JSON.stringify({ previousLimit, limit: limitCentipoints, previousRevision, revision })]);
      }
      const result = await readBudget(db, principal.orgId);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
  }
}

const resourceId = /^[A-Za-z0-9_-]{1,160}$/;
const version = /^[A-Za-z0-9_.:-]{1,160}$/;

function validQuote(quote: BrowserBudgetQuote): boolean {
  return Number.isSafeInteger(quote.estimateCentipoints) && quote.estimateCentipoints >= 0 &&
    typeof quote.egressLineId === 'string' && resourceId.test(quote.egressLineId) &&
    typeof quote.pricingVersion === 'string' && version.test(quote.pricingVersion) &&
    (quote.egressPricingVersion === undefined || typeof quote.egressPricingVersion === 'string' && version.test(quote.egressPricingVersion));
}

async function addHold(db: PoolClient, scope: Scope, month: string, egressLineId: string | null, quote?: BrowserBudgetQuote) {
  await db.query(`INSERT INTO cloud_workspace_browser_budget_months (org_id,month,reserved_centipoints,unpriced_runs)
    VALUES ($1,$2,$3,$4) ON CONFLICT (org_id,month) DO UPDATE
    SET reserved_centipoints=cloud_workspace_browser_budget_months.reserved_centipoints+EXCLUDED.reserved_centipoints,
      unpriced_runs=cloud_workspace_browser_budget_months.unpriced_runs+EXCLUDED.unpriced_runs`,
    [scope.orgId, month, quote?.estimateCentipoints ?? 0, quote ? 0 : 1]);
  await db.query(`INSERT INTO cloud_workspace_browser_budget_runs
    (create_key,org_id,month,estimate_centipoints,egress_line_id,pricing_version,egress_pricing_version)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [scope.createKey, scope.orgId, month, quote?.estimateCentipoints ?? null,
    egressLineId, quote?.pricingVersion ?? null, quote?.egressPricingVersion ?? null]);
}

/** Called under the task lock in the same transaction as the first dispatch marker. */
export async function reserveBrowserBudget(db: PoolClient, scope: Scope, originalEgress: string | null,
  quote?: BrowserBudgetQuote, quoteBindsEgress = true): Promise<string | null> {
  await lockWorkspace(db, scope.orgId);
  const budget = await readBudget(db, scope.orgId);
  if (budget.limitCentipoints === 0) throw exhausted();
  if (quote && (!validQuote(quote) || originalEgress !== null && originalEgress !== quote.egressLineId)) throw unpriced();
  if (budget.limitCentipoints !== null) {
    if (!quote || !quoteBindsEgress || budget.unpricedRuns > 0) throw unpriced();
    if (BigInt(budget.settledCentipoints) + BigInt(budget.reservedCentipoints) + BigInt(quote.estimateCentipoints) >
        BigInt(budget.limitCentipoints)) throw exhausted();
  }
  const egressLineId = quote?.egressLineId ?? originalEgress;
  await addHold(db, scope, `${budget.month}-01`, egressLineId, quote);
  return egressLineId;
}

/** Explicit proof of no creation allows another admission under the same key and fresh UTC pricing. */
export async function voidBrowserBudget(db: PoolClient, scope: Scope): Promise<void> {
  await lockWorkspace(db, scope.orgId);
  await db.query(`WITH removed AS (
    DELETE FROM cloud_workspace_browser_budget_runs WHERE create_key=$1 AND org_id=$2 AND settled_centipoints IS NULL
    RETURNING org_id,month,estimate_centipoints
  )
  UPDATE cloud_workspace_browser_budget_months m
  SET reserved_centipoints=m.reserved_centipoints-coalesce(r.estimate_centipoints,0),
    unpriced_runs=m.unpriced_runs-CASE WHEN r.estimate_centipoints IS NULL THEN 1 ELSE 0 END
  FROM removed r WHERE m.org_id=r.org_id AND m.month=r.month`, [scope.createKey, scope.orgId]);
}

/** Legacy/existing runs which reappear with quoted intent missing still count until accounted. */
export async function accountBrowserBudget(db: PoolClient, scope: Scope, egressLineId: string | null,
  actualCentipoints?: number): Promise<void> {
  await lockWorkspace(db, scope.orgId);
  const existing = await db.query(`SELECT 1 FROM cloud_workspace_browser_budget_runs WHERE create_key=$1 AND org_id=$2`,
    [scope.createKey, scope.orgId]);
  if (!existing.rowCount) {
    const { rows: [period] } = await db.query<{ month: string }>(`SELECT to_char($1::timestamptz AT TIME ZONE 'UTC','YYYY-MM') AS month`,
      [scope.createdAt]);
    await addHold(db, scope, `${period.month}-01`, egressLineId);
  }
  if (actualCentipoints === undefined) return;
  await db.query(`WITH accounted AS (
    UPDATE cloud_workspace_browser_budget_runs SET settled_centipoints=$3
    WHERE create_key=$1 AND org_id=$2 AND settled_centipoints IS NULL
    RETURNING org_id,month,estimate_centipoints,settled_centipoints
  )
  UPDATE cloud_workspace_browser_budget_months m
  SET settled_centipoints=m.settled_centipoints+r.settled_centipoints,
    reserved_centipoints=m.reserved_centipoints-coalesce(r.estimate_centipoints,0),
    unpriced_runs=m.unpriced_runs-CASE WHEN r.estimate_centipoints IS NULL THEN 1 ELSE 0 END
  FROM accounted r WHERE m.org_id=r.org_id AND m.month=r.month`, [scope.createKey, scope.orgId, actualCentipoints]);
}

export async function assertFreeBrowserEgressSwitch(db: PoolClient, orgId: string, quotedAdditionalFee: number | undefined): Promise<void> {
  await lockWorkspace(db, orgId);
  const { rows: [row] } = await db.query<{ capped: boolean }>(`SELECT centipoint_limit IS NOT NULL AS capped
    FROM cloud_workspace_browser_budget WHERE org_id=$1`, [orgId]);
  if (row?.capped && quotedAdditionalFee !== 0) {
    throw new AppError('workspace_browser_budget_egress_unpriced', '工作区启用百智云积分预算时，仅允许切换至已确认无附加费的出口。', 409);
  }
}
