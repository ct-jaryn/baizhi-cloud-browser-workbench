import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../../../contracts/index.ts';
import { validatePublicationDraft } from '../index.ts';
import type { PublicationDraft } from '../index.ts';
import type { CsdnInspection, CsdnPublishingPort } from './csdn.ts';
import { CSDN_MARKDOWN_MEDIA_PATTERN } from './csdn-probe.ts';
import type { CsdnEditorProbe, CsdnPreparationAction } from './csdn-probe.ts';

export type CsdnPreparationStep =
  | { kind: 'activate_title' | 'open_settings' | 'open_tag_picker' | 'close_tag_picker' }
  | { kind: 'fill_title' | 'fill_markdown' | 'fill_tag' | 'commit_tag'; value: string };

export type CsdnPreparationStepRunner = (
  tabId: number, step: CsdnPreparationStep, verify: (current: CsdnEditorProbe) => boolean,
  beforeMutation: () => Promise<void>, signal?: AbortSignal, assertWriteWindow?: () => void,
) => Promise<void>;

const issue = (code: string, text: string) => new AppError(code, text, 409);
const blocked = () => issue('publication_editor_not_ready', 'CSDN 当前编辑器未达到可安全准备的状态');
const otherDraft = () => issue('publication_editor_content_mismatch', 'CSDN 当前页面有其他稿件内容或标签，请核对原编辑器');
const hasAction = (probe: CsdnEditorProbe, action: CsdnPreparationAction) => probe.preparation?.actions.includes(action) === true;
const emptyBody = (probe: CsdnEditorProbe) => probe.body === '' || probe.editorModel === 'cledit' && probe.body === '\n';

function bodyMatches(probe: CsdnEditorProbe, source: string) {
  const normalized = source.replace(/\r\n/g, '\n');
  const expected = probe.editorModel === 'cledit' && !normalized.endsWith('\n') ? normalized + '\n' : normalized;
  return probe.body === expected;
}

function editorState(probe: CsdnEditorProbe) {
  return JSON.stringify([probe.url, probe.authorId, probe.title, probe.body, probe.editorModel, probe.selectedTags,
    probe.fieldChecks, probe.markdownHasMedia, probe.blocking, probe.preparation]);
}

function tagsMatch(probe: CsdnEditorProbe, approved: ReadonlySet<string>) {
  return probe.selectedTags.length === approved.size && probe.selectedTags.every(tag => approved.has(tag));
}

/** Prepare a dedicated first-party tab from an immutable authorized draft. */
export async function prepareCsdnEditor(port: CsdnPublishingPort, input: {
  tabId: number; authorId: string; draft: PublicationDraft; tags: readonly string[];
  signal?: AbortSignal; beforeMutation: () => Promise<void>; assertWriteWindow?: () => void;
}): Promise<{ tabId: number; selectedTags: readonly string[]; submissionPort: CsdnPublishingPort }> {
  const { tabId, authorId, draft, tags, signal, beforeMutation, assertWriteWindow } = input;
  const title = draft.title.trim();
  const approved = new Set(tags);
  if (!validatePublicationDraft('csdn', draft).ok || /[\u0000-\u001f\u007f]/.test(draft.title) ||
      /\u0000|\r(?!\n)/.test(draft.body) || CSDN_MARKDOWN_MEDIA_PATTERN.test(draft.body) ||
      draft.coverRef || draft.imageRefs?.length || draft.imageRequirement === 'required') {
    throw issue('publishing_driver_unsupported', '当前 CSDN 准备仅支持可完整读回且无需配图的 Markdown 原稿');
  }
  if (tags.length < 1 || tags.length > 5 || approved.size !== tags.length ||
      tags.some(tag => !tag || tag !== tag.trim() || Array.from(tag).length > 32 || /[\u0000-\u001f\u007f]/.test(tag))) {
    throw issue('publishing_tags_invalid', '请明确提供 1–5 个互不重复的 CSDN 标签，每个至多 32 字');
  }

  async function readUntil(predicate: (probe: CsdnEditorProbe, result: CsdnInspection) => boolean) {
    for (const pause of [0, 100, 250, 500, 750, 1000]) {
      signal?.throwIfAborted();
      if (pause) await delay(pause, undefined, { signal });
      const result = await port.inspect(tabId, signal);
      const { probe } = result;
      if (probe.kind !== 'editor') throw blocked();
      if (probe.authorId && probe.authorId !== authorId) throw issue('publishing_author_mismatch', 'CSDN 当前页面无法核验原登录账号');
      if (authorId && probe.authorId === authorId && !probe.blocking && probe.editorModel && probe.body !== null && predicate(probe, result)) {
        return probe;
      }
    }
    throw blocked();
  }

  let editor = await readUntil(() => true);
  function requireCompatible(probe: CsdnEditorProbe) {
    if (probe.markdownHasMedia || !emptyBody(probe) && !bodyMatches(probe, draft.body) ||
        (probe.preparation?.titleEditable || probe.preparation?.settingsOpen) && probe.title && probe.title !== title ||
        probe.selectedTags.some(tag => !approved.has(tag))) throw otherDraft();
  }
  requireCompatible(editor);

  const perform = async (step: CsdnPreparationStep, after: (probe: CsdnEditorProbe) => boolean) => {
    if (!port.prepareStep || !hasAction(editor, step.kind)) throw blocked();
    const protectedState = editorState(editor);
    signal?.throwIfAborted();
    await port.prepareStep(tabId, step, probe => editorState(probe) === protectedState, beforeMutation, signal, assertWriteWindow);
    editor = await readUntil((probe) => {
      requireCompatible(probe);
      return after(probe);
    });
  };

  if (editor.title !== title) {
    if (!editor.preparation?.titleEditable) await perform({ kind: 'activate_title' }, probe => probe.preparation?.titleEditable === true);
    if (editor.title && editor.title !== title) throw otherDraft();
    if (editor.title !== title) await perform({ kind: 'fill_title', value: title }, probe => probe.title === title);
  }
  if (!bodyMatches(editor, draft.body)) {
    await perform({ kind: 'fill_markdown', value: draft.body }, probe => bodyMatches(probe, draft.body) && probe.title === title);
  }
  if (editor.preparation && !editor.preparation.settingsOpen) {
    await perform({ kind: 'open_settings' }, probe => Boolean(probe.preparation?.settingsOpen));
  }

  for (const tag of tags) {
    if (editor.selectedTags.includes(tag)) continue;
    if (!editor.preparation?.tagPickerOpen) {
      await perform({ kind: 'open_tag_picker' }, probe => hasAction(probe, 'fill_tag'));
    }
    const value = editor.preparation?.tagInputValue;
    if (value && value !== tag && !editor.selectedTags.includes(value)) throw otherDraft();
    if (value !== tag || !hasAction(editor, 'commit_tag')) {
      await perform({ kind: 'fill_tag', value: tag }, probe => probe.preparation?.tagInputValue === tag && hasAction(probe, 'commit_tag'));
    }
    await perform({ kind: 'commit_tag', value: tag }, probe => probe.selectedTags.includes(tag));
  }
  if (editor.preparation?.tagPickerOpen) await perform({ kind: 'close_tag_picker' }, probe => !probe.preparation?.tagPickerOpen);

  const prepared = (probe: CsdnEditorProbe) => probe.authorId === authorId && !probe.blocking && !probe.markdownHasMedia &&
    probe.title === title && bodyMatches(probe, draft.body) && !probe.preparation?.tagPickerOpen && tagsMatch(probe, approved) &&
    probe.fieldChecks.some(check => check.field === 'tags' && check.required && check.state === 'present') &&
    probe.fieldChecks.every(check => !check.required || check.state === 'present');
  const final = await readUntil((probe, result) => Boolean(result.finalRef && prepared(probe)));
  const submissionPort: CsdnPublishingPort = {
    inspect: async (currentTab, currentSignal) => {
      const observation = await port.inspect(currentTab, currentSignal);
      if (currentTab === tabId && observation.probe.kind === 'editor' && !prepared(observation.probe)) throw otherDraft();
      return observation;
    },
    dispatch: async (currentTab, ref, verify, currentSignal, additionalWindow, beforeClick) => currentTab === tabId ?
      port.dispatch(currentTab, ref, probe => prepared(probe) && verify(probe), currentSignal, () => {
        assertWriteWindow?.();
        additionalWindow?.();
      }, beforeClick) : 'not_dispatched',
  };
  return { tabId, selectedTags: final.selectedTags, submissionPort };
}
