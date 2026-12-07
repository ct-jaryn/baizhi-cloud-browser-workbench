import type { ElementHandle, Frame } from 'playwright-core';

type Resolution = 'associated_label' | 'interactive_ancestor' | 'interactive_descendant';
type TargetProbe = { target?: Element; resolution?: Resolution; blocked?: boolean; ambiguous?: boolean };

function resolveTarget(node: Element, options: { allow: boolean; text: string }): TargetProbe {
  const interactive = 'button,a[href],input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=option]';
  const parent = (element: Element) => element.parentElement ?? (element.getRootNode() instanceof ShadowRoot ? (element.getRootNode() as ShadowRoot).host : null);
  const unavailable = (element: Element, includeSelf: boolean) => {
    for (let current: Element | null = includeSelf ? element : parent(element); current; current = parent(current)) {
      const style = getComputedStyle(current);
      if (current.matches(':disabled,[aria-disabled=true],[inert],[hidden]') ||
          style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return true;
    }
    return false;
  };
  if (!node.isConnected || node.matches(':disabled,[aria-disabled=true],[inert]') || unavailable(node, false)) return { blocked: true };
  if (!options.allow) return {};
  const style = getComputedStyle(node);
  const rect = node.getBoundingClientRect();
  if (node instanceof HTMLInputElement && (node.type === 'checkbox' || node.type === 'radio') &&
      (!rect.width || !rect.height || style.pointerEvents === 'none' || style.visibility === 'hidden')) {
    const labels = [...(node.labels ?? [])].filter(label => {
      const box = label.getBoundingClientRect();
      return label.control === node && box.width > 0 && box.height > 0 && getComputedStyle(label).pointerEvents !== 'none' && !unavailable(label, true);
    });
    if (labels.length === 1) return { target: labels[0], resolution: 'associated_label' };
    return { ambiguous: labels.length > 1 };
  }
  if (style.pointerEvents !== 'none' || unavailable(node, true)) return {};
  const normalize = (value: string | null) => (value ?? '').replace(/\s+/g, ' ').trim();
  const labelText = (element: Element) => normalize(element.getAttribute('aria-label')) || normalize(element.textContent?.slice(0, 500) ?? '');
  const wanted = normalize(options.text) || labelText(node);
  if (!wanted) return {};
  const candidates: Array<{ target: Element; resolution: Resolution }> = [];
  const matches = (element: Element) => element.matches(interactive) && labelText(element) === wanted &&
    getComputedStyle(element).pointerEvents !== 'none' && !unavailable(element, true);
  for (let ancestor = parent(node); ancestor; ancestor = parent(ancestor)) {
    if (matches(ancestor)) candidates.push({ target: ancestor, resolution: 'interactive_ancestor' });
  }
  for (const descendant of node.querySelectorAll(interactive)) {
    if (matches(descendant)) candidates.push({ target: descendant, resolution: 'interactive_descendant' });
    if (candidates.length > 1) return { ambiguous: true };
  }
  return candidates.length === 1 ? candidates[0] : { ambiguous: candidates.length > 1 };
}

export async function resolvePointerTarget(element: ElementHandle<Element>, allow: boolean, text: string) {
  const probe = await element.evaluateHandle(resolveTarget, { allow, text });
  try {
    const { resolution, blocked, ambiguous } = await probe.evaluate(({ resolution, blocked, ambiguous }) => ({ resolution, blocked, ambiguous }));
    const target = resolution ? (await probe.getProperty('target')).asElement() as ElementHandle<Element> | null : null;
    return { resolution, target, blocked, ambiguous };
  } finally { await probe.dispose().catch(() => {}); }
}

export function remappedPointerStillOnTarget(element: ElementHandle<Element>) {
  return element.evaluate(node => {
    const unrelated = 'a[href],button,input,select,textarea,summary,label,[contenteditable=true],[role=button],[role=link],[role=checkbox],[role=radio]';
    if (!node.isConnected || !node.matches(':hover')) return false;
    const roots: Array<Element | ShadowRoot> = [node, ...(node.shadowRoot ? [node.shadowRoot] : [])];
    while (roots.length) {
      for (const child of roots.pop()!.querySelectorAll(':hover')) {
        if (child.matches(unrelated)) return false;
        if (child.shadowRoot) roots.push(child.shadowRoot);
      }
    }
    return true;
  });
}

export function readPointerState(frame: Frame) {
  return frame.evaluate(() => {
    const el = document.activeElement;
    const text = (document.body?.innerText ?? '').slice(0, 2_000);
    const state = [...document.querySelectorAll('input:checked,option:checked,details[open],[aria-pressed=true],[aria-expanded=true],[aria-selected=true]')]
      .slice(0, 30).map(element => [element.tagName, element.id, element.getAttribute('aria-label'), (element.textContent ?? '').slice(0, 50)].join(':').slice(0, 180));
    const focus = el ? [el.tagName, el.id, el.getAttribute('name'), el.getAttribute('role'), el.getAttribute('type')].join(':').slice(0, 160) : '';
    const alerts = [...document.querySelectorAll('[role=alert],[role=status],[aria-live=assertive]')].slice(0, 20).flatMap(element => {
      const box = element.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility === 'visible'
        ? [(element.textContent ?? '').trim().slice(0, 150)] : [];
    });
    return { content: [text, state], focus, alerts };
  });
}

export function coveringElement(element: ElementHandle<Element>) {
  return element.evaluate(node => {
    const rect = node.getBoundingClientRect();
    const x = Math.max(rect.left, 0) + (Math.min(rect.right, innerWidth) - Math.max(rect.left, 0)) / 2;
    const y = Math.max(rect.top, 0) + (Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0)) / 2;
    const root = node.getRootNode();
    const covering = (root instanceof Document || root instanceof ShadowRoot) && root.elementFromPoint(x, y);
    if (!covering || covering === node || node.contains(covering) || covering.contains(node)) return undefined;
    const box = covering.getBoundingClientRect();
    const tag = covering.tagName.toLowerCase().slice(0, 40);
    const selector = covering.id ? `${tag}#${CSS.escape(covering.id.slice(0, 120))}` : tag;
    return { selector, tag, role: covering.getAttribute('role')?.slice(0, 40), zIndex: getComputedStyle(covering).zIndex,
      rect: { x: box.x, y: box.y, width: box.width, height: box.height } };
  });
}
