import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { JSHandle, Page } from 'playwright-core';
import { z } from 'zod';
import { MIAOXIANG_STUDIO_URL, miaoxiangGenerationId, miaoxiangLyricsSha256, miaoxiangSongText, normalizeMiaoxiangText as normalize } from '../contracts/miaoxiang.ts';
import type { ToolResult } from './connection.ts';
import { fillEditorInput } from './editor-input.ts';

export { MIAOXIANG_STUDIO_URL };

type SongInput = { lyrics: string; style: string };
type Action = { check(): void; write<T>(work: () => Promise<T>): Promise<T> };
type Generation = { node: Element; id: string; status: 'pending' | 'completed' };
type Studio = {
  document: Document;
  anyForm: boolean;
  lyrics: HTMLElement | null;
  style: HTMLTextAreaElement | null;
  button: HTMLButtonElement | null;
  lyricsValue: string | null;
  list: Element | null;
  groups: Generation[] | null;
};
type AssetRead = { status: 'pending' } | { status: 'completed'; songs: { id: string; lyrics: string }[] };
const songInput = z.strictObject(miaoxiangSongText);

const preflight = (): ToolResult => ({
  ok: false, code: 'miaoxiang_preflight_failed', text: '当前妙响专业模式的原文或生成记录无法核对。',
});
const generationUnknown = (): ToolResult => ({
  ok: false, code: 'miaoxiang_generation_unknown', text: '生成已尝试，原生成组未确认。请核对当前任务。',
});
const digest = (lyrics: string) => createHash('sha256').update(normalize(lyrics), 'utf8').digest('hex');
function bounded<T>(work: Promise<T>, timeout: number) {
  const controller = new AbortController();
  const expired = delay(timeout, undefined, { signal: controller.signal, ref: false }).then(() => { throw new Error('Studio observation timed out'); });
  return Promise.race([work, expired]).finally(() => controller.abort());
}
const dispose = async (handle: JSHandle | undefined) => { if (handle) await bounded(handle.dispose(), 500).catch(() => {}); };

// These page markers define the supported DOM evidence. A site without them cannot authorize generation.
const studioProbe = String.raw`() => {
  if (location.href !== ${JSON.stringify(MIAOXIANG_STUDIO_URL)} || window.top !== window) return null;
  const visible = node => {
    if (!node?.isConnected || !node.getClientRects().length) return false;
    for (let current=node; current; current=current.parentElement) {
      const style=getComputedStyle(current);
      if (current.hidden || current.getAttribute('aria-hidden')==='true' || style.display==='none' ||
          style.visibility!=='visible' || style.opacity==='0') return false;
    }
    return true;
  };
  const all = (root,selector) => [...root.querySelectorAll(selector)].filter(visible);
  const only = nodes => nodes.length===1 ? nodes[0] : null;
  const available = node => node && !node.closest('[inert],[aria-disabled="true"],[aria-readonly="true"]');
  const idValid = value => /^[A-Za-z0-9_-]{1,160}$/.test(value || '');
  const label = node => node.innerText.trim();
  const completed = value => value==='已完成' || value==='生成完成';
  const lyrics = all(document,'[data-testid="lyric-editor"][contenteditable="true"],[data-testid="lyric-editor"] [contenteditable="true"]');
  const styles = all(document,'textarea[data-testid="style-prompt-textarea"]');
  const buttons = all(document,'button[data-testid="create-song-button"]');
  const editor = only(lyrics), style = only(styles), button = only(buttons);
  const heading = only(all(document,'[data-testid="music-generation-list"]'));

  // Count native editing lines, treating the solitary line-break caret in a Quill paragraph as empty.
  function editorText(node) {
    const parts=[];
    let inline='', breaks=0, hasText=false;
    const flush=()=>{
      if (hasText || breaks) parts.push(hasText ? inline : '\n'.repeat(Math.max(0,breaks-1)));
      inline='';breaks=0;hasText=false;
    };
    for (const child of node.childNodes) {
      if (child.nodeType===3) {
        inline+=child.textContent;
        hasText ||= Boolean(child.textContent);
      } else if (child.nodeType===1) {
        if (child.hidden || child.getAttribute('aria-hidden')==='true') continue;
        if (child.tagName==='BR') { inline+='\n';breaks++;continue; }
        if (!['P','DIV','SPAN'].includes(child.tagName)) return null;
        const text=editorText(child);
        if (text===null) return null;
        if (child.tagName==='SPAN') { inline+=text;hasText ||= Boolean(text); }
        else { flush();parts.push(text); }
      }
    }
    flush();
    return parts.join('\n');
  }

  function generation(node) {
    const id=node.getAttribute('data-generation-id'), status=node.getAttribute('data-generation-status');
    const badge=only(all(node,'[data-testid="generation-status"]').filter(item=>item.closest('[data-generation-id]')===node));
    if (!idValid(id) || !badge) return null;
    if (status==='pending' && /^[01]\/2\s*首歌曲生成中$/.test(label(badge)) ||
        status==='completed' && completed(label(badge))) return {node,id,status};
    return null;
  }

  const rows=heading && all(heading,'[data-generation-id]');
  const groups=rows && rows.length<=100 ? rows.map(generation) : null;
  const validGroups=groups && groups.every(Boolean) && new Set(groups.map(group=>group.id)).size===groups.length ? groups : null;
  return {
    document, anyForm:Boolean(lyrics.length || styles.length || buttons.length),
    lyrics:available(editor) && editor.isContentEditable && !editor.parentElement?.isContentEditable ? editor : null,
    style:available(style) && !style.matches(':disabled') && !style.readOnly ? style : null,
    button:available(button) && !button.matches(':disabled') && label(button)==='生成歌曲' ? button : null,
    lyricsValue:editor ? editorText(editor) : null, list:heading, groups:validGroups,
    readAssets(group) {
      const songNodes=all(group.node,'[data-song-id]').filter(node=>node.closest('[data-generation-id]')===group.node);
      if (songNodes.length!==2) return null;
      const songs=songNodes.map(node=>{
        const id=node.getAttribute('data-song-id');
        const badge=only(all(node,'[data-testid="song-status"]').filter(item=>item.closest('[data-song-id]')===node));
        const lyrics=only(all(node,'[data-testid="song-lyrics"]').filter(item=>item.closest('[data-song-id]')===node));
        const text=lyrics?.innerText;
        return idValid(id) && node.getAttribute('data-song-status')==='completed' && badge && completed(label(badge)) &&
          typeof text==='string' && text.length>0 && text.length<=4000 ? {id,lyrics:text} : null;
      });
      return songs.every(Boolean) && songs[0].id!==songs[1].id ? songs : null;
    },
  };
}`;

const sameReadyGroup = String.raw`(original,now) => Boolean(now && original.document===now.document &&
  original.list===now.list && now.groups && original.groups.length===now.groups.length &&
  original.groups.every((group,index)=>group.id===now.groups[index].id && now.groups[index].status==='completed'))`;

const installClickGate = String.raw`(original,{lyrics,style,timeout}) => {
  const read=${studioProbe}, same=${sameReadyGroup};
  const matches=()=>{
    const now=read();
    return same(original,now) && original.button===now.button && original.lyrics===now.lyrics &&
      original.style===now.style && now.lyricsValue===lyrics && now.style.value===style;
  };
  if (!matches()) return null;
  let state='waiting';
  function onClick(event) {
    const allowed=state==='armed' && event.isTrusted && event.composedPath().includes(original.button) && matches();
    if (allowed) state='allowed';
    else {
      if (state!=='allowed') state='blocked';
      event.preventDefault();event.stopImmediatePropagation();
    }
  }
  function release(){clearTimeout(expiry);clearTimeout(cleanup);window.removeEventListener('click',onClick,true);}
  const expiry=setTimeout(()=>{if(state==='waiting'||state==='armed')state='expired';},timeout+1000);
  const cleanup=setTimeout(release,timeout+15000);
  window.addEventListener('click',onClick,true);
  return {arm:()=>{if(state!=='waiting'||!matches())return false;state='armed';return true;},status:()=>state,release};
}`;
type ClickGate = { arm(): boolean; status(): string; release(): void };
type ClickExpectation = SongInput & { timeout: number };
const armNativeClick = new Function(`return (${installClickGate});`)() as (original: Studio | null, expected: ClickExpectation) => ClickGate | null;

const newGeneration = String.raw`original => {
  const now=(${studioProbe})();
  if (!now?.groups || now.document!==original.document || now.list!==original.list) return null;
  const prior=new Set(original.groups.map(group=>group.id));
  if (now.groups.length!==prior.size+1 || original.groups.some(group=>
    !now.groups.some(current=>current.id===group.id && current.status==='completed'))) return null;
  const added=now.groups.filter(group=>!prior.has(group.id));
  return added.length===1 && added[0].status==='pending' && now.groups.filter(group=>group.status==='pending').length===1
    ? added[0].id : null;
}`;

const readAssets = String.raw`id => {
  const studio=(${studioProbe})();
  const group=studio?.groups?.find(item=>item.id===id);
  if (!group) return null;
  if (group.status==='pending') return {status:'pending'};
  const songs=studio.readAssets(group);
  return songs ? {status:'completed',songs} : null;
}`;
const readStudio = `(${studioProbe})()`;
const findNewGeneration = new Function(`return (${newGeneration});`)() as (original: Studio | null) => string | null;
const observeAssets = new Function(`return (${readAssets});`)() as (id: string) => AssetRead | null;

export async function generateMiaoxiangSong(page: Page, input: SongInput, action: Action, timeout: number): Promise<ToolResult> {
  const parsed = songInput.safeParse(input);
  if (!parsed.success) return preflight();
  const lyrics = normalize(input.lyrics), style = normalize(input.style);
  let attempted = false;
  let proof: JSHandle<Studio | null> | undefined;
  let gate: JSHandle<ClickGate | null> | undefined;
  let lyricsNode: JSHandle | undefined, styleNode: JSHandle | undefined, buttonNode: JSHandle | undefined;
  try {
    action.check();
    const frame = page.mainFrame();
    if (frame.url() !== MIAOXIANG_STUDIO_URL) return preflight();
    proof = await bounded(frame.evaluateHandle<Studio | null>(readStudio), timeout);
    if (await bounded(proof.evaluate(view => view?.anyForm === false), timeout)) {
      const professional = frame.getByRole('button', { name: '专业模式', exact: true })
        .or(frame.getByRole('tab', { name: '专业模式', exact: true })).filter({ visible: true });
      if (await bounded(professional.count(), timeout) !== 1) return preflight();
      await action.write(() => professional.click({ timeout, noWaitAfter: true }));
      await dispose(proof);
      await frame.locator('textarea[data-testid="style-prompt-textarea"]').filter({ visible: true }).first().waitFor({ timeout });
      proof = await bounded(frame.evaluateHandle<Studio | null>(readStudio), timeout);
    }
    const ready = (view: Studio | null) => Boolean(view?.lyrics && view.style && view.button && view.list &&
      view.groups && view.groups.every(group => group.status === 'completed'));
    if (!await bounded(proof.evaluate(ready), timeout)) return preflight();
    lyricsNode = await bounded(proof.evaluateHandle(view => view?.lyrics), timeout);
    styleNode = await bounded(proof.evaluateHandle(view => view?.style), timeout);
    buttonNode = await bounded(proof.evaluateHandle(view => view?.button), timeout);
    const editor = lyricsNode.asElement(), textarea = styleNode.asElement(), button = buttonNode.asElement();
    if (!editor || !textarea || !button) return preflight();
    const filled = await fillEditorInput(page, editor, { text: lyrics, mode: 'replace', method: 'insert_text',
      timeoutMs: timeout, check: () => action.check(), write: work => action.write(work) });
    if (!filled.ok) return preflight();
    await action.write(() => textarea.fill(style, { timeout }));
    await button.click({ trial: true, timeout });
    gate = await bounded(proof.evaluateHandle(armNativeClick, { lyrics, style, timeout }), timeout);
    if (await bounded(gate.evaluate(value => value?.status()), timeout) !== 'waiting') return preflight();
    const currentGate = gate;
    await action.write(async () => {
      action.check();
      if (!await bounded(currentGate.evaluate(value => value?.arm()), timeout)) return;
      action.check();
      attempted = true;
      await button.click({ timeout, noWaitAfter: true });
    });
    if (!attempted) return preflight();
    if (await bounded(gate.evaluate(value => value?.status()), timeout) !== 'allowed') return generationUnknown();
    const deadline = Date.now() + timeout;
    do {
      action.check();
      const id = await bounded(proof.evaluate(findNewGeneration), Math.max(1, deadline - Date.now()));
      if (id) return { ok: true, text: '已核对原页面接收本次生成。', data: { generationId: id, lyricsSha256: digest(lyrics) } };
      if (Date.now() >= deadline) break;
      await delay(Math.min(100, deadline - Date.now()));
    } while (Date.now() < deadline);
    return generationUnknown();
  } catch {
    return attempted ? generationUnknown() : preflight();
  } finally {
    if (gate) await bounded(gate.evaluate(value => value?.release()), 500).catch(() => {});
    await Promise.all([gate, proof, lyricsNode, styleNode, buttonNode].map(dispose));
  }
}

export async function inspectMiaoxiangSong(page: Page, input: { generationId: string; lyricsSha256: string }): Promise<ToolResult> {
  const { generationId, lyricsSha256 } = input;
  const unknown = (): ToolResult => ({ ok: true, text: '本次生成结果待核对。', data: { status: 'unknown', generationId } });
  if (!miaoxiangGenerationId.safeParse(generationId).success || !miaoxiangLyricsSha256.safeParse(lyricsSha256).success) return preflight();
  if (page.mainFrame().url() !== MIAOXIANG_STUDIO_URL) return unknown();
  try {
    const result = await bounded(page.mainFrame().evaluate(observeAssets, generationId), 5_000);
    if (result?.status === 'pending') {
      return { ok: true, text: '原生成组正在生成。', data: { status: 'pending', generationId } };
    }
    if (result?.status === 'completed' && result.songs.every(song => digest(song.lyrics) === lyricsSha256)) {
      return { ok: true, text: '已核对原生成组的两首作品。', data: { status: 'completed', generationId, assetIds: result.songs.map(song => song.id) } };
    }
  } catch { /* A stale or unavailable studio is not receipt evidence. */ }
  return unknown();
}
