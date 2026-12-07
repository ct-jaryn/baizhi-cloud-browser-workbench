import { BILIBILI_MAX_BODY_IMAGES, BILIBILI_AUTHOR_ID, BILIBILI_EDITOR_FRAME_URL, BILIBILI_EDITOR_URL, BILIBILI_LIST_FRAME_URL, BILIBILI_LIST_URL,
  BILIBILI_OPUS_ID } from '../contracts/publishing-settings.ts';

type Base = { url: string; authorId: string; observedAt: number };
export type BilibiliEditorProbe = Base & {
  kind: 'editor'; title: string; body: string; contentFrameUrl: string; contentFrameVerified?: true;
  bodyRegistered: boolean; blocking: boolean; settingsOpen: boolean; customCover?: boolean;
  publicNow?: true; coverRef?: string; bodyImageRefs?: readonly string[]; documentKey?: string; requiresManualEntry?: true;
};
export type BilibiliListProbe = Base & { kind: 'list'; ready: boolean; contentFrameUrl: string;
  items: { articleId: string; authorId: string; title: string; status: 'published'|'submitted'|'rejected'|'draft'|'unknown'; url?: string }[] };
type Acceptance = Base & { kind: 'acceptance' } & (
  { receiptSource: 'modal_link'; articleId: string; articleUrl: string } |
  { receiptSource: 'native_create'; articleId?: undefined; articleUrl?: undefined }
);
export type BilibiliAcceptanceProbe = Base & { kind: 'acceptance'; articleId: string; fromOriginalDispatch: true } & (
  { receiptSource:'modal_link'; articleUrl: string } | { receiptSource:'native_create'; articleUrl?: undefined }
);
export type BilibiliArticleProbe = Base & { kind: 'article'; articleId: string; title: string };
export type BilibiliProbe = BilibiliEditorProbe | BilibiliListProbe | BilibiliAcceptanceProbe | BilibiliArticleProbe;
export type BilibiliEditorData = BilibiliEditorProbe & {
  wordCount?: number; coverCount: number; bodyImageCount: number; hasCrop: boolean; existingReceiptIds: string[];
};
export type BilibiliDom = {
  data: BilibiliEditorData | BilibiliListProbe | Acceptance | BilibiliArticleProbe;
  frame?: HTMLIFrameElement; frameUrl?: string; root?: Element; title?: HTMLTextAreaElement; body?: HTMLElement;
  toggle?: Element; cover?: HTMLImageElement; coverSource?: (string | null)[]; control?: HTMLButtonElement;
  bodyImages?: HTMLImageElement[];
  bodyImageSources?: { afterLine: number; url: string; attributes: (string | null)[]; width: number; height: number }[];
};

const readDom = String.raw`function readBilibili(host){
  const origin='https://member.bilibili.com', space='https://space.bilibili.com', publicOrigin='https://www.bilibili.com';
  const authorIdPattern=new RegExp(${JSON.stringify(BILIBILI_AUTHOR_ID.source)});
  const articleIdPattern=new RegExp(${JSON.stringify(BILIBILI_OPUS_ID.source)});
  const topEditor=${JSON.stringify(BILIBILI_EDITOR_URL)}, editorRoute=${JSON.stringify(BILIBILI_EDITOR_FRAME_URL)};
  const topList=${JSON.stringify(BILIBILI_LIST_URL)}, listRoute=${JSON.stringify(BILIBILI_LIST_FRAME_URL)};
  const doc=host.document, address=host.location.href;
  const exact=(value,expected)=>value===expected || value===expected+'/';
  const safeUrl=value=>{
    try{const url=new URL(value);return url.protocol==='https:' && !url.username && !url.password && !url.port &&
      url.href===url.origin+url.pathname ? url : null;}
    catch{return null;}
  };
  const ownerId=anchor=>{
    const url=safeUrl(anchor.href);
    const id=url?.origin===space ? url.pathname.split('/')[1] : '';
    return id && authorIdPattern.test(id) && exact(url.href,space+'/'+id) ? id : '';
  };
  const opus=raw=>{
    const url=safeUrl(raw);
    if(url?.origin!==publicOrigin || !url.pathname.startsWith('/opus/'))return '';
    const id=url.pathname.split('/')[2];
    return id && articleIdPattern.test(id) && exact(url.href,publicOrigin+'/opus/'+id) ? id : '';
  };
  const visible=node=>{
    if(!node?.getClientRects().length)return false;
    try{
      for(let current=node;current;current=current.parentElement){
        const style=current.ownerDocument.defaultView.getComputedStyle(current);
        if(current.hidden || current.inert || current.getAttribute('aria-hidden')==='true' || style.visibility!=='visible' ||
          style.display==='none' || Number(style.opacity)===0 || style.contentVisibility==='hidden')return false;
      }
      const owner=node.ownerDocument.defaultView.frameElement;
      return !owner || visible(owner);
    }catch{return false;}
  };
  const all=(root,selector)=>Array.from(root?.querySelectorAll(selector) || []).filter(visible);
  const text=node=>String(node?.innerText ?? '').trim();
  const only=values=>values.length===1 ? values[0] : undefined;
  const topOutside='article,aside,[role="dialog"],[class*="video-card"],[class*="up-name"],[class*="up-info"],[contenteditable="true"]';
  const ownerAreas='header,[role="banner"],nav,[role="navigation"],[class*="header"],[class*="user-info"]';
  let authorId=only([...new Set(all(doc,'a[href]').filter(anchor=>anchor.closest(ownerAreas) && !anchor.closest(topOutside)).map(ownerId).filter(Boolean))]) || '';
  const notice='[role="alert"],[role="status"],[aria-busy="true"],[class*="captcha"],[class*="toast"],.vui_message';
  const disabled=/请先登录|登录已过期|扫码登录|人机验证|验证码|重新登录|加载失败|发布失败|帐号异常|账号异常|禁止发布|发布过于频繁|次数已用完|已达.{0,8}(?:投稿|发布).{0,8}上限|额度不足/;
  const blocked=document=>document.readyState==='loading' || all(document,notice).some(node=>
    !node.closest('article,[contenteditable="true"]') && (node.matches('[aria-busy="true"],[class*="captcha"]') || disabled.test(text(node).slice(0,550))));
  const observedAt=0;

  if(opus(address)){
    if(blocked(doc))return null;
    // Public re-verification only accepts a self-contained semantic article,
    // never the logged-in header, a recommendation card or the URL by itself.
    const articles=all(doc,'main article,[role="main"] article').filter(node=>!node.parentElement?.closest('article,aside,nav'));
    const article=only(articles);
    if(!article)return null;
    const authorLinks=all(article,'a[rel~="author"],header a[href],[itemprop="author"] a[href]').filter(node=>node.closest('article')===article);
    authorId=only([...new Set(authorLinks.map(ownerId).filter(Boolean))]) || '';
    const heading=only(all(article,'h1,[itemprop="headline"]').filter(node=>node.closest('article')===article));
    const title=text(heading);
    return authorId && title && title.length<=200 ? {data:{kind:'article',url:address,authorId,observedAt,articleId:opus(address),title}} : null;
  }

  const base={url:address,authorId,observedAt};
  const listing=exact(address,topList);
  if(host.location.origin!==origin || !listing && !exact(address,topEditor))return null;
  const expectedFrame=listing ? listRoute : editorRoute;
  const matching=all(doc,'iframe').filter(frame=>{
    if(frame.hasAttribute('sandbox') || frame.closest('aside,nav,article,[role="dialog"]'))return false;
    try{return exact(frame.src,expectedFrame) && exact(frame.contentDocument?.location.href,expectedFrame);}
    catch{return false;}
  });
  const frame=only(matching), child=frame?.contentDocument, frameUrl=child?.location.href;
  const parentBusy=blocked(doc);
  const dialogs='dialog,[role="dialog"],.vui_dialog,.vui_modal,.publish-success-dialog';
  if(listing){
    const area='main,[role="main"],#app,#root';
    const root=only(all(child,area).filter(node=>!node.parentElement?.closest(area+',aside,article')));
    const cards='article,[data-opus-id],[data-article-id],[class*="opus-item"],[class*="article-item"],[class*="content-item"],tbody tr,[role="row"]';
    const rows=all(root,cards).filter(node=>!node.parentElement?.closest(cards) && !node.closest('aside,nav,header') &&
      !node.querySelector('th,[role="columnheader"]'));
    const statusLabels=new Map([['已发布','published'],['已发表','published'],['已通过','published'],['审核中','submitted'],['待审核','submitted'],
      ['稿件审核中','submitted'],['审核未通过','rejected'],['未通过','rejected'],['已驳回','rejected'],['草稿','draft'],['未发布','draft']]);
    const items=[], seen=new Set();
    let invalid=rows.length>400;
    for(const row of rows.slice(0,400)){
      const links=all(row,'a[href]').filter(link=>link.closest(cards)===row && !link.closest('aside,nav,header,[class*="recommend"]'))
        .map(link=>({link,id:opus(link.href)})).filter(item=>item.id);
      const ids=new Set([...['data-opus-id','data-article-id'].map(attr=>row.getAttribute(attr)).filter(id=>articleIdPattern.test(id || '')),
        ...links.map(item=>item.id)]);
      const id=ids.size===1 ? [...ids][0] : '';
      const rowAuthor=row.getAttribute('data-author-id');
      if(!id || seen.has(id) || rowAuthor && rowAuthor!==authorId){invalid=true;continue;}
      seen.add(id);
      const headings=all(row,'h1,h2,h3,[class*="title"]').filter(node=>node.closest(cards)===row && !node.closest('[class*="preview"],aside')).map(text).filter(Boolean);
      const titles=new Set(headings.length ? headings : links.map(item=>text(item.link)).filter(value=>value && !/^(?:查看|编辑|详情|点击查看)$/.test(value)));
      const title=only([...titles]) || '';
      const statuses=new Set(all(row,'[class*="status"],[data-status],[class*="state"],:scope > span,:scope > td,:scope > [role="cell"]')
        .filter(node=>node.closest(cards)===row && !node.closest('a,h1,h2,h3,[class*="title"],[class*="preview"],aside')).map(node=>statusLabels.get(text(node))).filter(Boolean));
      const url=only([...new Set(links.filter(item=>title && text(item.link)===title).map(item=>item.link.href))]);
      items.push({articleId:id,authorId,title:title.length<=200 ? title : '',status:title && statuses.size===1 ? [...statuses][0] : 'unknown',
        ...(url ? {url} : {})});
    }
    const empty=all(root,'p,[role="status"],[class*="empty"]').some(node=>!node.closest(cards) &&
      /^(?:暂无图文|暂无专栏|暂无稿件|暂无作品|暂无内容|暂无数据)[。！!]?$/.test(text(node)));
    return {data:{...base,kind:'list',contentFrameUrl:frameUrl || '',ready:Boolean(root && child && authorId && !parentBusy && !blocked(child) && !invalid &&
      !all(doc,dialogs).length && !all(child,dialogs).length && (items.length ? !empty : empty)),items},frame,frameUrl,root};
  }

  const acceptanceMarker=/^你的专栏已提交成功[。！!]?$/;
  const clearText=node=>String(node.textContent ?? '').trim();
  const marked=(dialog,displayed)=>{
    if(displayed && !visible(dialog))return false;
    const markers=dialog.querySelectorAll('h1,h2,h3,h4,p,span,div,[role="heading"],[role="status"]');
    return Array.from(markers).some(node=>node.closest(dialogs)===dialog && (!displayed || visible(node)) &&
      acceptanceMarker.test(displayed ? text(node) : clearText(node))) ||
      Array.from(dialog.childNodes).some(node=>node.nodeType===3 && acceptanceMarker.test(node.nodeValue.trim()));
  };
  const possible=[...doc.querySelectorAll(dialogs),...(child?.querySelectorAll(dialogs) || [])];
  if(possible.length>100)return null;
  const accepted=possible.filter(dialog=>marked(dialog,true));
  const scopedLinks=(dialog,displayed)=>Array.from(dialog.querySelectorAll('a[href]')).filter(link=>
    link.closest(dialogs)===dialog && (!displayed || visible(link)) && (displayed ? text(link) : clearText(link))==='点击查看');
  // The authenticated editor frame is mandatory even for an iframe-to-top portal.
  if(accepted.length){
    const dialog=only(accepted);
    if(dialog?.matches('.publish-success-dialog')){
      const modern=dialog.ownerDocument===child && all(dialog,'.success-text').some(node=>acceptanceMarker.test(text(node))) &&
        all(dialog,'button.success-check').filter(node=>node.closest(dialogs)===dialog && text(node)==='点击查看').length===1;
      return frame && child && authorId && modern && !parentBusy && !blocked(child) ?
        {data:{...base,kind:'acceptance',receiptSource:'native_create'},frame,frameUrl} : null;
    }
    const link=dialog ? only(scopedLinks(dialog,true)) : undefined;
    const articleId=link ? opus(link.href) : '';
    if(frame && child && authorId && articleId && !parentBusy && !blocked(child))
      return {data:{...base,kind:'acceptance',receiptSource:'modal_link',articleId,articleUrl:link.href},frame,frameUrl};
    return null;
  }
  const existingReceiptIds=[...new Set(possible.filter(dialog=>marked(dialog,false)).flatMap(dialog=>
    scopedLinks(dialog,false).map(link=>opus(link.href)).filter(Boolean)))].sort();
  if(existingReceiptIds.length>100)return null;

  const excluded='aside,nav,header,article,[role="dialog"],.vui_dialog,.vui_modal,.vui_image-crop,[class*="assistant"]';
  const titles=all(child,'textarea.title-input__inner').filter(node=>!node.disabled && !node.readOnly && !node.closest(excluded));
  const bodies=all(child,'.tiptap.ProseMirror[contenteditable="true"],.ProseMirror[contenteditable="true"]').filter(node=>
    node.isContentEditable && !node.closest(excluded));
  const title=only(titles), body=only(bodies);
  const hostRoot='main,[role="main"],form,#app,#root';
  const root=title && body && title.closest('form')===body.closest('form') ?
    [title.closest(hostRoot),body.closest(hostRoot)].find(node=>node?.contains(title) && node.contains(body)) : undefined;
  const titleValue=title?.value || '';
  const mediaBlocks=new Map(), bodyImages=[], bodyImageSources=[];
  const maxBodyImages=${BILIBILI_MAX_BODY_IMAGES};
  const candidates=Array.from(body?.children || []).filter(node=>node.matches('img,.eva3-enhanced-image-wrapper'));
  let validMedia=candidates.length<=maxBodyImages;
  for(const block of candidates.slice(0,maxBodyImages)){
    const images=Array.from(block.querySelectorAll('img'));
    const image=block.matches('img') ? block : only(images);
    const nativeShape=block===image || image?.matches('.eva3-image-content') &&
      image.parentElement?.matches('.eva3-image-box') &&
      image.parentElement.parentElement?.matches('figure.eva3-image-element[contenteditable="false"]') &&
      image.parentElement.parentElement.parentElement===block;
    const hasCaption=all(block,'.eva3-image-caption:not(.is-placeholder),figcaption').some(node=>text(node));
    if(!nativeShape || !image || !visible(image) || !image.complete || !image.currentSrc ||
      !image.naturalWidth || !image.naturalHeight || hasCaption ||
      all(block,'.eva3-loading,.eva3-error,.upload-failed,.image-error,[aria-busy="true"]').length){
      validMedia=false;
      continue;
    }
    mediaBlocks.set(block,image);
  }
  function source(element, root=false){
    const lines=[];
    let inline=[];
    const raw=node=>node.nodeType===3 ? node.nodeValue || '' : node.nodeName==='BR' ? '\n' : source(node);
    function flush(){
      if(inline.length)lines.push(inline.every(node=>node.nodeName==='BR') ? '\n'.repeat(inline.length-1) : inline.map(raw).join(''));
      inline=[];
    }
    for(const node of element.childNodes){
      if(node.nodeType!==1 && node.nodeType!==3 || node.nodeType===3 && !node.nodeValue)continue;
      const image=root ? mediaBlocks.get(node) : undefined;
      if(image){
        flush();
        bodyImages.push(image);
        bodyImageSources.push({afterLine:lines.length,url:image.currentSrc,
          attributes:['src','srcset','sizes','crossorigin'].map(key=>image.getAttribute(key)),width:image.naturalWidth,height:image.naturalHeight});
      }
      else if(node.nodeType===1 && node.matches('p,div')){flush();lines.push(source(node));}
      else if(!node.matches?.('br.ProseMirror-trailingBreak') || !inline.length)inline.push(node);
    }
    flush();
    // The native image command adds a final empty cursor paragraph after an end image.
    if(root && lines.at(-1)==='' && bodyImageSources.at(-1)?.afterLine===lines.length-1)lines.pop();
    return lines.join('\n');
  }
  const bodyPlain=Boolean(body) && validMedia && Array.from(body.querySelectorAll('*')).every(node=>
    mediaBlocks.has(node) || mediaBlocks.has(node.closest('.eva3-enhanced-image-wrapper')) ||
    node.matches('p,div,span,br') && visible(node) && !node.matches('[contenteditable="false"],[role="button"],[tabindex]'));
  const bodyValue=bodyPlain ? source(body,true).replace(/\u00a0/g,' ') : '';
  const markers=all(root,'p,span,div,[role="status"]').filter(node=>!node.closest(excluded) && !node.closest('[contenteditable="true"]') &&
    !node.childElementCount);
  const counts=new Set(markers.map(node=>/^([0-9]{1,6})\s*\/\s*100000$/.exec(text(node))).filter(Boolean).map(match=>Number(match[1])).filter(count=>count<=100000));
  const wordCount=only([...counts]);
  const settings=only(all(child,'.publish-settings').filter(node=>!node.closest('aside,nav,article,.vui_image-crop')));
  const rows=name=>all(settings,'.form-item').filter(row=>all(row,'.form-item-label').some(label=>
    label.closest('.form-item')===row && text(label)===name));
  const switches='[role="switch"][aria-checked],.vui_switch[aria-checked],.vui_switch--switch[aria-checked]';
  const visibility=only(rows('可见范围'));
  const checked=Array.from(visibility?.querySelectorAll('input[type="radio"]:checked,[role="radio"][aria-checked="true"]') || [])
    .filter(node=>node.matches('input') ? Array.from(node.labels || []).some(visible) ||
      Boolean(node.closest('label,.vui_radio') && visible(node.closest('label,.vui_radio'))) : visible(node));
  const chosen=only(checked);
  const options=chosen?.matches('input') ? [...Array.from(chosen.labels || []).filter(visible),
    chosen.closest('label,.vui_radio')].filter(Boolean) : [chosen].filter(Boolean);
  const publicAudience=options.some(option=>(option.getAttribute('aria-label') || text(option))==='所有人可见');
  const scheduled=rows('定时发布');
  const scheduleOff=scheduled.length===0 || scheduled.length===1 &&
    only(all(scheduled[0],switches))?.getAttribute('aria-checked')==='false';
  const publicNow=publicAudience && scheduleOff;

  const label='自定义封面';
  const coverRow=only(rows(label));
  const toggles=all(coverRow,switches).filter(node=>!node.closest('aside,nav,article,.vui_image-crop') &&
    !node.hasAttribute('disabled') && node.getAttribute('aria-disabled')!=='true');
  const toggle=only(toggles);
  const customCover=toggle?.getAttribute('aria-checked')==='true' ? true : toggle?.getAttribute('aria-checked')==='false' ? false : undefined;
  const crop=all(child,'.vui_image-crop').length+all(doc,'.vui_image-crop').length>0;
  const preview=Array.from(child?.querySelectorAll('.selected-cover img') || []).filter(node=>
    (node.currentSrc || node.getAttribute('src') || node.getAttribute('srcset')) &&
    !node.closest('aside,article,nav,[contenteditable="true"],.vui_image-crop'));
  const cover=only(preview.filter(visible));
  const coverSource=cover ? [cover.currentSrc,cover.getAttribute('src'),cover.getAttribute('srcset'),cover.getAttribute('crossorigin')] : undefined;
  const buttons=all(root,'button.vui_button--blue,.publish-footer .footer-right button').filter(node=>text(node)==='发布' && !node.disabled &&
    !node.closest(excluded) && !node.closest('[aria-disabled="true"]') &&
    all(node.parentElement,'button').some(sibling=>text(sibling)==='保存为草稿' && !sibling.closest(excluded)));
  const control=only(buttons);
  const extraDialogs=[...all(doc,dialogs),...all(child,dialogs)].some(dialog=>!toggle || !dialog.contains(toggle));
  const bodyRegistered=Boolean(bodyValue.trim() && wordCount!==undefined && wordCount>0);
  const blocking=Boolean(!frame || !child || !authorId || !root || !bodyPlain || parentBusy || blocked(child) ||
    extraDialogs || crop || toggles.length>1 || preview.length>1 || titleValue.length>200 || bodyValue.length>50000);
  return {data:{...base,kind:'editor',title:titleValue,body:bodyValue,contentFrameUrl:frameUrl || '',
    ...(frame && child && root && body && title ? {contentFrameVerified:true} : {}),
    bodyRegistered,blocking,settingsOpen:Boolean(settings && toggle),customCover,...(publicNow ? {publicNow:true} : {}),
    wordCount,coverCount:preview.length,bodyImageCount:bodyImages.length,hasCrop:crop,existingReceiptIds},
    frame,frameUrl,root,title,body,bodyImages,bodyImageSources,toggle,cover,coverSource,control};
}`;

const sameProof=String.raw`(a,b)=>Boolean(a?.data.kind==='editor' && b?.data.kind==='editor' && !b.data.blocking &&
  a.frame===b.frame && a.frameUrl===b.frameUrl && a.root===b.root && a.title===b.title && a.body===b.body &&
  a.control===b.control && a.toggle===b.toggle && a.cover===b.cover &&
  a.bodyImages.length===b.bodyImages.length && a.bodyImages.every((image,index)=>image===b.bodyImages[index]) &&
  JSON.stringify(a.bodyImageSources)===JSON.stringify(b.bodyImageSources) &&
  ['url','authorId','title','body','bodyRegistered','wordCount','settingsOpen','publicNow','customCover','coverCount','bodyImageCount','hasCrop'].every(key=>a.data[key]===b.data[key]) &&
  JSON.stringify(a.coverSource)===JSON.stringify(b.coverSource) &&
  JSON.stringify(a.data.existingReceiptIds)===JSON.stringify(b.data.existingReceiptIds))`;
export const BILIBILI_PUBLISHING_PROBE='('+readDom+')(window)';
export const BILIBILI_PUBLISHING_CONTROL='('+readDom+')(window.top)?.control || null';
export const sameBilibiliProof=new Function('return ('+sameProof+');')() as (a: BilibiliDom, b: BilibiliDom | null) => boolean;

const clickGate=String.raw`(proof,timeout)=>{
  const read=${readDom}, same=${sameProof};
  const element=proof.control;
  if(!element)return null;
  const editor=element.ownerDocument.defaultView, host=editor.top;
  const matches=()=>element.isConnected && proof.control===element && same(proof,read(host));
  if(!matches())return null;
  let outcome='waiting';
  let clickedAt=0;
  function onClick(event){
    const intended=event.composedPath().includes(element);
    if(!intended && outcome!=='armed')return;
    let allow=false;
    try{allow=intended && outcome==='armed' && event.isTrusted && matches();}
    finally{
      if(outcome!=='allowed'){
        outcome=allow ? 'allowed' : 'blocked';
        if(allow)clickedAt=Date.now();
      }
      if(!allow){event.preventDefault();event.stopImmediatePropagation();}
    }
  }
  function release(){
    if(outcome==='waiting' || outcome==='armed')outcome='expired';
    clearTimeout(expiry);clearTimeout(cleanup);
    editor.removeEventListener('click',onClick,true);host.removeEventListener('click',onClick,true);
  }
  const expiry=setTimeout(()=>{if(outcome==='waiting' || outcome==='armed')outcome='expired';},timeout+5000);
  const cleanup=setTimeout(release,2*timeout+15000);
  editor.addEventListener('click',onClick,true);host.addEventListener('click',onClick,true);
  return {status:()=>outcome,clickedAt:()=>clickedAt,arm:()=>{if(outcome!=='waiting' || !matches())return false;outcome='armed';return true;},release};
}`;
export const armBilibiliClick=new Function('return ('+clickGate+');')() as (proof: BilibiliDom,
  timeout: number) => { status(): string; clickedAt(): number; arm(): boolean; release(): void } | null;
