import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle, Page } from 'playwright-core';
import { FILL_EDITOR_HTML_LIMIT, FILL_EDITOR_TEXT_LIMIT } from '../contracts/tools.ts';
import type { ToolResult, UploadPayload } from './connection.ts';

export type EditorInputOptions = {
  text: string;
  mode: 'replace' | 'append';
  method: 'auto' | 'paste' | 'insert_text';
  html?: string;
  timeoutMs: number;
  check?(): void;
  write<T>(operation: () => Promise<T>): Promise<T>;
};

type CM5 = {
  getWrapperElement(): HTMLElement;
  getInputField(): HTMLElement;
  getValue(): string;
  posFromIndex(index: number): unknown;
  setSelection(anchor: unknown, head: unknown): void;
  focus(): void;
  getCursor(start: 'from' | 'to'): unknown;
  indexFromPos(position: unknown): number;
};
type CM6 = {
  contentDOM: HTMLElement;
  dom: HTMLElement;
  state: { doc: { toString(): string }; selection: { main: { from: number; to: number }; ranges: unknown[] } };
  dispatch(transaction: { selection: { anchor: number; head: number } }): void;
  focus(): void;
};
type EditorElement = HTMLElement & {
  CodeMirror?: CM5;
  cmView?: { view?: CM6; rootView?: { view?: CM6 } };
  cmTile?: { root?: { view?: CM6 } };
};

function attach(node: Element) {
  if (!(node instanceof HTMLElement) || !node.isConnected) return null;
  let target: HTMLElement = node;
  let visible: HTMLElement = node;
  let cm5: CM5 | undefined;
  let cm6: CM6 | undefined;
  const wrapper5 = node.closest<EditorElement>('.CodeMirror');
  const wrapper6 = node.closest<EditorElement>('.cm-editor');
  if (wrapper5) {
    cm5 = wrapper5.CodeMirror;
    if (!cm5 || typeof cm5.getValue !== 'function' || typeof cm5.getInputField !== 'function' ||
        cm5.getWrapperElement?.() !== wrapper5 || typeof cm5.setSelection !== 'function' ||
        typeof cm5.posFromIndex !== 'function' || typeof cm5.indexFromPos !== 'function' || typeof cm5.getCursor !== 'function') return null;
    const field = cm5.getInputField();
    if (!(field instanceof HTMLTextAreaElement) && !(field instanceof HTMLElement && field.isContentEditable)) return null;
    if (!wrapper5.contains(field)) return null;
    target = field;
    visible = wrapper5;
  } else if (wrapper6) {
    const fields = wrapper6.querySelectorAll<EditorElement>('.cm-content');
    if (fields.length !== 1 || !fields[0].isContentEditable) return null;
    target = fields[0];
    visible = wrapper6;
    for (const element of [fields[0], wrapper6]) {
      const view = element.cmView?.view ?? element.cmView?.rootView?.view ?? element.cmTile?.root?.view;
      if (view?.contentDOM === target && view.dom === wrapper6 && typeof view.dispatch === 'function' &&
          typeof view.state?.doc?.toString === 'function' && view.state.doc.toString !== Object.prototype.toString) {
        cm6 = view;
        break;
      }
    }
    if (!cm6) return null;
  } else if (node.isContentEditable) {
    while (target.parentElement?.isContentEditable) target = target.parentElement;
  } else if (!(node instanceof HTMLInputElement) && !(node instanceof HTMLTextAreaElement)) {
    return null;
  }

  const native = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : null;
  if (native instanceof HTMLInputElement && !['text', 'search', 'tel', 'url', 'password'].includes(native.type)) return null;
  const password = target instanceof HTMLInputElement && target.type === 'password';
  const kind = cm5 || cm6 ? 'editor_model' : native ? 'native' : 'editable';
  const normalize = (value: string) => value.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
  const editable = () => target.isConnected && visible.isConnected && (!native || !native.matches(':disabled') && !native.readOnly) &&
    !target.closest('[aria-disabled="true"],[aria-readonly="true"],[inert]') && (native || target.isContentEditable) &&
    (password === (target instanceof HTMLInputElement && target.type === 'password'));
  function editorText(container: Element): string {
    const blocks = 'div,p,li,ol,ul,pre,blockquote,section,article,h1,h2,h3,h4,h5,h6';
    const segments: string[] = [];
    let inline: Array<Text | HTMLElement> = [];
    const flush = () => {
      if (!inline.length) return;
      // Chrome inserts a placeholder BR in an empty editing line. An inline
      // BR alongside text is an authored break and must still be counted.
      const placeholders = inline.every(node => node instanceof HTMLElement && node.localName === 'br');
      segments.push(placeholders ? '\n'.repeat(inline.length - 1) : inline.map(node =>
        node instanceof Text ? node.data : node.localName === 'br' ? '\n' : editorText(node)).join(''));
      inline = [];
    };
    for (const node of container.childNodes) {
      if (node instanceof Text && node.data) inline.push(node);
      if (!(node instanceof HTMLElement) || node.hidden || node.matches('script,style,[aria-hidden="true"]')) continue;
      if (node.matches(blocks)) {
        flush();
        segments.push(editorText(node));
      } else inline.push(node);
    }
    flush();
    return segments.join('\n');
  }
  const read = () => {
    if (cm5) return cm5.getValue();
    if (cm6) return cm6.state.doc.toString();
    if (native) return native.value;
    return editorText(target);
  };
  const root = target.getRootNode();
  const document = target.ownerDocument;
  const selection = () => root instanceof ShadowRoot ? (root as ShadowRoot & { getSelection?(): Selection | null }).getSelection?.() ?? document.getSelection() : document.getSelection();
  const focused = () => document.hasFocus() && (root instanceof ShadowRoot ? root.activeElement : document.activeElement) === target;
  const selected = (from: number, to: number, mode: 'replace' | 'append') => {
    if (cm5) return cm5.indexFromPos(cm5.getCursor('from')) === from && cm5.indexFromPos(cm5.getCursor('to')) === to;
    if (cm6) {
      const value = cm6.state.selection;
      return value?.ranges?.length === 1 && value.main.from === from && value.main.to === to;
    }
    if (native) return native.selectionStart === from && native.selectionEnd === to;
    const current = selection();
    if (!current || current.rangeCount !== 1) return false;
    const range = current.getRangeAt(0);
    return range.startContainer === target && range.endContainer === target && range.endOffset === target.childNodes.length &&
      range.startOffset === (mode === 'append' ? target.childNodes.length : 0);
  };

  let previous = '', expected = '', from = 0, to = 0, mode: 'replace' | 'append' = 'replace';
  let blockUnrelatedInput: ((event: Event) => void) | undefined;
  const ready = () => Boolean(editable() && focused() && read() === previous && selected(from, to, mode));
  const paste = (clipboardData: DataTransfer) => {
    if (!ready()) return { dispatched: false, handled: false };
    const position = selection()?.anchorNode;
    const child = position instanceof Element ? position : position?.parentElement;
    const dispatchTo = !native && child && target.contains(child) ? child : target;
    const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true, composed: true });
    dispatchTo.dispatchEvent(event);
    return { dispatched: true, handled: event.defaultPrevented };
  };


  return {
    visible,
    kind,
    ready,
    prepare(text: string, requestedMode: 'replace' | 'append') {
      if (!editable()) return { code: 'not_editable' as const };
      previous = read();
      mode = requestedMode;
      if (native instanceof HTMLInputElement && /\n/.test(text)) return { code: 'invalid_args' as const };
      expected = (mode === 'append' ? previous : '') + text;
      if (native && kind === 'native' && native.maxLength >= 0 && expected.length > native.maxLength) return { code: 'max_length_exceeded' as const };
      to = previous.length;
      from = mode === 'append' ? to : 0;
      if (cm5) {
        cm5.focus();
        cm5.setSelection(cm5.posFromIndex(from), cm5.posFromIndex(to));
      } else if (cm6) {
        cm6.focus();
        cm6.dispatch({ selection: { anchor: from, head: to } });
      } else {
        target.focus({ preventScroll: true });
        if (!focused() || !editable()) return { code: 'not_interactable' as const };
        if (native) native.setSelectionRange(from, to);
        else {
          const current = selection();
          if (!current) return { code: 'not_interactable' as const };
          const range = document.createRange();
          range.selectNodeContents(target);
          if (mode === 'append') range.collapse(false);
          current.removeAllRanges();
          current.addRange(range);
        }
      }
      if (!ready()) return { code: 'not_interactable' as const };
      return { same: normalize(previous) === normalize(expected), expectedLength: expected.length };
    },
    arm() {
      if (!ready()) return false;
      // Chromium's native insertion is scoped to the Page. Also guard the
      // target document against a same-frame focus change before the event.
      blockUnrelatedInput = event => {
        if (event.isTrusted && (event.composedPath()[0] !== target || !ready())) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      };
      document.defaultView?.addEventListener('beforeinput', blockUnrelatedInput, true);
      return true;
    },
    disarm() {
      if (blockUnrelatedInput) document.defaultView?.removeEventListener('beforeinput', blockUnrelatedInput, true);
    },
    paste(text: string, html?: string) {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', text);
      if (html !== undefined) clipboardData.setData('text/html', html);
      return paste(clipboardData);
    },
    pasteImage({ name, mime, bytes }: { name: string; mime: string; bytes: string }) {
      const clipboardData = new DataTransfer();
      const data = Uint8Array.from(atob(bytes), character => character.charCodeAt(0));
      clipboardData.items.add(new File([data], name, { type: mime }));
      return paste(clipboardData).dispatched;
    },
    verify() {
      if (!editable()) return { verified: false, changed: true };
      const value = read();
      return {
        verified: normalize(value) === normalize(expected), changed: normalize(value) !== normalize(previous),
        valueLength: value.length,
        ...(!password ? { value: value.slice(0, 120), previewOnly: true, previewTruncated: value.length > 120 } : {}),
      };
    },
  };
}

/** Send a single file to the identified editor's paste handler without using system clipboard state. */
export async function pasteEditorImage(element: ElementHandle<Element>, file: UploadPayload,
  write: (work: () => Promise<boolean>) => Promise<boolean>) {
  const editor = await element.evaluateHandle(attach);
  try {
    const prepared = await editor.evaluate(value => value?.prepare('', 'append'));
    if (!prepared || 'code' in prepared) return false;
    return await write(() => editor.evaluate((value, image) => value?.pasteImage(image) === true,
      { name: file.name, mime: file.mimeType, bytes: file.buffer.toString('base64') }));
  } finally { await editor.dispose().catch(() => {}); }
}

function blockOtherFrameInput() {
  const block = (event: Event) => {
    if (!event.isTrusted) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  window.addEventListener('beforeinput', block, true);
  return () => window.removeEventListener('beforeinput', block, true);
}

const tags = ['p', 'div', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'code', 'pre', 'blockquote', 'ol', 'ul', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
const permittedTags = new Set(tags);
const blockTags = ['p', 'div', 'pre', 'blockquote', 'ol', 'ul', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
function htmlTokens(html: string) {
  const pattern = /<([a-z][a-z0-9]*)\s*(\/?)>|<\/([a-z][a-z0-9]*)\s*>|[^<]+/iy;
  const tokens: string[] = [];
  const open: string[] = [];
  let position = 0;
  while (position < html.length) {
    pattern.lastIndex = position;
    const part = pattern.exec(html);
    if (!part) return null;
    position = pattern.lastIndex;
    const tag = (part[1] ?? part[3])?.toLowerCase();
    if (!tag) continue;
    if (!permittedTags.has(tag) || part[2] === '/' && tag !== 'br') return null;
    if (part[3]) {
      if (open.pop() !== tag) return null;
      tokens.push('/' + tag);
    } else {
      if (tag !== 'br') open.push(tag);
      if (open.length > 64 || tokens.length > 20_000) return null;
      tokens.push(tag);
    }
  }
  return open.length ? null : tokens;
}

function validatedHtmlTokens(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > FILL_EDITOR_HTML_LIMIT || !raw.isWellFormed() || raw.includes('\0')) return null;
  const tokens = htmlTokens(raw);
  return tokens?.length ? tokens : null;
}

export function editorFormattingSourceValid(raw: string): boolean {
  return validatedHtmlTokens(raw) !== null;
}

function scrubFormatting(element: Element, options: { html: string; tags: string[]; blocks: string[] }) {
  const template = element.ownerDocument.createElement('template');
  template.innerHTML = options.html;
  const tokens: string[] = [];
  let text = '', lineBoundary = false;
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  function walk(parent: Node): string {
    let html = '';
    for (const node of parent.childNodes) {
      if (node instanceof Text) {
        if (lineBoundary && text) text += '\n';
        lineBoundary = false;
        text += node.data;
        html += escape(node.data);
        continue;
      }
      if (!(node instanceof HTMLElement) || node.attributes.length || !options.tags.includes(node.localName)) throw new Error();
      const tag = node.localName;
      tokens.push(tag);
      if (tag === 'br') { text += '\n'; lineBoundary = false; html += '<br>'; continue; }
      const block = options.blocks.includes(tag);
      if (block && text) lineBoundary = true;
      html += '<' + tag + '>' + walk(node) + '</' + tag + '>';
      if (block && text) lineBoundary = true;
      tokens.push('/' + tag);
    }
    return html;
  }
  try { return { html: walk(template.content), text, tokens }; } catch { return null; }
}

const preflight = (code: string, text: string): ToolResult => ({ ok: false, code, text });
const invalidHtml = () => preflight('editor_html_invalid', '富文本只能包含受支持的纯格式标签，正文必须与纯文本一致。');
const unavailable = () => preflight('not_interactable', '当前编辑器无法确认焦点、选区或输入目标，请重新定位。');

export async function fillEditorInput(page: Page, element: ElementHandle<Element>, options: EditorInputOptions): Promise<ToolResult> {
  const { mode, method, timeoutMs } = options;
  options.check?.();
  if (typeof options.text !== 'string' || !options.text.isWellFormed() || options.text.includes('\0') ||
      !['replace', 'append'].includes(mode) || !['auto', 'paste', 'insert_text'].includes(method)) {
    return preflight('invalid_args', '请提供有效的编辑器正文和输入方式。');
  }
  const text = options.text.replace(/\r\n?/g, '\n');
  if (options.text.length > FILL_EDITOR_TEXT_LIMIT) return preflight('text_too_long', '编辑器正文超过单次十万字符上限。');
  const frame = await element.ownerFrame();
  if (!frame || frame.isDetached() || frame.page() !== page) return unavailable();
  let html: string | undefined;
  if (options.html !== undefined) {
    if (method === 'insert_text') return preflight('invalid_args', '富文本须使用 auto 或 paste。');
    if (typeof options.html === 'string' && options.html.length > FILL_EDITOR_HTML_LIMIT) {
      return preflight('text_too_long', '富文本超过单次十万字符上限。');
    }
    const tokens = validatedHtmlTokens(options.html);
    if (!tokens) return invalidHtml();
    const clean = await element.evaluate(scrubFormatting, { html: options.html, tags, blocks: blockTags }).catch(() => null);
    const lineText = (value: string) => value.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
    if (!clean || clean.tokens.join(',') !== tokens.join(',') || lineText(clean.text) !== lineText(text)) return invalidHtml();
    html = clean.html;
  }
  const paste = method === 'paste' || html !== undefined;
  const editor = await element.evaluateHandle(attach);
  let visible;
  try {
    const kind = await editor.evaluate(value => value?.kind);
    if (!kind) return preflight('not_editable', '目标不是可核验的文本编辑器。');
    if (html !== undefined && kind !== 'editable') return invalidHtml();
    const shell = await editor.getProperty('visible');
    visible = shell.asElement();
    if (!visible) { await shell.dispose(); return unavailable(); }
    options.check?.();
    try { await visible.click({ trial: true, timeout: timeoutMs }); }
    catch { return unavailable(); }
    options.check?.();
    const prepared = await editor.evaluate((value, input) => value!.prepare(input.text, input.mode), { text, mode }).catch(() => null);
    if (!prepared) return unavailable();
    if (prepared.code === 'max_length_exceeded') return preflight(prepared.code, '目标输入框的字数上限不足。');
    if (prepared.code === 'invalid_args') return preflight(prepared.code, '单行输入框无法容纳多行正文。');
    if (prepared.code === 'not_editable') return preflight(prepared.code, '目标编辑器已不可编辑。');
    if (prepared.code) return unavailable();
    let dispatched = false, handled = true;
    if (!prepared.same || html !== undefined) {
      if (paste) {
        ({ dispatched, handled } = await options.write(() => {
          options.check?.();
          return editor.evaluate((value, input) => value!.paste(input.text, input.html), { text, html });
        }));
        if (!dispatched) return unavailable();
      } else {
        const frames = new Set(page.frames());
        const reports = await Promise.allSettled([...frames].filter(other => other !== frame).map(other => other.evaluateHandle(blockOtherFrameInput)));
        const guards = reports.flatMap(report => report.status === 'fulfilled' ? [report.value] : []);
        try {
          if (guards.length !== reports.length) return unavailable();
          options.check?.();
          if (!await editor.evaluate(value => value!.arm())) return unavailable();
          dispatched = await options.write(async () => {
            options.check?.();
            if (frame.isDetached() || page.frames().some(other => !frames.has(other)) || !await editor.evaluate(value => value!.ready())) return false;
            options.check?.();
            if (text) await page.keyboard.insertText(text);
            else await page.keyboard.press('Backspace');
            return true;
          });
          if (!dispatched) return unavailable();
        } finally {
          await Promise.allSettled([
            editor.evaluate(value => value!.disarm()),
            ...guards.map(async guard => {
              try { await guard.evaluate(stop => stop()); } finally { await guard.dispose(); }
            }),
          ]);
        }
      }
    }
    const limit = performance.now() + Math.min(timeoutMs, 1_200);
    options.check?.();
    let readback = await editor.evaluate(value => value!.verify());
    while (!readback.verified && performance.now() < limit) {
      await delay(60);
      options.check?.();
      readback = await editor.evaluate(value => value!.verify());
    }
    const verified = readback.verified && !(html !== undefined && prepared.same && !handled);
    const evidence = { inputReadback: {
      ...readback, method: paste ? 'paste' : 'insert_text', trusted: !paste, mode, expectedLength: prepared.expectedLength,
      verified, verificationNormalization: kind === 'editable' ? 'editor_line_breaks' : 'crlf_nbsp',
      ...(html !== undefined ? { formattingVerified: false } : {}),
    } };
    if (!verified) {
      const ignored = paste && !handled && !readback.changed;
      return { ok: false, code: ignored ? 'paste_rejected' : 'verify_failed',
        text: ignored ? '编辑器未接受页面内粘贴。请先核对原内容。' : '编辑器读回与原文不一致，请核对当前内容。',
        evidence, effect: { dispatched } };
    }
    return { ok: true, text: '完整编辑器正文已读回核验。', evidence,
      effect: { dispatched, verified: true, verifiedScope: 'page_effect' } };
  } finally {
    await visible?.dispose().catch(() => {});
    await editor.dispose().catch(() => {});
  }
}
