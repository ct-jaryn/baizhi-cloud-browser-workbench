// SPDX-License-Identifier: AGPL-3.0-only
// Fixed editor transactions from management/relay/lib/agent/page-extractors.js
// at ct-jaryn/jaryn-browser-agent @ d062bbeafb58609250ef8d6c083f1892ab9efadb.
import { CSDN_PROBE_HELPERS } from './csdn-dom-source.ts';
import { CSDN_PUBLISHING_PROBE } from './csdn-probe.ts';

const markdownWriter = String.raw`async (element, { authorId, title, before, documentKey, source }) => {
  ${CSDN_PROBE_HELPERS}
  const { data, preparationTargets } = ${CSDN_PUBLISHING_PROBE};
  if (data?.kind !== 'editor' || preparationTargets?.fill_markdown !== element || !element.isConnected ||
      data.authorId !== authorId || data.title !== title || data.body !== before ||
      data.preparation?.documentKey !== documentKey ||
      (before !== '' && (data.editorModel !== 'cledit' || before !== '\n'))) return false;
  const rect = element.getBoundingClientRect();
  const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
  const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
  if (!element.contains(document.elementFromPoint(x, y))) return false;

  const model = findCsdnMarkdownModel(element);
  const normalized = source.replace(/\r\n/g, '\n');
  if (model && data.editorModel === 'cledit') {
    const next = normalized.endsWith('\n') ? normalized : normalized + '\n';
    await model.store.dispatch('content/patchCurrent', { text: next });
    await model.vm.$nextTick();
    const current = findCsdnMarkdownModel(element);
    return current?.content.id === documentKey && current.content.text === next;
  }
  const view = findCodeMirror6View(element);
  if (data.editorModel !== 'codemirror6' || view?.contentDOM !== element || view.state.readOnly || !view.dom?.contains(element) ||
      typeof view.dispatch !== 'function' || view.state.doc.toString() !== before) return false;
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: normalized }, selection: { anchor: normalized.length }, userEvent: 'input.paste' });
  return view.state.doc.toString() === normalized;
}`;

// Playwright serializes a callable with its element and structured arguments.
// Compile only the fixed source in Node so CSP does not affect the page action.
export const CSDN_WRITE_MARKDOWN = new Function(`return (${markdownWriter});`)() as
  (element: Element, input: { authorId: string; title: string; before: string | null; documentKey: string | null | undefined; source: string }) => Promise<boolean>;
