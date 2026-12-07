import { Pool } from 'pg';
import { requiredEnv } from '../packages/contracts/runtime.ts';
import { migrate } from '../packages/storage/index.ts';
import { acquireDeploymentLock } from '../packages/storage/deployment-lock.ts';

const databaseUrl = requiredEnv('DATABASE_URL');
const deployment = await acquireDeploymentLock(databaseUrl, {
  onLost: () => {
    console.error('deployment_lock_lost');
    process.exit(1);
  },
});
const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
try {
  await migrate(pool);
  console.log('数据库结构已更新。');
} finally {
  try { await pool.end(); }
  finally { await deployment.close(); }
}
