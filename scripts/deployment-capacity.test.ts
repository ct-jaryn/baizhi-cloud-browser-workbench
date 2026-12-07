import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectComposeCapacity } from './deployment-capacity.ts';

const connectionString = 'postgresql://jaryn:fixture@postgres:5432/jaryn_cloud';
const providerKey = 'fixture-provider-key-private';
const alternateKey = 'fixture-alternate-provider-key-private';
const composeStderr = 'fixture-compose-diagnostic-private';
const environmentKey = 'fixture-environment-key-private';

type ComposeOptions = {
  workerReplicas?: number;
  workerConnections?: number;
  apiProviderLimit?: number;
  workerProviderLimit?: number;
  workerProviderKey?: string;
  maxConnections?: number;
  reservedConnections?: number;
  superuserReservedConnections?: number;
};

function compose({ workerReplicas = 1, workerConnections = 12, apiProviderLimit = 5, workerProviderLimit = apiProviderLimit,
  workerProviderKey = providerKey, maxConnections = 200, reservedConnections = 0, superuserReservedConnections = 3 }: ComposeOptions = {}) {
  return { services: {
    postgres: { command: ['postgres', '-c', `max_connections=${maxConnections}`,
      '-c', `reserved_connections=${reservedConnections}`, '-c', `superuser_reserved_connections=${superuserReservedConnections}`] },
    api: { command: null, environment: { DATABASE_URL: connectionString, API_DB_POOL_SIZE: '10', CAPYBROWSER_API_KEY: providerKey,
      CAPYBROWSER_PROVIDER_LIMIT: String(apiProviderLimit) } },
    worker: { scale: workerReplicas, environment: { DATABASE_URL: connectionString, WORKER_CONNECTIONS: String(workerConnections),
      CAPYBROWSER_API_KEY: workerProviderKey, CAPYBROWSER_PROVIDER_LIMIT: String(workerProviderLimit) } },
  } };
}

function assertRedacted(value: string) {
  for (const sensitive of [connectionString, providerKey, alternateKey, composeStderr, environmentKey]) {
    assert.equal(value.includes(sensitive), false, 'capacity diagnostics must omit fixture credentials and raw Docker errors');
  }
}

test('reports the default single Worker at the configured five-session limit', () => {
  const configuration = compose();
  const result = inspectComposeCapacity(configuration);
  assert.equal(result.target, 100);
  assert.equal(result.configuredSessions, 5);
  assert.equal(result.workerSlots, 12);
  assert.equal(result.workerSlotsAfterOneLost, 0);
  assert.deepEqual(result.api, { replicas: 1, poolSize: 10, providerLimit: 5 });
  assert.deepEqual(result.worker, { replicas: 1, connectionsPerReplica: 12, poolSize: 15, providerLimit: 5 });
  assert.deepEqual(result.postgres, { maxConnections: 200, reservedConnections: 0, superuserReservedConnections: 3,
    applicationConnections: 27, remainingConnections: 170 });
  assert.equal(result.providerVerification, 'required');
  assert.deepEqual(result.issues, ['browser_capacity_below_target']);
  assert.deepEqual(inspectComposeCapacity(configuration, 5).issues, []);
  assertRedacted(JSON.stringify(result));
});

test('ten Workers meet the 100-session target and include maintenance and reserved PostgreSQL connections', () => {
  const result = inspectComposeCapacity(compose({ workerReplicas: 10, apiProviderLimit: 100 }));
  assert.equal(result.configuredSessions, 100);
  assert.equal(result.workerSlots, 120);
  assert.equal(result.workerSlotsAfterOneLost, 108);
  assert.equal(result.worker.replicas, 10);
  assert.deepEqual(result.postgres, { maxConnections: 200, reservedConnections: 0, superuserReservedConnections: 3,
    applicationConnections: 171, remainingConnections: 26 });
  assert.equal(result.providerVerification, 'required');
  assert.deepEqual(result.issues, []);
});

test('uses Compose deploy replicas and caps each Worker database pool at 20', () => {
  const { services } = compose({ apiProviderLimit: 100, workerConnections: 30, reservedConnections: 7, superuserReservedConnections: 5 });
  const result = inspectComposeCapacity({ services: {
    ...services,
    api: { ...services.api, environment: { ...services.api.environment, API_DB_POOL_SIZE: '11' }, deploy: { replicas: 2 } },
    worker: { environment: services.worker.environment, deploy: { replicas: 4 } },
  } });
  assert.deepEqual(result.api, { replicas: 2, poolSize: 11, providerLimit: 100 });
  assert.deepEqual(result.worker, { replicas: 4, connectionsPerReplica: 30, poolSize: 20, providerLimit: 100 });
  assert.equal(result.workerSlots, 120);
  assert.equal(result.workerSlotsAfterOneLost, 90);
  assert.equal(result.configuredSessions, 100);
  assert.equal(result.postgres.applicationConnections, 108);
  assert.equal(result.postgres.remainingConnections, 80);
  assert.deepEqual(result.issues, []);
});

test('detects mismatched or absent provider configuration and exhausted PostgreSQL connection slots', () => {
  const result = inspectComposeCapacity(compose({ workerReplicas: 10, apiProviderLimit: 100, workerProviderLimit: 5,
    workerProviderKey: alternateKey, maxConnections: 150 }));
  assert.deepEqual(new Set(result.issues), new Set([
    'provider_key_mismatch', 'provider_limit_mismatch', 'browser_capacity_below_target', 'postgres_connections_insufficient',
  ]));
  assert.equal(result.postgres.applicationConnections, 171);
  assert.equal(result.postgres.remainingConnections, -24);
  assertRedacted(JSON.stringify(result));

  const missing = inspectComposeCapacity(compose({ workerReplicas: 10, apiProviderLimit: 100, workerProviderKey: '' }));
  assert.ok(missing.issues.includes('provider_key_missing'));

  const divergentDatabase = compose({ workerReplicas: 10, apiProviderLimit: 100 });
  divergentDatabase.services.worker.environment.DATABASE_URL = 'postgresql://jaryn:fixture@postgres:5432/different_database';
  assert.deepEqual(inspectComposeCapacity(divergentDatabase).issues, ['database_connections_mismatch']);
});

test('detects database schema drift, a different migration database and fixed ports on replicated APIs', () => {
  const { services } = compose({ workerReplicas: 10, apiProviderLimit: 100 });
  const direct = inspectComposeCapacity({ services: {
    ...services, api: { ...services.api, scale: 2, ports: [{ published: '7476' }] },
    worker: { ...services.worker, environment: { ...services.worker.environment, PGOPTIONS: '-c search_path=other' } },
  } });
  assert.deepEqual(direct.issues, ['api_published_port_conflict', 'database_connections_mismatch']);

  const migrations = inspectComposeCapacity({ services: {
    ...services, migrate: { environment: { DATABASE_URL: 'postgresql://jaryn:fixture@postgres:5432/different_database' } },
  } });
  assert.deepEqual(migrations.issues, ['database_connections_mismatch']);

  services.api.environment.CAPYBROWSER_API_KEY = 'invalid fixture key';
  services.worker.environment.CAPYBROWSER_API_KEY = 'invalid fixture key';
  assert.deepEqual(inspectComposeCapacity({ services }).issues, ['provider_key_invalid']);
});

test('rejects invalid Compose input and target without copying raw values into errors', () => {
  const configuration = compose();
  for (const target of [0, 101, 1.5, NaN]) assert.throws(() => inspectComposeCapacity(configuration, target));
  assert.throws(() => inspectComposeCapacity({ services: { api: { bad: providerKey } } }));
  configuration.services.worker.environment.WORKER_CONNECTIONS = providerKey;
  assert.throws(() => inspectComposeCapacity(configuration), error => {
    assert.ok(error instanceof Error);
    assertRedacted(error.message);
    return true;
  });
});

test('capacity CLI checks resolved Compose JSON, returns stable statuses and hides Docker diagnostics', { skip: process.platform === 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jaryn-compose-capacity-fixture-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = join(directory, 'docker-args');
  await writeFile(join(directory, 'docker'), `#!/bin/sh
printf '%s\\n' "$@" > "$JARYN_TEST_CAPACITY_CALLS"
printf '%s' "$JARYN_TEST_CAPACITY_JSON"
printf '%s' "$JARYN_TEST_CAPACITY_STDERR" >&2
exit "$JARYN_TEST_CAPACITY_STATUS"
`, { mode: 0o700 });
  const root = fileURLToPath(new URL('../', import.meta.url));
  const { scripts } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  const [runtime, ...script] = scripts['deployment:capacity'].split(' ');
  assert.equal(runtime, 'node');
  const flags = ['--env-file', 'fixture deployment.env', '--file', 'fixture compose.yaml', '--target', '100'];
  const execute = (resolved: string, status = 0) => {
    const result = spawnSync(process.execPath, [...script, ...flags], { cwd: root, encoding: 'utf8', timeout: 20_000, env: {
      // Node 24.0 emits its own TypeScript warning before running the CLI.
      PATH: directory, NODE_OPTIONS: '--disable-warning=ExperimentalWarning',
      CAPYBROWSER_API_KEY: environmentKey, JARYN_TEST_CAPACITY_CALLS: calls,
      JARYN_TEST_CAPACITY_JSON: resolved, JARYN_TEST_CAPACITY_STDERR: composeStderr, JARYN_TEST_CAPACITY_STATUS: String(status),
    } });
    assert.equal(result.error, undefined);
    assertRedacted(result.stdout + result.stderr);
    return result;
  };

  const available = execute(JSON.stringify(compose({ workerReplicas: 10, apiProviderLimit: 100 })));
  assert.equal(available.status, 0);
  assert.equal(available.stderr, '');
  assert.deepEqual(JSON.parse(available.stdout).issues, []);
  const forwarded = (await readFile(calls, 'utf8')).trimEnd().split('\n').map(value => value === '-f' ? '--file' : value);
  assert.deepEqual(forwarded, ['compose', '--file', 'fixture compose.yaml', '--env-file', 'fixture deployment.env', 'config', '--format', 'json']);

  const belowTarget = execute(JSON.stringify(compose()));
  assert.equal(belowTarget.status, 2);
  assert.equal(belowTarget.stderr, '');
  assert.deepEqual(JSON.parse(belowTarget.stdout).issues, ['browser_capacity_below_target']);

  for (const failed of [execute(JSON.stringify(compose()), 17), execute(composeStderr)]) {
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, '');
    assert.ok(failed.stderr.trim());
  }
});
