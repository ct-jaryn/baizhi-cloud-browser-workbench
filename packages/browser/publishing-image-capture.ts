import type { CDPSession, ElementHandle, Page } from 'playwright-core';

function clipForImage(element: Element) {
  const view = element.ownerDocument.defaultView;
  const frame = view?.frameElement;
  const host = frame ? frame.ownerDocument.defaultView : view;
  if (!view || !host || view.origin !== host.origin || host !== host.top) return null;
  for (const start of [element, ...(frame ? [frame] : [])]) {
    for (let node: Element | null = start; node; node = node.parentElement) {
      const style = node.ownerDocument.defaultView!.getComputedStyle(node);
      if (style.opacity !== '1' || style.filter !== 'none' || style.backdropFilter !== 'none' ||
          style.mixBlendMode !== 'normal' || style.maskImage !== 'none' || style.transform !== 'none' ||
          style.clipPath !== 'none' || style.perspective !== 'none') return null;
    }
  }
  const rect = element.getBoundingClientRect(), parent = frame?.getBoundingClientRect();
  if (rect.left < 0 || rect.top < 0 || rect.right > view.innerWidth || rect.bottom > view.innerHeight ||
      rect.width < 16 || rect.height < 16) return null;
  const x = (parent?.x ?? 0) + (frame?.clientLeft ?? 0) + rect.x;
  const y = (parent?.y ?? 0) + (frame?.clientTop ?? 0) + rect.y;
  if (x < 0 || y < 0 || x + rect.width > host.innerWidth || y + rect.height > host.innerHeight) return null;
  const path: number[] = [];
  for (let current: Element | null = element; current; current = current.parentElement) {
    path.push(Array.from(current.parentNode!.children).indexOf(current));
  }
  const source = (element as HTMLImageElement).currentSrc;
  return { x, y, width: rect.width, height: rect.height, path, frameUrl: view.location.href, source };
}

async function cleanPaintLayers(session: CDPSession, backendNodeId: number, clip: NonNullable<ReturnType<typeof clipForImage>>) {
  // Inspect the layout as well as individual hit points. An overlay can
  // intersect the capture without covering any of the hit-test coordinates.
  const { documents, strings } = await session.send('DOMSnapshot.captureSnapshot', {
    computedStyles: ['opacity', 'visibility'],
  });
  const index = documents.findIndex(document => document.nodes.backendNodeId?.includes(backendNodeId));
  const outer = documents[0], inner = documents[index];
  const reference = outer?.nodes.contentDocumentIndex;
  const ownerNode = reference?.index[reference.value.indexOf(index)];
  if (!inner || index > 0 && ownerNode === undefined || strings[inner.documentURL] !== clip.frameUrl) return false;
  const imageNode = inner.nodes.backendNodeId!.indexOf(backendNodeId);
  const imageBox = inner.layout.bounds[inner.layout.nodeIndex.indexOf(imageNode)];
  if (!imageBox || Math.abs(imageBox[2] - clip.width) > 2 || Math.abs(imageBox[3] - clip.height) > 2) return false;

  function visibleLayers(document: typeof inner, selected: number, bounds: number[]) {
    const parents = document.nodes.parentIndex;
    if (!parents || document.layout.nodeIndex.length > 15_000) return false;
    const context = new Set<number>();
    for (let node = selected; node >= 0; node = parents[node]) {
      if (context.has(node)) return false;
      context.add(node);
    }
    const [x, y, width, height] = bounds;
    return document.layout.nodeIndex.every((node, index) => {
      if (context.has(node)) return true;
      const [opacity, visibility] = document.layout.styles[index] ?? [];
      if (strings[opacity] === '0' || strings[visibility] === 'hidden' || strings[visibility] === 'collapse') return true;
      const [left, top, w, h] = document.layout.bounds[index];
      return w <= 0 || h <= 0 || left >= x + width || top >= y + height || left + w <= x || top + h <= y;
    });
  }
  return visibleLayers(inner, imageNode, imageBox) && (index === 0 || visibleLayers(outer, ownerNode!, [
    clip.x + (outer.scrollOffsetX ?? 0), clip.y + (outer.scrollOffsetY ?? 0), clip.width, clip.height,
  ]));
}

/** Use the compositor for a tainted IMG. A separate GET need not return the mounted pixels. */
export async function capturePaintedPublishingImage(page: Page, image: ElementHandle<Element>) {
  await image.scrollIntoViewIfNeeded({ timeout: 2_500 });
  const clip = await image.evaluate(clipForImage);
  if (!clip || clip.width * clip.height > 4_000_000) return;
  const session = await page.context().newCDPSession(page);
  try {
    const points = [0.08, 0.5, 0.92].flatMap(y => [0.08, 0.5, 0.92].map(x => ({
      x: Math.floor(clip.x + x * clip.width), y: Math.floor(clip.y + y * clip.height),
    })));
    const hit = () => Promise.all(points.map(point => session.send('DOM.getNodeForLocation', {
      ...point, ignorePointerEventsNone: true,
    })));
    const before = await hit();
    const backendNodeId = before[0]?.backendNodeId;
    if (!backendNodeId || before.some(point => point.backendNodeId !== backendNodeId)) return;
    const { object } = await session.send('DOM.resolveNode', { backendNodeId });
    if (!object.objectId) return;
    const { result } = await session.send('Runtime.callFunctionOn', {
      objectId: object.objectId, returnByValue: true,
      functionDeclaration: `function () { return (${clipForImage.toString()})(this); }`,
    });
    if (JSON.stringify(result.value) !== JSON.stringify(clip) || !await cleanPaintLayers(session, backendNodeId, clip)) return;
    const pixels = await image.screenshot({ type: 'png', scale: 'css', timeout: 2_500 });
    if (!pixels.length || pixels.length > 12 * 1024 * 1024 ||
        JSON.stringify(await image.evaluate(clipForImage)) !== JSON.stringify(clip) ||
        (await hit()).some(point => point.backendNodeId !== backendNodeId) ||
        !await cleanPaintLayers(session, backendNodeId, clip)) return;
    return pixels;
  } finally { await session.detach().catch(() => {}); }
}
