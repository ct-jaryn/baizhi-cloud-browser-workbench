import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../contracts/index.ts';
import type { MemoryTidyChange } from '../../contracts/index.ts';

export interface MemoryTidySource {
  id: string;
  title: string;
  content: string;
  revision: number;
}

const maxEntries = 100;
const titleLength = 160;
const contentLength = 12_000;
const invalidProposal = () => new AppError('memory_tidy_output_invalid', '模型未返回有效的记忆整理方案。', 502);

function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max * 2 && value.isWellFormed() &&
    !value.includes('\0') && Boolean(value.trim()) && [...value].length <= max;
}

const title = z.string().refine(text => validText(text, titleLength)).transform(text => text.trim());
const content = z.string().refine(text => validText(text, contentLength));
const reference = z.number().int().min(1).max(maxEntries);
const references = z.array(reference).max(maxEntries);
const proposalSchema = z.strictObject({
  keep: z.array(z.strictObject({
    ref: reference, merge: references.optional(), title: title.optional(), content: content.optional(),
  })).min(1).max(maxEntries),
  remove: references,
  add: z.array(z.strictObject({ title, content, sourceRefs: references.min(1) })).max(maxEntries),
});

export type MemoryTidyProposal = z.infer<typeof proposalSchema>;

export function validateMemoryTidySource(source: readonly MemoryTidySource[]): void {
  const invalidInput = () => new AppError('memory_tidy_input_invalid', '请选择有效的记忆条目后重新整理。');
  if (!Array.isArray(source) || source.length < 1 || source.length > maxEntries) throw invalidInput();
  const ids = new Set<string>();
  for (const entry of source) {
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim() || ids.has(entry.id) ||
        !Number.isSafeInteger(entry.revision) || entry.revision < 1 ||
        !validText(entry.title, titleLength) || !validText(entry.content, contentLength)) throw invalidInput();
    ids.add(entry.id);
  }
}

export function validateMemoryTidyProposal(source: readonly MemoryTidySource[], proposal: unknown): MemoryTidyProposal {
  validateMemoryTidySource(source);
  const parsed = proposalSchema.safeParse(proposal);
  if (!parsed.success) throw invalidProposal();
  const result = parsed.data;
  if (source.length === 1 && (result.add.length || result.remove.length || result.keep[0].merge?.length)) throw invalidProposal();
  const covered = new Set<number>();
  function cover(ref: number) {
    if (ref > source.length || covered.has(ref)) throw invalidProposal();
    covered.add(ref);
  }
  for (const item of result.keep) {
    cover(item.ref);
    for (const ref of item.merge ?? []) cover(ref);
  }
  for (const ref of result.remove) cover(ref);
  if (covered.size !== source.length) throw invalidProposal();
  for (const item of result.add) {
    if (new Set(item.sourceRefs).size !== item.sourceRefs.length || item.sourceRefs.some(ref => ref > source.length)) {
      throw invalidProposal();
    }
  }
  return result;
}

export function memoryTidyChanges(source: readonly MemoryTidySource[], proposal: unknown): MemoryTidyChange[] {
  const checked = validateMemoryTidyProposal(source, proposal);
  const changes: MemoryTidyChange[] = [];
  const itemAt = (ref: number) => source[ref - 1];
  const fields = ({ title, content }: MemoryTidySource) => ({ title, content });
  for (const keep of checked.keep) {
    const item = itemAt(keep.ref);
    const before = fields(item);
    const after = { title: keep.title ?? before.title, content: keep.content ?? before.content };
    if (before.title !== after.title || before.content !== after.content) {
      changes.push({ id: item.id, kind: 'update', before, after });
    }
    for (const ref of keep.merge ?? []) {
      const merged = itemAt(ref);
      changes.push({ id: merged.id, kind: 'merge', before: fields(merged), mergeInto: item.id });
    }
  }
  for (const ref of checked.remove) {
    const removed = itemAt(ref);
    changes.push({ id: removed.id, kind: 'remove', before: fields(removed) });
  }
  for (const { title, content, sourceRefs } of checked.add) {
    changes.push({ id: randomUUID(), kind: 'add', after: { title, content }, derivedFrom: sourceRefs.map(ref => itemAt(ref).id) });
  }
  return changes;
}
