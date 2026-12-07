import { MEDIUM_AUTHOR_ID, MEDIUM_MAX_BODY_IMAGES, MEDIUM_POST_ID } from '../contracts/publishing-settings.ts';
import type { MediumSiteIssue } from '../contracts/publishing-settings.ts';
import { BROWSER_IDENTITY_PLATFORMS, PLATFORM_IDENTITY_EXTRACTOR } from './identity/extractors.ts';

export const MEDIUM_EDITOR_URL = 'https://medium.com/new-story';
export const MEDIUM_LIST_URL = 'https://medium.com/me/stories?tab=posts-published';
export const MEDIUM_DRAFTS_URL = 'https://medium.com/me/stories';
export type MediumFinalLabel = 'Publish' | 'Publish now' | 'Publish anyway';
export const MEDIUM_IMAGE_HOSTS = ['miro.medium.com', 'cdn-images-1.medium.com'];

export type MediumPublishTarget = { kind: 'personal' } | { kind: 'publication'; name: string };
export type MediumEditorProbe = { kind: 'editor'; url: string; authorId: string; title: string; body: string; observedAt: number;
  blocking: boolean; draftId: string | null; saved: boolean; panelOpen: boolean; personalPublic: boolean; publishable: boolean;
  target?: MediumPublishTarget; paywalled: boolean; paywallVisible: boolean; topics: string[];
  imageCount?: number; finalLabel?: MediumFinalLabel; siteIssue?: MediumSiteIssue };
export type MediumListProbe = { kind: 'list'; url: string; authorId: string; observedAt: number; ready: boolean;
  items: { articleId: string; authorId: string; title: string; url: string }[] };
type MediumDraftsProbe = { kind: 'drafts'; url: string; authorId: string; observedAt: number; ready: boolean };
export type MediumReceiptProbe = { kind: 'acceptance' | 'article'; url: string; authorId: string; observedAt: number;
  articleId: string; title: string; text?: string; body?: string };
export type MediumProbe = MediumEditorProbe | MediumListProbe | MediumDraftsProbe | MediumReceiptProbe;
export type MediumDom = { data: MediumProbe; root?: HTMLElement; title?: HTMLElement; body?: HTMLElement[]; tail?: HTMLElement;
  panel?: HTMLElement; control?: HTMLElement; draftIds?: string[];
  images?: { node: HTMLImageElement; source: string; attributes: (string | null)[]; width: number; height: number }[] };

const spec = BROWSER_IDENTITY_PLATFORMS.find(item => item.id === 'medium');
const readDom = String.raw`function readMedium() {
  const spec = ${JSON.stringify(spec)};
  const identify = ${PLATFORM_IDENTITY_EXTRACTOR};
  const idPattern = new RegExp(${JSON.stringify(MEDIUM_POST_ID.source)},'i');
  const authorPattern = new RegExp(${JSON.stringify(MEDIUM_AUTHOR_ID.source)},'i');
  const visible = node => {
    if (!node?.getClientRects().length) return false;
    for (let element=node; element; element=element.parentElement) {
      const style=getComputedStyle(element);
      if(element.hidden || element.inert || element.getAttribute('aria-hidden')==='true' || style.visibility!=='visible' ||
         style.display==='none' || Number(style.opacity)===0 || style.contentVisibility==='hidden') return false;
    }
    return true;
  };
  const all=(root,selector)=>Array.from(root?.querySelectorAll(selector) || []).filter(visible);
  const text=node=>String(node?.innerText ?? '').trim();
  const site=raw=>{
    try {const url=new URL(raw);return url.origin==='https://medium.com' && !url.username && !url.password ? url : null;}
    catch{return null;}
  };
  const clean=raw=>{const url=site(raw);return url && url.href===url.origin+url.pathname ? url : null;};
  const who=raw=>{
    const result=/^\/@([A-Za-z0-9_.-]{1,100})\/?$/.exec(clean(raw)?.pathname || '')?.[1] || '';
    return authorPattern.test(result) ? result : '';
  };
  const permalink=raw=>{
    const url=site(raw);
    if(!url || /%(?:00|2f|5c)/i.test(url.pathname))return null;
    const match=/^\/@([A-Za-z0-9_.-]{1,100})\/[^/]+-([a-f\d]{8,24})\/?$/.exec(url.pathname);
    if(!match || !authorPattern.test(match[1]) || !idPattern.test(match[2]))return null;
    return {url:url.origin+url.pathname,authorId:match[1],articleId:match[2]};
  };
  const url=location.href===${JSON.stringify(MEDIUM_LIST_URL)} ? site(location.href) : clean(location.href);
  if(!url)return null;
  const path=url.pathname.replace(/\/$/,'');
  const isNew=path==='/new-story';
  const edit=/^\/p\/([a-f\d]{8,24})\/edit$/i.exec(path);
  const submitted=/^\/p\/([a-f\d]{8,24})\/submission$/i.exec(path);
  const isList=path==='/me/stories' || path==='/me/stories/public' || path==='/me/stories/drafts';
  const publicStory=permalink(url.href);
  if(!isNew && !edit && !submitted && !isList && !publicStory)return null;
  const bodyScope='article,[contenteditable="true"],.postArticle-content,[role="dialog"],.publish-panel,aside,footer';
  const headerScope='header,nav,[class*="header"],[class*="user-info"],[class*="user-profile"],[class*="account-info"],[data-testid="userMenu"]';
  const actual=identify(spec);
  const headerIds=new Set(all(document,'a[href]').filter(link=>link.closest(headerScope) && !link.closest(bodyScope))
    .map(link=>who(link.href)).filter(Boolean));
  const authorId=!actual.code && headerIds.size===1 && headerIds.has(actual.userId) ? actual.userId : '';
  const base={url:url.href,authorId,observedAt:0};
  const signals=all(document,'[role="alert"],[role="status"],[aria-busy="true"],[id*="captcha"],[class*="captcha"],[class*="toast"],[class*="notice"]')
    .filter(node=>!node.closest('article,.postArticle-content,[contenteditable="true"]'));
  const editorAlerts=signals.filter(node=>!node.querySelector('article,.postArticle-content,[contenteditable="true"]'));
  const issueCodes=new Set();
  for(const node of editorAlerts){
    const notice=text(node).replace(/\s+/g,' ').slice(0,500);
    if(/\bmaximum of two stories in the past 24 hours\b/i.test(notice))issueCodes.add('medium_rate_limited');
    if(/\b(?:cannot save your story|could not save your story)\b/i.test(notice))issueCodes.add('medium_save_failed');
  }
  const warning=/cannot save your story|could not save|maximum of two stories|try again later|sign in to continue|verify you are human|captcha|failed to publish/i;
  const blocking=document.readyState==='loading' || signals.some(node=>node.matches('[aria-busy="true"],[id*="captcha"],[class*="captcha"]')) ||
    editorAlerts.some(node=>warning.test(text(node).slice(0,500)));

  if(isList){
    const sections=/^(?:Drafts|Scheduled|Published|Unlisted|Submissions)$/;
    const selected=all(document,'a[href],[role="tab"]').filter(node=>sections.test(text(node)) && !node.closest('article') &&
      node.matches('[aria-selected="true"],[aria-current="page"],[aria-current="true"],[data-state="active"]'));
    const pageHeading=all(document,'h1,[role="heading"]').filter(node=>text(node)==='Stories');
    const main=pageHeading.length===1 ? pageHeading[0].closest('main,[role="main"]') : null;
    const root=main || (pageHeading.length===1 && selected.length===1 ? document.body : null);
    const cards=all(root,'article,[data-article-id],[class*="story-item"]').filter(node=>!node.parentElement?.closest('article,[data-article-id],[class*="story-item"]'));
    const items=[], known=new Set();
    let ambiguous=cards.length>400;
    if(!url.search && path!=='/me/stories/public' && selected.length===1 && text(selected[0])==='Drafts'){
      const draftId=anchor=>{
        const match=/^\/p\/([a-f\d]{8,24})\/edit\/?$/i.exec(clean(anchor.href)?.pathname || '')?.[1];
        return match && idPattern.test(match) ? match.toLowerCase() : null;
      };
      const draftIds=new Set();
      for(const row of cards.slice(0,400)){
        const ids=new Set(all(row,'a[href]').map(draftId).filter(Boolean));
        if(ids.size!==1 || draftIds.has([...ids][0])){ambiguous=true;continue;}
        draftIds.add([...ids][0]);
      }
      const stray=all(root,'a[href]').some(anchor=>draftId(anchor) && !cards.some(row=>row.contains(anchor)));
      const partial=all(root,'[aria-rowcount],[aria-setsize],[data-virtualized="true"],'+
        '[aria-label*="Pagination" i],a[rel="next"],a[rel="prev"],[data-testid*="infinite" i],button,a[href]').some(node=>
        node.matches('[data-virtualized="true"],[aria-label*="Pagination" i],a[rel="next"],a[rel="prev"],[data-testid*="infinite" i]') ||
        Number(node.getAttribute('aria-rowcount'))>cards.length || Number(node.getAttribute('aria-setsize'))>cards.length ||
        /^(?:Load more|Show more|More drafts|Next(?: page)?|Previous(?: page)?)$/i.test(text(node)));
      const empty=all(root,'p,[role="status"],[class*="empty"]').some(node=>!node.closest('article') &&
        /^(?:No drafts(?: yet)?|No stories in draft|You don't have any drafts(?: yet)?)(?:\.|!)?$/i.test(text(node)));
      const ready=Boolean(authorId && root && !blocking && !ambiguous && !stray && !partial && (draftIds.size || !cards.length && empty));
      return {data:{...base,kind:'drafts',ready},...(ready?{draftIds:[...draftIds]}:{})};
    }
    if(authorId)for(const row of cards.slice(0,400)){
      const candidates=all(row,'a[href]').map(link=>({link,post:permalink(link.href)})).filter(entry=>entry.post &&
        entry.post.authorId.toLowerCase()===authorId.toLowerCase());
      const identities=new Map(candidates.map(entry=>[entry.post.articleId,entry.post]));
      if(identities.size!==1){ambiguous=true;continue;}
      const [articleId,post]=identities.entries().next().value;
      const titles=new Set(candidates.filter(({link})=>link.matches('h2 a,h3 a,[class*="title"] a,a[class*="title"]') ||
        link.querySelector('h2,h3,[class*="title"]')).map(({link})=>text(link)).filter(Boolean));
      if(!titles.size)for(const {link} of candidates){if(text(link))titles.add(text(link));}
      if(known.has(articleId) || titles.size!==1 || [...titles][0].length>300){ambiguous=true;continue;}
      known.add(articleId);
      items.push({articleId,title:[...titles][0],authorId,url:post.url});
    }
    const empty=all(root,'p,[role="status"],[class*="empty"]').some(node=>!node.closest('article') &&
      /^(?:No published stories(?: yet)?|You haven't published any stories yet|No stories published)(?:\.|!)?$/.test(text(node)));
    return {data:{...base,kind:'list',ready:Boolean(path!=='/me/stories/drafts' && authorId && root && selected.length===1 &&
      text(selected[0])==='Published' && !blocking && !ambiguous && (items.length || empty)),items}};
  }

  if(submitted){
    const headings=all(document,'h1,h2,[role="heading"]').filter(node=>!node.closest(bodyScope) &&
      /^(?:Your story has been published and sent!|Your story has been published[.!]?)$/.test(text(node)));
    if(!authorId || blocking || headings.length!==1)return null;
    const articleId=submitted[1].toLowerCase();
    const region=headings[0].closest('main,[role="main"]');
    const links=all(region,'a[href]').filter(link=>{
      const post=permalink(link.href);
      return post?.articleId===articleId && post.authorId.toLowerCase()===authorId.toLowerCase();
    });
    const caption=links.length===1 && !/^(?:Read your story|View story|View post|Read the story)$/i.test(text(links[0])) ? text(links[0]) : '';
    return {data:{...base,kind:'acceptance',articleId,title:caption.length<=300?caption:'',text:text(headings[0])}};
  }

  if(publicStory){
    const articles=all(document,'article').filter(node=>!node.parentElement?.closest('article'));
    const article=articles.length===1 ? articles[0] : null;
    const titles=all(article,'h1');
    const bylines=all(article,'header a[href],a[rel="author"],a[data-testid="authorName"],'+
      '[data-testid="authorName"] a[href]').filter(link=>!link.closest('aside,figure,.section-inner,.graf--p'));
    const ids=new Set(bylines.map(link=>who(link.href).toLowerCase()).filter(Boolean));
    if(blocking || !article || titles.length!==1 || ids.size!==1 || !ids.has(publicStory.authorId.toLowerCase()) || !text(titles[0]))return null;
    return {data:{kind:'article',url:publicStory.url,authorId:publicStory.authorId,articleId:publicStory.articleId,
      title:text(titles[0]).slice(0,301),observedAt:0}};
  }

  const roots=all(document,'.postArticle-content[contenteditable="true"],.postArticle-content .section-inner[contenteditable="true"]')
    .filter(root=>root.isContentEditable && !root.parentElement?.isContentEditable && !root.closest('aside,header,nav,[role="dialog"]'));
  const root=roots.length===1 ? roots[0] : undefined;
  const sections=root?.matches('.section-inner') ? [root] : all(root,'.section-inner').filter(node=>node.closest('[contenteditable="true"]')===root);
  const content=sections.length===1 ? sections[0] : root;
  const blocks=Array.from(content?.children || []).filter(visible);
  const title=blocks[0]?.matches('h3.graf--title,h1.graf--title') ? blocks[0] : undefined;
  const body=blocks.slice(1);
  // Chrome keeps an extra trailing BR as a caret placeholder. Preserve soft
  // line breaks and paragraph boundaries, with no whitespace trimming.
  function blockText(node, heading){
    if(!node)return null;
    const initial=text(node);
    const hint=heading ? /^Title$/ : /^Tell your story(?:…|\.\.\.)?$/i;
    if(hint.test(initial) && (node.classList.contains('graf--empty') || node.hasAttribute('data-placeholder') ||
      node.querySelector('font[color="#b3b3b1"]') || node.childNodes.length===1)) return '';
    let value='';
    for(const child of node.childNodes){
      if(child.nodeType===3){value+=child.textContent || '';continue;}
      if(child.nodeType!==1 || !visible(child))return null;
      if(child.tagName==='BR'){value+='\n';continue;}
      if((child.tagName==='SPAN' || child.tagName==='FONT') && child.childNodes.length===1 && child.firstChild.nodeType===3){
        value+=child.textContent;continue;
      }
      return null;
    }
    if(node.lastChild?.nodeName==='BR')value=value.slice(0,-1);
    return value.replace(/\u00a0/g,' ');
  }
  const titleSource=blockText(title,true);
  const figures=body.filter(node=>node.matches('figure.graf--figure'));
  const images=figures.map(figure=>{
    const nodes=figure.querySelectorAll('img');
    const node=nodes[0];
    if(nodes.length!==1 || !visible(node) || !node.complete || !node.naturalWidth || !node.naturalHeight ||
        figure.querySelector('a[href], video, audio, iframe, object, embed, canvas, [aria-busy="true"]') ||
        Array.from(figure.querySelectorAll('figcaption')).some(caption=>text(caption) && !(caption.matches('.graf--empty') && text(caption)==='Type caption for image (optional)'))) return null;
    const source=node.currentSrc;
    if(!source || source.length>=2048)return null;
    try {
      const image=new URL(source);
      if(image.protocol!=='https:' || image.username || image.password || image.port || image.hash ||
          !${JSON.stringify(MEDIUM_IMAGE_HOSTS)}.includes(image.hostname)) return null;
    }catch{return null;}
    const attributes=['src','srcset','sizes','crossorigin','alt','style'].map(name=>node.getAttribute(name));
    for(const variant of figure.querySelectorAll('picture source')){
      attributes.push(...['src','srcset','sizes','type','media'].map(name=>variant.getAttribute(name)));
    }
    return {node,source,attributes,width:node.naturalWidth,height:node.naturalHeight};
  });
  const paragraphs=body.filter(node=>!figures.includes(node)).map(node=>node.matches('p.graf--p') ? blockText(node,false) : null);
  // Medium can keep one blank insertion paragraph after a terminal image.
  if(figures.includes(body.at(-2)) && body.at(-1)?.matches('p.graf--p') && paragraphs.at(-1)==='') paragraphs.pop();
  const source=paragraphs.join('\n\n');
  const valid=Boolean(authorId && root && sections.length<=1 && title && paragraphs.length && body.length<=200 &&
    figures.length<=${MEDIUM_MAX_BODY_IMAGES} && images.every(Boolean) &&
    content.querySelectorAll('img,figure,video,audio,iframe,object,embed,canvas').length===figures.length*2 &&
    titleSource!==null && !/[\r\n]/.test(titleSource) && titleSource.length<=400 && !paragraphs.includes(null) && source.length<=50000 &&
    !Array.from(content.childNodes).some(node=>node.nodeType===3 && node.textContent.trim()));
  const draftId=edit?.[1].toLowerCase() || null;
  const siteIssue=authorId && root && draftId && issueCodes.size===1 ? [...issueCodes][0] : undefined;
  const saving=signals.some(node=>/^(?:Saving(?:…|\.\.\.)?|Saving draft)$/i.test(text(node)));
  const bad=blocking || !valid;
  const panels=all(document,'[role="dialog"],.publish-panel,[class*="publishDialog"],[class*="publish-panel"]')
    .filter(node=>!node.closest('.postArticle-content') && /\b(?:Story preview|Publishing to|Publish to|Publish your story)\b/i.test(text(node).slice(0,3000)));
  const innermost=panels.filter(node=>!panels.some(other=>other!==node && node.contains(other)));
  const panel=innermost.length===1 ? innermost[0] : undefined;
  const controls=all(panel,'button,[role="button"],input[type="submit"]').filter(node=>!node.matches(':disabled,[aria-disabled="true"]') &&
    /^(?:Publish|Publish now|Publish anyway)$/.test(node instanceof HTMLInputElement?node.value:text(node)));
  const leaves=controls.filter(node=>!controls.some(other=>other!==node && node.contains(other)));
  const button=leaves.length===1?leaves[0]:undefined;
  const finalLabel=button ? button instanceof HTMLInputElement ? button.value : text(button) : undefined;
  const personalLabel=/^(?:Publishing to|Publish to)\s*:\s*(.+)$/i;
  const targetLines=text(panel).split(/\n/).map(line=>line.trim()).filter(line=>personalLabel.test(line));
  const contextLinks=all(panel,'a[href]').filter(link=>{
    const group=link.closest('header,[role="group"],[data-testid*="publish"],section,p,div');
    return group && personalLabel.test(text(group));
  }).map(link=>who(link.href).toLowerCase()).filter(Boolean);
  const targetName=targetLines.length===1 ? personalLabel.exec(targetLines[0])?.[1].trim() : '';
  const ownTarget=Boolean(authorId && targetName && (targetName.toLowerCase()===('@'+authorId).toLowerCase() ||
    /^(?:your profile|your personal profile)$/i.test(targetName) || contextLinks.length===1 && contextLinks[0]===authorId.toLowerCase()));
  const publishTarget=ownTarget ? {kind:'personal'} :
    targetName && !/^(?:your profile|your personal profile)$/i.test(targetName) ? {kind:'publication',name:targetName} : null;
  const selection='input:checked,[aria-checked="true"],[aria-selected="true"],[aria-pressed="true"],[data-state="checked"],option:checked';
  function labels(node){
    const associated=Array.from(node.labels || []).filter(visible).map(text);
    const names=(node.getAttribute('aria-labelledby') || '').split(/\s+/).map(id=>text(document.getElementById(id))).filter(Boolean);
    return [text(node),node.getAttribute('title'),node.getAttribute('aria-label'),node.value,...associated,...names].filter(Boolean).join(' ');
  }
  const denied=/email|subscribers?|schedul|unlisted|private|send for review/i;
  const current=Array.from(document.querySelectorAll(selection)).filter(node=>!node.closest('article,.postArticle-content') &&
    (node.tagName==='OPTION' ? visible(node.parentElement) : visible(node) || Array.from(node.labels || []).some(visible)));
  const restrictiveSignal=/(?:^|\n)(?:Scheduled for|Send for review|Unlisted story)(?:\b|$)/i;
  const settingsDenied=current.some(node=>denied.test(labels(node))) || all(panel,'input[type="datetime-local"],input[type="date"],input[type="time"]').some(input=>input.value) ||
    restrictiveSignal.test(text(panel)) || signals.some(node=>restrictiveSignal.test(text(node)));
  const alteredPreview=all(panel,'input:not([type]),input[type="text"],textarea,[contenteditable="true"]').some(node=>{
    const label=[node.getAttribute('aria-label'),node.getAttribute('placeholder'),node.getAttribute('name')].filter(Boolean).join(' ');
    const value=node.value ?? text(node);
    if(/topic|tag/i.test(label))return Boolean(value.trim());
    if(/sub[- ]?title/i.test(label))return Boolean(value.trim());
    return /title/i.test(label) && value!=='Title' && Boolean(value.trim()) && value!==titleSource;
  });
  const chips=all(panel,'[data-topic],[data-testid="topic-chip"],[class*="topic-chip"],[aria-label^="Remove topic" i]');
  const uniqueChips=chips.filter(node=>!chips.some(other=>other!==node && other.contains(node)));
  const topics=[...new Set(uniqueChips.map(node=>node.getAttribute('data-topic') ||
    /^Remove topic\s*:?\s*(.+)$/i.exec(node.getAttribute('aria-label') || '')?.[1] || text(node).replace(/\s*[×✕]\s*$/,'')).map(topic=>topic.trim()).filter(Boolean))];
  const topicGroups=all(panel,'[aria-label="Topics" i],[data-testid="topics"],section,fieldset,[role="group"]').filter(node=>
    node.matches('[aria-label="Topics" i],[data-testid="topics"]') ||
    all(node,'legend,h2,h3,[role="heading"]').some(heading=>/^Topics$/i.test(text(heading))));
  const unprovenTopics=all(panel,'[aria-label],button,[role="button"]')
    .some(node=>((/remove.{0,40}topic|topic.{0,40}remove/i.test(node.getAttribute('aria-label') || '') ||
      topicGroups.some(group=>group.contains(node)) && /^(?:Remove(?:\b.*)?|×|✕)$/i.test(labels(node).trim())) &&
      !uniqueChips.some(chip=>chip===node || chip.contains(node))));
  const emptyTopics=all(panel,'p,span,[role="status"]').some(node=>
    /^(?:No topics(?: selected)?|0 of 5 topics(?: selected)?|0 topics(?: selected)?)[.!]?$/i.test(text(node))) ||
    topicGroups.length===1 && all(topicGroups[0],'input').filter(node=>/^(?:add (?:a )?topic|add topics|topics?)(?:[ .…]*)$/i.test(
      node.getAttribute('placeholder') || node.getAttribute('aria-label') || '') && !node.value.trim()).length===1 &&
    /^(?:Topics(?:\s+(?:Add (?:up to )?five topics|Add up to 5 topics|Add a topic))?[.!]?)$/i.test(text(topicGroups[0]));
  const topicProof=!unprovenTopics && (topics.length>0 || emptyTopics) && topics.length===uniqueChips.length && topics.length<=5 &&
    topics.every(topic=>topic.length<=32 && !/[\x00-\x1f\x7f\u2028\u2029]/.test(topic));
  const otherDialogs=all(document,'[role="dialog"]').some(node=>!panels.includes(node) && !node.contains(panel));
  const paywallPattern=/paywall|members?[- ]only|member[- ]only|metered|paid (?:story|post)/i;
  const paywallNodes=all(panel,'input[type="checkbox"],input[type="radio"],[role="switch"],[aria-pressed]')
    .filter(node=>paywallPattern.test(labels(node)));
  const uniquePaywall=paywallNodes.filter(node=>!paywallNodes.some(other=>other!==node && other.contains(node)));
  const paywallStates=uniquePaywall.map(node=>node.matches('input') ? node.checked :
    node.getAttribute('aria-checked')==='true' || node.getAttribute('aria-pressed')==='true');
  const paywallVisible=uniquePaywall.length>0;
  const paywalled=paywallStates.some(Boolean);
  // A single readable switch keeps the published setting provable.
  const paywallProof=new Set(paywallStates).size<=1 && !uniquePaywall.some(node=>node.matches('input:disabled,[aria-disabled="true"]'));
  const publishable=Boolean(panel && publishTarget && !settingsDenied && !alteredPreview && !otherDialogs && topicProof && paywallProof);
  const personalPublic=Boolean(publishable && publishTarget?.kind==='personal' && !paywalled);
  // 'Publish anyway' is the old no-topics control, not a way to bypass warnings.
  const allowedLabel=finalLabel && !(finalLabel==='Publish anyway' &&
    /warning|maximum|try again|does not meet|restricted|not allowed|without (?:permission|authorization)/i.test(text(panel)));
  const control=Boolean(!bad && draftId && !saving && publishable && allowedLabel && titleSource?.trim() && source.trim()) ? button : undefined;
  return {data:{...base,kind:'editor',title:titleSource || '',body:source,blocking:bad || otherDialogs,draftId,
    saved:Boolean(draftId && !bad && !saving),panelOpen:Boolean(panel),personalPublic,publishable,
    ...(publishTarget?{target:publishTarget}:{}),paywalled,paywallVisible,topics,
    ...(siteIssue?{siteIssue}:{}),...(figures.length?{imageCount:figures.length}:{}),...(control?{finalLabel}:{})},
    root,title,body,images:valid?images:[],tail:body.at(-1),panel,control};
}`;

export const MEDIUM_PUBLISHING_PROBE = `(${readDom})()`;
const sameFields = `(old,next) => !!next && old.root===next.root && old.title===next.title`;
export const sameMediumFields = new Function(`return (${sameFields});`)() as (old: MediumDom, next: MediumDom) => boolean;
const sameProof = `(old,next) => (${sameFields})(old,next) && old.panel===next.panel && old.control===next.control &&
  (old.body?.length || 0)===(next.body?.length || 0) && (old.body || []).every((node,index)=>next.body[index]===node) &&
  (old.images?.length || 0)===(next.images?.length || 0) && (old.images || []).every((image,index)=>{
    const current=next.images[index];
    return current.node===image.node && current.source===image.source && current.width===image.width && current.height===image.height &&
      JSON.stringify(current.attributes)===JSON.stringify(image.attributes);
  }) && JSON.stringify(old.data)===JSON.stringify(next.data)`;
export const sameMediumProof = new Function(`return (${sameProof});`)() as (old: MediumDom, next: MediumDom) => boolean;

const nativeInput = String.raw`(element,{proof,replace,key,timeout,skipNativeTextCaret})=>{
  const read=${readDom}, same=${sameProof};
  function matches(){return element.isConnected && same(proof,read()) && proof.root?.contains(element);}
  if(!matches())return null;
  const editor=proof.root;
  editor.focus({preventScroll:true});
  if(!matches() || document.activeElement!==editor)return null;
  const selection=document.getSelection(), range=document.createRange();
  if(!selection)return null;
  range.selectNodeContents(element);
  if(!replace){
    const last=element.lastChild;
    if(skipNativeTextCaret){
      if(last?.nodeType!==3 || !last.textContent.endsWith('\n'))return null;
      range.setStart(last,last.textContent.length-1);
      range.collapse(true);
    }else if(last?.nodeName==='BR'){
      range.setStartBefore(last);range.collapse(true);
    }else range.collapse(false);
  }
  selection.removeAllRanges();selection.addRange(range);
  const exact=range.cloneRange();
  const expected=key==='Enter'?'insertParagraph':key==='Shift+Enter'?'insertLineBreak':'insertText';
  let status='armed';
  const validSelection=()=>{
    const current=selection.rangeCount===1 ? selection.getRangeAt(0) : null;
    return current && current.startContainer===exact.startContainer && current.endContainer===exact.endContainer &&
      current.startOffset===exact.startOffset && current.endOffset===exact.endOffset;
  };
  const ready=()=>status==='armed' && matches() && document.hasFocus() && document.activeElement===editor && validSelection();
  function stop(event){status='blocked';event.preventDefault();event.stopImmediatePropagation();}
  function onKey(event){
    if(!event.isTrusted || !event.composedPath().includes(editor) || !ready())stop(event);
    // A native press sends the Shift modifier before Shift+Enter itself.
    else if(event.key!=='Shift' && (event.key!=='Enter' || (key==='Shift+Enter')!==event.shiftKey || key==='text'))stop(event);
  }
  function onInput(event){
    if(!event.isTrusted || event.inputType!==expected || !event.composedPath().includes(editor) || !ready())stop(event);
    else status='allowed';
  }
  function release(){
    clearTimeout(timer);window.removeEventListener('beforeinput',onInput,true);window.removeEventListener('keydown',onKey,true);
  }
  const timer=setTimeout(release,2*timeout+15000);
  window.addEventListener('beforeinput',onInput,true);window.addEventListener('keydown',onKey,true);
  return {ready,release};
}`;
export const stageMediumInput = new Function(`return (${nativeInput});`)() as (element: Element,
  data: { proof: MediumDom; replace: boolean; key: 'text' | 'Enter' | 'Shift+Enter'; timeout: number; skipNativeTextCaret: boolean }) =>
  {ready():boolean;release():void}|null;

const clickGate=String.raw`(element,{proof,timeout})=>{
  const read=${readDom},same=${sameProof};
  const matches=()=>element.isConnected && same(proof,read()) && proof.control===element;
  if(!matches())return null;
  let status='waiting';
  function release(){if(status==='waiting' || status==='armed')status='expired';clearTimeout(expiry);clearTimeout(cleanup);window.removeEventListener('click',onClick,true);}
  function onClick(event){
    let allow=false;
    try{allow=status==='armed' && event.isTrusted && event.composedPath().includes(element) && matches();}
    finally {if(status!=='allowed')status=allow?'allowed':'blocked';if(!allow){event.preventDefault();event.stopImmediatePropagation();}}
  }
  const expiry=setTimeout(()=>{if(status==='waiting' || status==='armed')status='expired';},timeout+5000);
  const cleanup=setTimeout(release,2*timeout+15000);
  window.addEventListener('click',onClick,true);
  return {status:()=>status,arm:()=>{if(status!=='waiting' || !matches())return false;status='armed';return true;},release};
}`;
export const armMediumClick = new Function(`return (${clickGate});`)() as (element: Element,
  input: { proof: MediumDom; timeout: number }) => {status():string;arm():boolean;release():void}|null;
