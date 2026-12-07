// SPDX-License-Identifier: AGPL-3.0-only
// Fixed, read-only DOM extractors from ct-jaryn/jaryn-browser-agent @ d062bbeafb58609250ef8d6c083f1892ab9efadb.
// Sources: management/relay/lib/publishing/{csdn,editor-model,dom-signals}.js and agent/dom-geometry.js.
export const CSDN_PROBE_HELPERS = String.raw`function findCodeMirror6View(element) {
  const content = element?.querySelector?.('.cm-content');
  for (let node = content || element, depth = 0; node && depth < 5; node = node.parentElement, depth++) {
    const view = node.cmView?.view || node.cmView?.rootView?.view || node.cmTile?.root?.view;
    if (view?.state?.doc && typeof view.state.doc.toString === 'function'
      && view.state.doc.toString !== Object.prototype.toString) return view;
  }
  return null;
}

// CSDN's StackEdit/CLedit build binds its editor to the authoritative Vuex
// document. Resolve only that component, never page globals or revision data.
function findCsdnMarkdownModel(element) {
  const editor = element?.matches?.('pre.editor__inner') ? element : element?.querySelector?.('pre.editor__inner');
  const host = editor?.parentElement;
  const vm = host?.__vue__;
  const store = vm?.$store;
  const content = store?.getters?.['content/current'];
  const file = store?.getters?.['file/current'];
  if (!editor?.isContentEditable || !host?.matches?.('.editor') || vm?.$el !== host
    || vm?.$options?._componentTag !== 'editor' || typeof store?.dispatch !== 'function'
    || !store?._actions?.['content/patchCurrent'] || !store?.getters?.['content/isCurrentEditable']
    || store?.state?.content?.revisionContent || !file?.id || content?.id !== ` + "`" + String.raw`${"${"}file.id}/content` + "`" + String.raw`
    || store?.state?.content?.itemMap?.[content.id] !== content || typeof content?.text !== 'string') return null;
  return { editor, vm, store, content };
}

function targetGeometry(el) {
  var doc=el.ownerDocument,w=doc.defaultView,r=el.getBoundingClientRect();
  var inViewport=r.top>=0&&r.left>=0&&r.bottom<=w.innerHeight&&r.right<=w.innerWidth;
  var needsScroll=!inViewport,clipped=false;
  for(var n=el.parentElement;n;n=n.parentElement){
    var style=w.getComputedStyle(n),box=n.getBoundingClientRect();
    // Overflow does not create a clipping box on non-replaced inline/contents
    // ancestors (their clientWidth/clientHeight can legitimately be zero).
    if(style.display==='inline'||style.display==='contents')continue;
    var left=box.left+(n.clientLeft||0),top=box.top+(n.clientTop||0);
    var right=left+n.clientWidth,bottom=top+n.clientHeight;
    for(var axis of ['X','Y']){
      var overflow=style['overflow'+axis]||style.overflow;
      if(!/^(auto|scroll|hidden|clip)$/.test(overflow))continue;
      var outside=axis==='X'?(r.left<left||r.right>right):(r.top<top||r.bottom>bottom);
      if(!outside)continue;
      clipped=true;
      if(/^(auto|scroll)$/.test(overflow)&&(axis==='X'?n.scrollWidth>n.clientWidth:n.scrollHeight>n.clientHeight))needsScroll=true;
    }
  }
  return {inViewport:inViewport&&!clipped,needsScroll:needsScroll,clipped:clipped};
}

function csdnTagState(doc) {
  function visible(el){if(!el||!el.getClientRects().length)return false;var w=doc.defaultView;if(w&&w.getComputedStyle)for(var n=el;n;n=n.parentElement){var s=w.getComputedStyle(n);if(s.display==='none'||s.visibility==='hidden'||s.opacity==='0')return false;}return true;}
  function text(el){return String(el&&(el.innerText||el.textContent)||'').replace(/\s+/g,' ').trim();}
  function selector(el){var parts=[];for(var n=el;n&&n.nodeType===1;n=n.parentElement){var part=n.tagName.toLowerCase();if(n.parentElement){var peers=Array.from(n.parentElement.children).filter(function(p){return p.tagName===n.tagName;});if(peers.length>1)part+=':nth-of-type('+(peers.indexOf(n)+1)+')';}parts.unshift(part);}return parts.join('>');}
  function categoryNodes(root){return root?Array.from(root.querySelectorAll('li')).filter(function(el){return visible(el)&&!el.closest('[role="listbox"],[role="option"],[class*="autocomplete"],[class*="suggestion"]');}):[];}
  var add=Array.from(doc.querySelectorAll('.modal__publish-article .tag__btn-tag,[role="dialog"] .tag__btn-tag')).find(visible);
  if(!add)return {tagSelectionObserved:false};
  var area=add.parentElement;
  // The publishing dialog's selected chips are distinct from the selectable
  // .el-tag candidates in its picker. Never count a candidate as an article tag.
  var chipSelector='.tag__item-box,.tag__item,[data-tag-id],.mark_selection_box_el_tag';
  var pickers=Array.from(doc.querySelectorAll('.modal__publish-article input[placeholder*="自定义标签"],[role="dialog"] input[placeholder*="自定义标签"],.modal__publish-article input[placeholder*="搜索"],[role="dialog"] input[placeholder*="搜索"]')).filter(visible);
  var searches=pickers.filter(function(el){return /搜索/.test(el.placeholder||'');});
  var picker=pickers.find(function(el){return doc.activeElement===el;})||(searches.length===1?searches[0]:pickers.length===1?pickers[0]:null);
  var dialog=add.closest('.modal__publish-article')||add.closest('[role="dialog"]');
  var panel=picker&&picker.parentElement;
  // Use the smallest picker region with real categories, never a class on the
  // common container that also holds the committed chips and add button.
  while(panel&&panel!==dialog){
    if(panel.contains(add)){panel=null;break;}
    if(categoryNodes(panel).length||Array.from(panel.querySelectorAll('button[aria-label="关闭"]')).some(visible))break;
    panel=panel.parentElement;
  }
  if(panel===dialog)panel=null;
  var chips=Array.from(area.querySelectorAll(chipSelector)).filter(function(el){return !el.contains(add)&&!(panel&&panel.contains(el))&&!el.querySelector(chipSelector)&&visible(el);});
  var selectedTags=[...new Set(chips.map(function(el){return text(el).replace(/[×✕✖]\s*$/,'').trim();}).filter(Boolean))].slice(0,10);
  var categoryItems=categoryNodes(panel);
  var categoryLists=[...new Set(categoryItems.map(function(el){return el.parentElement;}))];
  var categories=categoryItems.slice(0,12).map(function(el){
    var geometry=targetGeometry(el);
    return {text:text(el).slice(0,40),active:el.classList.contains('active'),scrollRequired:geometry.needsScroll};
  });
  var closeButtons=panel?Array.from(panel.querySelectorAll('button[aria-label="关闭"]')).filter(function(el){return visible(el)&&!el.closest('.el-tag,'+chipSelector);}):[];
  var close=closeButtons.length===1?closeButtons[0]:null;
  var candidates=panel?Array.from(panel.querySelectorAll('button,[role="button"],a,li,span,label')).filter(function(el){
    var label=text(el),g=targetGeometry(el),tag=el.closest('.el-tag');
    var selected=(tag&&tag.classList.contains('is-selected'))||el.getAttribute('aria-selected')==='true'||el.getAttribute('aria-pressed')==='true';
    return visible(el)&&g.inViewport&&label&&label.length<=40&&!selected&&el!==close&&!(close&&close.contains(el))&&!el.contains(picker)&&
      !el.closest('[role="listbox"],[role="option"],[class*="autocomplete"],[class*="suggestion"]')&&!categoryLists.some(function(list){return list.contains(el);})&&
      !Array.from(el.children).some(function(child){return text(child)===label;});
  }).slice(0,6).map(function(el){return {text:text(el),selector:selector(el)};}):[];
  return {tagSelectionObserved:true,selectedTags:selectedTags,selectedTagCount:selectedTags.length,tagPickerOpen:pickers.length>0,
    tagPickerClose:close?{text:text(close)||'关闭',selector:selector(close)}:null,tagCandidates:candidates,tagCategories:categories,
    tagSearchInput:picker&&panel?{selector:selector(picker),placeholder:picker.placeholder||'',focused:doc.activeElement===picker}:null,
    tagSearchElement:picker&&panel?picker:null,tagCloseElement:close||null,
    tagSearchFocused:!!(picker&&panel&&doc.activeElement===picker),tagSearchHasValue:!!(picker&&String(picker.value||'').trim()),
    tagSearchFormless:!!(picker&&!picker.form)};
}

// Tags are always required. Other fields only become required when the current
// visible form says so; the tag picker's category navigation is never a field.
function csdnRequiredFieldChecks(doc, tagState) {
  function visible(el){if(!el||!el.getClientRects().length)return false;var w=doc.defaultView;if(w&&w.getComputedStyle)for(var n=el;n;n=n.parentElement){var s=w.getComputedStyle(n);if(s.display==='none'||s.visibility==='hidden'||s.opacity==='0')return false;}return true;}
  var checks=[{field:'tags',required:true,observed:tagState.tagSelectionObserved===true,
    missing:tagState.tagSelectionObserved===true&&!(tagState.selectedTags||[]).length}];
  var dialog=Array.from(doc.querySelectorAll('.modal__publish-article,[role="dialog"]')).find(function(el){return visible(el)&&/文章标签/.test(String(el.innerText||el.textContent||''));});
  if(!dialog)return checks;
  var controls=Array.from(dialog.querySelectorAll('input[required],select[required],textarea[required],[aria-required="true"],[role="combobox"],.el-form-item.is-required input,.el-form-item.is-required select,.el-form-item.is-required textarea,.form-group.is-required input,.form-group.is-required select,.form-group.is-required textarea'));
  controls.filter(visible).forEach(function(el){
    // A required wrapper and its input describe one field, not two failures.
    if(controls.some(function(other){return other!==el&&el.contains&&el.contains(other)&&visible(other);}))return;
    var group=el.closest('.el-form-item,.form-group,[role="group"],label');
    var label=[el.getAttribute('aria-label'),el.getAttribute('name'),group&&(group.innerText||group.textContent)].filter(Boolean).join(' ').trim();
    if(!/分类|分类专栏/.test(label)||/文章标签/.test(label))return;
    var required=el.required===true||el.getAttribute('aria-required')==='true'||!!(group&&group.classList&&group.classList.contains('is-required'));
    if(!required)return;
    var value=typeof el.value==='string'?el.value.trim():String(el.getAttribute('aria-valuetext')||el.getAttribute('role')==='combobox'&&(el.innerText||el.textContent)||'').trim();
    checks.push({field:'category',required:true,observed:true,missing:!value||/^(?:请选择|选择分类|请选择分类)$/.test(value)});
  });
  return checks;
}

function publishingDomSignals(documents, contentSelector) {
  const visible = el => !!el && !!el.getClientRects().length;
  const text = el => String(el?.innerText || el?.textContent || '').trim();
  function uiText(el) {
    if (el.matches?.(contentSelector)) return '';
    if (!el.childNodes?.length) return text(el);
    return Array.from(el.childNodes, node => node.nodeType === 3 ? node.textContent : node.nodeType === 1 && visible(node) ? uiText(node) : '').join(' ');
  }
  const signals = [], toasts = [];
  let busy = false;
  for (const doc of new Set(documents)) {
    const selector = '[role="alert"],[role="dialog"],[role="status"],[class*="modal"],[class*="dialog"],.widgets-pop,[class*="toast"],[class*="message"],[class*="error"],[class*="warning"],[class*="captcha"],[id*="captcha"],[class*="login-panel"],[class*="login-form"],form[action*="login"]';
    for (const el of doc.querySelectorAll(selector)) {
      if (!visible(el) || el.closest(contentSelector)) continue;
      const value = uiText(el).trim();
      if (!value) continue;
      signals.push(value);
      if (el.matches('[role="alert"],[class*="toast"],[class*="message"]')) toasts.push(value);
    }
    busy ||= Array.from(doc.querySelectorAll('[aria-busy="true"],[class*="loading"],[class*="skeleton"]')).some(el => {
      if (!visible(el)) return false;
      const rect = el.getBoundingClientRect();
      return rect.bottom > 0 && rect.top < (doc.defaultView?.innerHeight || doc.documentElement.clientHeight);
    });
  }
  return {blockingText:[...new Set(signals)].join('\n'), toasts:[...new Set(toasts)].slice(0,10), busy};
}

const ARTICLE_CONTENT_SELECTOR = 'article,[data-article-id],[class*="article-item"],[class*="article-list-item"],[class*="article-card"],[class*="content-item"],[class*="story-item"],input,textarea,[contenteditable="true"],.CodeMirror,pre.editor__inner,.article-bar__title-display,.postArticle-content';

function publicationCardStatus(card, title) {
  const text = el => String(el?.innerText || el?.textContent || '').trim();
  const pattern = /^(?:已发布|审核中|未通过|已驳回|草稿|Published|Pending(?: review)?|Rejected|Draft)$/i;
  const nodes = Array.from(card.querySelectorAll('[class*="status"],[data-status],[class*="state"]')).filter(el => el.getClientRects().length);
  const statuses = [...new Set(nodes.map(text).filter(value => pattern.test(value)))];
  if (statuses.length === 1) return statuses[0];
  if (statuses.length > 1) return '';
  // Legacy cards have an unlabelled status span. Remove every occurrence of
  // the title first; contradictory labels remain unknown rather than guessed.
  const remainder = title ? text(card).split(title).join(' ') : text(card);
  const hits = [...new Set((remainder.match(/已发布|审核中|未通过|已驳回|草稿|\bPublished\b|\bPending(?: review)?\b|\bRejected\b|\bDraft\b/gi) || []).map(value => value.toLowerCase()))];
  return hits.length === 1 ? hits[0] : '';
}`;
