import type { Client } from 'pg';
import { decryptExternalKnowledgeCredential, externalKnowledgeCredentialKey } from '../domain/external-kb/index.ts';
import { decryptModelCredential, modelCredentialKey } from '../domain/model-settings/index.ts';
import { CheckpointCipher, checkpointCipherScope } from '../domain/task-execution/cipher.ts';

export type DeploymentSecretName = 'MODEL_SETTINGS_SECRET' | 'TASK_EXECUTION_SECRET' | 'EXTERNAL_KB_ENCRYPTION_KEY';

export class DeploymentSecretError extends Error {
  readonly configuration: DeploymentSecretName;
  readonly reason: 'missing' | 'unreadable';

  constructor(configuration: DeploymentSecretName, reason: 'missing' | 'unreadable') {
    super(reason === 'missing' ? `请配置 ${configuration} 后再继续。` : `无法使用 ${configuration} 验证数据库中的加密记录。`);
    this.name = 'DeploymentSecretError';
    this.configuration = configuration;
    this.reason = reason;
  }
}

type Queryable = Pick<Client, 'query'>;
type ModelRow = Parameters<typeof decryptModelCredential>[0];
type ExternalRow = Parameters<typeof decryptExternalKnowledgeCredential>[0];
type CheckpointRow = { id: string; org_id: string; job_id: string | null; checkpoint_ciphertext: Buffer };

// At most 16 MiB of checkpoint ciphertext is fetched at once. No plaintext or
// verifier is returned; keyset pagination covers all stored rows, even archived ones.
async function verifyRows<Row extends { id: string }>(client: Queryable, env: NodeJS.ProcessEnv,
  name: DeploymentSecretName, query: string, reader: (secret: string) => (row: Row) => boolean): Promise<boolean> {
  let after: string | null = null;
  let verify: ((row: Row) => boolean) | undefined;
  for (;;) {
    const page: Row[] = (await client.query<Row>(query, [after])).rows;
    if (!page.length) return Boolean(verify);
    if (!verify) {
      const secret = env[name]?.trim();
      if (!secret || Buffer.byteLength(secret) < 32) throw new DeploymentSecretError(name, 'missing');
      verify = reader(secret);
    }
    let valid: boolean;
    try { valid = page.every(verify); }
    catch { valid = false; }
    if (!valid) throw new DeploymentSecretError(name, 'unreadable');
    after = page.at(-1)!.id;
  }
}

/** Run against the consistent, stopped deployment or its isolated restore transaction. */
export async function verifyDeploymentSecrets(client: Queryable, env: NodeJS.ProcessEnv = process.env): Promise<DeploymentSecretName[]> {
  const required: DeploymentSecretName[] = [];
  const model = 'MODEL_SETTINGS_SECRET';
  if (await verifyRows<ModelRow>(client, env, model, `SELECT id,org_id,endpoint,
      CASE WHEN octet_length(api_key_encrypted)<=10960 THEN api_key_encrypted END AS api_key_encrypted
    FROM cloud_model_connections WHERE api_key_encrypted IS NOT NULL AND ($1::uuid IS NULL OR id>$1)
    ORDER BY id LIMIT 16`, secret => {
    const key = modelCredentialKey(secret);
    return row => Boolean(decryptModelCredential(row, key));
  })) required.push(model);

  const checkpoint = 'TASK_EXECUTION_SECRET';
  if (await verifyRows<CheckpointRow>(client, env, checkpoint, `SELECT e.task_id AS id,t.org_id,j.id AS job_id,e.checkpoint_ciphertext
    FROM cloud_task_execution e JOIN cloud_tasks t ON t.id=e.task_id
    LEFT JOIN cloud_jobs j ON j.task_id=t.id AND j.kind='agent' AND j.request_id='internal:agent'
    WHERE e.checkpoint_ciphertext IS NOT NULL AND ($1::uuid IS NULL OR e.task_id>$1)
    ORDER BY e.task_id LIMIT 16`, secret => {
    const cipher = new CheckpointCipher(secret);
    return row => Boolean(row.job_id && cipher.decrypt(checkpointCipherScope(row.org_id, row.id, row.job_id), row.checkpoint_ciphertext));
  })) required.push(checkpoint);

  const external = 'EXTERNAL_KB_ENCRYPTION_KEY';
  if (await verifyRows<ExternalRow>(client, env, external, `SELECT id,org_id,index_url,auth_header,
      CASE WHEN octet_length(auth_encrypted)<=10960 THEN auth_encrypted END AS auth_encrypted
    FROM cloud_external_kb_sources WHERE auth_encrypted IS NOT NULL AND ($1::uuid IS NULL OR id>$1)
    ORDER BY id LIMIT 16`, secret => {
    const key = externalKnowledgeCredentialKey(secret);
    return row => Boolean(decryptExternalKnowledgeCredential(row, key)?.value);
  })) required.push(external);
  return required;
}
