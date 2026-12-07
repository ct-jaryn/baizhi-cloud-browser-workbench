import { z } from 'zod';
import { AppError } from '../../packages/contracts/index.ts';
import type { Principal } from '../../packages/contracts/index.ts';
import type { CollectionStore } from '../../packages/domain/collection/index.ts';
import { id, idempotencyKey } from './external.ts';

const label = z.string().trim().min(1).max(180);
const revision = z.number().int().nonnegative().optional();
const dataset = z.object({
  name: label, description: z.string().max(12000).optional(),
  dedupeFields: z.array(z.string().min(1).max(96)).max(3),
});
const field = z.object({
  name: z.string().min(1).max(96), label: z.string().max(180).optional(),
  type: z.enum(['string', 'number', 'boolean', 'datetime', 'array<string>']),
  required: z.boolean().optional(), unique: z.boolean().optional(),
  maxLength: z.number().int().positive().optional(), maxItems: z.number().int().positive().optional(),
  minimum: z.number().optional(), maximum: z.number().optional(),
});
const config = z.object({
  datasetId: id, name: label, schemaVersion: z.number().int().positive().optional(),
  entryUrls: z.array(z.string().max(4096)).min(1).max(100),
  allowedHosts: z.array(z.string().max(255)).max(100).optional(),
  instructions: z.string().max(12000).optional(), writePolicy: z.enum(['append', 'upsert', 'insert_only']).optional(),
  enabled: z.boolean().optional(), maxRecordsPerRun: z.number().int().positive().optional(),
  profileId: z.string().max(160).optional(), egressLineId: z.string().max(160).optional(),
});

function options(url: URL) {
  return z.object({ limit: z.coerce.number().int().min(1).max(500).optional(), offset: z.coerce.number().int().min(0).max(100000).optional() }).parse({
    limit: url.searchParams.get('limit') ?? undefined, offset: url.searchParams.get('offset') ?? undefined,
  });
}

export async function collectionRoutes(store: CollectionStore, principal: Principal, method: string | undefined, url: URL, body: () => Promise<unknown>) {
  if (principal.role !== 'admin') throw new AppError('permission_denied', '采集配置由工作台管理员管理。', 403);
  const match = /^\/api\/collection\/(datasets|tasks|runs)(?:\/([^/]+)(?:\/(schemas|records|export|run|stop|resume))?)?$/.exec(url.pathname);
  if (!match) return null;
  const [, group, rawId, action] = match;
  const resource = rawId ? id.parse(rawId) : undefined;
  if (group === 'datasets') {
    if (method === 'GET' && !resource) return { status: 200, data: { datasets: await store.listDatasets(principal) } };
    if (method === 'POST' && !resource) return { status: 201, data: { dataset: await store.createDataset(principal, dataset.parse(await body())) } };
    if (!resource) return null;
    if (method === 'GET' && !action) return { status: 200, data: { dataset: await store.getDataset(principal, resource) } };
    if (method === 'PATCH' && !action) {
      const { expectedRevision, ...patch } = dataset.omit({ dedupeFields: true }).partial().extend({ expectedRevision: revision }).parse(await body());
      return { status: 200, data: { dataset: await store.updateDataset(principal, resource, patch, expectedRevision) } };
    }
    if (method === 'GET' && action === 'schemas') return { status: 200, data: { schemas: await store.listSchemas(principal, resource) } };
    if (method === 'POST' && action === 'schemas') {
      const { fields, expectedVersion } = z.object({ fields: z.array(field).min(1).max(100), expectedVersion: revision }).parse(await body());
      return { status: 201, data: { schema: await store.createSchema(principal, resource, { fields }, expectedVersion) } };
    }
    if (method === 'GET' && (action === 'records' || action === 'export')) {
      const { runId, sourceUrl, schemaVersion } = z.object({ runId: id.optional(),
        sourceUrl: z.string().max(4096).optional(), schemaVersion: z.coerce.number().int().positive().optional(),
      }).parse({
        runId: url.searchParams.get('runId') ?? undefined, sourceUrl: url.searchParams.get('sourceUrl') ?? undefined,
        schemaVersion: url.searchParams.get('schemaVersion') ?? undefined,
      });
      const query = { ...options(url), runId, sourceUrl };
      if (action === 'records') return { status: 200, data: await store.listRecords(principal, resource, query) };
      return { status: 200, csv: await store.exportCsv(principal, resource, { ...query, schemaVersion }) };
    }
    if (method === 'DELETE' && action === 'records') {
      const filters = z.object({ recordId: id.optional(), identityKey: z.string().min(1).max(256).optional() }).parse(await body());
      return { status: 200, data: await store.deleteRecords(principal, resource, filters) };
    }
  }
  if (group === 'tasks') {
    if (method === 'GET' && !resource) return { status: 200, data: { tasks: await store.listTasks(principal) } };
    if (method === 'POST' && !resource) return { status: 201, data: { task: await store.createTask(principal, config.parse(await body())) } };
    if (!resource) return null;
    if (method === 'GET' && !action) return { status: 200, data: { task: await store.getTask(principal, resource) } };
    if (method === 'PATCH' && !action) {
      const { expectedRevision, ...patch } = config.omit({ datasetId: true }).partial().extend({ expectedRevision: revision }).parse(await body());
      return { status: 200, data: { task: await store.updateTask(principal, resource, patch, expectedRevision) } };
    }
    if (method === 'POST' && action === 'run') {
      const params = z.object({ idempotencyKey }).parse(await body());
      return { status: 202, data: { run: await store.startRun(principal, resource, params) } };
    }
  }
  if (group === 'runs') {
    if (method === 'GET' && !resource) {
      const params = z.object({ taskId: id.optional(), datasetId: id.optional() }).parse({
        taskId: url.searchParams.get('taskId') ?? undefined, datasetId: url.searchParams.get('datasetId') ?? undefined,
      });
      const result = await store.listRuns(principal, { ...params, ...options(url) });
      return { status: 200, data: Array.isArray(result) ? { runs: result } : result };
    }
    if (method === 'GET' && resource && !action) return { status: 200, data: { run: await store.getRun(principal, resource) } };
    if (method === 'POST' && resource && action === 'stop') return { status: 202, data: { run: await store.stopRun(principal, resource) } };
    if (method === 'POST' && resource && action === 'resume') return { status: 202, data: { run: await store.resumeRun(principal, resource) } };
  }
  return null;
}
