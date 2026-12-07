import { BAIJIAHAO_MAX_BODY_IMAGES } from '../contracts/publishing-settings.ts';
import { BROWSER_IDENTITY_PLATFORMS, PLATFORM_IDENTITY_EXTRACTOR } from './identity/extractors.ts';

export const BAIJIAHAO_EDITOR_URL = 'https://baijiahao.baidu.com/builder/rc/edit?type=news';
export const BAIJIAHAO_LIST_URL = 'https://baijiahao.baidu.com/builder/rc/content';
export type BaijiahaoEditorProbe = { kind: 'editor'; url: string; authorId: string; observedAt: number; title: string; body: string;
  contentFrameUrl: string; contentFrameVerified?: true; bodyRegistered: boolean; coverRef?: string; baijiahaoAdditionalCoverRefs?: readonly [string,string]; bodyImageRefs?: readonly string[];
  documentKey?: string; requiresManualMedia?: true; blocking: boolean };
export type BaijiahaoListProbe = { kind: 'list'; url: string; authorId: string; observedAt: number; ready: boolean;
  items: { articleId: string; authorId: string; title: string; status: 'published'|'submitted'|'rejected'|'draft'|'unknown';
    url?: string; publishedAt?: number }[] };
export type BaijiahaoDispatchProbe = { kind: 'dispatch_receipt'; url: string; authorId: string; observedAt: number; articleId: string };
export type BaijiahaoProbe = BaijiahaoEditorProbe | BaijiahaoListProbe | BaijiahaoDispatchProbe;
type EditorData = BaijiahaoEditorProbe & { saved: boolean; restored: boolean; wordCount: number | null; single: boolean; triple: boolean; bodyImageCount: number;
  coverCount: number; coverDialog: boolean; coverReady: boolean };
export type BaijiahaoDom = { data: EditorData | BaijiahaoListProbe | BaijiahaoDispatchProbe; root?: Element; title?: Element;
  frame?: HTMLIFrameElement; body?: HTMLElement; image?: HTMLImageElement; chooser?: Element; upload?: HTMLInputElement;
  confirm?: Element; control?: Element; imageSource?: string[]; files?: File[];
  coverImages?: HTMLImageElement[]; bodyImages?: HTMLImageElement[]; coverSlots?: Element[]; mode?: Element;
  bodyPositions?: number[][]; mediaState?: (string | number | boolean | null)[][] };

const identity = BROWSER_IDENTITY_PLATFORMS.find(entry => entry.id === 'baijiahao');
// Map editable block boundaries, without adding layout-only newlines from
// innerText. A sole BR in an empty block is Chromium's caret placeholder.
const plainBodySource = String.raw`function bodySource(container){
  const segments=[];
  let inline=[];
  function flush(){
    if(!inline.length)return;
    segments.push(inline.every(node=>node.nodeName==='BR') ? '\n'.repeat(inline.length-1) :
      inline.map(node=>node.nodeType===3 ? node.nodeValue || '' : node.nodeName==='BR' ? '\n' : bodySource(node)).join(''));
    inline=[];
  }
  for(const node of container?.childNodes || []){
    if(node.nodeType===3 && node.nodeValue){inline.push(node);continue;}
    if(node.nodeType!==1 || node.matches('img,script,style,[hidden],[aria-hidden="true"]'))continue;
    if(node.matches('p,div,section,figure')){
      const segment=bodySource(node);
      if(!segment && node.querySelector('img'))continue;
      flush();segments.push(segment);
    }
    else inline.push(node);
  }
  flush();
  return segments.join('\n');
}`;
const readDom = String.raw`function readBaijiahao(dispatchArticle){
  const identitySpec=${JSON.stringify(identity)};
  const identify=${PLATFORM_IDENTITY_EXTRACTOR};
  const origin='https://baijiahao.baidu.com';
  const idPattern=/^[1-9]\d{5,24}$/;
  const visible=node=>{
    if(!node?.getClientRects().length)return false;
    const view=node.ownerDocument.defaultView;
    for(let current=node;current;current=current.parentElement){
      const style=view.getComputedStyle(current);
      if(current.hidden || current.inert || current.getAttribute('aria-hidden')==='true' || style.visibility!=='visible' ||
        style.display==='none' || Number(style.opacity)===0 || style.contentVisibility==='hidden')return false;
    }
    return true;
  };
  const all=(root,selector)=>Array.from(root?.querySelectorAll(selector) || []).filter(visible);
  const text=node=>String(node?.innerText ?? '').trim();
  const raw=node=>String(node?.innerText ?? '').replace(/\r\n/g,'\n').replace(/\u00a0/g,' ');
  ${plainBodySource}
  const safe=raw=>{
    try{const url=new URL(raw);return url.protocol==='https:' && !url.username && !url.password && !url.port ? url : null;}
    catch{return null;}
  };
  const url=safe(location.href);
  if(url?.origin!==origin)return null;
  const isEditor=url.href===${JSON.stringify(BAIJIAHAO_EDITOR_URL)};
  const isList=/^\/builder\/rc\/content\/?$/.test(url.pathname) && url.href===url.origin+url.pathname;
  if(!isEditor && !isList && !dispatchArticle)return null;
  const actual=identify(identitySpec);
  const authorId=!actual.code && idPattern.test(actual.userId || '') ? actual.userId : '';
  const base={url:url.href,authorId,observedAt:0};
  const blocked=/请先登录|登录已过期|扫码登录|人机验证|验证码|请重新登录|加载失败|发布失败|帐号异常|账号异常|禁止发布|发布过于频繁|次数已用完|日.{0,12}(?:已达|已满).{0,8}上限/;
  const dialogs=all(document,'[role="dialog"],[class*="cover-modal"],[class*="coverModal"],[class*="cover-dialog"]');
  const signals=all(document,'[role="alert"],[role="status"],[aria-busy="true"],[class*="captcha"],[id*="captcha"],[class*="toast"],[class*="loading"]').filter(node=>
    !node.closest('article,[contenteditable="true"],.FeEditorApp'));
  const busy=document.readyState==='loading' || signals.some(node=>node.matches('[aria-busy="true"],[class*="captcha"],[id*="captcha"]') ||
    blocked.test(text(node).slice(0,500)) || /^(?:正在加载|正在恢复草稿|草稿恢复中|正在读取草稿)[.。…]*$/.test(text(node)));

  if(dispatchArticle){
    const markers=all(document,'[role="status"],[role="alert"],h1,h2').filter(node=>!node.closest('article,[contenteditable="true"],aside') &&
      /^文章发布成功[！!。]?$/.test(text(node)));
    return authorId && !busy && markers.length===1 ? {data:{...base,kind:'dispatch_receipt',articleId:dispatchArticle}} : null;
  }

  if(isList){
    const headings=all(document,'h1,h2,[role="heading"]').filter(node=>/^(?:内容管理|作品管理|全部作品|已发布作品)$/.test(text(node)) && !node.closest('article,aside,nav'));
    const scopes=new Set(headings.map(node=>node.closest('main,[role="main"]')).filter(Boolean));
    const root=scopes.size===1 ? [...scopes][0] : null;
    const rowSelector='article,[data-article-id],[data-content-id],[class*="article-item"],[class*="content-item"],tbody tr,[role="row"]';
    const rows=all(root,rowSelector).filter(node=>!node.parentElement?.closest(rowSelector) && !node.closest('aside,nav,header') &&
      !node.querySelector('th,[role="columnheader"]'));
    const statusLabels=new Map([['已发布','published'],['审核中','submitted'],['待审核','submitted'],['草稿','draft'],['未发布','draft'],
      ['审核未通过','rejected'],['已驳回','rejected'],['未通过','rejected']]);
    function articleLink(anchor){
      const item=safe(anchor.href);
      if(item?.origin!==origin || item.hash)return null;
      if(item.pathname==='/s' && item.searchParams.getAll('id').length===1 && idPattern.test(item.searchParams.get('id') || '') &&
        [...item.searchParams.keys()].every(key=>key==='id'))return {id:item.searchParams.get('id'),url:item.href};
      const found=/^\/(?:article|builder\/rc\/content(?:\/article)?)\/([1-9]\d{5,24})\/?$/.exec(item.pathname);
      if(found && item.href===item.origin+item.pathname)return {id:found[1],url:item.href};
      const possible=['article_id','content_id','nid'].filter(key=>item.searchParams.has(key));
      if(item.pathname==='/builder/rc/edit' && item.searchParams.get('type')==='news' && possible.length===1 &&
        item.searchParams.getAll(possible[0]).length===1 && idPattern.test(item.searchParams.get(possible[0]) || ''))
        return {id:item.searchParams.get(possible[0])};
      return null;
    }
    function publicationTime(row){
      const result=new Set();
      const marks=all(row,'time[datetime],[data-published-at],[data-publish-time]');
      for(const stamp of marks){
        if(stamp.closest(rowSelector)!==row)continue;
        const date=stamp.getAttribute('data-published-at') || stamp.getAttribute('data-publish-time') || stamp.getAttribute('datetime') || '';
        if(/^[1-9]\d{9}$/.test(date))result.add(Number(date)*1000);
        else if(/^[1-9]\d{12}$/.test(date))result.add(Number(date));
        else {
          const match=/^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(date);
          if(!match)continue;
          const [,year,month,day]=match;
          const dayValue=Date.UTC(Number(year),Number(month)-1,Number(day));
          if(Number(year)>=2000 && new Date(dayValue).toISOString().slice(0,10)===year+'-'+month+'-'+day && Number.isFinite(Date.parse(date)))
            result.add(Date.parse(date));
        }
      }
      return result.size===1 ? [...result][0] : undefined;
    }
    let unknown=rows.length>400;
    const items=[], seen=new Set();
    for(const row of rows.slice(0,400)){
      const anchors=all(row,'a[href]').filter(node=>node.closest(rowSelector)===row);
      const declared=[row.getAttribute('data-article-id'),row.getAttribute('data-content-id')].filter(id=>idPattern.test(id || ''));
      const bound=anchors.map(link=>({link,article:articleLink(link)})).filter(entry=>entry.article);
      const ids=new Set([...declared,...bound.map(entry=>entry.article.id)]);
      const author=row.getAttribute('data-author-id');
      if(ids.size!==1 || author && author!==authorId){unknown=true;continue;}
      const [articleId]=ids;
      if(seen.has(articleId)){unknown=true;continue;}
      seen.add(articleId);
      const headings=all(row,'h1,h2,h3,[class*="title"]').filter(node=>node.closest(rowSelector)===row).map(text).filter(Boolean);
      const titles=new Set(headings.length ? headings : bound.map(({link})=>text(link)).filter(value=>value && !/^(?:编辑|查看|详情)$/.test(value)));
      const title=titles.size===1 && [...titles][0].length<=256 ? [...titles][0] : '';
      const statuses=new Set(all(row,'[class*="status"],[data-status],[class*="state"],span,td,[role="cell"]').filter(node=>
        node.closest(rowSelector)===row && !node.closest('a,[class*="title"],h1,h2,h3')).map(node=>statusLabels.get(text(node))).filter(Boolean));
      const status=title && statuses.size===1 ? [...statuses][0] : 'unknown';
      const links=new Set(bound.filter(entry=>entry.article.url && (!title || text(entry.link)===title)).map(entry=>entry.article.url));
      const href=links.size===1 ? [...links][0] : undefined;
      const publishedAt=publicationTime(row);
      items.push({articleId,authorId,title,status,...(href?{url:href}:{}),...(publishedAt===undefined?{}:{publishedAt})});
    }
    const empty=all(root,'p,[role="status"],[class*="empty"]').filter(node=>!node.closest('article,aside,nav')).some(node=>
      /^(?:暂无作品|暂无文章|暂无内容|暂无数据|还没有作品)[。！!]?$/.test(text(node)));
    return {data:{...base,kind:'list',ready:Boolean(authorId && root && !busy && !dialogs.length && !unknown && (items.length || empty)),items}};
  }

  const excluded='aside,nav,header,footer,article,[role="dialog"],[class*="assistant"],[id="inputTextArea"]';
  const candidates=all(document,'[class*="FeEditorApp"] [contenteditable="true"],[class*="FeEditorApp"][contenteditable="true"],[contenteditable="true"][data-placeholder*="标题"]')
    .filter(node=>node.isContentEditable && !node.closest(excluded));
  const titles=candidates.filter(node=>!candidates.some(other=>other!==node && node.contains(other)));
  const title=titles.length===1 ? titles[0] : undefined;
  const iframes=all(document,'iframe[id^="ueditor_"],.edui-editor iframe').filter(node=>!node.closest(excluded));
  const frame=iframes.length===1 ? iframes[0] : undefined;
  let body,contentFrameUrl='';
  try {
    const document=frame?.contentDocument;
    const href=document?.location?.href;
    const address=safe(href);
    const inherited=(href==='about:blank' || href==='about:srcdoc') && !frame.hasAttribute('sandbox') && frame.contentWindow?.origin===origin;
    if((inherited || address?.origin===origin && address.href===address.origin+address.pathname+address.search) && document.readyState!=='loading' &&
      document.body?.matches('body[contenteditable="true"]') && document.body.isContentEditable && visible(document.body)){
      contentFrameUrl=href;body=document.body;
    }
  }catch{ /* An inaccessible frame does not bind the original editor. */ }
  const titleHost=title?.closest('main,[role="main"],form'),bodyHost=frame?.closest('main,[role="main"],form');
  const root=title && frame && title.closest('form')===frame.closest('form') ?
    titleHost?.contains(frame) ? titleHost : bodyHost?.contains(title) ? bodyHost : undefined : undefined;
  const titleValue=raw(title), projected=bodySource(body).replace(/\r\n/g,'\n').replace(/\u00a0/g,' ');
  const bodyValue=projected.trim() ? projected : '';
  const bodyImages=Array.from(body?.querySelectorAll('img') || []);
  const readyImage=image=>visible(image) && image.complete && image.currentSrc && image.naturalWidth>0 && image.naturalHeight>0;
  const unsupported=titleValue.length>128 || bodyValue.length>50000 || /[\r\n]/.test(titleValue) ||
    bodyImages.length>${BAIJIAHAO_MAX_BODY_IMAGES} || bodyImages.some(image=>!readyImage(image)) ||
    Boolean(body?.querySelector('video,svg,iframe,picture,object,embed,a[href],audio,table,pre,ol,ul,blockquote,b,strong,em,i,[contenteditable="false"]'));
  const owned=node=>Boolean(root?.contains(node) && !node.closest(excluded) && !title?.contains(node));
  const status=all(root,'[role="status"],[class*="word-count"],[class*="wordCount"],span,p').filter(owned).map(text).filter(value=>
    /^字数\s*[:：]?\s*\d+(?:\s*(?:已保存|保存中|保存成功|草稿恢复完成|草稿加载完成))?$/.test(value));
  const counts=new Set(status.map(value=>Number(/^字数\s*[:：]?\s*(\d+)/.exec(value)[1])).filter(value=>value<=50000));
  const wordCount=counts.size===1 ? [...counts][0] : null;
  const notices=all(root,'[role="status"],[class*="save-status"],[class*="saveStatus"]').filter(owned).map(text);
  const saved=(status.some(value=>/已保存|保存成功|草稿恢复完成|草稿加载完成/.test(value)) || notices
    .some(value=>/^(?:已保存|保存成功|草稿恢复完成|草稿加载完成)$/.test(value))) && !status.some(value=>/保存中/.test(value));
  const restored=wordCount===0 && saved && !titleValue && !bodyValue &&
    [...status,...notices].some(value=>/草稿(?:恢复|加载)完成$/.test(value)) && !bodyImages.length;
  const registered=wordCount>0 && Boolean(bodyValue.trim());
  const coverRoots=all(root,'section[class*="cover"],[class*="cover-wrapper"],[class*="coverWrapper"],[class*="cover"]')
    .filter(node=>owned(node) && (all(node,'img').length || text(node).includes('选择封面') || /(?:^|\s)(?:单图|三图)(?:\s|$)/.test(text(node))));
  const selected=Array.from(root?.querySelectorAll('input[type="radio"]:checked,[role="radio"][aria-checked="true"]') || [])
    .filter(node=>owned(node) && (visible(node) || Array.from(node.labels || []).some(visible)))
    .map(node=>({node,value:[...new Set([text(node),node.getAttribute('aria-label'),...Array.from(node.labels || []).filter(visible).map(text)]
      .filter(value=>/^(?:单图|三图|大图|多图|无封面)$/.test(value || '')))]}))
    .filter(entry=>entry.value.length>0);
  const mode=selected.length===1 && selected[0].value.length===1 ? selected[0] : undefined;
  const single=mode?.value[0]==='单图', triple=mode?.value[0]==='三图';
  const images=all(root,'[class*="cover"] img[src],[class*="cover"] img[srcset]').filter(owned);
  const image=single && images.length===1 && readyImage(images[0]) ? images[0] : undefined;
  const nestedSlots=all(root,'[class*="cover"][class*="-item"],[class*="CoverItem"],[class*="coverItem"]').filter(owned);
  const coverSlots=triple ? nestedSlots.filter(slot=>!nestedSlots.some(other=>other!==slot && slot.contains(other))) : [];
  const ordered=coverSlots.map(slot=>all(slot,'img').filter(owned));
  const scope=triple && coverSlots.length===3 && coverRoots.some(group=>group.contains(mode.node) && coverSlots.every(slot=>group.contains(slot)));
  const tripleImages=scope && ordered.every(items=>items.length===1 && readyImage(items[0])) && images.length===3 &&
    ordered.every(items=>images.includes(items[0])) ? ordered.flat() : [];
  const coverImages=image ? [image] : tripleImages;
  const bodyPositions=bodyImages.map(image=>{
    const order=[];
    for(let node=image;node!==body;node=node.parentNode)order.push(Array.from(node.parentNode.childNodes).indexOf(node));
    return order;
  });
  const mediaState=[...coverImages,...bodyImages].map(node=>{
    const style=node.ownerDocument.defaultView.getComputedStyle(node), rect=node.getBoundingClientRect();
    return [node.currentSrc,node.getAttribute('src'),node.getAttribute('srcset'),node.getAttribute('sizes'),node.getAttribute('crossorigin'),
      node.complete,node.naturalWidth,node.naturalHeight,rect.width,rect.height,style.objectFit,style.objectPosition,style.transform,style.filter,style.clipPath];
  });
  const imageSource=image ? [image.currentSrc,image.getAttribute('src') || '',image.getAttribute('srcset') || '',image.getAttribute('sizes') || '',
    String(image.naturalWidth),String(image.naturalHeight)] : [];
  const triggers=all(root,'button,[role="button"],[class*="cover"] [class*="content"],[class*="coverWrapper"]').filter(node=>
    owned(node) && coverRoots.some(parent=>parent.contains(node)) && (text(node)==='选择封面' || node.getAttribute('aria-label')==='选择封面') &&
    !node.matches(':disabled,[aria-disabled="true"]') && (node.matches('button,[role="button"]') || getComputedStyle(node).cursor==='pointer'));
  const deepest=triggers.filter(node=>!triggers.some(other=>other!==node && node.contains(other)));
  const chooser=deepest.length===1 && !images.length && single ? deepest[0] : undefined;
  const coverDialogs=dialogs.filter(node=>/本地上传/.test(text(node).slice(0,2500)) && /封面预览\s*[(（]\s*4\s*[:：]\s*3\s*[)）]/.test(text(node).slice(0,2500)) &&
    all(node,'button,[role="button"]').some(button=>text(button)==='取消'));
  const dialog=coverDialogs.length===1 && !dialogs.some(node=>node!==coverDialogs[0] && !node.contains(coverDialogs[0]) && !coverDialogs[0].contains(node)) ?
    coverDialogs[0] : undefined;
  const uploads=Array.from(dialog?.querySelectorAll('input[type="file"]') || []).filter(node=>!node.matches(':disabled,[aria-disabled="true"]'));
  const upload=uploads.length===1 ? uploads[0] : undefined;
  const accepts=all(dialog,'button,[role="button"]').filter(node=>/^确定\s*[(（]\s*1\s*[)）]$/.test(text(node)) &&
    !node.matches(':disabled,[aria-disabled="true"]'));
  const confirm=accepts.length===1 && upload ? accepts[0] : undefined;
  const restricted=all(root,'[aria-selected="true"],[aria-checked="true"],[aria-pressed="true"],[data-state="checked"]')
    .filter(owned).some(node=>/^(?:仅自己可见|私密|已设置定时发布|定时发布)$/.test(text(node)));
  const bad=busy || !authorId || !root || !title || !body || unsupported || restricted || dialogs.length>0 && !dialog;
  const controls=all(root,'button,[role="button"],input[type="submit"]').filter(node=>owned(node) &&
    (node instanceof HTMLInputElement ? node.value : text(node))==='发布' && !node.matches(':disabled,[aria-disabled="true"]'));
  const control=!bad && !dialogs.length && controls.length===1 && registered && saved && titleValue.trim() && coverImages.length===(triple ? 3 : 1) ? controls[0] : undefined;
  return {data:{...base,kind:'editor',title:titleValue,body:bodyValue,contentFrameUrl,
    ...(body?{contentFrameVerified:true}:{}),bodyRegistered:registered,
    blocking:bad,saved,restored,wordCount,single,triple,bodyImageCount:bodyImages.length,coverCount:images.length,
    coverReady:coverImages.length===(triple ? 3 : 1),coverDialog:Boolean(dialog)},
    root,title,frame,body,image,imageSource,chooser,upload,files:Array.from(upload?.files || []),confirm,control,
    coverImages,bodyImages,coverSlots,mode:mode?.node,bodyPositions,mediaState};
}`;

export const BAIJIAHAO_PUBLISHING_PROBE = (dispatchArticle?: string | null) => `(${readDom})(${JSON.stringify(dispatchArticle ?? null)})`;
const sameEditor = `(old,current)=>!!current && old.root===current.root && old.title===current.title && old.body===current.body && old.frame===current.frame`;
export const sameBaijiahaoEditor = new Function(`return (${sameEditor});`)() as (old: BaijiahaoDom, current: BaijiahaoDom) => boolean;
const sameProof = `(old,current)=>(${sameEditor})(old,current) && old.image===current.image && old.chooser===current.chooser && old.upload===current.upload &&
  old.confirm===current.confirm && old.control===current.control && old.mode===current.mode &&
  ['coverImages','bodyImages','coverSlots'].every(field=>(old[field]?.length || 0)===(current[field]?.length || 0) &&
    (old[field] || []).every((node,index)=>node===current[field][index])) &&
  JSON.stringify(old.bodyPositions)===JSON.stringify(current.bodyPositions) && JSON.stringify(old.mediaState)===JSON.stringify(current.mediaState) && JSON.stringify(old.imageSource)===JSON.stringify(current.imageSource) &&
  (old.files?.length || 0)===(current.files?.length || 0) && (old.files || []).every((file,index)=>file===current.files[index]) &&
  JSON.stringify(old.data)===JSON.stringify(current.data)`;
export const sameBaijiahaoProof = new Function(`return (${sameProof});`)() as (old: BaijiahaoDom, current: BaijiahaoDom) => boolean;

const retypeGate = String.raw`(element,{address,authorId,source})=>{
  ${plainBodySource}
  if (!(element instanceof HTMLElement) || document.body!==element || !element.isContentEditable) return null;
  const current=()=>bodySource(element).replace(/\u00a0/g,' ');
  if(current()!==source)return null;
  element.focus({preventScroll:true});
  const selection=document.getSelection(), range=document.createRange();
  if(!selection)return null;
  range.selectNodeContents(element);
  selection.removeAllRanges();selection.addRange(range);
  const initial=range.cloneRange();
  const parent=window.parent, expected=Array.from(source);
  function own(){
    try{
      const selectors='header,nav,[class*="header"],[class*="user-info"],[class*="user-profile"],[class*="account-info"],[data-testid="userMenu"]';
      const ids=new Set();
      for(const link of parent.document.querySelectorAll('a[href]')){
        if(!link.closest(selectors) || link.closest('article,[contenteditable="true"],[role="dialog"],.FeEditorApp') || !link.getClientRects().length)continue;
        const url=new URL(link.href);
        if(url.origin!=='https://author.baidu.com' || url.pathname!=='/home')continue;
        let hidden=false;
        for(let node=link;node;node=node.parentElement){
          const style=parent.getComputedStyle(node);
          if(node.hidden || node.inert || node.getAttribute('aria-hidden')==='true' || style.visibility!=='visible' || Number(style.opacity)===0){hidden=true;break;}
        }
        if(!hidden && url.searchParams.getAll('app_id').length===1)ids.add(url.searchParams.get('app_id'));
      }
      return parent.location.href===address && ids.size===1 && ids.has(authorId);
    }catch{return false;}
  }
  let index=0,prefix='',blocked=false;
  function ready(){
    const held=selection.rangeCount===1 ? selection.getRangeAt(0) : null;
    if(blocked || !held || !element.isConnected || document.body!==element || !element.isContentEditable ||
      document.activeElement!==element || !document.hasFocus() || parent.document.activeElement!==window.frameElement ||
      !element.contains(held.startContainer) || !element.contains(held.endContainer) || !own())return false;
    if(index===0)return held.compareBoundaryPoints(Range.START_TO_START,initial)===0 &&
      held.compareBoundaryPoints(Range.END_TO_END,initial)===0 && current()===source;
    if(!held.collapsed || current()!==prefix)return false;
    const beforeCaret=document.createRange();
    beforeCaret.selectNodeContents(element);
    beforeCaret.setEnd(held.startContainer,held.startOffset);
    return bodySource(beforeCaret.cloneContents()).replace(/\u00a0/g,' ')===prefix;
  }
  function stop(event){blocked=true;event.preventDefault();event.stopImmediatePropagation();}
  function key(event){
    const next=expected[index];
    if(!next || !event.isTrusted || !event.composedPath().includes(element) || !ready() || event.key!==(next==='\n'?'Enter':next))stop(event);
  }
  function input(event){
    const next=expected[index];
    if(!next || !event.isTrusted || !event.composedPath().includes(element) || !ready() ||
      (next==='\n' ? event.inputType!=='insertParagraph' : event.inputType!=='insertText' || event.data!==next))stop(event);
  }
  function observe(event){
    if(blocked || !event.isTrusted || !event.composedPath().includes(element) || index>=expected.length){blocked=true;return;}
    prefix+=expected[index++];
    if(current()!==prefix)blocked=true;
  }
  function cancel(){
    clearTimeout(timer);window.removeEventListener('keydown',key,true);
    window.removeEventListener('beforeinput',input,true);window.removeEventListener('input',observe,true);
  }
  const timer=setTimeout(cancel,45000);
  window.addEventListener('keydown',key,true);window.addEventListener('beforeinput',input,true);window.addEventListener('input',observe,true);
  return {ready,complete:()=>!blocked && index===expected.length && current()===source,cancel};
}`;
export const armBaijiahaoRetype = new Function(`return (${retypeGate});`)() as (element: Element,
  input: { address: string; authorId: string; source: string }) => { ready(): boolean; complete(): boolean; cancel(): void } | null;

const clickGate=String.raw`(element,{proof,field,timeout})=>{
  const read=${readDom},same=${sameProof};
  const images=field==='control' ? [...proof.coverImages,...proof.bodyImages] : [];
  let changed=false;
  const noteChange=()=>{changed=true;}, observer=new MutationObserver(noteChange);
  function matches(){
    if(observer.takeRecords().length)changed=true;
    return !changed && element.isConnected && same(proof,read()) && proof[field]===element;
  }
  if(!matches())return null;
  for(const image of images){
    observer.observe(image,{attributes:true,attributeFilter:['src','srcset','sizes','crossorigin']});
    image.addEventListener('load',noteChange);image.addEventListener('error',noteChange);
  }
  let status='waiting';
  function release(){
    if(status==='waiting' || status==='armed')status='expired';
    clearTimeout(expiry);window.removeEventListener('click',onClick,true);observer.disconnect();
    for(const image of images){image.removeEventListener('load',noteChange);image.removeEventListener('error',noteChange);}
  }
  function onClick(event){
    let allow=false;
    try{allow=status==='armed' && event.isTrusted && event.composedPath().includes(element) && matches();}
    finally{if(status!=='allowed')status=allow?'allowed':'blocked';if(!allow){event.preventDefault();event.stopImmediatePropagation();}}
  }
  let expiry=setTimeout(release,90000);
  window.addEventListener('click',onClick,true);
  return {status:()=>status,arm:()=>{
    if(status!=='waiting' || !matches())return false;
    clearTimeout(expiry);expiry=setTimeout(release,timeout+5000);status='armed';return true;
  },release};
}`;
export const armBaijiahaoClick = new Function(`return (${clickGate});`)() as (element: Element,
  input: { proof: BaijiahaoDom; field: 'chooser' | 'confirm' | 'control'; timeout: number }) => { status(): string; arm(): boolean; release(): void } | null;
