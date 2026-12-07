import type { CnblogsUploadedImage } from '../contracts/publishing-settings.ts';
import { CNBLOGS_AUTHOR_ID, CNBLOGS_POST_ID } from '../contracts/publishing-settings.ts';
import { BROWSER_IDENTITY_PLATFORMS, PLATFORM_IDENTITY_EXTRACTOR } from './identity/extractors.ts';

export const CNBLOGS_EDITOR_URL = 'https://i.cnblogs.com/posts/edit';
export const CNBLOGS_LIST_URL = 'https://i.cnblogs.com/posts';
export type CnblogsEditorProbe = { kind: 'editor'; url: string; authorId: string; title: string; body: string;
  observedAt: number; blocking: boolean; finalLabel?: '发布' | '发布草稿'; draftId?: string;
  uploadedImages?: readonly CnblogsUploadedImage[] };
export type CnblogsListProbe = { kind: 'list'; url: string; authorId: string; observedAt: number; ready: boolean;
  items: { articleId: string; authorId: string; title: string; status: 'published' | 'submitted' | 'rejected' | 'draft' | 'unknown';
    url?: string; postedAt?: number }[] };
export type CnblogsProbe = CnblogsEditorProbe | CnblogsListProbe;
export type CnblogsDom = { data: CnblogsProbe; root?: Element; title?: Element; body?: Element; model?: object;
  control?: Element; editorId?: string; securityState?: string };

const identity = BROWSER_IDENTITY_PLATFORMS.find(platform => platform.id === 'cnblogs');
const projection = String.raw`function readCnblogs() {
  const identitySpec=${JSON.stringify(identity)};
  const identify=${PLATFORM_IDENTITY_EXTRACTOR};
  const authorPattern=new RegExp(${JSON.stringify(CNBLOGS_AUTHOR_ID.source)});
  const idPattern=new RegExp(${JSON.stringify(CNBLOGS_POST_ID.source)});
  const visible=element=>{
    if(!element?.getClientRects().length)return false;
    for(let node=element;node;node=node.parentElement){
      const style=getComputedStyle(node);
      if(node.hidden || node.inert || node.getAttribute('aria-hidden')==='true' || style.display==='none' ||
        style.visibility!=='visible' || Number(style.opacity)===0 || style.contentVisibility==='hidden')return false;
    }
    return true;
  };
  const all=(root,selector)=>Array.from(root?.querySelectorAll(selector) || []).filter(visible);
  const text=node=>String(node?.innerText ?? '').trim();
  const siteUrl=raw=>{
    try {const url=new URL(raw);return url.protocol==='https:' && !url.username && !url.password && !url.port && !url.search && !url.hash ? url : null;}
    catch{return null;}
  };
  const managedEditId=url=>{
    const match=url?.origin==='https://i.cnblogs.com' && /^\/posts\/edit\/([0-9]+)\/?$/.exec(url.pathname);
    return match && idPattern.test(match[1]) ? match[1] : '';
  };
  const site=siteUrl(location.href);
  if(site?.origin!=='https://i.cnblogs.com')return null;
  const list=/^\/posts\/?$/.test(site.pathname);
  const editorId=managedEditId(site);
  if(!list && !editorId && !/^\/posts\/edit\/?$/.test(site.pathname))return null;
  const account=identify(identitySpec);
  const outside='article,[data-article-id],[class*="post-item"],table,[role="grid"],.CodeMirror,.cm-editor,[contenteditable="true"]';
  const headerScope='header,nav,[class*="header"],[class*="user-info"],[class*="user-profile"],[class*="account-info"],[data-testid="userMenu"]';
  const identities=new Set(all(document,'a[href]').filter(link=>!!link.closest(headerScope) && !link.closest(outside))
    .map(link=>siteUrl(link.href)).filter(url=>url?.origin==='https://www.cnblogs.com')
    .map(url=>/^\/([A-Za-z][A-Za-z0-9_-]{0,50})\/?$/.exec(url.pathname)?.[1]).filter(id=>id && authorPattern.test(id)));
  const authorId=!account.code && identities.has(account.userId) ? account.userId : '';
  const base={url:site.href,authorId,observedAt:0};
  const blocked=/请先登录|登录已过期|请重新登录|账号尚未开通|帐户未开通|人机验证|验证码|加载失败|发布失败|操作过于频繁|次数已用完|额度不足/;
  const blocking=document.readyState==='loading' || all(document,'[role="dialog"],[role="alert"],[role="status"],[aria-busy="true"],'+
    '[class*="captcha"],[id*="captcha"],[class*="login-panel"],form[action*="login"],[class*="toast"],[class*="loading"],[class*="skeleton"]').some(node=>{
      if(node.closest(outside))return false;
      if(node.matches('[role="dialog"],[aria-busy="true"]') || /(?:^|[-_ ])(?:captcha|login-panel)(?:$|[-_ ])/i.test(node.className || ''))return true;
      if(blocked.test(text(node).slice(0,400)))return true;
      const rect=node.getBoundingClientRect();
      return /(?:^|[-_ ])(?:loading|skeleton)(?:$|[-_ ])/i.test(node.className || '') && rect.top<document.documentElement.clientHeight && rect.bottom>0;
    });

  if(!list){
    const excluded='header,nav,aside,[role="dialog"],article,footer';
    const canEdit=node=>!node.closest(excluded+', [aria-readonly="true"], [aria-disabled="true"], [inert]') && !node.matches(':disabled') && !node.readOnly;
    const titleInputs=all(document,'input[placeholder*="标题"],textarea[placeholder*="标题"]').filter(node=>canEdit(node) &&
      (!(node instanceof HTMLInputElement) || node.type==='text'));
    const title=titleInputs.length===1 ? titleInputs[0] : null;
    const candidates=all(document,'.CodeMirror,.cm-content,textarea[placeholder*="正文"]').filter(node=>canEdit(node) &&
      !node.parentElement?.closest('.CodeMirror') && node!==title);
    const body=candidates.length===1 ? candidates[0] : null;
    let model, source=null;
    if(body?.matches('.CodeMirror')){
      const cm=body.CodeMirror;
      if(cm?.getWrapperElement?.()===body && typeof cm.getValue==='function' && cm.getOption?.('readOnly')===false &&
         body.contains(cm.getInputField?.())) {model=cm;source=cm.getValue();}
    }else if(body?.matches('.cm-content')){
      const wrapper=body.closest('.cm-editor');
      if(wrapper && body.isContentEditable){
        for(const node of [body,wrapper]){
          const view=node.cmView?.view ?? node.cmView?.rootView?.view ?? node.cmTile?.root?.view;
          if(view?.contentDOM===body && view.dom===wrapper && typeof view.state?.doc?.toString==='function' &&
             view.state.doc.toString!==Object.prototype.toString){model=view;source=view.state.doc.toString();break;}
        }
      }
    }else if(body instanceof HTMLTextAreaElement){source=body.value;}
    const bounds=typeof source!=='string' || source.length>50000 || String(title?.value || '').length>300;
    const getHost=from=>from?.closest('main,[role="main"],form');
    const titleHost=getHost(title),bodyHost=getHost(body);
    let root=titleHost && titleHost.contains(body) ? titleHost : bodyHost && bodyHost.contains(title) ? bodyHost : null;
    if(!title || !body || title.closest('form')!==body.closest('form'))root=null;
    const inEditor=node=>Boolean(root) && root.contains(node) && !node.closest(excluded) && !title?.contains(node) && !body?.contains(node) &&
      (!node.closest('form') || node.closest('form')===title.closest('form') || node.closest('form')===body.closest('form'));
    // Ordinary publish may neither select a new visibility nor reuse scheduled mode.
    const visibilityMarker='[data-visibility],[data-audience],[aria-label*="可见范围"],[class*="visibility"],select[name="visibility"],select[name="audience"]';
    const visibilityNodes=all(root,visibilityMarker+',button,[role="button"]').filter(inEditor);
    if(root?.matches(visibilityMarker))visibilityNodes.unshift(root);
    const restrictions=/^(?:private|draft|friends|self|limited|私密|仅自己(?:可见)?|仅好友可见|仅部分人可见|已定时|取消定时发布)$/i;
    const markedScope=node=>[node.getAttribute('data-visibility'),node.getAttribute('data-audience'),node.value,text(node)].filter(Boolean);
    const visibility=visibilityNodes.map(markedScope);
    const restricted=visibility.some(values=>values.some(value=>restrictions.test(value)));
    const modeMarker='[data-editor-mode],[data-editor-format],select[name="editor"],select[name="editorMode"],'+
      '[role="tab"][aria-selected="true"],[role="radio"][aria-checked="true"],button[aria-pressed="true"]';
    const modes=all(root,modeMarker).filter(inEditor);
    if(root?.matches(modeMarker))modes.unshift(root);
    const formats=modes.flatMap(node=>[node.getAttribute('data-editor-mode'),node.getAttribute('data-editor-format'),node.value,text(node)]);
    const rich=/^(?:html(?:\s*编辑器)?|rich[\s_-]*text|富文本(?:编辑器)?|所见即所得|TinyMCE)$/i;
    const securityState=JSON.stringify([visibility.filter(values=>values.some(value=>/^(?:public|公开|所有人可见)$/i.test(value))),
      formats.filter(value=>/^(?:markdown|markdown\s*编辑器)$/i.test(value))]);
    const blockingEditor=blocking || !authorId || !root || bounds || restricted || formats.some(value=>rich.test(value));
    const candidatesForClick=all(root,'button,[role="button"],input[type="submit"],input[type="button"]')
      .filter(node=>inEditor(node) && /^(?:发布|发布草稿)$/.test(node instanceof HTMLInputElement?node.value:text(node)));
    const controls=candidatesForClick.filter(node=>!candidatesForClick.some(other=>other!==node && node.contains(other)));
    const control=controls.length===1 && !blockingEditor && title.value.trim() && source.trim() &&
      !controls[0].matches(':disabled,[aria-disabled="true"]') ? controls[0] : undefined;
    const finalLabel=control ? control instanceof HTMLInputElement ? control.value : text(control) : undefined;
    return {data:{...base,kind:'editor',title:bounds?'':title?.value || '',body:bounds?'':source,blocking:blockingEditor,
      ...(finalLabel?{finalLabel}:{})},root,title,body,model,control,editorId,securityState};
  }

  // The first-party list names the title, publication time and status columns.
  // Scope the entire baseline to exactly one such list and its actual rows.
  const tables='table,[role="table"],[role="grid"]', rows='tr,[role="row"]';
  const statusByLabel=new Map([
    ['已发布','published'],['Published','published'],['审核中','submitted'],['待审核','submitted'],['待发布审核','submitted'],
    ['Pending','submitted'],['Pending review','submitted'],['未通过','rejected'],['已驳回','rejected'],['Rejected','rejected'],
    ['未发布','draft'],['未发表','draft'],['草稿','draft'],['Draft','draft'],
  ]);
  const cells=(row,selector)=>all(row,selector).filter(cell=>cell.closest(rows)===row);
  const candidateTables=all(document,tables).filter(table=>!table.closest('header,nav,aside,footer,[role="dialog"]')).map(table=>{
    const inTable=selector=>all(table,selector).filter(row=>row.closest(tables)===table);
    const headers=inTable(rows).map(row=>cells(row,'th,[role="columnheader"]').map(text));
    for(const labels of headers){
      const title=labels.findIndex(label=>label==='标题' || label==='随笔标题');
      const status=labels.findIndex(label=>label==='发布状态');
      if(title!==-1 && status!==-1)return {table,inTable,title,status,time:labels.indexOf('发布时间')};
    }
    return null;
  }).filter(Boolean);
  function publicationTime(timeCell){
    if(!timeCell)return undefined;
    const found=new Set();
    for(const node of [timeCell,...all(timeCell,'time')]){
      for(const attribute of ['data-time','date']){
        const raw=node.getAttribute(attribute)||'';
        if(/^[1-9]\d{9}$/.test(raw))found.add(Number(raw)*1000);
        if(/^[1-9]\d{12}$/.test(raw))found.add(Number(raw));
      }
      if(node.tagName!=='TIME')continue;
      const raw=node.getAttribute('datetime')||'';
      const iso=/^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(raw);
      if(!iso)continue;
      const [,year,month,day]=iso;
      const date=Date.UTC(Number(year),Number(month)-1,Number(day));
      const instant=Date.parse(raw);
      if(Number(year)>=2004 && new Date(date).toISOString().slice(0,10)===year+'-'+month+'-'+day && Number.isSafeInteger(instant))found.add(instant);
    }
    return found.size===1 ? [...found][0] : undefined;
  }
  const items=[];
  const listInfo=candidateTables.length===1 ? candidateTables[0] : null;
  let ambiguous=false,empty=false;
  if(authorId && listInfo){
    const ids=new Set();
    const listRows=listInfo.inTable(rows).map(row=>({row,cells:cells(row,'td,[role="cell"],[role="gridcell"]')})).filter(entry=>entry.cells.length);
    ambiguous=listRows.length>400;
    for(const {row,cells:rowCells} of listRows.slice(0,400)){
      if(rowCells.length===1 && /^(?:暂无随笔|没有随笔|暂无数据|暂无文章|没有找到数据)[。.]?$/.test(text(rowCells[0]))){empty=true;continue;}
      const titleCell=rowCells[listInfo.title], statusCell=rowCells[listInfo.status];
      if(!titleCell || !statusCell){ambiguous=true;continue;}
      const validIds=new Set();
      const declared=row.getAttribute('data-article-id') || row.getAttribute('data-post-id') || '';
      if(idPattern.test(declared))validIds.add(declared);
      const titleAnchors=all(titleCell,'a[href]');
      const acceptedTitles=new Set(), publicLinks=new Map();
      for(const link of all(row,'a[href]').filter(link=>link.closest(rows)===row)){
        const url=siteUrl(link.href);
        const editId=managedEditId(url);
        if(editId){validIds.add(editId);if(titleCell.contains(link) && text(link))acceptedTitles.add(text(link));continue;}
        if(url?.origin!=='https://www.cnblogs.com' || !titleCell.contains(link))continue;
        const match=/^\/([A-Za-z][A-Za-z0-9_-]{0,50})\/p\/([0-9]+)(?:\.html)?\/?$/.exec(url.pathname);
        if(!match || !idPattern.test(match[2]))continue;
        if(match[1].toLowerCase()!==authorId.toLowerCase()){ambiguous=true;continue;}
        validIds.add(match[2]);
        publicLinks.set(match[2],'https://www.cnblogs.com/'+match[1]+'/p/'+match[2]+'.html');
        if(text(link))acceptedTitles.add(text(link));
      }
      if(validIds.size!==1){ambiguous=true;continue;}
      const [articleId]=validIds;
      if(ids.has(articleId)){ambiguous=true;continue;}
      ids.add(articleId);
      const marked=all(titleCell,'h1,h2,h3,[class*="title"]').map(text).filter(Boolean);
      const titles=acceptedTitles.size ? [...acceptedTitles] : [...new Set(marked.length?marked:titleAnchors.length===0?[text(titleCell)]:[])];
      const title=titles.length===1 && titles[0].length<=300 ? titles[0] : '';
      const rowStatus=statusByLabel.get(text(statusCell)) || 'unknown';
      const status=title?rowStatus:'unknown';
      const url=publicLinks.get(articleId);
      const postedAt=publicationTime(rowCells[listInfo.time]);
      items.push({articleId,authorId,title,status,...(url?{url}:{}),...(postedAt===undefined?{}:{postedAt})});
    }
  }
  return {data:{...base,kind:'list',ready:Boolean(authorId && listInfo && !blocking && !ambiguous && (items.length || empty)),items}};
}`;

export const CNBLOGS_PUBLISHING_PROBE = `(${projection})()`;
const sameEditor = `(old,current) => !!current && old.root===current.root && old.title===current.title && old.body===current.body &&
  old.model===current.model && old.securityState===current.securityState`;
export const sameCnblogsEditor = new Function(`return (${sameEditor});`)() as (old: CnblogsDom, current: CnblogsDom) => boolean;
const sameProof = `(old,current) => (${sameEditor})(old,current) && old.control===current.control && old.editorId===current.editorId &&
  JSON.stringify(old.data)===JSON.stringify(current.data)`;
export const sameCnblogsProof = new Function(`return (${sameProof});`)() as (old: CnblogsDom, current: CnblogsDom) => boolean;

const clickGate = String.raw`(element,{proof,timeout})=>{
  const read=${projection}, same=${sameProof};
  function matches(){return element.isConnected && !!proof && same(proof,read()) && proof.control===element;}
  if(!matches())return null;
  let status='waiting';
  function release(){
    if(status==='waiting' || status==='armed')status='expired';
    clearTimeout(expiry);clearTimeout(cleanup);
    window.removeEventListener('click',onClick,true);
  }
  function onClick(event){
    let allow=false;
    try{allow=status==='armed' && event.isTrusted && event.composedPath().includes(element) && matches();}
    finally{
      if(status!=='allowed')status=allow?'allowed':'blocked';
      if(!allow){event.preventDefault();event.stopImmediatePropagation();}
    }
  }
  const expiry=setTimeout(()=>{if(status==='waiting' || status==='armed')status='expired';},timeout+5000);
  const cleanup=setTimeout(release,2*timeout+15000);
  window.addEventListener('click',onClick,true);
  return {status:()=>status,arm:()=>{
    if(status!=='waiting' || !matches())return false;
    status='armed';return true;
  },release};
}`;
export const armCnblogsClick = new Function(`return (${clickGate});`)() as (element: Element,
  input: { proof: CnblogsDom; timeout: number }) => { status(): string; arm(): boolean; release(): void } | null;
