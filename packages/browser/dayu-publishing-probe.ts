import { DAYU_AUTHOR_ID, DAYU_EDITOR_URL, DAYU_INFORMATION_SOURCES, DAYU_LIST_URL, DAYU_MAX_BODY_IMAGES, DAYU_POST_ID } from '../contracts/publishing-settings.ts';
import type { DayuCover, DayuInformationSource } from '../contracts/publishing-settings.ts';

export type DayuEditorProbe = {
  kind: 'editor'; url: string; authorId: string; observedAt: number; title: string; body: string;
  contentFrameUrl: string; contentFrameVerified?: true; bodyRegistered: boolean; blocking: boolean;
  panelOpen: boolean; informationSource?: DayuInformationSource; coverRef?: string; dayuCover?: DayuCover; bodyCoverCount: number;
  bodyCoverRefs?: readonly string[];
  bodyImageRefs?: readonly string[];
  documentKey?: string; requiresManualEntry?: true;
};
type DayuItem = { articleId: string; authorId: string; title: string; status: 'published' | 'submitted' | 'rejected' | 'draft' | 'unknown';
  url?: string; publishedAt?: number; body?: string; coverRef?: string; dayuCover?: DayuCover; bodyImageRefs?: readonly string[]; bodyCoverRefs?: readonly string[]; bodyCoverCount?: number };
export type DayuListProbe = { kind: 'list'; url: string; authorId: string; observedAt: number; ready: boolean;
  items: DayuItem[]; fromOriginalDispatch?: true };
export type DayuProbe = DayuEditorProbe | DayuListProbe;
export type DayuEditorData = Omit<DayuEditorProbe, 'bodyCoverCount' | 'bodyImageRefs' | 'bodyCoverRefs'> & {
  contentLength: number | null; coverMode?: 'single' | 'triple'; coverPresent: boolean; bodyImages: number; credit?: string;
};
type ImageState = (string | number | boolean | null)[];
export type DayuDom = { data: DayuEditorData | DayuListProbe; root?: Element; title?: HTMLInputElement; frame?: HTMLIFrameElement;
  body?: HTMLElement; horizontalCovers?: HTMLImageElement[]; verticalCover?: HTMLImageElement; bodyImages?: HTMLImageElement[];
  previewHorizontal?: HTMLImageElement[]; previewVertical?: HTMLImageElement;
  panel?: Element; control?: Element; imageSources?: ImageState[]; authorCredit?: HTMLInputElement;
  listTop?: Element; listHorizontalCovers?: HTMLImageElement[]; listVerticalCover?: HTMLImageElement;
  listBody?: Element; listBodyImages?: HTMLImageElement[]; listImageSources?: ImageState[] };

const readDom = String.raw`function readDayu(){
  const origin='https://mp.dayu.com';
  const maximumImages=${DAYU_MAX_BODY_IMAGES + 4};
  const editorPath=${JSON.stringify(new URL(DAYU_EDITOR_URL).pathname)}, listPath=${JSON.stringify(new URL(DAYU_LIST_URL).pathname)};
  const authorIdPattern=new RegExp(${JSON.stringify(DAYU_AUTHOR_ID.source)});
  const articleIdPattern=new RegExp(${JSON.stringify(DAYU_POST_ID.source)});
  const locationUrl=location.href;
  if(location.origin!==origin || locationUrl!==origin+location.pathname ||
    ![editorPath,editorPath+'/',listPath,listPath+'/'].includes(location.pathname))return null;
  const visible=node=>{
    if(!node?.getClientRects().length)return false;
    for(let current=node;current;current=current.parentElement){
      const style=current.ownerDocument.defaultView.getComputedStyle(current);
      if(current.hidden || current.inert || current.getAttribute('aria-hidden')==='true' || style.visibility!=='visible' ||
        style.display==='none' || Number(style.opacity)===0 || style.contentVisibility==='hidden')return false;
    }
    return true;
  };
  const all=(root,selector)=>Array.from(root?.querySelectorAll(selector) || []).filter(visible);
  const text=node=>String(node?.innerText ?? '').trim();
  const imageState=node=>{
    const style=node.ownerDocument.defaultView.getComputedStyle(node);
    const box=node.getBoundingClientRect();
    return [node.currentSrc,node.getAttribute('src'),node.getAttribute('srcset'),node.getAttribute('sizes'),
      node.getAttribute('crossorigin'),node.complete,node.naturalWidth,node.naturalHeight,box.width,box.height,
      style.objectFit,style.objectPosition,style.transform,style.filter,style.clipPath,style.opacity];
  };
  const ownerIsolated=node=>!node.closest('article,aside,main,[role="main"],[role="dialog"],[contenteditable="true"]');
  const owners=new Set();
  for(const region of all(document,'header,nav,[role="navigation"],[class*="header"],[class*="account-info"],[class*="user-profile"]')){
    if(!ownerIsolated(region) || !all(region,'[class*="nickname"],[class*="user-name"],[class*="account-name"]').some(ownerIsolated))continue;
    for(const mark of text(region).matchAll(/(?:大鱼号|账号|作者)\s*ID\s*[:：]\s*([1-9][0-9]{4,24})(?![0-9])/gi))owners.add(mark[1]);
    for(const mark of all(region,'[data-account-id],[data-dayu-id]').filter(ownerIsolated)){
      for(const attr of ['data-account-id','data-dayu-id']){
        const value=mark.getAttribute(attr);
        if(authorIdPattern.test(value || ''))owners.add(value);
      }
    }
  }
  const authorId=owners.size===1 ? [...owners][0] : '';
  const base={url:locationUrl,authorId,observedAt:0};
  const errors=/请先登录|登录已过期|扫码登录|人机验证|验证码|请重新登录|加载失败|发表失败|帐号异常|账号异常|禁止发表|发表过于频繁|次数已用完|今天剩余\s*[:：]\s*0\s*篇|正在恢复草稿|草稿恢复中/;
  function labelledCovers(scope, allowed=()=>true){
    const one=(selector)=>{
      const groups=all(scope,selector).filter(allowed).filter(node=>
        !node.parentElement?.closest(selector) || !scope.contains(node.parentElement.closest(selector)));
      return {present:groups.length>0,valid:groups.length<=1,images:all(groups.length===1 ? groups[0] : undefined,'img').filter(allowed)};
    };
    const horizontal=one('[aria-label="横版封面"],.article-write-article-cover_normal');
    const vertical=one('[aria-label="竖版封面"],.article-write-article-cover_vertical');
    return { horizontal, vertical, valid:horizontal.valid && vertical.valid && vertical.images.length<=1 };
  }
  const busy=document.readyState==='loading' || all(document,'[role="alert"],[role="status"],[aria-busy="true"],[class*="captcha"],[class*="toast"],.w-btn-toolbar').some(node=>
    !node.closest('article,[contenteditable="true"]') && (node.matches('[aria-busy="true"],[class*="captcha"]') || errors.test(text(node).slice(0,600))));

  if(location.pathname===listPath || location.pathname===listPath+'/'){
    const headings=all(document,'h1,h2,[role="heading"]').filter(node=>/^(?:内容管理|作品管理|已发表作品|全部作品)$/.test(text(node)) &&
      !node.closest('article,aside,nav,header'));
    const roots=new Set(headings.map(node=>node.closest('main,[role="main"]')).filter(Boolean));
    const root=roots.size===1 ? [...roots][0] : null;
    const card='article,[data-article-id],[data-content-id],[class*="article-item"],[class*="content-item"],tbody tr,[role="row"]';
    const metadata=(node,row)=>node.closest(card)===row && !node.closest('section[aria-label="文章全文"],[role="region"][aria-label="文章全文"],details,[class*="snippet"],[class*="preview"]');
    const rows=all(root,card).filter(node=>!node.parentElement?.closest(card) && !node.closest('aside,nav,header') &&
      !node.querySelector('th,[role="columnheader"]'));
    const statusLabels=new Map([['已发布','published'],['已发表','published'],['审核中','submitted'],['待审核','submitted'],['草稿','draft'],
      ['未发布','draft'],['未发表','draft'],['审核未通过','rejected'],['已驳回','rejected'],['未通过','rejected']]);
    const articleLink=link=>{
      try{
        const url=new URL(link.href);
        if(url.origin!==origin || url.href!==origin+url.pathname)return null;
        const match=/^\/article\/([1-9]\d{5,24})\/?$/.exec(url.pathname);
        return match ? {id:match[1],url:url.href} : null;
      }catch{return null;}
    };
    const stamp=row=>{
      const timestamps=new Set();
      for(const mark of all(row,'time[datetime],[data-published-at],[data-publish-time]')){
        if(!metadata(mark,row))continue;
        const label=mark.getAttribute('aria-label') || mark.getAttribute('title') || '';
        const fields=['data-published-at','data-publish-time'];
        if(/^(?:发表时间|发布时间)\s*[:：]?$/.test(label.trim()))fields.push('datetime');
        for(const field of fields){
          const value=mark.getAttribute(field) || '';
          if(/^[1-9]\d{9}$/.test(value)){timestamps.add(Number(value)*1000);continue;}
          if(/^[1-9]\d{12}$/.test(value)){timestamps.add(Number(value));continue;}
          const match=/^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
          if(!match)continue;
          const [,year,month,day]=match;
          if(Number(year)>=2000 && new Date(Date.UTC(Number(year),Number(month)-1,Number(day))).toISOString().slice(0,10)===year+'-'+month+'-'+day &&
            Number.isFinite(Date.parse(value)))timestamps.add(Date.parse(value));
        }
      }
      return timestamps.size===1 ? [...timestamps][0] : undefined;
    };
    const fullBody=row=>{
      const regions=all(row,'section[aria-label="文章全文"],[role="region"][aria-label="文章全文"]').filter(node=>node.closest(card)===row);
      for(const details of all(row,'details[open]').filter(node=>node.closest(card)===row)){
        const summary=all(details,':scope > summary');
        const content=all(details,':scope > section');
        if(summary.length===1 && /^(?:文章全文|查看全文)$/.test(text(summary[0])) && content.length===1 && !regions.includes(content[0]))regions.push(content[0]);
      }
      if(regions.length!==1)return undefined;
      const region=regions[0];
      // Exclude collapsed, clipped and paged previews, even when there is full
      // text in hidden DOM. Only an explicitly labelled visible full body is evidence.
      const uncut=node=>{
        if(!visible(node))return false;
        const style=getComputedStyle(node);
        return !(/^[1-9]/.test(style.webkitLineClamp) || style.textOverflow==='ellipsis' || style.clipPath!=='none' ||
          /^(?:hidden|clip)$/.test(style.overflowY) && node.scrollHeight>node.clientHeight+1 ||
          /^(?:hidden|clip)$/.test(style.overflowX) && node.scrollWidth>node.clientWidth+1);
      };
      if(!uncut(region) || Array.from(region.querySelectorAll('*')).some(node=>!node.matches('p,div,span,br,img') || !uncut(node)))return undefined;
      for(let node=region.parentElement;node && node!==row;node=node.parentElement){if(!uncut(node))return undefined;}
      const images=Array.from(region.querySelectorAll('img'));
      if(images.length>maximumImages)return undefined;
      const body=source(region).replace(/\u00a0/g,' ');
      return body.trim() && body.length<=50000 ? {region,body,images} : undefined;
    };
    let malformed=rows.length>400;
    const seen=new Set(), items=[];
    let listTop, listHorizontalCovers, listVerticalCover, listBody, listBodyImages, listImageSources;
    for(const row of rows.slice(0,400)){
      const links=all(row,'a[href]').filter(link=>metadata(link,row)).map(link=>({link,article:articleLink(link)})).filter(item=>item.article);
      const ids=new Set([...['data-article-id','data-content-id'].map(key=>row.getAttribute(key)).filter(id=>articleIdPattern.test(id || '')),
        ...links.map(({article})=>article.id)]);
      const rowOwner=row.getAttribute('data-author-id');
      if(ids.size!==1 || rowOwner && rowOwner!==authorId || seen.has([...ids][0])){malformed=true;continue;}
      const [articleId]=ids;
      seen.add(articleId);
      const labels=all(row,'h1,h2,h3,[class*="title"]').filter(node=>metadata(node,row)).map(text).filter(Boolean);
      const titles=new Set(labels.length ? labels : links.map(({link})=>text(link)).filter(value=>value && !/^(?:查看|详情|编辑)$/.test(value)));
      const title=titles.size===1 && [...titles][0].length<=256 ? [...titles][0] : '';
      const states=new Set(all(row,'[data-status],[class*="status"],[class*="state"],:scope > span,:scope > td,:scope > [role="cell"]').filter(node=>
        metadata(node,row) && !node.closest('a,h1,h2,h3,[class*="title"]')).map(node=>statusLabels.get(text(node))).filter(Boolean));
      const status=title && states.size===1 ? [...states][0] : 'unknown';
      const hrefs=new Set(links.filter(({link})=>title && text(link)===title).map(({article})=>article.url));
      const url=hrefs.size===1 ? [...hrefs][0] : undefined;
      const publishedAt=stamp(row);
      const full=row===rows[0] && title && publishedAt!==undefined ? fullBody(row) : undefined;
      if(full){
        const coverGroups=labelledCovers(row,node=>metadata(node,row));
        const generic=all(row,'img[alt="文章封面"],img[alt="封面"],[aria-label="文章封面"] img').filter(node=>metadata(node,row));
        const horizontal=coverGroups.horizontal.present ? coverGroups.horizontal.images : generic;
        if(coverGroups.valid && [1,3].includes(horizontal.length) &&
            (coverGroups.horizontal.present || horizontal.length===1)){
          listTop=row;listHorizontalCovers=horizontal;listVerticalCover=coverGroups.vertical.images[0];
          listBody=full.region;listBodyImages=full.images;
          listImageSources=[...listHorizontalCovers,listVerticalCover,...listBodyImages].filter(Boolean).map(imageState);
        }
      }
      items.push({articleId,authorId,title,status,...(url ? {url} : {}),...(publishedAt===undefined ? {} : {publishedAt}),
        ...(full ? {body:full.body} : {})});
    }
    const empty=all(root,'p,[role="status"],[class*="empty"]').some(node=>!node.closest(card) &&
      /^(?:暂无作品|暂无文章|暂无内容|暂无数据|还没有作品)[。！!]?$/.test(text(node)));
    return {data:{...base,kind:'list',ready:Boolean(authorId && root && !busy && !malformed &&
      !all(document,'[role="dialog"],.widgets-pop').length && (items.length ? !empty : empty)),items},root,listTop,listHorizontalCovers,listVerticalCover,listBody,listBodyImages,listImageSources};
  }

  const outside='aside,article,nav,header,[role="dialog"],[class*="assistant"]';
  const titles=all(document,'input#title').filter(node=>!node.closest(outside) && !node.disabled && !node.readOnly &&
    ['text','search'].includes(node.type));
  const frames=all(document,'#ue_editor iframe#ueditor_0').filter(node=>!node.closest(outside));
  const title=titles.length===1 ? titles[0] : null, frame=frames.length===1 ? frames[0] : null;
  const roots=title && frame && title.closest('form')===frame.closest('form') ?
    [title.closest('main,[role="main"],form'),frame.closest('main,[role="main"],form')].filter(node=>node?.contains(title) && node.contains(frame)) : [];
  const root=roots[0];
  let body, contentFrameUrl='', contentLength=null;
  try{
    const doc=frame?.contentDocument;
    const href=doc?.location.href;
    const address=new URL(href);
    const allowed=address.origin===origin && href===origin+address.pathname+address.search ||
      ['about:blank','about:srcdoc'].includes(href) && frame.contentWindow.origin===origin;
    const candidate=doc?.body;
    if(root && allowed && !frame.hasAttribute('sandbox') && doc.readyState!=='loading' &&
      candidate?.matches('body[contenteditable="true"]') && candidate.isContentEditable && visible(candidate)){
      body=candidate;contentFrameUrl=href;
      // getEditor() may create a new editor. Only call the existing app instance's reader.
      const editor=window.UE?.instants?.ue_editor;
      if(editor?.body===body && typeof editor.getContentLength==='function' && editor.isReady!==false){
        const measured=editor.getContentLength();
        if(Number.isSafeInteger(measured) && measured>=0 && measured<=100000)contentLength=measured;
      }
    }
  }catch{ /* Unknown or inaccessible editor frame. */ }

  const images=Array.from(body?.querySelectorAll('img') || []);
  const simple=Boolean(body) && images.length<=maximumImages && images.every(visible) && Array.from(body.querySelectorAll('*')).every(node=>
    node.matches('p,div,span,br,img') && visible(node) && !node.matches('[contenteditable="false"],[role="button"],[tabindex]'));
  // Chromium creates DIV/BR line wrappers for native multiline input. An
  // image-only paragraph does not add an authored line to the frozen prose.
  function source(container){
    const lines=[];
    let nodes=[];
    const inline=node=>node.nodeType===3 ? node.nodeValue || '' : node.nodeName==='BR' ? '\n' :
      node.nodeName==='IMG' ? '' : source(node);
    function flush(){
      if(!nodes.length)return;
      const imageOnly=nodes.some(node=>node.nodeName==='IMG' || node.querySelector?.('img')) &&
        !nodes.some(node=>node.nodeName!=='BR' && inline(node).trim());
      if(!imageOnly)lines.push(nodes.every(node=>node.nodeName==='BR') ? '\n'.repeat(nodes.length-1) : nodes.map(inline).join(''));
      nodes=[];
    }
    for(const node of container.childNodes){
      if(node.nodeType!==1 && node.nodeType!==3 || node.nodeType===3 && !node.nodeValue)continue;
      if(node.nodeType===1 && node.matches('p,div')){
        flush();
        const part=source(node);
        if(!node.querySelector('img') || part.trim())lines.push(part);
      }else nodes.push(node);
    }
    flush();
    return lines.join('\n');
  }
  const bodyText=simple ? source(body).replace(/\u00a0/g,' ') : '';
  const titleText=title?.value || '';
  const creditFields=all(root,'input[type="text"],input:not([type])').filter(node=>node!==title && !node.closest(outside) &&
    [node.getAttribute('aria-label'),...Array.from(node.labels || []).filter(visible).map(text)].some(label=>
      /^(?:作者名称|作者)\s*[:：]?$/.test(label || '')));
  const authorCredit=creditFields.length===1 ? creditFields[0] : undefined;
  const credit=authorCredit?.value;
  const insideEditorCover=node=>!node.closest('.widgets-pop,.article-material-image-dialog,[role="dialog"]');
  const horizontal=all(root,'.article-write-article-cover_normal').filter(insideEditorCover);
  const vertical=all(root,'.article-write-article-cover_vertical').filter(insideEditorCover);
  const coverRoot=horizontal.length===1 ? horizontal[0] : undefined;
  const selectedModes=all(coverRoot,'.article-write-article-cover_normal-option').filter(node=>
    all(node,':scope > .w-radio').length===1 && all(node,':scope > .w-radio.w-radio_checked').length===1);
  const picked=selectedModes.length===1 ? text(selectedModes[0]) : '';
  const horizontalSlots=all(coverRoot,'.article-write-article-cover-cover-item');
  const verticalSlots=all(vertical.length===1 ? vertical[0] : undefined,'.article-write-article-cover-cover-item');
  const coverMode=picked==='单封面' && horizontalSlots.length===1 ? 'single' :
    picked==='三封面' && horizontalSlots.length===3 ? 'triple' : undefined;
  const horizontalSelected=horizontalSlots.map(slot=>all(slot,'img'));
  const verticalSelected=verticalSlots.map(slot=>all(slot,'img'));
  const horizontalCovers=horizontalSelected.flat(), verticalCover=verticalSelected[0]?.[0];
  const allSelected=all(root,'.article-write-article-cover-cover-item img').filter(insideEditorCover);
  const coverPresent=allSelected.length>0;
  const ambiguousCover=horizontal.length!==1 || vertical.length>1 || verticalSlots.length>1 ||
    horizontalSelected.some(images=>images.length>1) || verticalSelected.some(images=>images.length>1) ||
    allSelected.length!==horizontalCovers.length+Number(Boolean(verticalCover));

  const names=new Set(${JSON.stringify(DAYU_INFORMATION_SOURCES)});
  function selection(group){
    const options=new Set(), chosen=new Set();
    for(const radio of Array.from(group.querySelectorAll('input[type="radio"],[role="radio"],.w-radio'))){
      if(radio.disabled || radio.getAttribute('aria-disabled')==='true')continue;
      const native=radio.matches('input[type="radio"]');
      const labelled=native ? Array.from(radio.labels || []).filter(visible).map(text) :
        [radio.getAttribute('aria-label'),text(radio),text(radio.nextElementSibling),text(radio.parentElement)].filter(Boolean);
      if(!native && !visible(radio))continue;
      const labels=new Set(labelled.filter(value=>names.has(value)));
      const selected=native ? radio.checked : radio.getAttribute('aria-checked')==='true' || radio.classList.contains('w-radio_checked');
      if(labels.size!==1){if(selected)return null;continue;}
      options.add(radio);
      if(selected)chosen.add(radio);
    }
    const picked=[...chosen];
    if(picked.length!==1 || options.size<2)return null;
    const node=picked[0];
    const values=node.matches('input[type="radio"]') ? Array.from(node.labels || []).filter(visible).map(text) :
      [node.getAttribute('aria-label'),text(node),text(node.nextElementSibling),text(node.parentElement)];
    return {node,value:values.find(value=>names.has(value))};
  }
  const groups=new Set(all(root,'fieldset,[role="radiogroup"],[class*="article-source"],[class*="information-source"]').filter(group=>
    group.getAttribute('aria-label')==='信息来源' || all(group,'legend,label,h2,h3,span').some(node=>text(node).replace(/[:：]$/,'')==='信息来源')));
  for(const label of all(root,'label,span,h3,div').filter(node=>node.childElementCount===0 &&
      text(node).replace(/[:：]$/,'')==='信息来源')){
    for(let group=label.parentElement, depth=0;group && group!==root && depth<4;group=group.parentElement,depth++){
      if(selection(group)){groups.add(group);break;}
    }
  }
  const selections=new Map();
  for(const group of groups){const selected=selection(group);if(selected)selections.set(selected.node,selected.value);}
  const informationSource=selections.size===1 ? [...selections.values()][0] : undefined;
  const panels=all(document,'.widgets-pop').filter(panel=>!panel.closest(outside.replace(',[role="dialog"]','')) &&
    (all(panel,'h1,h2,h3,[role="heading"],p,[class*="title"]').some(node=>text(node)==='文章预览') ||
      Array.from(panel.childNodes).some(node=>node.nodeType===3 && node.nodeValue.trim()==='文章预览')));
  const panel=panels.length===1 ? panels[0] : undefined;
  const buttons=all(panel,'button,[role="button"]').filter(button=>text(button)==='确认发表' && !button.disabled &&
    !button.closest('[aria-disabled="true"]') && button.closest('.widgets-pop')===panel);
  const control=buttons.length===1 ? buttons[0] : undefined;
  const dialog=all(document,'[role="dialog"],.article-material-image-dialog,.widgets-pop').some(node=>
    node!==panel && (!panel || !node.contains(panel) && !panel.contains(node)));
  const previewTitles=all(panel,'[data-preview-title],[class*="preview-title"],[class*="preview_title"]').filter(node=>text(node)!=='文章预览');
  const previewBodies=all(panel,'[data-preview-body],[class*="preview-body"],[class*="preview_body"],[class*="preview-content"],[class*="preview_content"]');
  const coverPreview=labelledCovers(panel,node=>!previewBodies.some(body=>body.contains(node)));
  const previewHorizontal=coverPreview.horizontal.present ? coverPreview.horizontal.images : undefined;
  const previewVertical=coverPreview.vertical.images[0];
  const stalePreview=previewTitles.some(node=>text(node)!==titleText) ||
    previewBodies.some(node=>source(node).replace(/\u00a0/g,' ')!==bodyText) || !coverPreview.valid ||
    previewHorizontal && previewHorizontal.length!==horizontalCovers.length ||
    coverPreview.vertical.present && Boolean(previewVertical)!==Boolean(verticalCover);
  const bodyRegistered=Boolean(bodyText.trim() && contentLength!==null && contentLength>0);
  const blocking=Boolean(!authorId || !root || !simple || ambiguousCover || busy || dialog || stalePreview || titleText.length>100 ||
    bodyText.length>50000 || panels.length>1 || creditFields.length>1 || credit!==undefined && credit.length>100);
  const imageSources=simple ? [...horizontalCovers,verticalCover,...(previewHorizontal || []),previewVertical,...images].filter(Boolean).map(imageState) : [];
  return {data:{...base,kind:'editor',title:titleText,body:bodyText,contentFrameUrl,...(body?{contentFrameVerified:true}:{}),
    bodyRegistered,blocking,panelOpen:Boolean(panel),informationSource,contentLength,coverMode,
    coverPresent,bodyImages:images.length,credit},root,title,frame,body,horizontalCovers,verticalCover,previewHorizontal,previewVertical,bodyImages:images,authorCredit,panel,control,imageSources};
}`;

const sameEditor=String.raw`(a,b)=>Boolean(a?.data.kind==='editor' && b?.data.kind==='editor' && !b.data.blocking &&
  a.root===b.root && a.title===b.title && a.frame===b.frame && a.body===b.body && a.data.authorId===b.data.authorId &&
  a.data.url===b.data.url && a.data.contentFrameUrl===b.data.contentFrameUrl)`;
const sameProof=String.raw`(a,b)=>Boolean((${sameEditor})(a,b) &&
  ['title','body','informationSource','bodyRegistered','panelOpen','coverMode','coverPresent','bodyImages','credit'].every(key=>a.data[key]===b.data[key]) &&
  a.panel===b.panel && a.control===b.control && a.verticalCover===b.verticalCover && a.previewVertical===b.previewVertical &&
  a.authorCredit===b.authorCredit && a.horizontalCovers.length===b.horizontalCovers.length &&
  a.horizontalCovers.every((image,index)=>image===b.horizontalCovers[index]) &&
  (a.previewHorizontal || []).length===(b.previewHorizontal || []).length &&
  (a.previewHorizontal || []).every((image,index)=>image===b.previewHorizontal[index]) &&
  a.bodyImages.every((image,index)=>image===b.bodyImages[index]) && a.imageSources.length===b.imageSources.length &&
  a.imageSources.every((state,index)=>state.every((value,field)=>value===b.imageSources[index][field])))`;

export const DAYU_PUBLISHING_PROBE = '(' + readDom + ')()';
export const sameDayuProof = new Function('return (' + sameProof + ');')() as (a: DayuDom, b: DayuDom | null) => boolean;

const clickGate=String.raw`(element,{proof,timeout})=>{
  const read=${readDom}, same=${sameProof};
  const images=[...proof.horizontalCovers,proof.verticalCover,...(proof.previewHorizontal || []),proof.previewVertical,...proof.bodyImages].filter(Boolean);
  let pixelsChanged=false;
  const changed=()=>{pixelsChanged=true;};
  const observer=new MutationObserver(changed);
  function matches(){
    if(observer.takeRecords().length)pixelsChanged=true;
    return !pixelsChanged && element.isConnected && proof.control===element && same(proof,read());
  }
  if(!matches())return null;
  for(const image of images){
    observer.observe(image,{attributes:true,attributeFilter:['src','srcset','sizes','crossorigin']});
    image.addEventListener('load',changed);image.addEventListener('error',changed);
  }
  let outcome='waiting';
  function onClick(event){
    if(!event.composedPath().includes(element)) {
      if(outcome==='armed'){
        outcome='blocked';event.preventDefault();event.stopImmediatePropagation();
      }
      return;
    }
    let allow=false;
    try{allow=outcome==='armed' && event.isTrusted && matches();}
    finally{
      if(outcome!=='allowed')outcome=allow ? 'allowed' : 'blocked';
      if(!allow){event.preventDefault();event.stopImmediatePropagation();}
    }
  }
  function release(){
    if(outcome==='waiting' || outcome==='armed')outcome='expired';
    clearTimeout(expiry);window.removeEventListener('click',onClick,true);observer.disconnect();
    for(const image of images){image.removeEventListener('load',changed);image.removeEventListener('error',changed);}
  }
  let expiry=setTimeout(release,90000);
  window.addEventListener('click',onClick,true);
  return {status:()=>outcome,arm:()=>{
    if(outcome!=='waiting' || !matches())return false;
    clearTimeout(expiry);
    expiry=setTimeout(release,timeout+5000);
    outcome='armed';
    return true;
  },release};
}`;

export const armDayuClick = new Function('return (' + clickGate + ');')() as (element: Element,
  input: { proof: DayuDom; timeout: number }) => { status(): string; arm(): boolean; release(): void } | null;
