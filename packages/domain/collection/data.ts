import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { AppError } from '../../contracts/index.ts';

export type FieldType = 'string' | 'number' | 'boolean' | 'datetime' | 'array<string>';
export interface Field {
  name: string; label?: string; type: FieldType; required?: boolean;
  maxLength?: number; maxItems?: number; minimum?: number; maximum?: number; unique?: boolean;
}
export type Value = string | number | boolean | string[] | null;
export type RecordData = Record<string, Value>;

const fieldName = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const types = new Set<FieldType>(['string', 'number', 'boolean', 'datetime', 'array<string>']);
const dateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const cleanText = (value: string) => value.normalize('NFKC').trim();

export function invalid(message: string, code = 'collection_validation_failed'): never { throw new AppError(code, message, 400); }

export function text(value: unknown, name: string, max: number, optional = false): string {
  if (value === undefined && optional) return '';
  if (typeof value !== 'string' || (!optional && !value.trim()) || value.length > max || value.includes('\0')) return invalid(`${name}无效。`);
  return value.trim();
}

export function dedupeFieldNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3 || !value.every(item => typeof item === 'string' && fieldName.test(item)) || new Set(value).size !== value.length) {
    return invalid('请提供 1 到 3 个互不重复的去重字段。', 'dedupe_fields_required');
  }
  return value;
}

export function validateFields(fields: Field[], dedupeFields: string[]): Field[] {
  if (!Array.isArray(fields) || !fields.length || fields.length > 50) return invalid('请提供 1 到 50 个采集字段。');
  const names = new Set<string>();
  const normalized = fields.map(field => {
    if (!field || typeof field !== 'object' || typeof field.name !== 'string' || !fieldName.test(field.name) || names.has(field.name) || !types.has(field.type)) {
      return invalid('采集字段名称、类型或重复声明无效。');
    }
    names.add(field.name);
    for (const flag of [field.required, field.unique]) if (flag !== undefined && typeof flag !== 'boolean') return invalid('字段标记须为布尔值。');
    if (field.maxLength !== undefined && (field.type !== 'string' || !Number.isSafeInteger(field.maxLength) || field.maxLength < 0 || field.maxLength > 100_000)) return invalid('字符串长度限制无效。');
    if (field.maxItems !== undefined && (field.type !== 'array<string>' || !Number.isSafeInteger(field.maxItems) || field.maxItems < 0 || field.maxItems > 10_000)) return invalid('数组长度限制无效。');
    if ([field.minimum, field.maximum].some(bound => bound !== undefined && (field.type !== 'number' || !Number.isFinite(bound))) ||
        field.minimum !== undefined && field.maximum !== undefined && field.minimum > field.maximum) return invalid('数字范围无效。');
    return { name: field.name, type: field.type, label: text(field.label ?? field.name, '字段标签', 120), required: field.required === true,
      ...(field.unique ? { unique: true } : {}), ...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
      ...(field.maxItems !== undefined ? { maxItems: field.maxItems } : {}), ...(field.minimum !== undefined ? { minimum: field.minimum } : {}),
      ...(field.maximum !== undefined ? { maximum: field.maximum } : {}) };
  });
  if (dedupeFields.some(name => !names.has(name))) return invalid('去重字段须存在于每个数据集字段版本。');
  return normalized;
}

function recordValue(field: Field, raw: unknown): Value | undefined {
  if (raw === null || raw === undefined) return field.required ? undefined : null;
  switch (field.type) {
    case 'string': {
      if (typeof raw !== 'string' || raw.includes('\0')) return undefined;
      const value = cleanText(raw);
      return (field.required && !value) || value.length > (field.maxLength ?? 100_000) ? undefined : value;
    }
    case 'number':
      return typeof raw === 'number' && Number.isFinite(raw) && raw >= (field.minimum ?? -Infinity) && raw <= (field.maximum ?? Infinity) ? raw : undefined;
    case 'boolean': return typeof raw === 'boolean' ? raw : undefined;
    case 'datetime':
      return typeof raw === 'string' && dateTime.test(raw.trim()) && Number.isFinite(Date.parse(raw)) ? new Date(raw.trim()).toISOString() : undefined;
    case 'array<string>':
      return Array.isArray(raw) && raw.length <= (field.maxItems ?? 10_000) && (!field.required || raw.length > 0) &&
          raw.every(value => typeof value === 'string' && value.length <= 100_000 && !value.includes('\0')) ? raw.map(cleanText) : undefined;
  }
}

export function normalizeRecord(raw: unknown, fields: Field[], dedupeFields: string[]): RecordData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(name => !fields.some(field => field.name === name))) return null;
  const source = raw as Record<string, unknown>;
  const value: RecordData = Object.create(null) as RecordData;
  for (const field of fields) {
    const normalized = recordValue(field, Object.hasOwn(source, field.name) ? source[field.name] : undefined);
    if (normalized === undefined) return null;
    value[field.name] = normalized;
  }
  if (dedupeFields.some(name => value[name] === null || value[name] === '' || Array.isArray(value[name]) && value[name].length === 0)) return null;
  return value;
}

export function hash(value: unknown): string {
  // Schema values are scalars or arrays of strings. Sort record keys so schema
  // order and an equivalent model response cannot change an identity.
  const body = JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item);
  return createHash('sha256').update(body).digest('hex');
}

export function parseRecords(output: unknown): unknown[] | null {
  if (typeof output !== 'string' || output.length > 150_000) return null;
  try { const parsed: unknown = JSON.parse(output.trim()); return Array.isArray(parsed) ? parsed : null; }
  catch { return null; }
}

function blockedHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const family = isIP(name);
  if (family === 6) return !/^[23]/.test(name) || /^2001:db8:/i.test(name);
  if (family === 4) {
    const [a, b, c] = name.split('.').map(Number);
    return a < 1 || a === 10 || a === 127 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 ||
      a === 192 && (b === 168 || b === 0 && c <= 2) || a === 100 && b >= 64 && b <= 127 || a === 198 && (b === 18 || b === 19) || a >= 224;
  }
  return !name.includes('.') || name === 'metadata.google.internal' || /\.(localhost|local|internal|lan|home|invalid)$/.test(name);
}

export function validateCollectionUrl(value: unknown, allowedHosts?: readonly string[]): URL {
  let url;
  try { if (typeof value === 'string' && value.length <= 2048) url = new URL(value); } catch { /* Uniform validation below. */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || blockedHost(url.hostname)) {
    return invalid('采集地址须为可公开访问且无凭据的 HTTP 或 HTTPS 地址。', 'invalid_collection_url');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (allowedHosts && !allowedHosts.includes(url.port ? `${host}:${url.port}` : host)) {
    return invalid('该网页超出本次采集的允许主机。', 'collection_host_denied');
  }
  return url;
}

export function normalizeSources(entryUrls: string[], allowedHosts?: string[]) {
  if (!Array.isArray(entryUrls) || !entryUrls.length || entryUrls.length > 100) return invalid('请提供 1 到 100 个采集来源。');
  const urls = entryUrls.map(value => validateCollectionUrl(value));
  if (allowedHosts !== undefined && (!Array.isArray(allowedHosts) || !allowedHosts.length || allowedHosts.length > 100)) return invalid('允许主机列表无效。');
  const hosts = allowedHosts?.map(value => {
    if (typeof value !== 'string' || !value || /[\s/@?#\\]/.test(value)) return invalid('允许主机须为准确的主机或主机:端口。');
    const url = validateCollectionUrl(`http://${value}`);
    return url.host.toLowerCase().replace(/\.(?=:|$)/, '');
  }) ?? urls.map(url => url.host.toLowerCase().replace(/\.(?=:|$)/, ''));
  const permitted = [...new Set(hosts)];
  for (const url of urls) validateCollectionUrl(url.href, permitted);
  return { entryUrls: [...new Set(urls.map(url => url.href))], allowedHosts: permitted };
}

const READ_TOOLS = new Set(['tabs_list', 'tabs_create', 'navigate', 'read_page', 'query_elements', 'wait_for', 'screenshot', 'tabs_close', 'tabs_activate', 'scroll']);
export function collectionToolAllowed(name: string): boolean { return READ_TOOLS.has(name); }

function csvCell(value: unknown): string {
  if (value === undefined || value === null) return '';
  let output = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (typeof value === 'string' && /^[\s\u0000-\u001f]*[=+\-@＝＋－＠]/u.test(output)) output = "'" + output;
  return /[\r\n,"]/.test(output) ? '"' + output.replaceAll('"', '""') + '"' : output;
}

export function recordsToCsv(rows: RecordData[], fields: Field[], bom = true): string {
  const lines = [fields.map(field => csvCell(field.label ?? field.name)).join(','), ...rows.map(row => fields.map(field => csvCell(row[field.name])).join(','))];
  return (bom ? '\ufeff' : '') + lines.join('\r\n') + '\r\n';
}
