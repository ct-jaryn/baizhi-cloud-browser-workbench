import type { ElementHandle, Frame, JSHandle } from 'playwright-core';

export const INTERACTIVE = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=tab],[role=checkbox],[role=option],[contenteditable=true],[tabindex]:not([tabindex="-1"])';

type Search = { selector: string; text: string; limit: number; visibleOnly: boolean };

function collect(scope: Document | Element, options: Search) {
  const normalize = (value: string | null | undefined) => (value || '').replace(/\s+/g, ' ').trim();
  const needle = normalize(options.text).toLowerCase();
  const matches: Element[] = [];
  const meta = [];
  const roots: (Document | ShadowRoot | Element)[] = [scope];
  let total = 0, scanned = 0;
  while (roots.length && scanned < 20_000) {
    const root = roots.pop()!;
    for (const element of root.querySelectorAll('*')) {
      if (++scanned > 20_000) break;
      if (element.shadowRoot) roots.push(element.shadowRoot);
      if (!element.matches(options.selector)) continue;
      const input = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement;
      const isPassword = element instanceof HTMLInputElement && element.type === 'password';
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.display !== 'none';
      if (options.visibleOnly && !visible) continue;
      const name = normalize(element.getAttribute('aria-label') || element.getAttribute('placeholder') || element.getAttribute('title') || element.getAttribute('alt') || element.getAttribute('name'));
      const text = normalize(isPassword ? '' : element.textContent?.slice(0, needle ? 3000 : 250));
      const value = isPassword ? undefined : input ? element.value : element instanceof HTMLElement && element.isContentEditable ? element.innerText : undefined;
      if (needle && !`${name} ${text} ${(value || '').slice(0, 3000)}`.toLowerCase().includes(needle)) continue;
      if (options.selector === '*' && needle && !name && element.children.length && [...element.children].some(child => normalize(child.textContent).toLowerCase().includes(needle))) continue;
      total++;
      if (matches.length >= options.limit) continue;
      matches.push(element);
      const href = element instanceof HTMLAnchorElement && /^https?:\/\//i.test(element.href) ? element.href.slice(0, 2048) : undefined;
      const inViewport = visible && rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
      const x = Math.max(0, Math.min(innerWidth - 1, rect.left + rect.width / 2));
      const y = Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2));
      const rootNode = element.getRootNode();
      const top = inViewport && (rootNode instanceof Document || rootNode instanceof ShadowRoot) ? rootNode.elementFromPoint(x, y) : null;
      meta.push({
        tag: element.tagName.toLowerCase(), role: element.getAttribute('role') || undefined,
        name: (name || text).slice(0, 160), text: text.slice(0, 250), href,
        dataE2e: normalize(element.getAttribute('data-e2e')).slice(0, 120) || undefined,
        tabIndex: element instanceof HTMLElement ? element.tabIndex : undefined,
        value: value?.slice(0, 200), valueLength: value?.length,
        states: {
          checked: element instanceof HTMLInputElement && ['checkbox', 'radio'].includes(element.type) ? element.checked : element.getAttribute('aria-checked') || undefined,
          disabled: element.matches(':disabled') || element.getAttribute('aria-disabled') === 'true',
          selected: element instanceof HTMLOptionElement ? element.selected : element.getAttribute('aria-selected') || undefined,
          expanded: element.getAttribute('aria-expanded') || undefined, pressed: element.getAttribute('aria-pressed') || undefined,
          readonly: element.hasAttribute('readonly') || element.getAttribute('aria-readonly') === 'true',
          required: element.hasAttribute('required') || element.getAttribute('aria-required') === 'true',
          open: element.hasAttribute('open'), current: element.getAttribute('aria-current') || undefined, focused: document.activeElement === element,
        },
        visible, inViewport, occluded: Boolean(top && top !== element && !element.contains(top)),
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      });
    }
  }
  return { matches, meta, total, truncated: total > matches.length || scanned > 20_000 };
}

export type ElementMetadata = ReturnType<typeof collect>['meta'][number];

export type TargetAttributes = {
  url: string;
  documentId: string;
  tagName: string;
  role?: string;
  placeholder?: string;
  ariaLabel?: string;
  name?: string;
  dataE2e?: string;
  tabIndex?: number;
  isContentEditable: boolean;
};

export type TargetInfo = TargetAttributes & { accessibleName?: string };

/** Read only bounded target metadata. Input values and page-sized text are never returned. */
export async function inspectTarget(element: ElementHandle<Element>): Promise<TargetInfo> {
  return element.evaluate(node => {
    const normalize = (value: string | null | undefined) => (value || '').replace(/\s+/g, ' ').trim();
    const hiddenText = (parent: Element) => {
      if (parent.closest('textarea,input,[contenteditable]:not([contenteditable="false"]),[aria-hidden="true"],[hidden]')) return true;
      for (let current: Element | null = parent; current; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          style.opacity === '0' || style.contentVisibility === 'hidden') return true;
      }
      return false;
    };
    const attribute = (name: string, limit: number) => {
      const value = normalize(node.getAttribute(name));
      return value ? value.slice(0, limit) : undefined;
    };
    const contentEditable = node instanceof HTMLElement && node.isContentEditable;
    const documentId = Number.isFinite(node.ownerDocument.defaultView?.performance.timeOrigin) &&
      (node.ownerDocument.defaultView?.performance.timeOrigin ?? -1) >= 0
      ? String(node.ownerDocument.defaultView!.performance.timeOrigin)
      : String(node.ownerDocument.defaultView?.performance.timing?.navigationStart ?? 0);
    const role = attribute('role', 80) || (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement &&
      !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'image', 'hidden'].includes(node.type) || contentEditable
      ? 'textbox' : node instanceof HTMLButtonElement ? 'button' : node instanceof HTMLAnchorElement && node.href ? 'link' : undefined);
    const text = (root: Element, limit: number) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const chunks: string[] = [];
      let size = 0, visited = 0, current: Node | null;
      while (size < limit && visited < 32 && (current = walker.nextNode())) {
        visited++;
        const parent = current.parentElement;
        if (!parent || hiddenText(parent)) continue;
        const part = current.nodeValue || '';
        const bounded = part.slice(0, limit - size);
        chunks.push(bounded);
        size += bounded.length;
      }
      const value = normalize(chunks.join(' '));
      return value ? value.slice(0, limit) : undefined;
    };
    const ariaLabelledBy = attribute('aria-labelledby', 300)?.split(/\s+/).slice(0, 4)
      .map(id => document.getElementById(id)).filter((value): value is HTMLElement => value instanceof HTMLElement)
      .map(value => text(value, 120)).filter(Boolean).join(' ');
    const labels = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement
      ? Array.from(node.labels ?? []).slice(0, 3).map(label => text(label, 120)).filter(Boolean).join(' ') : '';
    const accessibleName = attribute('aria-label', 200) || normalize(ariaLabelledBy).slice(0, 200) ||
      normalize(labels).slice(0, 200) || attribute('alt', 200) || attribute('title', 200) ||
      (!contentEditable ? text(node, 200) : undefined);
    return {
      url: node.ownerDocument.location.href.slice(0, 2048), documentId,
      tagName: node.tagName.toLowerCase().slice(0, 40), ...(role ? { role } : {}),
      ...(attribute('placeholder', 160) ? { placeholder: attribute('placeholder', 160) } : {}),
      ...(attribute('aria-label', 200) ? { ariaLabel: attribute('aria-label', 200) } : {}),
      ...(attribute('name', 120) ? { name: attribute('name', 120) } : {}),
      ...(attribute('data-e2e', 120) ? { dataE2e: attribute('data-e2e', 120) } : {}),
      ...(node instanceof HTMLElement ? { tabIndex: node.tabIndex } : {}),
      isContentEditable: contentEditable,
      ...(accessibleName ? { accessibleName } : {}),
    };
  });
}

export async function inspectElements(frame: Frame, options: Search, within?: ElementHandle<Element>) {
  const root = within as JSHandle<Document | Element> | undefined ?? await frame.evaluateHandle(() => document);
  const projection = await root.evaluateHandle(collect, options).finally(async () => {
    if (!within) await root.dispose().catch(() => {});
  });
  try {
    const { meta, total, truncated } = await projection.evaluate(({ meta, total, truncated }) => ({ meta, total, truncated }));
    const matches = await projection.getProperty('matches');
    try {
      const properties = await matches.getProperties();
      const entries = meta.flatMap((value, index) => {
        const handle = properties.get(String(index))?.asElement();
        return handle ? [{ metadata: value, handle: handle as ElementHandle<Element> }] : [];
      });
      return { entries, total, truncated };
    } finally { await matches.dispose().catch(() => {}); }
  } finally { await projection.dispose().catch(() => {}); }
}

export function readDocument(frame: Frame, maxChars: number, { includeDouyinComments = false } = {}) {
  return frame.evaluate(({ limit, includeDouyinComments }) => {
    const visible = (element: Element) => {
      if (!element.isConnected || element.closest('[hidden],[aria-hidden="true"]') || !element.getClientRects().length) return false;
      for (let current: Element | null = element; current; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          style.opacity === '0' || style.contentVisibility === 'hidden') return false;
      }
      return true;
    };
    const hiddenText = (parent: Element) => {
      if (parent.closest('textarea,input,[contenteditable]:not([contenteditable="false"]),[aria-hidden="true"],[hidden]')) return true;
      for (let current: Element | null = parent; current; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          style.opacity === '0' || style.contentVisibility === 'hidden') return true;
      }
      return false;
    };
    const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
    const validVideoId = (value: string | null | undefined) => value && /^[1-9]\d{5,24}$/.test(value) ? value : undefined;
    const isDouyinHost = (host: string) => /(?:^|\.)(?:douyin\.com|iesdouyin\.com|tiktok\.com)$/i.test(host);
    const videoIdFromUrl = (value: string) => {
      try {
        const url = new URL(value);
        if (!isDouyinHost(url.hostname)) return undefined;
        const match = /^\/video\/([1-9]\d{5,24})\/?$/.exec(url.pathname) ??
          /^\/@[^/]+\/video\/([1-9]\d{5,24})\/?$/i.exec(url.pathname);
        return match?.[1];
      } catch { return undefined; }
    };
    const commentObservation = () => {
      const host = location.hostname.toLowerCase();
      if (!isDouyinHost(host)) return undefined;
      let videoId: string | undefined;
      let detailVideoId: string | undefined;
      try {
        const current = new URL(location.href);
        detailVideoId = videoIdFromUrl(current.href);
        videoId = detailVideoId || validVideoId(current.searchParams.get('modal_id')) ||
          validVideoId(current.searchParams.get('vid'));
      } catch { /* A malformed URL cannot identify a video. */ }
      if (!videoId) {
        const candidates = Array.from(document.querySelectorAll('[data-e2e-vid]')).filter(visible);
        const centerX = innerWidth / 2, centerY = innerHeight / 2;
        const centered = candidates.filter(element => {
          const rect = element.getBoundingClientRect();
          return rect.left <= centerX && rect.right >= centerX && rect.top <= centerY && rect.bottom >= centerY;
        });
        const active = centered.length ? centered : candidates.length === 1 ? candidates : [];
        const attributeIds = [...new Set(active.map(element => validVideoId(element.getAttribute('data-e2e-vid'))).filter(Boolean))];
        if (attributeIds.length === 1) videoId = attributeIds[0];
        else if (!attributeIds.length && active.length) {
          const links = active.flatMap(element => [
            ...(element instanceof HTMLAnchorElement ? [element] : []),
            ...Array.from(element.querySelectorAll('a[href]')).slice(0, 20),
          ]).filter(visible).map(element => videoIdFromUrl((element as HTMLAnchorElement).href)).filter(Boolean);
          const uniqueLinks = [...new Set(links)];
          if (uniqueLinks.length === 1) videoId = uniqueLinks[0];
        }
      }

      const listNodes = Array.from(document.querySelectorAll('[data-e2e="comment-list"]')).slice(0, 9);
      const lists = listNodes.filter(visible);
      // Only read rows from one visible comment container. A feed can keep
      // hidden or neighboring video comments in the document at the same time.
      // Confirmation is further limited to a canonical video detail URL, which
      // binds the comment list to a single video identity.
      const list = listNodes.length < 9 && lists.length === 1 ? lists[0] : undefined;
      const items = list ? Array.from(list.querySelectorAll('[data-e2e="comment-item"]')).slice(0, 200) : [];
      const rows = items.filter(visible);
      const loadingNodes = Array.from(document.querySelectorAll('[data-e2e="comment-loading"],[data-e2e="comment-list-loading"]')).slice(0, 9);
      const loading = loadingNodes.length >= 9 || [
        ...loadingNodes,
        ...(list?.getAttribute('aria-busy') === 'true' ? [list] : []),
      ].some(visible);
      const empty = Boolean(list && Array.from(list.querySelectorAll('[data-e2e="comment-empty"],[data-e2e="comment-list-empty"]'))
        .slice(0, 8).some(visible));
      const comments = rows.slice(0, 50).map(row => {
        const bodies = Array.from(row.querySelectorAll('[data-e2e="comment-content"],[data-e2e="comment-text"]')).filter(visible);
        const walker = document.createTreeWalker(bodies.length === 1 ? bodies[0] : row, NodeFilter.SHOW_TEXT);
        const chunks: string[] = [];
        let length = 0, visited = 0, current: Node | null;
        while (length < 4800 && visited < 160 && (current = walker.nextNode())) {
          visited++;
          const parent = current.parentElement;
          if (!parent || hiddenText(parent)) continue;
          const part = current.nodeValue || '';
          const bounded = part.slice(0, 4800 - length);
          chunks.push(bounded);
          length += bounded.length;
        }
        return normalize(chunks.join(' ')).slice(0, 2400);
      }).filter(Boolean);
      return {
        ...(videoId ? { videoId } : {}),
        commentsLoaded: Boolean(detailVideoId) && !loading && Boolean(list) && (rows.length > 0 || empty),
        comments,
      };
    };
    return {
      title: document.title.slice(0, 300), url: location.href.slice(0, 2048), vw: innerWidth, vh: innerHeight,
      documentId: Number.isFinite(performance.timeOrigin) && performance.timeOrigin >= 0
        ? String(performance.timeOrigin) : String(performance.timing?.navigationStart ?? 0),
      ...(limit ? { text: (document.body?.innerText || '').slice(0, limit) } : {}),
      toasts: Array.from(document.querySelectorAll('[role=alert],[role=status],[aria-live=assertive]')).slice(0, 12)
        .map(element => {
          const rect = element.getBoundingClientRect();
          return rect.width && rect.height && getComputedStyle(element).visibility !== 'hidden' ? (element.textContent || '').trim().slice(0, 300) : '';
        }).filter(Boolean),
      ...(includeDouyinComments ? { douyinCommentObservation: commentObservation() } : {}),
    };
  }, { limit: maxChars, includeDouyinComments });
}
