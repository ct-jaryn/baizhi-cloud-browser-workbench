import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { AppError } from '../../../contracts/index.ts';
import type { Principal } from '../../../contracts/index.ts';
import { writingPresetFields } from '../writing-preset-schema.ts';
import { builtinWritingPresets, snapshotWritingPreset, writingPresetPlatforms } from '../writing-presets.ts';
import type { WritingPreset, WritingPresetSnapshot } from '../writing-presets.ts';
import { authorizeManagerWrite } from './store.ts';

const presetId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_:-]{0,99}$/);
const accountId = z.uuid().transform(id => id.toLowerCase());
const revision = z.number().int().min(1).max(2147483647);
const change = { configRevision: z.number().int().min(0).max(2147483646), requestId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/) };

export const writingPresetChoice = z.strictObject({ id: presetId, revision }).nullable().optional();
export const updateWritingPresetInput = z.discriminatedUnion('action', [
  z.strictObject({ ...change, action: z.literal('save'), rule: writingPresetFields.safeExtend({ id: presetId.optional() }) }),
  z.strictObject({ ...change, action: z.enum(['reset', 'delete']), ruleId: presetId }),
  z.strictObject({ ...change, action: z.literal('default'), scope: z.enum(['platform','account']), scopeId: presetId, ruleId: presetId.nullable() }),
]);

type Config = { revision: number; rules: Record<string, WritingPreset>; platform_defaults: Record<string, string>; account_defaults: Record<string, string> };
type Writer = Pool | PoolClient;
type Account = { platform_id: string; archived: boolean };
const platformIds = new Set(writingPresetPlatforms.map(platform => platform.id));
const storedRuleLimit = 200;
const issue = (code: string, message: string) => new AppError(code, message, 409);
const missing = () => new AppError('writing_preset_not_found', '未找到原写作预设。', 404);
const accountMissing = () => new AppError('publishing_not_found', '未找到当前工作区的发布账号。', 404);

function requireAdmin(principal: Principal) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '写作预设由工作台管理员管理。', 403);
}

function own<T>(values: Record<string, T>, id: string): T | undefined {
  return Object.hasOwn(values, id) ? values[id] : undefined;
}

function builtinCatalog() {
  return new Map(builtinWritingPresets().map(rule => [rule.id, rule]));
}

function effectiveCatalog(state: Config) {
  const rules = builtinCatalog();
  for (const rule of Object.values(state.rules).sort((a, b) => a.id.localeCompare(b.id))) rules.set(rule.id, rule);
  return rules;
}

function view(state: Config) {
  return { revision: state.revision, platforms: writingPresetPlatforms,
    rules: [...effectiveCatalog(state).values()], platformDefaults: state.platform_defaults, accountDefaults: state.account_defaults };
}

async function readConfig(db: Writer, orgId: string): Promise<Config> {
  const { rows: [state] } = await db.query<Config>(`SELECT revision,rules,platform_defaults,account_defaults
    FROM publishing_writing_preset_configs WHERE org_id=$1`, [orgId]);
  return state ?? { revision: 0, rules: {}, platform_defaults: {}, account_defaults: {} };
}

async function readAccount(db: PoolClient, orgId: string, value: string) {
  const id = accountId.safeParse(value);
  if (!id.success) throw accountMissing();
  const { rows: [account] } = await db.query<Account>('SELECT platform_id,archived FROM publishing_accounts WHERE org_id=$1 AND id=$2 FOR SHARE',
    [orgId, id.data]);
  if (!account) throw accountMissing();
  return { id: id.data, ...account };
}

function expectUnreferenced(state: Config, id: string) {
  if (Object.values(state.platform_defaults).includes(id) || Object.values(state.account_defaults).includes(id)) {
    throw issue('writing_preset_in_use', '此写作预设仍是平台或账号默认项，请先更换或清除。');
  }
}

function expectEnabled(rule: WritingPreset, platformId: string) {
  if (!rule.enabled) throw issue('writing_preset_disabled', '所选写作预设已停用。');
  if (rule.platformId !== platformId) throw issue('writing_preset_platform_mismatch', '写作预设与目标平台不一致。');
}

function storeRule(state: Config, rule: WritingPreset) {
  if (!rule.builtin && !own(state.rules, rule.id) && Object.values(state.rules).filter(previous => !previous.builtin).length >= storedRuleLimit) {
    throw issue('writing_preset_limit', '工作区最多保存 200 个自定义写作预设。');
  }
  state.rules[rule.id] = rule;
}

export class PublishingWritingPresets {
  private readonly pool: Pool;

  constructor(pool: Pool) { this.pool = pool; }

  async get(principal: Principal) {
    requireAdmin(principal);
    return view(await readConfig(this.pool, principal.orgId));
  }

  async update(principal: Principal, input: z.input<typeof updateWritingPresetInput>) {
    requireAdmin(principal);
    const options = updateWritingPresetInput.parse(input);
    const hash = createHash('sha256').update(JSON.stringify(options)).digest('hex');
    const db = await this.pool.connect();
    const { orgId, actorId } = principal;
    try {
      await db.query('BEGIN');
      await authorizeManagerWrite(db, principal);
      const state = await readConfig(db, orgId);
      const { rows: [prior] } = await db.query<{ payload_hash: string }>(`SELECT payload_hash
        FROM publishing_writing_preset_requests WHERE org_id=$1 AND actor_id=$2 AND request_id=$3`, [orgId, actorId, options.requestId]);
      if (prior) {
        if (prior.payload_hash !== hash) throw issue('idempotency_conflict', '原请求编号已用于其它写作预设修改。');
      } else {
        if (state.revision !== options.configRevision) throw issue('writing_preset_revision_changed', '写作预设已变化，请刷新后再编辑。');
        await this.apply(db, orgId, state, options);
        state.revision++;
        await db.query(`INSERT INTO publishing_writing_preset_configs(org_id,revision,rules,platform_defaults,account_defaults)
          VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb) ON CONFLICT(org_id) DO UPDATE SET revision=excluded.revision,
          rules=excluded.rules,platform_defaults=excluded.platform_defaults,account_defaults=excluded.account_defaults,updated_at=clock_timestamp()`,
        [orgId, state.revision, JSON.stringify(state.rules), JSON.stringify(state.platform_defaults), JSON.stringify(state.account_defaults)]);
        await db.query(`INSERT INTO publishing_writing_preset_requests(org_id,actor_id,request_id,payload_hash) VALUES($1,$2,$3,$4)`,
          [orgId, actorId, options.requestId, hash]);
      }
      await db.query('COMMIT');
      return view(state);
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { db.release(); }
  }

  private async apply(db: PoolClient, orgId: string, state: Config, options: z.infer<typeof updateWritingPresetInput>) {
    const catalog = effectiveCatalog(state);
    switch (options.action) {
      case 'save': {
        const { id, templateId, ...fields } = options.rule;
        const current = id ? catalog.get(id) : undefined;
        if (id && !current) throw missing();
        if (current && current.platformId !== fields.platformId) throw issue('writing_preset_platform_mismatch', '已有写作预设必须保留原平台。');
        if (current?.builtin && templateId && templateId !== current.id) {
          throw issue('writing_preset_template_mismatch', '内置写作预设必须保留其原模板。');
        }
        if (current && !fields.enabled) expectUnreferenced(state, current.id);
        storeRule(state, { ...fields, ...(!current?.builtin && templateId ? { templateId } : {}),
          id: current?.id ?? `custom:${randomUUID()}`, builtin: current?.builtin ?? false,
          revision: (current?.revision ?? 0) + 1 });
        return;
      }
      case 'reset': {
        const builtin = builtinCatalog().get(options.ruleId);
        if (!builtin) throw issue('writing_preset_not_builtin', '只有内置写作预设可以恢复默认值。');
        if (!builtin.enabled) expectUnreferenced(state, builtin.id);
        storeRule(state, { ...builtin, revision: (catalog.get(builtin.id) ?? builtin).revision + 1 });
        return;
      }
      case 'delete': {
        const rule = catalog.get(options.ruleId);
        if (!rule) throw missing();
        if (rule.builtin) throw issue('writing_preset_builtin', '内置写作预设可以停用或恢复。');
        expectUnreferenced(state, rule.id);
        delete state.rules[rule.id];
        return;
      }
      case 'default': {
        const account = options.scope === 'account' ? await readAccount(db, orgId, options.scopeId) : undefined;
        const platformId = account?.platform_id ?? options.scopeId;
        if (!platformIds.has(platformId)) throw issue('writing_preset_platform_mismatch', '此平台没有可用的写作预设。');
        const defaults = account ? state.account_defaults : state.platform_defaults;
        const scopeId = account?.id ?? platformId;
        if (options.ruleId === null) { delete defaults[scopeId]; return; }
        if (account?.archived) throw issue('publishing_account_archived', '请启用发布账号后再设置默认写作预设。');
        const rule = catalog.get(options.ruleId);
        if (!rule) throw missing();
        expectEnabled(rule, platformId);
        defaults[scopeId] = rule.id;
        return;
      }
    }
  }

  /** Resolve within the caller's publishing transaction and its organization lock. */
  async resolve(principal: Principal, scope: { accountId: string; platformId: string; choice?: z.input<typeof writingPresetChoice> },
    client: PoolClient): Promise<WritingPresetSnapshot | undefined> {
    requireAdmin(principal);
    const choice = writingPresetChoice.parse(scope.choice);
    const account = await readAccount(client, principal.orgId, scope.accountId);
    if (account.archived) throw issue('publishing_account_archived', '所选发布账号已停用。');
    if (account.platform_id !== scope.platformId) throw issue('writing_preset_platform_mismatch', '写作预设与发布账号的平台不一致。');
    if (choice === null) return undefined;
    const state = await readConfig(client, principal.orgId);
    const id = choice?.id ?? own(state.account_defaults, account.id) ?? own(state.platform_defaults, scope.platformId);
    if (!id) return undefined;
    const rule = effectiveCatalog(state).get(id);
    if (!rule) throw missing();
    if (choice && rule.revision !== choice.revision) {
      throw issue('writing_preset_changed', '所选写作预设版本已变化，请刷新后重新选择。');
    }
    expectEnabled(rule, scope.platformId);
    return snapshotWritingPreset(rule);
  }
}
