import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client, Pool } from 'pg';
import type { Principal } from '../contracts/index.ts';
import { ExternalKnowledgeRepository } from '../domain/external-kb/index.ts';
import { ModelSettingsRepository } from '../domain/model-settings/index.ts';
import { TaskExecutionStore } from '../domain/task-execution/index.ts';
import { DeploymentSecretError, verifyDeploymentSecrets } from './deployment-secrets.ts';
import { migrate, Repository } from './index.ts';

const connectionString = process.env.JARYN_TEST_DATABASE_URL;
const secretFixture = {
  MODEL_SETTINGS_SECRET: 'deployment-secret-fixture-model-key-32-bytes',
  TASK_EXECUTION_SECRET: 'deployment-secret-fixture-execution-key-32-bytes',
  EXTERNAL_KB_ENCRYPTION_KEY: 'deployment-secret-fixture-external-key-32-bytes',
};
const wrongSecret = 'deployment-secret-fixture-wrong-key-32-bytes';

test('deployment checks every protected database row with the runtime ciphers and returns only key names', {
  skip: connectionString ? false : 'JARYN_TEST_DATABASE_URL 未配置',
}, async t => {
  const schema = `deployment_secrets_${randomUUID().replaceAll('-', '')}`;
  const control = new Client({ connectionString });
  await control.connect();
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  t.after(async () => {
    await pool.end();
    try { await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await control.end(); }
  });
  await control.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  const client = await pool.connect();
  try {
    assert.deepEqual(await verifyDeploymentSecrets(client, {}), []);
    const admin: Principal = { orgId: 'deployment-secret-fixture', actorId: 'admin', role: 'admin' };
    const modelOrigin = 'https://model.example.org';
    const model = new ModelSettingsRepository(pool, {
      allowedOrigins: [modelOrigin], encryptionKey: secretFixture.MODEL_SETTINGS_SECRET,
    });
    const modelCredential = 'model-credential-test-fixture';
    for (let index = 0; index < 17; index++) {
      await model.create(admin, { name: `Model ${index}`, model: 'fixture', endpoint: `${modelOrigin}/v1`, apiKey: modelCredential });
    }
    const foreignSourceOrigin = 'https://media.example.org';
    const authValue = 'Bearer external-secret-fixture';
    const source = await new ExternalKnowledgeRepository(pool, {
      allowedOrigins: [foreignSourceOrigin], encryptionKey: secretFixture.EXTERNAL_KB_ENCRYPTION_KEY,
      objects: {
        async put() { throw new Error('unexpected object write'); },
        async read() { throw new Error('unexpected object read'); },
        async remove() { throw new Error('unexpected object removal'); },
      },
    }).createSource(admin, { name: 'Fixture archive', indexUrl: `${foreignSourceOrigin}/list`, auth: { header: 'authorization', value: authValue } });

    const repo = new Repository(pool);
    await repo.createTask(admin, { title: 'Fixture only', goal: 'Read fixture', mode: 'agent', idempotencyKey: 'deployment-secret-agent-fixture' });
    const job = await repo.claimJob('deployment-secret-fixture-worker', 30, 2);
    assert.ok(job);
    assert.equal(job.kind, 'agent');
    await new TaskExecutionStore(pool, { encryptionKey: secretFixture.TASK_EXECUTION_SECRET }).checkpoint(job, { privateData: 'checkpoint-data-only' });

    assert.deepEqual(await verifyDeploymentSecrets(client, Object.fromEntries(Object.entries(secretFixture).map(([key, value]) => [key, ` ${value} `]))), [
      'MODEL_SETTINGS_SECRET', 'TASK_EXECUTION_SECRET', 'EXTERNAL_KB_ENCRYPTION_KEY',
    ]);
    const assertSecretError = (configuration: keyof typeof secretFixture, reason: DeploymentSecretError['reason'], env = secretFixture) =>
      assert.rejects(verifyDeploymentSecrets(client, env), (error: unknown) => {
        assert.ok(error instanceof DeploymentSecretError);
        assert.equal(error.configuration, configuration);
        assert.equal(error.reason, reason);
        for (const value of [...Object.values(secretFixture), wrongSecret, authValue, modelCredential, source.id, job.taskId]) {
          assert.equal(error.message.includes(value), false);
        }
        return true;
      });
    await assertSecretError('TASK_EXECUTION_SECRET', 'missing', { ...secretFixture, TASK_EXECUTION_SECRET: '' });
    await assertSecretError('EXTERNAL_KB_ENCRYPTION_KEY', 'unreadable', { ...secretFixture, EXTERNAL_KB_ENCRYPTION_KEY: wrongSecret });
    await client.query(`UPDATE cloud_external_kb_sources SET auth_header='x-replaced' WHERE id=$1`, [source.id]);
    await assertSecretError('EXTERNAL_KB_ENCRYPTION_KEY', 'unreadable');
    await client.query(`UPDATE cloud_external_kb_sources SET auth_header='authorization' WHERE id=$1`, [source.id]);
    await client.query(`UPDATE cloud_tasks SET org_id='other-workspace' WHERE id=$1`, [job.taskId]);
    await assertSecretError('TASK_EXECUTION_SECRET', 'unreadable');
    await client.query('UPDATE cloud_tasks SET org_id=$2 WHERE id=$1', [job.taskId, admin.orgId]);
    await client.query(`UPDATE cloud_model_connections SET archived=true,api_key_encrypted='invalid' WHERE id=(
      SELECT id FROM cloud_model_connections ORDER BY id DESC LIMIT 1)`, []);
    await assertSecretError('MODEL_SETTINGS_SECRET', 'unreadable');
  } finally { client.release(); }
});
