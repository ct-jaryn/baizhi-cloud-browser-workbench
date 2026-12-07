import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../contracts/index.ts';
import type { Principal } from '../../contracts/index.ts';
import type { DelegatedModelSelection, WorkspaceExternalModelSettings } from '../../contracts/external-model.ts';

type SettingsRow = { enabled: boolean; revision: number; updated_at: Date | string; model_id: string | null; model_revision: number | null };
export type ExternalModelSettingsUpdate = { enabled: boolean; expectedRevision: number; model?: DelegatedModelSelection | null };
export type DelegatedModelValidator = (principal: Principal, model: DelegatedModelSelection, client?: PoolClient) => Promise<void>;

const validRevision = (revision: number, min: number) => Number.isInteger(revision) && revision >= min && revision <= 2_147_483_647;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function view(row: SettingsRow | undefined, defaultEnabled: boolean): WorkspaceExternalModelSettings {
  if (!row) return { enabled: defaultEnabled, revision: 0, updatedAt: null };
  return { enabled: row.enabled, revision: row.revision, updatedAt: new Date(row.updated_at).toISOString(),
    ...(row.model_id && row.model_revision !== null ? { model: { id: row.model_id, revision: row.model_revision } } : {}) };
}

export async function lockExternalModelSettings(db: PoolClient, orgId: string): Promise<void> {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`cloud_workspace_external_model:${orgId}`]);
}

export async function readExternalModelSettings(db: Pool | PoolClient, orgId: string,
  defaultEnabled: boolean): Promise<WorkspaceExternalModelSettings> {
  const { rows: [row] } = await db.query<SettingsRow>(`SELECT enabled,revision,updated_at,model_id,model_revision
    FROM cloud_workspace_external_model WHERE org_id=$1`, [orgId]);
  return view(row, defaultEnabled);
}

export async function delegatedModelAvailable(principal: Principal, selection: DelegatedModelSelection | undefined,
  modelConfigured: boolean, validateModel?: DelegatedModelValidator, client?: PoolClient): Promise<boolean> {
  if (!selection) return modelConfigured;
  if (!validateModel) return false;
  try {
    await validateModel({ ...principal, role: 'admin' }, selection, client);
    return true;
  } catch (error) {
    if (error instanceof AppError && ['model_unavailable', 'model_connection_not_found', 'model_connection_changed'].includes(error.code)) return false;
    throw error;
  }
}

export class ExternalModelSettingsStore {
  private readonly pool: Pool;
  private readonly defaultEnabled: boolean;
  private readonly validateModel?: DelegatedModelValidator;

  constructor(pool: Pool, defaultEnabled = false, validateModel?: DelegatedModelValidator) {
    this.pool = pool;
    this.defaultEnabled = defaultEnabled;
    this.validateModel = validateModel;
  }

  get(orgId: string): Promise<WorkspaceExternalModelSettings> {
    return readExternalModelSettings(this.pool, orgId, this.defaultEnabled);
  }

  async update(principal: Principal, { enabled, expectedRevision, model }: ExternalModelSettingsUpdate): Promise<WorkspaceExternalModelSettings> {
    if (principal.role !== 'admin') throw new AppError('permission_denied', '仅工作区管理员可允许外部模型委托。', 403);
    if (typeof enabled !== 'boolean' || !validRevision(expectedRevision, 0) || model != null &&
        (typeof model.id !== 'string' || !uuid.test(model.id) || !validRevision(model.revision, 1))) {
      throw new AppError('invalid_args', '工作区外部模型授权或版本无效。', 400);
    }

    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await lockExternalModelSettings(db, principal.orgId);
      const current = await readExternalModelSettings(db, principal.orgId, this.defaultEnabled);
      if (current.revision !== expectedRevision) {
        throw new AppError('workspace_external_model_changed', '工作区外部模型授权已更新，请刷新后重试。', 409);
      }

      const selected = model === undefined ? current.model : model && { id: model.id.toLowerCase(), revision: model.revision };
      const modelChanged = current.model?.id !== selected?.id || current.model?.revision !== selected?.revision;
      if (selected && (modelChanged || enabled && !current.enabled)) {
        if (!this.validateModel) throw new AppError('model_unavailable', '所选工作区模型当前不可用。', 409);
        await this.validateModel(principal, selected, db);
      }
      let result = current;
      if (current.enabled !== enabled || modelChanged) {
        const revision = current.revision + 1;
        const { rows: [saved] } = await db.query<SettingsRow>(`INSERT INTO cloud_workspace_external_model
          (org_id,enabled,revision,model_id,model_revision) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (org_id) DO UPDATE SET enabled=EXCLUDED.enabled,revision=EXCLUDED.revision,model_id=EXCLUDED.model_id,
          model_revision=EXCLUDED.model_revision,updated_at=clock_timestamp() RETURNING enabled,revision,updated_at,model_id,model_revision`,
          [principal.orgId, enabled, revision, selected?.id ?? null, selected?.revision ?? null]);
        await db.query(`INSERT INTO cloud_operations_audit (org_id,actor_id,action,detail)
          VALUES ($1,$2,'external.model.updated',$3)`, [principal.orgId, principal.actorId,
          JSON.stringify({ previousEnabled: current.enabled, previousRevision: current.revision, enabled, revision,
            ...(modelChanged ? { previousModel: current.model ?? null, model: selected ?? null } : {}) })]);
        result = view(saved, this.defaultEnabled);
      }

      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
  }
}
