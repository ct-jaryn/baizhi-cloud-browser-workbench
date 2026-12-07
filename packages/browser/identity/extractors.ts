// SPDX-License-Identifier: AGPL-3.0-only
// Fixed DOM extractors from ct-jaryn/jaryn-browser-agent @ d062bbeafb58609250ef8d6c083f1892ab9efadb.
// Sources: management/relay/lib/agent/account-identity.js and publishing/{csdn,browser-adapters,x-identity}.js.

export type ExtractorPlatform = {
  id: string; label: string; hosts: readonly string[]; listUrl: string;
  accountHosts?: readonly string[]; accountPath?: string; accountSelector?: string;
  accountQuery?: string; accountIdText?: string; sessionAvatar?: string; sessionHosts?: readonly string[];
};

export const CSDN_LIST_URL = 'https://mp.csdn.net/mp_blog/manage/article';
export const CSDN_HOSTS = ['editor.csdn.net', 'mp.csdn.net'];
// Identity can be observed on public pages too. Publishing discovery and
// submission retain their separate creator-backend allowlist above.
export const CSDN_IDENTITY_HOSTS = [...CSDN_HOSTS,'csdn.net','www.csdn.net','blog.csdn.net','download.csdn.net','i.csdn.net','passport.csdn.net'];

export const TOUTIAO_IDENTITY_EXTRACTOR = String.raw`function jarynToutiaoIdentity() {
  if (location.protocol !== "https:" || location.hostname !== "mp.toutiao.com") return {name:"",userId:"",code:"identity_wrong_site"};
  function visible(el) { if(!el || !el.getClientRects().length)return false;var w=document.defaultView;if(w&&w.getComputedStyle)for(var n=el;n;n=n.parentElement){var s=w.getComputedStyle(n);if(s.display==='none'||s.visibility==='hidden'||s.opacity==='0')return false;}return true; }
  var identities = [];
  Array.from(document.querySelectorAll('a[href]')).forEach(function(link) {
    if (!visible(link) || !link.closest('header,nav,[class*="header"],[class*="user-info"],[class*="account"]')) return;
    var url;
    try { url = new URL(link.href); } catch (_) { return; }
    if (url.protocol !== "https:" || !/^(?:www\.)?toutiao\.com$/.test(url.hostname)) return;
    var match = url.pathname.match(/^\/c\/user\/(\d+|token\/[A-Za-z0-9_-]+)\/?$/);
    if (!match) return;
    var name = String(link.innerText || "").trim();
    if (!name) name = String(link.getAttribute("title") || link.getAttribute("aria-label") || "").replace(/的(?:个人|头条)主页\s*$/, "").trim();
    identities.push({name:name,userId:match[1]});
  });
  var ids = Array.from(new Set(identities.map(function(item){return item.userId;})));
  if (ids.length > 1) return {name:"",userId:"",code:"identity_ambiguous"};
  var identity = identities.find(function(item){return !!item.name;}) || identities[0];
  if (identity) return identity;
  var body = String(document.body && document.body.innerText || "");
  if(/请先登录|登录已过期|扫码登录|验证码登录/.test(body))return {name:"",userId:"",code:"identity_login_required"};
  var names=Array.from(new Set(Array.from(document.querySelectorAll('.auth-avator-name')).filter(visible).map(function(el){return String(el.innerText||'').trim();}).filter(Boolean)));
  if(names.length>1)return {name:"",userId:"",code:"identity_ambiguous"};
  if(names.length===1)return {name:names[0],userId:"",code:"identity_id_not_exposed"};
  return {name:"",userId:"",code:document.readyState==='loading'||!body.trim()?"identity_page_not_loaded":"identity_unreadable"};
}`;

export const CSDN_IDENTITY_EXTRACTOR = String.raw`function jarynCsdnIdentity() {
  if (location.protocol !== 'https:' || !${JSON.stringify(CSDN_IDENTITY_HOSTS)}.includes(location.hostname)) return {name:'',userId:'',code:'identity_wrong_site'};
  var backend=['editor.csdn.net','mp.csdn.net'].includes(location.hostname);
  var accountArea='#csdn-toolbar .toolbar-btn-login,#csdn-toolbar .toolbar-btn-user,#csdn-toolbar .toolbar-user';
  var candidates = [];
  Array.from(document.querySelectorAll('a[href]')).forEach(function(link) {
    if (!link.getClientRects().length || !link.closest(backend?'header,nav,[class*="toolbar"],[class*="user-info"],[class*="user-profile"],[class*="account"],.article-bar__user-box':accountArea)) return;
    var url;try {url=new URL(link.href);}catch(_){return;}
    if (url.protocol !== 'https:' || url.hostname !== 'blog.csdn.net') return;
    var match=url.pathname.match(/^\/([A-Za-z0-9_-]{1,100})\/?$/);if(!match)return;
    var name=String(link.innerText||link.getAttribute('title')||link.getAttribute('aria-label')||'').replace(/的(?:个人)?(?:主页|博客)\s*$/,'').trim();
    if(!name){var image=link.querySelector&&link.querySelector('img');if(image&&image.getClientRects().length)name=String(image.getAttribute('title')||image.getAttribute('alt')||'').trim();}
    if(!name){var area=link.closest('[class*="user-info"],[class*="user-profile"],[class*="account"]');var label=area&&area.querySelector('[class*="nickname"],[class*="user-name"]');if(label&&label.getClientRects().length)name=String(label.innerText||'').trim();}
    // CSDN's logged-in homepage avatar has a profile URL but no visible nickname.
    // Use the public account ID as the display label; never read hidden menus.
    candidates.push({name:name||match[1],userId:match[1]});
  });
  if(new Set(candidates.map(function(item){return item.userId;})).size>1)return {name:'',userId:'',code:'identity_ambiguous'};
  var found=candidates.find(function(item){return !!item.name;})||candidates[0];if(found)return found;
  var loginText=backend||location.hostname==='passport.csdn.net'?String(document.body&&document.body.innerText||''):Array.from(document.querySelectorAll(accountArea)).filter(function(el){return el.getClientRects().length;}).map(function(el){return String(el.innerText||'').trim();}).join(' ');
  return {name:'',userId:'',code:/请先登录|登录已过期|扫码登录|账号登录|^登录(?:\s*注册)?$/.test(loginText)?'identity_login_required':'identity_unreadable'};
}`;

export const X_ACCOUNT_IDENTITY_PLATFORM=Object.freeze({id:'x',label:'X',hosts:Object.freeze(['x.com','www.x.com','twitter.com','www.twitter.com']),listUrl:'https://x.com/home',identityCapabilities:Object.freeze(['page_observable','stable_id'])});

export const X_IDENTITY_EXTRACTOR = String.raw`function extractXIdentity(spec){
  const empty=code=>({name:'',userId:'',handle:'',code});
  if(location.protocol!=='https:'||!spec.hosts.includes(location.hostname))return empty('identity_wrong_site');
  const excluded='article,[data-testid="tweet"],[data-testid="UserCell"],[role="dialog"],[role="menu"],[contenteditable="true"]';
  const visible=el=>{
    if(!el||!el.getClientRects().length)return false;
    for(let node=el;node;node=node.parentElement){
      if(node.hasAttribute('hidden')||node.getAttribute('aria-hidden')==='true')return false;
      const style=document.defaultView?.getComputedStyle?.(node);
      if(style&&(style.display==='none'||style.visibility==='hidden'||style.visibility==='collapse'||style.opacity==='0'))return false;
    }
    return true;
  };
  const text=node=>{
    if(node.nodeType===3)return node.nodeValue||'';
    if(node.nodeType!==1||!visible(node)||node.matches(excluded))return '';
    if(node.tagName==='BR')return '\n';
    const content=Array.from(node.childNodes||[],text).join('');
    const display=document.defaultView?.getComputedStyle?.(node).display;
    const block=display?/^(?:block|flex|grid|table|list-item|flow-root)/.test(display):/^(?:DIV|P|SECTION)$/.test(node.tagName);
    return block?'\n'+content+'\n':content;
  };
  const reserved=new Set(['home','explore','notifications','messages','i','settings','search','compose','login','logout','signup','intent','share','hashtag','tos','privacy','communities','jobs','premium','verified','analytics','about','download','following','followers']);
  const profileHandle=link=>{
    let url;try{url=new URL(link.href,location.href);}catch{return '';}
    if(url.protocol!=='https:'||!spec.hosts.includes(url.hostname))return '';
    const match=url.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
    return match&&!reserved.has(match[1].toLowerCase())?'@'+match[1]:'';
  };
  const distinct=values=>new Set(values.map(value=>value.toLowerCase()));
  // The session cookie carries the immutable numeric account ID. It is read
  // only for display and binding; the page handle stays the visible identity.
  const sessionUserId=()=>{
    const row=String(document.cookie||'').split(';').map(value=>value.trim()).find(value=>value.startsWith('twid='));
    if(!row)return '';
    let decoded;try{decoded=decodeURIComponent(row.slice(5));}catch{return '';}
    const match=/^u=(\d{1,20})$/.exec(decoded);
    return match?match[1]:'';
  };
  const regionSelector='header,[role="banner"],[data-testid="sidebarColumn"]';
  const regionFor=node=>node.closest(regionSelector)||node.closest('nav[aria-label="Primary"]');
  const identities=[];
  if(/^\/(?:i\/flow\/(?:login|signup)|login|logout|account\/access)(?:\/|$)/i.test(location.pathname))return empty('identity_login_required');
  for(const alert of document.querySelectorAll('[role="alert"],[data-testid="error-detail"]')){
    if(visible(alert)&&!alert.closest(excluded)&&/Something went wrong|Try reloading|暂时无法|加载失败/i.test(text(alert)))return empty('identity_unreadable');
  }
  for(const control of document.querySelectorAll('[aria-label="Account menu"],[data-testid="SideNav_AccountSwitcher_Button"]')){
    if(!visible(control)||!control.matches('button,[role="button"]')||control.closest(excluded))continue;
    const region=regionFor(control);if(!region||!visible(region)||region.closest(excluded))continue;
    const value=text(control).trim();if(value.length>250)return empty('identity_unreadable');
    const handleLines=value.match(/@\S+/g)||[];
    if(handleLines.some(line=>!/^@[A-Za-z0-9_]{1,15}$/.test(line)))return empty('identity_unreadable');
    const handles=Array.from(value.matchAll(/(?:^|\s)(@[A-Za-z0-9_]{1,15})(?=\s|$)/g),match=>match[1]);
    const links=Array.from(region.querySelectorAll('a[aria-label="Profile"],a[data-testid="AppTabBar_Profile_Link"]')).filter(link=>visible(link)&&!link.closest(excluded)&&regionFor(link)===region);
    const linked=links.map(profileHandle).filter(Boolean);
    // The collapsed sidebar renders only the avatar; its own container still names the handle.
    const prefix='UserAvatar-Container-';
    const avatarNodes=Array.from(control.querySelectorAll('[data-testid*="'+prefix+'"]')).filter(node=>visible(node)&&!node.closest(excluded)&&String(node.getAttribute('data-testid')||'').startsWith(prefix));
    const avatars=avatarNodes.map(node=>node.getAttribute('data-testid').slice(prefix.length)).filter(id=>/^[A-Za-z0-9_]{1,15}$/.test(id)&&id.toLowerCase()!=='unknown').map(id=>'@'+id);
    if(distinct([...handles,...linked,...avatars]).size>1)return empty('identity_ambiguous');
    const handle=handles[0]||linked[0]||avatars[0]||'';if(!handle)continue;
    if(reserved.has(handle.slice(1).toLowerCase()))return empty('identity_unreadable');
    const names=value.replace(/(?:^|\s)@[A-Za-z0-9_]{1,15}(?=\s|$)/g,'\n').split(/\r?\n/).map(line=>line.trim()).filter(line=>line&&!/^(?:Account menu|Profile)$/i.test(line));
    if(names.length>1)return empty('identity_unreadable');
    let name=names[0]||'';
    if(!name){
      // X paints the avatar as a background and keeps its img transparent; the labelled wrapper is what shows.
      const labelled=avatarNodes.flatMap(node=>Array.from(node.querySelectorAll('[aria-label]'))).filter(visible).map(node=>String(node.getAttribute('aria-label')||'').trim());
      const alts=[...Array.from(control.querySelectorAll('img[alt]')).filter(visible).map(img=>String(img.getAttribute('alt')||'').trim()),...labelled].filter(alt=>alt&&!/^(?:Avatar|Profile|Account menu|头像|图像)$/i.test(alt));
      if(new Set(alts).size>1)return empty('identity_ambiguous');
      name=alts[0]||'';
    }
    if(!name||name.length>200||/^@/.test(name))continue;
    const userId=sessionUserId();
    identities.push({name,userId,handle,stable:Boolean(userId),identityGrade:userId?'stable_id':'page_observable',
      ...(userId?{}:{code:'identity_id_not_exposed'})});
  }
  if(distinct(identities.map(identity=>identity.handle)).size>1)return empty('identity_ambiguous');
  if(identities.length)return identities[0];
  for(const control of document.querySelectorAll('a[href],button,[role="button"]')){
    if(!visible(control)||control.closest(excluded))continue;
    if(/^(?:Log in|Login|Sign in|登录)$/i.test(text(control).trim()))return empty('identity_login_required');
  }
  const emptyPage=!document.body||!document.body.children.length&&!String(document.body.innerText||'').trim();
  return empty(document.readyState==='loading'||emptyPage?'identity_page_not_loaded':'identity_unreadable');
}`;

export const PLATFORM_IDENTITY_EXTRACTOR = String.raw`function extractIdentity(spec) {
  if(location.protocol!=='https:' || !spec.hosts.includes(location.hostname))return {name:'',userId:'',code:'identity_wrong_site'};
  if(spec.id==='cnblogs'&&location.hostname==='account.cnblogs.com')return {name:'',userId:'',code:'identity_login_required'};
  const visible=el=>{
    if(!el||!el.getClientRects().length)return false;
    if(spec.id==='baijiahao'&&document.defaultView?.getComputedStyle)for(let node=el;node;node=node.parentElement){
      const style=document.defaultView.getComputedStyle(node);
      if(style.display==='none'||style.visibility==='hidden'||style.visibility==='collapse'||style.opacity==='0')return false;
    }
    return true;
  };
  const selector=spec.accountSelector||'header,nav,[class*="header"],[class*="user-info"],[class*="user-profile"],[class*="account-info"],[data-testid="userMenu"]';
  const candidates=[];
  for(const link of document.querySelectorAll('a[href]')){
    if(!visible(link)||!link.closest(selector))continue;
    if(spec.id==='weibo'&&link.closest('article,[node-type="feed_list_item"]'))continue;
    if(spec.id==='baijiahao'&&link.closest('article,[contenteditable="true"],[role="dialog"],[class*="modal"],[class*="dialog"],.FeEditorApp,.ProseMirror,.CodeMirror'))continue;
    if(spec.id==='bilibili'&&link.closest('article,.bili-video-card,[class*="video-card"],[class*="up-name"],[class*="up-info"]'))continue;
    if(spec.id==='cnblogs'&&link.closest('#blogTitle,#mainContent,#main,article,.post,.postTitle,.postDesc,#topics,.day,#sidebar,#profile_block,.blogStats,[class*="post-item"]'))continue;
    let url;try{url=new URL(link.href);}catch{continue;}
    if(url.protocol!=='https:'||!spec.accountHosts?.includes(url.hostname))continue;
    const match=url.pathname.match(new RegExp(spec.accountPath,'i'));if(!match)continue;
    const userId=spec.accountQuery?url.searchParams.get(spec.accountQuery):match[1];if(!userId)continue;
    if(spec.id==='cnblogs'&&/^(?:sitehome|pick|news|cate|category|aggsite|skin|login|signin|signup|posts|settings|articles|search|enter|all|blog|group|topic|question|ing|vip|home|account|rpc|upload|images|common|api|help|about|contact|jobs|sitemap|static|assets|editor|edit|draft|drafts|post|user|users|admin|manage|space|tag|tags|archive|archives|rss|feed|comment|comments|mostviewed|mostcommented|mostliked|recent|today|yesterday|candidate|following|followers|inbox|message|messages|profile|config|dashboard|console|metaweblog|xmlrpc|p|u|i|www|q|zzk|academy)$/i.test(userId))continue;
    let name=String(link.innerText||link.getAttribute('title')||link.getAttribute('aria-label')||'').trim();
    if(/^(?:个人主页|我的主页|主页|空间|Profile|Home|Your profile)$/i.test(name))name='';
    if(!name){const area=link.closest(selector);const label=area?.querySelector('[class*="nickname"],[class*="user-name"],[class*="name"],img[alt]');if(visible(label))name=String(label.innerText||label.getAttribute('alt')||'').trim();}
    candidates.push({name,userId:String(userId)});
  }
  if(spec.id==='baijiahao' && /^\/builder\/rc\/settings\/accountSet\/?$/.test(location.pathname||'')){
    // The current account settings card exposes the ID without a public-home
    // link. Keep this fallback local to that card, never the page or an author.
    const excluded='article,[contenteditable="true"],[role="dialog"],[class*="modal"],[class*="dialog"],.FeEditorApp,.ProseMirror,.CodeMirror';
    const accountText=node=>{
      if(node.nodeType===3)return node.nodeValue||'';
      if(node.nodeType!==1||!visible(node)||node.matches(excluded))return '';
      if(node.tagName==='BR')return '\n';
      // Controls often share a line with the nickname; their labels are not a
      // part of the account name. Images/alt text do not identify the account.
      if(/^(?:去设置|修\s*改|编辑)$/.test(String(node.innerText||'').trim()))return '';
      const value=Array.from(node.childNodes||[],accountText).join('');
      const display=document.defaultView?.getComputedStyle?.(node).display;
      const block=display?/^(?:block|flex|grid|table|list-item|flow-root)/.test(display):/^(?:DIV|SECTION|P|H[1-6]|LI)$/.test(node.tagName);
      return block?'\n'+value+'\n':value;
    };
    const cards=[];
    for(const card of document.querySelectorAll('div,section')){
      if(!visible(card)||card.closest(excluded))continue;
      const raw=String(card.innerText||'').trim();
      if(raw.length>1000||!/^账号信息(?:\s|去设置|$)/.test(raw)||!raw.includes('百家号'))continue;
      if(Array.from(card.querySelectorAll(excluded)).some(visible))continue;
      const value=accountText(card).trim();
      if(value.length<=1000&&/^账号信息(?:\s|$)/.test(value)&&/百家号\s*ID\s*[:：]/i.test(value))cards.push({card,value});
    }
    for(const {card,value} of cards){
      if(cards.some(other=>other.card!==card&&card.contains(other.card)))continue;
      const ids=Array.from(value.matchAll(/百家号\s*ID\s*[:：]\s*([1-9]\d{5,24})(?=\s|$)/gi));
      if(ids.length!==(value.match(/百家号\s*ID\s*[:：]/gi)||[]).length)continue;
      for(const id of ids){
        const lines=value.slice(0,id.index).split(/\r?\n/).map(line=>line.trim()).filter(line=>line&&!/^(?:账号信息(?:\s*去设置)?|去设置|修\s*改|编辑)$/.test(line));
        let name=lines.at(-1)||'';
        if(name.length>200||/账号信息|百家号\s*ID\s*[:：]/i.test(name))name='';
        candidates.push({name,userId:id[1]});
      }
    }
  }
  if(spec.accountIdText)for(const area of document.querySelectorAll(selector)){
    if(!visible(area))continue;
    const id=String(area.innerText||'').match(new RegExp(spec.accountIdText,'i'));
    const nameNode=area.querySelector('[class*="nickname"],[class*="user-name"],[class*="account-name"]');
    if(id&&visible(nameNode))candidates.push({name:String(nameNode.innerText||'').trim(),userId:id[1]});
    for(const node of area.querySelectorAll('[data-account-id],[data-user-id],[data-author-id],[data-dayu-id]')){
      if(!visible(node)||!visible(nameNode))continue;
      const value=node.getAttribute('data-account-id')||node.getAttribute('data-user-id')||node.getAttribute('data-author-id')||node.getAttribute('data-dayu-id');
      if(/^\d{5,25}$/.test(value||''))candidates.push({name:String(nameNode.innerText||'').trim(),userId:value});
    }
  }
  if(new Set(candidates.map(item=>item.userId)).size>1)return {name:'',userId:'',code:'identity_ambiguous'};
  if(candidates.length)return candidates.find(item=>item.name)||candidates[0];
  if(/请先登录|登录已过期|扫码登录|Sign in to continue/i.test(String(document.body?.innerText||'')))return {name:'',userId:'',code:'identity_login_required'};
  // Some creator backends show only the signed-in avatar in their top bar. It
  // proves a session on this platform, never which account: still unreadable.
  const signedIn=!!spec.sessionAvatar&&!!spec.sessionHosts?.includes(location.hostname)&&Array.from(document.querySelectorAll(spec.sessionAvatar)).some(img=>visible(img)&&!/noface/i.test(String(img.getAttribute('src')||''))&&!!img.closest('[class*="avatar"]')&&!!img.closest('header,[class*="header"]')&&!img.closest('article,[contenteditable="true"],[role="dialog"],[class*="modal"],[class*="dialog"]'));
  return {name:'',userId:'',code:'identity_unreadable',...(signedIn?{signedIn:true}:{})};
}`;

export const BROWSER_IDENTITY_PLATFORMS: readonly ExtractorPlatform[] = [
  {"id":"weibo","label":"微博","hosts":["weibo.com","www.weibo.com"],"listUrl":"https://weibo.com","accountHosts":["weibo.com","www.weibo.com"],"accountPath":"^/u/([1-9]\\d{4,19})/?$","accountSelector":"header,nav,[role=\"navigation\"],[class*=\"Nav_wrap\"],[class*=\"Nav_main\"]"},
  {"id":"baijiahao","label":"百家号","hosts":["baijiahao.baidu.com"],"listUrl":"https://baijiahao.baidu.com/builder/rc/content","accountHosts":["author.baidu.com"],"accountPath":"^/home$","accountQuery":"app_id","sessionAvatar":"img[src*=\"/bjh/portrait/\"]","sessionHosts":["baijiahao.baidu.com"]},
  {"id":"juejin","label":"掘金","hosts":["juejin.cn"],"listUrl":"https://juejin.cn/editor/drafts","accountHosts":["juejin.cn"],"accountPath":"^/user/([0-9]+)/?$"},
  {"id":"dayu","label":"大鱼号","hosts":["mp.dayu.com"],"listUrl":"https://mp.dayu.com/dashboard/contents","accountIdText":"(?:大鱼号|账号|作者)\\s*ID\\s*[:：]\\s*([0-9]{5,25})"},
  {"id":"bilibili","label":"B站专栏","hosts":["member.bilibili.com","www.bilibili.com","space.bilibili.com"],"listUrl":"https://member.bilibili.com/platform/upload-manager/opus","accountHosts":["space.bilibili.com"],"accountPath":"^/([0-9]+)/?$","sessionAvatar":"img[src*=\"/bfs/face/\"]","sessionHosts":["member.bilibili.com"]},
  {"id":"medium","label":"Medium","hosts":["medium.com"],"listUrl":"https://medium.com/me/stories/public","accountHosts":["medium.com"],"accountPath":"^/@([A-Za-z0-9_.-]+)/?$"},
  {"id":"cnblogs","label":"博客园","hosts":["i.cnblogs.com","www.cnblogs.com","account.cnblogs.com"],"listUrl":"https://i.cnblogs.com/posts","accountHosts":["www.cnblogs.com"],"accountPath":"^/([A-Za-z][A-Za-z0-9_-]{0,50})/?$"},
  {"id":"maimai","label":"脉脉","hosts":["maimai.cn","www.maimai.cn"],"listUrl":"https://maimai.cn","accountHosts":["maimai.cn","www.maimai.cn"],"accountPath":"^/u/([A-Za-z0-9_-]{1,100})/?$","accountSelector":"header,nav,[role=\"navigation\"],[class*=\"header\"],[class*=\"nav\"],[class*=\"user\"]"},
];
