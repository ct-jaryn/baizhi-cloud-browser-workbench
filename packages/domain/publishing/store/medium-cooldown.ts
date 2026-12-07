import type { PoolClient } from 'pg';
import { AppError } from '../../../contracts/index.ts';
import type { ClaimedJob } from '../../../contracts/index.ts';

type AccountScope = { id: string; org_id: string; platform_id: string };

export async function activeMediumCooldown(client: PoolClient, orgId: string, accountId: string) {
  const { rows: [row] } = await client.query<{ medium_cooldown_until: Date }>(`SELECT medium_cooldown_until FROM publishing_accounts
    WHERE org_id=$1 AND id=$2 AND platform_id='medium' AND medium_cooldown_until>clock_timestamp()`, [orgId, accountId]);
  return row?.medium_cooldown_until ?? null;
}

export async function assertMediumCooldownElapsed(client: PoolClient, account: AccountScope) {
  if (account.platform_id === 'medium' && await activeMediumCooldown(client, account.org_id, account.id)) {
    throw new AppError('publishing_medium_cooldown', 'Medium 原账号正在等待发布频率限制解除。', 409);
  }
}

/** Write at most one account limit per observed job, in the organization publishing transaction. */
export async function recordMediumCooldown(client: PoolClient, job: ClaimedJob, account: AccountScope) {
  if (account.platform_id !== 'medium' || account.org_id !== job.orgId) return;
  await client.query(`WITH observed AS (
    SELECT clock_timestamp()+interval '24 hours' AS resume_at
  ), recorded AS (
    INSERT INTO publishing_audit(org_id,actor_id,action,entity_id,detail)
    SELECT $1,$2,'account.medium_rate_limit',$3,jsonb_build_object(
      'code','medium_rate_limited','taskId',$4::text,'jobId',$5::text,'resumeAt',resume_at)
    FROM observed ON CONFLICT DO NOTHING RETURNING id
  )
  UPDATE publishing_accounts SET medium_cooldown_until=greatest(medium_cooldown_until,observed.resume_at)
  FROM observed,recorded WHERE org_id=$1 AND publishing_accounts.id=$3 AND platform_id='medium'`,
  [job.orgId, job.actorId, account.id, job.taskId, job.id]);
}
