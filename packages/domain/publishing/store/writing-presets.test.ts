import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { publishingPresetRoutes } from '../../../../apps/api/publishing-presets.ts';
import type { Principal } from '../../../contracts/index.ts';
import { migrate } from '../../../storage/index.ts';
import { builtinWritingPresets } from '../writing-presets.ts';
import type { WritingPreset } from '../writing-presets.ts';
import { authorizeManagerWrite } from './store.ts';
import { PublishingWritingPresets } from './writing-presets.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const skip = !connectionString && 'JARYN_TEST_DATABASE_URL 未配置';
const operator: Principal = { orgId: 'preset-fixture', actorId: 'fixture-operator', role: 'admin' };
const another: Principal = { ...operator, orgId: 'unrelated-workspace' };
const external: Principal = { ...operator, role: 'external' };
const builtin = builtinWritingPresets().find(rule => rule.id === 'csdn:0')!;
const alternative = builtinWritingPresets().find(rule => rule.id === 'csdn:1')!;
const otherPlatform = builtinWritingPresets().find(rule => rule.platformId === 'toutiao')!;
const fields = ({ id: _id, revision: _revision, builtin: _builtin, ...rest }: WritingPreset) => rest;
const check = { skip, timeout: 8000 };

async function fixture(t: TestContext) {
  const admin = new Pool({ connectionString, max: 1 });
  const schema = `preset_fixture_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const [pool, second] = [1, 2].map(() => new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` }));
  t.after(async () => {
    await Promise.all([pool.end(), second.end()]);
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await migrate(pool);
  const store = new PublishingWritingPresets(pool), concurrent = new PublishingWritingPresets(second);
  const accountId = randomUUID(), taskId = randomUUID(), jobId = randomUUID();
  await pool.query(`INSERT INTO cloud_tasks(id,org_id,actor_id,idempotency_key,title,goal,mode,status,profile_id)
    VALUES($1,$2,$3,$1::uuid::text,'账号夹具','账号夹具','external','done','preset-profile')`, [taskId, operator.orgId, operator.actorId]);
  await pool.query(`INSERT INTO cloud_jobs(id,task_id,kind,request_id,payload,status)
    VALUES($1,$2,'tool',$1::uuid::text,'{}','done')`, [jobId, taskId]);
  await pool.query(`INSERT INTO publishing_accounts(id,org_id,platform_id,platform_account_id,profile_id,display_name,identity_job_id,verified_at)
    VALUES($1,$2,'csdn','preset-author','preset-profile','原账号',$3,clock_timestamp())`, [accountId, operator.orgId, jobId]);
  const scope = { accountId, platformId: 'csdn' };
  async function resolve(options: Partial<Parameters<PublishingWritingPresets['resolve']>[1]> = {}, principal = operator) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await authorizeManagerWrite(client, principal);
      return await store.resolve(principal, { ...scope, ...options }, client);
    } finally { await client.query('ROLLBACK'); client.release(); }
  }
  return { pool, store, concurrent, accountId, resolve };
}

test('administrator catalog uses an organization revision and replays the same custom request across connections', check, async t => {
  const { pool, store, concurrent, resolve } = await fixture(t);
  const empty = await store.get(operator);
  assert.equal(empty.revision, 0);
  assert.deepEqual(empty.rules, builtinWritingPresets());
  await assert.rejects(store.get(external), { code: 'permission_denied' });
  const input = { action: 'save' as const, configRevision: 0, requestId: 'one-custom-id',
    rule: { ...fields(builtin), templateId: builtin.id, name: '工作区写法' } };
  const [written, replayed] = await Promise.all([store.update(operator, input), concurrent.update(operator, input)]);
  assert.deepEqual(replayed, written);
  assert.equal(written.revision, 1);
  const custom = written.rules.find(rule => !rule.builtin);
  assert.match(custom?.id ?? '', /^custom:[a-f0-9-]{36}$/);
  assert.equal(custom?.templateId, builtin.id);
  assert.match((await resolve({ choice: { id: custom!.id, revision: custom!.revision } }))?.guidance ?? '', /按前提、步骤、代码示例和验证/);
  assert.equal(written.rules.length, empty.rules.length + 1);
  assert.equal((await pool.query('SELECT 1 FROM publishing_writing_preset_requests')).rowCount, 1);
  await assert.rejects(store.update(operator, { ...input, rule: { ...input.rule, name: '请求冲突' } }), { code: 'idempotency_conflict' });
  await assert.rejects(store.update(operator, { ...input, requestId: 'outdated-key' }), { code: 'writing_preset_revision_changed' });
  assert.deepEqual(await store.get(another), empty);

  const url = new URL('http://localhost/api/publishing/writing-presets');
  assert.deepEqual(await publishingPresetRoutes(store, operator, 'GET', url, async () => assert.fail('must not read a GET body')),
    { status: 200, data: written });
  await assert.rejects(publishingPresetRoutes(store, external, 'PATCH', url, async () => assert.fail('must check access first')),
    { code: 'permission_denied' });
  await assert.rejects(publishingPresetRoutes(store, operator, 'PATCH', url, async () => ({ ...input, configRevision: 1,
    requestId: 'bad-word-range', rule: { ...input.rule, wordMin: 1200, wordMax: 1000 } })), { name: 'ZodError' });
  const deleted = await publishingPresetRoutes(store, operator, 'PATCH', url,
    async () => ({ action: 'delete', configRevision: 1, requestId: 'delete-custom', ruleId: custom!.id }));
  assert.equal(deleted?.data.revision, 2);
  assert.deepEqual(deleted?.data.rules, empty.rules);
  assert.deepEqual(await store.update(operator, input), deleted?.data);
});

test('platform/account defaults and explicit version resolution protect rule identity and references', check, async t => {
  const { store, accountId, resolve } = await fixture(t);
  let configRevision = 0;
  const defaultInput = (scope: 'platform' | 'account', scopeId: string, ruleId: string | null) => ({
    action: 'default' as const, scope, scopeId, ruleId, configRevision, requestId: randomUUID(),
  });
  const useDefault = async (scope: 'platform' | 'account', scopeId: string, ruleId: string | null) => {
    const state = await store.update(operator, defaultInput(scope, scopeId, ruleId));
    configRevision = state.revision;
    return state;
  };
  const save = (rule: WritingPreset, patch: Partial<ReturnType<typeof fields>>) => store.update(operator, {
    action: 'save', rule: { ...fields(rule), ...patch, id: rule.id }, configRevision, requestId: randomUUID(),
  });
  assert.equal(await resolve(), undefined);
  assert.deepEqual((await useDefault('platform', 'csdn', builtin.id)).platformDefaults, { csdn: builtin.id });
  assert.equal((await resolve())?.id, builtin.id);
  await assert.rejects(store.update(operator, defaultInput('account', accountId, otherPlatform.id)), { code: 'writing_preset_platform_mismatch' });
  await assert.rejects(store.update(another, { ...defaultInput('account', accountId, builtin.id), configRevision: 0 }), { code: 'publishing_not_found' });
  await assert.rejects(resolve({}, another), { code: 'publishing_not_found' });
  await assert.rejects(resolve({ platformId: 'toutiao' }), { code: 'writing_preset_platform_mismatch' });

  assert.deepEqual((await useDefault('account', accountId.toUpperCase(), alternative.id)).accountDefaults, { [accountId]: alternative.id });
  assert.equal((await resolve())?.id, alternative.id);
  assert.equal(await resolve({ choice: null }), undefined);
  const frozen = await resolve({ choice: { id: builtin.id, revision: builtin.revision } });
  assert.equal(frozen?.id, builtin.id);
  await assert.rejects(save(builtin, { enabled: false }), { code: 'writing_preset_in_use' });
  await assert.rejects(save(alternative, { platformId: 'toutiao' }), { code: 'writing_preset_platform_mismatch' });
  await assert.rejects(save(alternative, { templateId: builtin.id }), { code: 'writing_preset_template_mismatch' });

  const renamed = await save(alternative, { templateId: alternative.id, name: '只在本账号使用的话术', supplement: '保留本工作台术语。' });
  configRevision = renamed.revision;
  const revised = renamed.rules.find(rule => rule.id === alternative.id)!;
  assert.equal(revised.revision, alternative.revision + 1);
  assert.equal(revised.templateId, undefined);
  assert.match((await resolve())?.guidance ?? '', /保留本工作台术语/);
  await assert.rejects(resolve({ choice: { id: alternative.id, revision: alternative.revision } }), { code: 'writing_preset_changed' });
  await assert.rejects(store.update(operator, { action: 'delete', ruleId: alternative.id, configRevision, requestId: randomUUID() }),
    { code: 'writing_preset_builtin' });
  const restored = await store.update(operator, { action: 'reset', ruleId: alternative.id, configRevision, requestId: randomUUID() });
  configRevision = restored.revision;
  assert.deepEqual(restored.rules.find(rule => rule.id === alternative.id), { ...alternative, revision: revised.revision + 1 });
  assert.deepEqual(await resolve({ choice: { id: builtin.id, revision: builtin.revision } }), frozen);

  await useDefault('account', accountId, null);
  const disabled = await save(alternative, { enabled: false });
  configRevision = disabled.revision;
  const current = disabled.rules.find(rule => rule.id === alternative.id)!;
  await assert.rejects(resolve({ choice: { id: current.id, revision: current.revision } }), { code: 'writing_preset_disabled' });
  assert.equal((await resolve())?.id, builtin.id);
  const customState = await store.update(operator, {
    action: 'save', rule: { ...fields(builtin), name: '可替换的自定义默认项' }, configRevision, requestId: randomUUID(),
  });
  configRevision = customState.revision;
  const custom = customState.rules.find(rule => !rule.builtin)!;
  await useDefault('account', accountId, custom.id);
  await assert.rejects(store.update(operator, { action: 'delete', ruleId: custom.id, configRevision, requestId: randomUUID() }),
    { code: 'writing_preset_in_use' });
});
