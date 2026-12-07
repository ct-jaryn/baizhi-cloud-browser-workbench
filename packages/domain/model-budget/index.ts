import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import { MAX_WORKSPACE_MODEL_TOKEN_BUDGET } from '../../contracts/model-budget.ts';
import type { WorkspaceModelBudget } from '../../contracts/model-budget.ts';
import { isModelUnitPrice, normalizeModelCny } from '../../contracts/model-pricing.ts';
import type { ModelCostSummary } from '../../contracts/model-pricing.ts';
import { MODEL_REQUEST_PAGE_SIZE, modelRequestOutcomes, modelRequestReasons, modelRequestSources } from '../../contracts/model-requests.ts';
import type { ModelRequestContext, ModelRequestEntry, ModelRequestFinish, ModelRequestOutcome, ModelRequestPage,
  ModelRequestQuery, ModelRequestReason, ModelUsageReceipt } from '../../contracts/model-requests.ts';

type SettingRow = { token_limit: string | null; revision: number; updated_at: Date | null };
type BudgetRow = SettingRow & { month: string; reported_tokens: string; reserved_tokens: string };
type CostRow = { month: string; configured_requests: string; estimated_requests: string; estimated_cost_cny: string };
type RequestRow = {
  id: string; cursor: string; created_at: Date;
  source: ModelRequestContext['source']; model: string;
  connection_id: string | null; connection_revision: number | null; connection_name: string | null; task_id: string | null;
  estimated_tokens: string; reserved_tokens: string; outcome: ModelRequestOutcome;
  duration_ms: number | null; http_status: number | null; reason: ModelRequestReason | null;
  total_tokens: string | null; input_tokens: string | null; output_tokens: string | null;
  input_cny_per_million: string | null; output_cny_per_million: string | null; estimated_cost_cny: string | null;
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxInteger = 2_147_483_647;
const maxPostgresBigint = 9_223_372_036_854_775_807n;

function invalidRequestFields() {
  return new AppError('invalid_args', '模型调用记录的筛选条件或字段无效。', 400);
}

function requestLabel(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim() === value && value.length >= 1 && value.length <= maxLength * 2 &&
    !value.includes('\0') && value.isWellFormed() && Array.from(value).length <= maxLength;
}

function requestId(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}

function requestEntry(row: RequestRow): ModelRequestEntry {
  const { connection_id, connection_revision, connection_name, task_id, duration_ms, http_status, reason,
    total_tokens, input_tokens, output_tokens, input_cny_per_million, output_cny_per_million, estimated_cost_cny } = row;
  return {
    id: row.id, createdAt: row.created_at.toISOString(), source: row.source, model: row.model,
    ...(connection_id && connection_revision !== null ? { connection: { id: connection_id, revision: connection_revision,
      ...(connection_name === null ? {} : { name: connection_name }) } } : {}),
    ...(task_id === null ? {} : { taskId: task_id }),
    estimatedTokens: Number(row.estimated_tokens), reservedTokens: Number(row.reserved_tokens), outcome: row.outcome,
    ...(duration_ms === null ? {} : { durationMs: duration_ms }),
    ...(http_status === null ? {} : { httpStatus: http_status }),
    ...(reason === null ? {} : { reason }),
    ...(total_tokens === null ? {} : { usage: { totalTokens: Number(total_tokens),
      ...(input_tokens === null ? {} : { inputTokens: Number(input_tokens) }),
      ...(output_tokens === null ? {} : { outputTokens: Number(output_tokens) }) } }),
    ...(input_cny_per_million !== null && output_cny_per_million !== null ? { pricing: {
      inputCnyPerMillion: normalizeModelCny(input_cny_per_million), outputCnyPerMillion: normalizeModelCny(output_cny_per_million),
    } } : {}),
    ...(estimated_cost_cny === null ? {} : { estimatedCostCny: normalizeModelCny(estimated_cost_cny) }),
  };
}

function exhausted() {
  return new AppError('workspace_model_budget_exhausted', '工作区当月模型 Token 预算不足，请联系管理员调整额度。', 429);
}

function tokens(value: number, minimum: number) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new AppError('invalid_args', '模型 Token 数量无效。', 400);
  return value;
}

async function readBudget(db: Pool | PoolClient, orgId: string): Promise<WorkspaceModelBudget> {
  const { rows: [row] } = await db.query<BudgetRow>(`WITH period AS (
    SELECT date_trunc('month',clock_timestamp() AT TIME ZONE 'UTC')::date AS month
  )
  SELECT to_char(period.month,'YYYY-MM') AS month, s.token_limit::text, coalesce(s.revision,0) AS revision, s.updated_at,
    coalesce(m.reported_tokens,0)::text AS reported_tokens, coalesce(m.reserved_tokens,0)::text AS reserved_tokens
  FROM period LEFT JOIN cloud_workspace_model_budget s ON s.org_id=$1
    LEFT JOIN cloud_workspace_model_budget_months m ON m.org_id=$1 AND m.month=period.month`, [orgId]);
  return {
    month: row.month, limit: row.token_limit === null ? null : Number(row.token_limit),
    reportedTokens: Number(row.reported_tokens), reservedTokens: Number(row.reserved_tokens), revision: row.revision,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

export class ModelBudgetStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  private async withWorkspaceLock<T>(orgId: string, work: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`cloud_workspace_model_budget:${orgId}`]);
      const result = await work(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
  }

  async get(orgId: string): Promise<WorkspaceModelBudget> {
    return readBudget(this.pool, orgId);
  }

  async getCost(principal: Principal): Promise<ModelCostSummary> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '仅管理员可查看工作区模型费用。', 403);
    const { rows: [row] } = await this.pool.query<CostRow>(`WITH period AS (
        SELECT date_trunc('month',clock_timestamp() AT TIME ZONE 'UTC')::date AS month
      ) SELECT to_char(period.month,'YYYY-MM') AS month,coalesce(c.configured_requests,0)::text AS configured_requests,
        coalesce(c.estimated_requests,0)::text AS estimated_requests,coalesce(c.estimated_cost_cny,0)::text AS estimated_cost_cny
      FROM period LEFT JOIN cloud_workspace_model_cost_months c ON c.org_id=$1 AND c.month=period.month`, [principal.orgId]);
    return { month: row.month, configuredRequests: Number(row.configured_requests), estimatedRequests: Number(row.estimated_requests),
      estimatedCostCny: normalizeModelCny(row.estimated_cost_cny) };
  }

  async set(principal: Principal, expectedRevision: number, limit: number | null): Promise<WorkspaceModelBudget> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '仅管理员可调整工作区模型预算。', 403);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
        limit !== null && (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_WORKSPACE_MODEL_TOKEN_BUDGET)) {
      throw new AppError('invalid_args', '工作区模型 Token 预算或版本无效。', 400);
    }
    return this.withWorkspaceLock(principal.orgId, async db => {
      const { rows: [current] } = await db.query<SettingRow>(`SELECT token_limit::text,revision,updated_at
        FROM cloud_workspace_model_budget WHERE org_id=$1`, [principal.orgId]);
      const previousLimit = current?.token_limit != null ? Number(current.token_limit) : null;
      const previousRevision = current?.revision ?? 0;
      if (expectedRevision !== previousRevision) {
        throw new AppError('workspace_model_budget_revision_conflict', '工作区模型 Token 预算已更新，请刷新后重试。', 409);
      }
      if (limit !== previousLimit) {
        const revision = previousRevision + 1;
        await db.query(`INSERT INTO cloud_workspace_model_budget (org_id,token_limit,revision) VALUES ($1,$2,$3)
          ON CONFLICT (org_id) DO UPDATE SET token_limit=EXCLUDED.token_limit,revision=EXCLUDED.revision,
            updated_at=clock_timestamp()`, [principal.orgId, limit, revision]);
        await db.query(`INSERT INTO cloud_operations_audit (org_id,actor_id,action,detail)
          VALUES ($1,$2,'model.budget.updated',$3)`, [principal.orgId, principal.actorId,
          JSON.stringify({ previousLimit, limit, previousRevision, revision })]);
      }
      return readBudget(db, principal.orgId);
    });
  }

  async reserve(orgId: string, estimatedTokens: number, context?: ModelRequestContext): Promise<ModelUsageReceipt> {
    const estimated = tokens(estimatedTokens, 1);
    const id = randomUUID();
    if (context !== undefined && (!context || !modelRequestSources.includes(context.source) || !requestLabel(context.model, 512) ||
        context.taskId !== undefined && !requestId(context.taskId) || context.connection !== undefined && (!context.connection ||
          !requestId(context.connection.id) || !Number.isSafeInteger(context.connection.revision) ||
          context.connection.revision < 1 || context.connection.revision > maxInteger ||
          context.connection.name !== undefined && !requestLabel(context.connection.name, 240)))) throw invalidRequestFields();
    const pricing = context?.pricing;
    const inputPrice = pricing?.inputCnyPerMillion;
    const outputPrice = pricing?.outputCnyPerMillion;
    if (pricing !== undefined && (!context?.connection || !isModelUnitPrice(inputPrice) || !isModelUnitPrice(outputPrice))) {
      throw invalidRequestFields();
    }
    await this.withWorkspaceLock(orgId, async db => {
      const budget = await readBudget(db, orgId);
      if (budget.limit !== null && BigInt(budget.reportedTokens) + BigInt(budget.reservedTokens) + BigInt(estimated) > BigInt(budget.limit)) {
        throw exhausted();
      }
      const month = `${budget.month}-01`;
      await db.query(`INSERT INTO cloud_workspace_model_budget_months (org_id,month,reserved_tokens)
        VALUES ($1,$2,$3) ON CONFLICT (org_id,month) DO UPDATE
          SET reserved_tokens=cloud_workspace_model_budget_months.reserved_tokens+EXCLUDED.reserved_tokens`, [orgId, month, estimated]);
      await db.query(`INSERT INTO cloud_workspace_model_token_reservations (org_id,id,month,estimated_tokens)
        VALUES ($1,$2,$3,$4)`, [orgId, id, month, estimated]);
      if (pricing) await db.query(`INSERT INTO cloud_workspace_model_cost_months (org_id,month,configured_requests)
          VALUES ($1,$2,1) ON CONFLICT (org_id,month) DO UPDATE
          SET configured_requests=cloud_workspace_model_cost_months.configured_requests+1`, [orgId, month]);
      if (context) await db.query(`INSERT INTO cloud_workspace_model_requests
          (org_id,id,source,model,connection_id,connection_revision,connection_name,task_id,estimated_tokens,
            cost_month,input_cny_per_million,output_cny_per_million)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [orgId, id, context.source, context.model, context.connection?.id ?? null, context.connection?.revision ?? null,
          context.connection?.name ?? null, context.taskId ?? null, estimated, pricing ? month : null, inputPrice ?? null, outputPrice ?? null]);
    });
    return {
      record: async actual => this.settle(orgId, id, tokens(actual, 0)),
      release: () => this.settle(orgId, id, 0),
      ...(context ? { finish: (result: ModelRequestFinish) => this.finishRequest(orgId, id, result) } : {}),
    };
  }

  async listRequests(principal: Principal, query: ModelRequestQuery): Promise<ModelRequestPage> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '仅管理员可查看工作区模型调用记录。', 403);
    const { before, limit = MODEL_REQUEST_PAGE_SIZE, model, source, outcome } = query;
    if (!Number.isInteger(limit) || limit < 1 || limit > MODEL_REQUEST_PAGE_SIZE ||
        before !== undefined && (typeof before !== 'string' || !/^[1-9]\d{0,18}$/.test(before) || BigInt(before) > maxPostgresBigint) ||
        model !== undefined && !requestLabel(model, 512) ||
        source !== undefined && !modelRequestSources.includes(source) || outcome !== undefined && !modelRequestOutcomes.includes(outcome)) {
      throw invalidRequestFields();
    }
    const values: (number | string)[] = [principal.orgId];
    const conditions = ['r.org_id=$1'];
    if (source !== undefined) conditions.push(`r.source=$${values.push(source)}`);
    if (outcome !== undefined) conditions.push(`r.outcome=$${values.push(outcome)}`);
    if (model !== undefined) conditions.push(`r.model=$${values.push(model)}`);
    if (before !== undefined) conditions.push(`r.seq<$${values.push(before)}::bigint`);
    const { rows } = await this.pool.query<RequestRow>(`SELECT r.id,r.seq::text AS cursor,r.created_at,r.source,r.model,r.connection_id,
      r.connection_revision,r.connection_name,r.task_id,r.estimated_tokens,coalesce(q.estimated_tokens,0) AS reserved_tokens,
      r.outcome,r.duration_ms,r.http_status,r.reason,r.total_tokens,r.input_tokens,r.output_tokens,
      r.input_cny_per_million,r.output_cny_per_million,r.estimated_cost_cny
      FROM cloud_workspace_model_requests r LEFT JOIN cloud_workspace_model_token_reservations q ON q.org_id=r.org_id AND q.id=r.id
      WHERE ${conditions.join(' AND ')} ORDER BY r.seq DESC LIMIT $${values.push(limit + 1)}`, values);
    const page = rows.slice(0, limit);
    return { requests: page.map(requestEntry), ...(rows.length > limit ? { nextBefore: page.at(-1)!.cursor } : {}) };
  }

  private async finishRequest(orgId: string, id: string, result: ModelRequestFinish): Promise<void> {
    if (!result) throw invalidRequestFields();
    const { outcome, durationMs, httpStatus, reason, usage } = result;
    if (!modelRequestOutcomes.includes(outcome) || (outcome as ModelRequestOutcome) === 'pending' ||
        !Number.isInteger(durationMs) || durationMs < 0 || durationMs > maxInteger ||
        httpStatus !== undefined && (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) ||
        reason !== undefined && (typeof reason !== 'string' || !Object.hasOwn(modelRequestReasons, reason))) throw invalidRequestFields();
    if (usage !== undefined) {
      if (!usage) throw invalidRequestFields();
      const total = tokens(usage.totalTokens, 1);
      const input = usage.inputTokens === undefined ? undefined : tokens(usage.inputTokens, 0);
      const output = usage.outputTokens === undefined ? undefined : tokens(usage.outputTokens, 0);
      if (input !== undefined && input > total || output !== undefined && output > total ||
          input !== undefined && output !== undefined && input !== total - output) throw invalidRequestFields();
    }
    await this.pool.query(`WITH finished AS (
        UPDATE cloud_workspace_model_requests SET outcome=$3,duration_ms=$4,http_status=$5,reason=$6,
          total_tokens=$7,input_tokens=$8,output_tokens=$9,
          estimated_cost_cny=(input_cny_per_million*$8::bigint + output_cny_per_million*$9::bigint)*0.000001::numeric
        WHERE org_id=$1 AND id=$2 AND outcome='pending' RETURNING org_id,cost_month,estimated_cost_cny
      ) UPDATE cloud_workspace_model_cost_months c SET estimated_requests=c.estimated_requests+1,
        estimated_cost_cny=c.estimated_cost_cny+f.estimated_cost_cny
      FROM finished f WHERE c.org_id=f.org_id AND c.month=f.cost_month AND f.estimated_cost_cny IS NOT NULL`,
      [orgId, id, outcome, durationMs, httpStatus ?? null, reason ?? null, usage?.totalTokens ?? null,
        usage?.inputTokens ?? null, usage?.outputTokens ?? null]);
  }

  /** Finalize once. If the client lost a COMMIT response, a retry is harmless. */
  private async settle(orgId: string, id: string, actual: number): Promise<void> {
    await this.withWorkspaceLock(orgId, async db => {
      await db.query(`WITH reservation AS (
        DELETE FROM cloud_workspace_model_token_reservations WHERE org_id=$1 AND id=$2
        RETURNING org_id, month, estimated_tokens
      )
      UPDATE cloud_workspace_model_budget_months m
      SET reported_tokens=m.reported_tokens+$3::bigint, reserved_tokens=m.reserved_tokens-r.estimated_tokens
      FROM reservation r WHERE m.org_id=r.org_id AND m.month=r.month`, [orgId, id, actual]);
    });
  }
}
