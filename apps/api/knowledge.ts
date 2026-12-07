import { z } from 'zod';
import type { Principal } from '../../packages/contracts/index.ts';
import type { KnowledgeRepository } from '../../packages/domain/knowledge/index.ts';
import { id } from './external.ts';

const groupFields = z.object({ name: z.string().trim().min(1).max(80), description: z.string().max(500).optional() });
const documentFields = z.object({ title: z.string().trim().min(1).max(160), content: z.string().min(1).max(100000) });
const revision = z.number().int().min(1).max(2_147_483_647).optional();
const documentPatch = documentFields.partial().extend({ expectedRevision: revision });
const memoryFields = documentFields.extend({ content: z.string().min(1).max(12000) });
const memoryPatch = memoryFields.partial().extend({ expectedRevision: revision });

export async function knowledgeRoutes(store: KnowledgeRepository, principal: Principal, method: string | undefined, url: URL, body: () => Promise<unknown>) {
  const match = /^\/api\/(knowledge\/projects|memory\/groups)(?:\/([^/]+)(?:\/(documents|items|export)(?:\/([^/]+))?)?)?$/.exec(url.pathname);
  if (!match) return null;
  const [, area, rawId, action, rawItem] = match;
  const knowledge = area === 'knowledge/projects';
  if (rawId === 'import' && knowledge && method === 'POST') {
    const raw = await body();
    const input = groupFields.extend({ documents: z.array(documentFields).max(100) }).parse(raw);
    return { status: 201, data: { project: await store.importProject(principal, input) } };
  }
  const container = rawId ? id.parse(rawId) : undefined;
  const item = rawItem ? id.parse(rawItem) : undefined;
  if (!container && method === 'GET') return { status: 200, data: knowledge ? { projects: await store.listProjects(principal) } : { groups: await store.listMemoryGroups(principal) } };
  if (!container && method === 'POST') {
    const input = groupFields.parse(await body());
    return { status: 201, data: knowledge ? { project: await store.createProject(principal, input) } : { group: await store.createMemoryGroup(principal, input) } };
  }
  if (!container) return null;
  if (!action && method === 'PATCH') {
    const input = groupFields.partial().parse(await body());
    return { status: 200, data: knowledge ? { project: await store.updateProject(principal, container, input) } : { group: await store.updateMemoryGroup(principal, container, input) } };
  }
  if (!action && method === 'DELETE') {
    if (knowledge) await store.deleteProject(principal, container);
    else await store.deleteMemoryGroup(principal, container);
    return { status: 204 };
  }
  if (!item && knowledge && action === 'export' && method === 'GET') {
    return { status: 200, data: await store.exportProject(principal, container), attachment: true };
  }
  if (knowledge && action !== 'documents' || !knowledge && action !== 'items') return null;
  if (!item && method === 'GET') {
    const query = z.string().trim().max(240).optional().parse(url.searchParams.get('q') ?? undefined);
    return { status: 200, data: knowledge ? { documents: await store.listDocuments(principal, container, query) } : { items: await store.listMemories(principal, container, query) } };
  }
  const schema = knowledge ? documentFields : memoryFields;
  if (!item && method === 'POST') {
    const input = schema.parse(await body());
    return { status: 201, data: knowledge ? { document: await store.createDocument(principal, container, input) } : { item: await store.createMemory(principal, container, input) } };
  }
  if (item && method === 'GET') return { status: 200, data: knowledge ? { document: await store.getDocument(principal, container, item) } : { item: await store.getMemory(principal, container, item) } };
  if (item && method === 'PATCH') {
    const raw = await body();
    if (knowledge) {
      const { expectedRevision, ...input } = documentPatch.parse(raw);
      return { status: 200, data: { document: await store.updateDocument(principal, container, item, input, expectedRevision) } };
    }
    const { expectedRevision, ...input } = memoryPatch.parse(raw);
    return { status: 200, data: { item: await store.updateMemory(principal, container, item, input, expectedRevision) } };
  }
  if (item && method === 'DELETE') {
    const rawRevision = url.searchParams.get('expectedRevision');
    const expectedRevision = revision.parse(rawRevision === null ? undefined : /^\d+$/.test(rawRevision) ? Number(rawRevision) : NaN);
    if (knowledge) await store.deleteDocument(principal, container, item, expectedRevision);
    else await store.deleteMemory(principal, container, item, expectedRevision);
    return { status: 204 };
  }
  return null;
}
