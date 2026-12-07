import { WEIBO_AUTHOR_ID } from '../contracts/publishing-settings.ts';
import { BROWSER_IDENTITY_PLATFORMS, PLATFORM_IDENTITY_EXTRACTOR } from './identity/extractors.ts';

export const WEIBO_EDITOR_URL = 'https://weibo.com/';
const hosts = new Set(['weibo.com', 'www.weibo.com']);
const editorPath = /^(?:\/|\/mygroups\/?)$/;
const profilePath = /^\/u\/([1-9]\d{4,19})\/?$/;

export function weiboAuthorPostsUrl(authorId: string) {
  if (!WEIBO_AUTHOR_ID.test(authorId)) throw new Error('微博账号 ID 无效。');
  return `${WEIBO_EDITOR_URL}u/${authorId}`;
}

export function weiboPublishingUrl(raw: string) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || !hosts.has(url.hostname) || url.port || url.username || url.password ||
      !editorPath.test(url.pathname) && !(profilePath.test(url.pathname) && !url.search && !url.hash)) return null;
  return url;
}

export type WeiboEditorProbe = { kind: 'editor'; url: string; authorId: string; observedAt: number; body: string;
  imageRefs: string[]; blocking: boolean };
export type WeiboListProbe = { kind: 'list'; url: string; authorId: string; observedAt: number; ready: boolean;
  items: { articleId: string; authorId: string; url: string; body: string | null; imageCount: number; publishedAt?: number;
    collapsedPrefix?: string }[] };
export type WeiboProbe = WeiboEditorProbe | WeiboListProbe;

type EditorData = Omit<WeiboEditorProbe, 'imageRefs'> & { previewCount: number; mediaReady: boolean; fileCount: number };
export type WeiboDomProof = {
  data: EditorData | WeiboListProbe;
  composer?: Element | null;
  textarea?: HTMLTextAreaElement | null;
  upload?: HTMLInputElement | null;
  control?: Element | null;
  expansion?: Element | null;
  previews?: HTMLImageElement[];
  sources?: string[];
  sourceAttributes?: string[];
  files?: File[];
};

const identitySpec = BROWSER_IDENTITY_PLATFORMS.find(platform => platform.id === 'weibo');
const projection = String.raw`(articleToExpand) => {
  const identitySpec = ${JSON.stringify(identitySpec)};
  const identify = ${PLATFORM_IDENTITY_EXTRACTOR};
  const composerSelector = '.woo-panel-main[class*="_publishCard_"],[node-type="feed_list_publish"]';
  const cardSelector = 'article,[node-type="feed_list_item"]';
  const nested = '[class*="Comment_"],[class*="Repost_"],[node-type="comment_list"],[class*="Feed_retweet"],[node-type="feed_list_forwardContent"]';
  const headerSelector = 'header,[class*="head"],[class*="Head"],[node-type="feed_list_info"]';
  const contentSelector = '.wbpro-feed-content [class*="_wbtext_"],[class*="detail_wbtext"],[node-type="feed_list_content"]';
  const buttons = 'button,[role="button"],a';
  const visible = element => {
    if (!element?.getClientRects().length) return false;
    for (let current=element; current; current=current.parentElement) {
      const style=getComputedStyle(current);
      if(current.hidden || current.getAttribute('aria-hidden')==='true' || style.visibility==='hidden' ||
         style.visibility==='collapse' || style.display==='none' || style.opacity==='0') return false;
    }
    return true;
  };
  const all = (root, selector) => root ? Array.from(root.querySelectorAll(selector)) : [];
  const text = element => String(element?.innerText || '').trim();
  const enabled = element => !element.matches(':disabled,[aria-disabled="true"]') && !element.closest('[inert]');
  const siteUrl = raw => {
    try {
      const url = new URL(raw);
      return url.protocol==='https:' && identitySpec.hosts.includes(url.hostname) && !url.port && !url.username && !url.password ? url : null;
    } catch { return null; }
  };
  const here = siteUrl(location.href);
  if (!here) return null;
  const owner = here.pathname.match(/^\/u\/([1-9]\d{4,19})\/?$/)?.[1];
  if (owner ? here.search || here.hash : !/^(?:\/|\/mygroups\/?)$/.test(here.pathname)) return null;
  const current = identify(identitySpec);
  const authorId = !current.code && /^[1-9]\d{4,19}$/.test(current.userId || '') ? current.userId : '';
  const base = {url:here.origin + here.pathname,authorId,observedAt:0};
  const blocking = document.readyState==='loading' || all(document,'[role="dialog"],[role="alert"],.woo-modal-main,[class*="captcha"],iframe')
    .some(element => visible(element) && !element.closest(cardSelector+','+nested) && (
      /请先登录|登录已过期|扫码登录|人机验证|验证码|请重新登录|加载失败|字数超过|超出字数|发送失败|发文.{0,12}上限|操作过于频繁|图片上传失败/.test(text(element).slice(0,500)) ||
      /captcha/i.test(String(element.className || '') + ' ' + (element.getAttribute('src') || '')) ||
      element.matches('[role="dialog"],.woo-modal-main')));
  const busyIn = element => element.getAttribute('aria-busy')==='true' ||
    /(?:^|[-_ ])(?:loading|skeleton|uploading)(?:$|[-_ ])/i.test(String(element.className || ''));
  const busySelector = '[aria-busy="true"],[class*="loading"],[class*="skeleton"],[class*="uploading"]';
  const visibilitySelector='[data-visibility],[data-audience],[aria-label*="可见范围"],[aria-label*="发布范围"],'+
    'select[name="visibility"],select[name="audience"],[class*="visibility"],[class*="Visibility"],[class*="publishRange"],[class*="publish_range"]';
  const publicLabel=/^(?:public|公开|所有人可见)$/i;
  const restrictedLabel=/^(?:private|friends|followers|self|limited|仅自己|仅自己可见|自己可见|私密|好友圈|好友圈可见|好友可见|仅好友可见|仅粉丝可见|粉丝可见|互关可见|指定可见|部分可见)$/i;
  const visibilityValues=element=>['data-visibility','data-audience','aria-label','title'].map(key=>element.getAttribute(key)?.trim() || '').concat(text(element));
  const restricted=element=>visibilityValues(element).some(value=>restrictedLabel.test(value));
  const selectedAudience='[aria-selected="true"],[aria-checked="true"],[aria-pressed="true"],[aria-current="true"],option:checked';
  const choices='[role="option"],[role="radio"],[role="menuitemradio"],option';
  function publicComposer(composer,inComposer) {
    const widgets=[composer,...all(composer,visibilitySelector)]
      .filter(element=>element?.matches(visibilitySelector) && visible(element) && inComposer(element));
    if (all(composer,buttons+',[role="combobox"]').some(element=>visible(element) && inComposer(element) && restricted(element) &&
      (!element.matches(choices) || element.matches(selectedAudience)))) return false;
    return widgets.filter(element=>!widgets.some(other=>other!==element && other.contains(element))).every(widget=>{
      const selected=all(widget,selectedAudience).filter(element=>visible(element) || element.tagName==='OPTION');
      if (widget.matches(selectedAudience)) selected.push(widget);
      if (selected.length) return selected.length===1 && !restricted(selected[0]) && visibilityValues(selected[0]).some(value=>publicLabel.test(value));
      const current=[widget,...all(widget,buttons+',[role="combobox"]')].filter(element=>visible(element) && !element.matches(choices));
      return !current.some(restricted) && current.some(element=>visibilityValues(element).some(value=>publicLabel.test(value)));
    });
  }
  if (!owner) {
    const composers = all(document,composerSelector).filter(element => visible(element) && !element.closest(cardSelector+','+nested) &&
      !element.parentElement?.closest(composerSelector));
    const composer = composers.length===1 ? composers[0] : null;
    const inComposer = element => !!composer && element.closest(composerSelector)===composer && !element.closest(cardSelector+','+nested);
    const textareas = all(composer,'textarea').filter(element => visible(element) && inComposer(element) && enabled(element) && !element.readOnly);
    const textarea = textareas.length===1 ? textareas[0] : null;
    const rawBody = textarea?.value || '';
    const tooLong = rawBody.length>50000;
    const fileInputs = all(composer,'input[type="file"]').filter(inComposer);
    const upload = fileInputs.length===1 && enabled(fileInputs[0]) ? fileInputs[0] : null;
    const files = Array.from(upload?.files || []);
    const fileCount = fileInputs.reduce((count,input) => count+(input.files?.length || 0),0);
    const previews = all(composer, '[class*="pic"] img,[class*="Pic"] img,[node-type="pic_list"] img').filter(image =>
      visible(image) && inComposer(image) && !image.closest('[class*="_iconitem_"],[class*="_timer_"],[class*="avatar"],[aria-hidden="true"]'));
    const previewKeys = previews.slice(0,10).map(image => image.currentSrc || image.getAttribute('src') || '');
    const sourceAttributes = previews.slice(0,10).map(image => JSON.stringify([image.getAttribute('src'),image.getAttribute('srcset'),image.getAttribute('sizes')]));
    function supportedPreview(source) {
      if (/^data:image\/(?:jpeg|png|gif|webp|bmp);base64,/i.test(source)) return true;
      try {
        const url=new URL(source);
        return url.protocol==='blob:' && url.origin===here.origin;
      } catch { return false; }
    }
    const mediaReady = previews.length<=9 && fileCount<=9 && previewKeys.every((source,index) => source.length<=12000000 && supportedPreview(source) &&
      previews[index].complete && previews[index].naturalWidth>0 && previews[index].naturalHeight>0) &&
      !all(composer,busySelector).some(element => visible(element) && inComposer(element) && busyIn(element));
    const blocked = blocking || !composer || !textarea || !authorId || tooLong || !publicComposer(composer,inComposer);
    const candidates = all(composer,buttons).filter(element => visible(element) && inComposer(element) && text(element)==='发送' && enabled(element) &&
      !element.closest('[class*="_iconitem_"],nav') && (element.tagName!=='A' || !element.getAttribute('href') ||
        /^(?:#|javascript:void\(0\);?)$/.test(element.getAttribute('href'))));
    const controls = candidates.filter(element => !candidates.some(other => other!==element && element.contains(other)));
    const control = !blocked && rawBody.trim() && mediaReady && controls.length===1 ? controls[0] : null;
    return {data:{...base,kind:'editor',body:tooLong?'':rawBody,blocking:blocked,previewCount:previews.length,mediaReady,fileCount},
      composer,textarea,upload,files,previews,sources:previewKeys,sourceAttributes,control};
  }

  // The original relay restores only a validated visible Weibo link rewrite.
  const normalize = value => String(value || '').replace(/[\u200b\ufeff]/g,'').replace(/\s+/g,' ').trim()
    .replace(/(#[^#\r\n]+#) +(?=#[^#\r\n]+#)/g,'$1');
  function receiptBody(content) {
    const rendered = text(content);
    if (!content || rendered.length>50000) return null;
    let restoredLinks=0;
    function walk(node) {
      if (node.nodeType===3) return [node.textContent || '',node.textContent || ''];
      if (node.nodeType!==1 || !visible(node)) return ['',''];
      if (node.tagName==='BR') return ['\n','\n'];
      const parts=Array.from(node.childNodes,walk);
      let original=parts.map(part=>part[0]).join(''), restored=parts.map(part=>part[1]).join('');
      if(node.tagName==='A' && normalize(text(node))==='网页链接' && normalize(original)==='网页链接') {
        try {
          const link=new URL(node.href), targets=link.searchParams.getAll('u');
          if(link.origin==='https://weibo.cn' && !link.username && !link.password && link.pathname==='/sinaurl' &&
            targets.length===1 && /^https?:\/\/\S+$/i.test(targets[0])) {
            const actual=new URL(targets[0]);
            if(!actual.username && !actual.password) {restored=targets[0];restoredLinks++;}
          }
        } catch { /* Keep the rendered text for malformed links. */ }
      }
      if (/^(?:DIV|P|LI|UL|OL|BLOCKQUOTE|SECTION|ARTICLE|H[1-6]|PRE|TR)$/.test(node.tagName)) {
        original='\n'+original+'\n';restored='\n'+restored+'\n';
      }
      return [original,restored];
    }
    const [original, restored]=walk(content);
    const body=restoredLinks && normalize(original)===normalize(rendered) ? restored.trim() : rendered;
    return body.length<=50000 ? body : null;
  }
  function itemPublishedAt(permalink) {
    const stamps=new Set();
    const addUnix=raw=>{
      if (/^[1-9]\d{9}$/.test(raw || '')) stamps.add(Number(raw)*1000);
      if (/^[1-9]\d{12}$/.test(raw || '')) stamps.add(Number(raw));
    };
    for (const anchor of permalink) {
      const ownTimes=all(anchor,'time[datetime]').filter(visible);
      const containing=anchor.closest('time[datetime]');
      if (containing && visible(containing) && all(containing,'a[href]').length===1) ownTimes.push(containing);
      for (const stamp of [anchor,...ownTimes]) {
        addUnix(stamp.getAttribute('data-time'));
        addUnix(stamp.getAttribute('date'));
      }
      for(const time of ownTimes) {
        const raw=time.getAttribute('datetime') || '';
        const parsed = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(raw);
        if (!parsed) continue;
        const [,year,month,day]=parsed;
        const calendar=Date.UTC(Number(year),Number(month)-1,Number(day));
        const date=Number(year)>=2009 && new Date(calendar).toISOString().slice(0,10)===year+'-'+month+'-'+day;
        const timestamp=Date.parse(raw);
        if (date && Number.isSafeInteger(timestamp)) stamps.add(timestamp);
      }
    }
    if (stamps.size!==1) return undefined;
    return [...stamps][0];
  }

  const cards=all(document,cardSelector).filter(card => visible(card) && !card.parentElement?.closest(cardSelector+','+nested));
  const itemIds=new Set(), items=[];
  let expansion=null, ambiguous=cards.length>400, remainingText=400000;
  if (authorId===owner) for (const card of cards.slice(0,400)) {
    const inCard=element=>element.closest(cardSelector)===card && !element.closest(nested);
    const header=all(card,headerSelector).filter(element=>inCard(element) && visible(element))[0];
    const links=all(header,'a[href]').filter(element=>visible(element) && inCard(element))
      .map(element=>({element,link:siteUrl(element.href)})).filter(entry=>entry.link);
    const hasAuthor=links.some(({link})=>link.pathname.replace(/\/$/,'')==='/u/'+authorId);
    if (!hasAuthor) continue;
    const permalinks=new Map();
    for (const {link,element} of links) {
      const match=link.pathname.match(/^\/([1-9]\d{4,19})\/([A-Za-z0-9]{6,16})\/?$/);
      if (match?.[1]!==authorId || link.search || link.hash) continue;
      const id=match[2];
      const entry=permalinks.get(id) || {url:link.origin+'/'+authorId+'/'+id,anchors:[]};
      entry.anchors.push(element);
      permalinks.set(id,entry);
    }
    if(permalinks.size!==1) {ambiguous=true;continue;}
    const [articleId,{url,anchors}]=permalinks.entries().next().value;
    const publishedAt=itemPublishedAt(anchors);
    if(itemIds.has(articleId)){ambiguous=true;continue;}
    itemIds.add(articleId);
    const contents=all(card,contentSelector).filter(content=>visible(content) && inCard(content));
    const content=contents.length===1 ? contents[0] : null;
    const marks=all(content,'a,button,span,[role="button"]').filter(element=>visible(element) && /^(?:展开|展开全文|全文)$/.test(text(element)));
    const leafMarks=marks.filter(element=>!marks.some(other=>other!==element && element.contains(other)));
    const quoted=!!card.querySelector('[class*="Feed_retweet"],[node-type="feed_list_forwardContent"]');
    const privatePost=restricted(card) || all(header,visibilitySelector+',span[title],span[aria-label],span')
      .some(element=>inCard(element) && visible(element) && restricted(element));
    let body=quoted || privatePost ? null : receiptBody(content), collapsedPrefix;
    if(body && /收起$/.test(body) && all(content,'a,button,span,[role="button"]').some(element=>visible(element) && text(element)==='收起')) {
      body=body.slice(0,-2).trim();
    }
    if(leafMarks.length || body && /(?:\.{3}|…)\s*(?:展开(?:全文)?|全文)$/.test(body)) {
      const label=leafMarks.length===1 ? text(leafMarks[0]) : '';
      if(body && label && body.endsWith(label)) collapsedPrefix=body.slice(0,-label.length).trimEnd().replace(/(?:\.{3}|…+)$/,'').trimEnd();
      body=null;
      const candidate=leafMarks.length===1 ? leafMarks[0] : null;
      if(articleId===articleToExpand && collapsedPrefix && candidate && inCard(candidate) && enabled(candidate) &&
         !candidate.closest('form') && (candidate.tagName!=='A' || !candidate.getAttribute('href') ||
           /^(?:#[^\s]*|javascript:void\(0\);?)$/.test(candidate.getAttribute('href')))) expansion=candidate;
    }
    const imageCount=all(card,'[class*="picture"] img,[class*="Picture"] img,[node-type="feed_list_media_prev"] img')
      .filter(image=>visible(image) && inCard(image) && !image.closest('[class*="avatar"],[class*="_iconitem_"]')).length;
    const length=(body?.length || 0)+(collapsedPrefix?.length || 0);
    if(length>remainingText){body=null;collapsedPrefix=undefined;}
    else remainingText-=length;
    items.push({articleId,authorId,url,body:body || null,imageCount,...(publishedAt===undefined?{}:{publishedAt}),
      ...(collapsedPrefix?{collapsedPrefix}:{})});
  }
  const busy=all(document,busySelector).some(element=>{
    if(!visible(element) || !busyIn(element)) return false;
    const bounds=element.getBoundingClientRect();
    return bounds.bottom>0 && bounds.top<document.documentElement.clientHeight;
  });
  const empty=!cards.length && all(document,'p,[role="status"],[class*="empty"],[class*="Empty"]').some(element=>visible(element) &&
    !element.closest(cardSelector+','+nested) && /^(?:暂无微博|还没有发过微博|还没有发布过微博|还没有微博)[。！!]?$/.test(text(element)));
  const ready=authorId===owner && !blocking && !busy && !ambiguous && (items.length>0 || empty);
  return {data:{...base,kind:'list',ready,items},expansion:ready?expansion:null};
}`;

export const WEIBO_PUBLISHING_PROBE = (article?: string) => `(${projection})(${JSON.stringify(article ?? null)})`;

const sameMedia = `(first,next) => !!next && first.composer===next.composer && first.upload===next.upload &&
  ['previews','sources','sourceAttributes','files'].every(key => (first[key]?.length || 0)===(next[key]?.length || 0) &&
    (first[key] || []).every((entry,index)=>entry===next[key][index]))`;
export const sameWeiboMedia = new Function(`return (${sameMedia});`)() as (first: WeiboDomProof, next: WeiboDomProof) => boolean;

const sameDom = `(first, next) => (${sameMedia})(first,next) && JSON.stringify(first.data)===JSON.stringify(next.data) &&
  first.textarea===next.textarea && first.control===next.control && first.expansion===next.expansion`;
export const sameWeiboDom = new Function(`return (${sameDom});`)() as (first: WeiboDomProof, next: WeiboDomProof) => boolean;

const clickGate = String.raw`(element,{proof,article,url,timeout}) => {
  const read=${projection}, same=${sameDom};
  function matches() {
    if(location.href!==url || !element.isConnected) return false;
    const current=read(article);
    return same(proof,current) && (article ? current.expansion : current.control)===element;
  }
  if(!matches()) return null;
  let status='waiting';
  function release() {
    if(status==='waiting' || status==='armed') status='expired';
    clearTimeout(expiry);
    clearTimeout(cleanup);
    window.removeEventListener('click',onClick,true);
  }
  function onClick(event) {
    let allow=false;
    try {allow=status==='armed' && event.isTrusted && event.composedPath().includes(element) && matches();}
    finally {
      if(status!=='allowed') status=allow?'allowed':'blocked';
      if(!allow){event.preventDefault();event.stopImmediatePropagation();}
    }
  }
  const expiry=setTimeout(()=>{if(status==='waiting' || status==='armed')status='expired';},timeout+5000);
  // Preserve the fail-closed listener until the native click has settled.
  const cleanup=setTimeout(release,2*timeout+15000);
  window.addEventListener('click',onClick,true);
  return {status:()=>status,arm:()=>{
    if(status!=='waiting' || !matches())return false;
    status='armed';return true;
  },release};
}`;
export const armWeiboClick = new Function(`return (${clickGate});`)() as (element: Element,
  input: { proof: WeiboDomProof; article?: string; url: string; timeout: number }) =>
  { status(): string; arm(): boolean; release(): void } | null;
