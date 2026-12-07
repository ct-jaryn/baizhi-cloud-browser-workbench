import { realpathSync } from 'node:fs';

export const API_DB_POOL_SIZE = { default: 10, max: 50 } as const;

export function workerDatabasePoolSize(connections: number) {
  return Math.min(connections + 3, 20);
}

export function requiredEnv(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

export function integerEnv(name: string, fallback: number, min: number, max: number) {
  const value = process.env[name] === undefined ? fallback : Number(process.env[name]);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} 须为 ${min} 到 ${max} 的整数`);
  }
  return value;
}

export function isCliEntryPoint(meta: ImportMeta) {
  if (meta.main !== undefined) return meta.main;
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === meta.filename; }
  catch { return false; }
}
