import type { Pool } from 'pg';
import { ModelSettingsRepository } from './index.ts';

export function configuredModelSettings(pool: Pool) {
  const encryptionKey = process.env.MODEL_SETTINGS_SECRET?.trim();
  const allowedOrigins = process.env.MODEL_ALLOWED_ORIGINS?.split(/[\s,]+/).filter(Boolean) ?? [];
  if (!encryptionKey || !allowedOrigins.length) return undefined;
  return new ModelSettingsRepository(pool, {
    encryptionKey, allowedOrigins, allowHttpLoopback: process.env.MODEL_ALLOW_HTTP_LOOPBACK === '1',
  });
}
