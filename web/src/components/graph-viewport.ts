/** Pure viewport math for the zoomable/pannable workflow graph (screen = content * scale + t). */
export interface Viewport { scale: number; tx: number; ty: number }

export const MIN_SCALE = 0.25, MAX_SCALE = 3, STEP = 1.2;

export function clampScale(s: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

/** Zooms by `factor` keeping the screen point (px, py) over the same content point. */
export function zoomAt(v: Viewport, factor: number, px: number, py: number): Viewport {
  const scale = clampScale(v.scale * factor);
  const cx = (px - v.tx) / v.scale;
  const cy = (py - v.ty) / v.scale;
  return { scale, tx: px - cx * scale, ty: py - cy * scale };
}

export function panBy(v: Viewport, dx: number, dy: number): Viewport {
  return { scale: v.scale, tx: v.tx + dx, ty: v.ty + dy };
}

/** Top band the fit keeps free for the `.wf-zoom-controls` toolbar (10 px offset + ~34 px tall). */
export const CONTROLS_RESERVE = 48;

/**
 * Shrinks (never enlarges) the content to fit inside the frame with `pad` on each side and `top`
 * reserved above (the zoom controls), centered in the remaining area.
 */
export function fitViewport(content: { w: number; h: number }, frame: { w: number; h: number }, pad = 24, top = pad): Viewport {
  const availH = frame.h - top - pad;
  const fit = Math.min((frame.w - pad * 2) / content.w, availH / content.h);
  const scale = clampScale(Math.min(1, fit));
  return { scale, tx: (frame.w - content.w * scale) / 2, ty: top + Math.max(0, (availH - content.h * scale) / 2) };
}

/** Floor for the automatic fit: below this the node labels stop being readable. */
export const READABLE_SCALE = 0.6;

/**
 * Automatic fit (mount, resize, stage-count change): like `fitViewport`, but never below
 * READABLE_SCALE. When the floor applies, the content is left-aligned (first stage visible at
 * `pad`) and vertically centered; the "fit" button keeps using `fitViewport` (down to 25 %).
 */
export function initialViewport(content: { w: number; h: number }, frame: { w: number; h: number }, pad = 24, top = pad): Viewport {
  const fit = fitViewport(content, frame, pad, top);
  if (fit.scale >= READABLE_SCALE) return fit;
  const scale = READABLE_SCALE;
  const availH = frame.h - top - pad;
  return { scale, tx: pad, ty: top + Math.max(0, (availH - content.h * scale) / 2) };
}

/** What the automatic fit remembers: whether the user zoomed/panned, and for which stage count. */
export interface FitGuard { touched: boolean; count: number }

/**
 * Whether the automatic fit (mount, resize, stage-count change) may run. A new stage count re-arms
 * it in the same step (clears `touched`), so the decision never depends on effect ordering; a zoom
 * or pan after that change still wins over later resizes.
 */
export function shouldAutoFit(guard: FitGuard, count: number): boolean {
  if (guard.count !== count) {
    guard.count = count;
    guard.touched = false;
  }
  return !guard.touched;
}

/** Width estimate of an 11 px monospace legend line (≈0.62 em per glyph, rounded up). */
export function legendWidth(text: string): number {
  return Math.ceil([...text].length * 11 * 0.62);
}

/** Content width used to fit: the wider of the node row and the legend, plus a 16 px margin. */
export function fitContentWidth(rowWidth: number, legend: number): number {
  return Math.max(rowWidth, legend) + 16;
}

/**
 * What a wheel event over the graph does. Ctrl/⌘ (and trackpad pinch) always zooms; the plain
 * wheel pans only inside the full-height workflow canvas, elsewhere (graph inside a scrolling
 * page) it is left alone so the page scrolls.
 */
export function wheelMode(event: { ctrlKey: boolean; metaKey: boolean }, inCanvas: boolean): "zoom" | "pan" | "scroll" {
  if (event.ctrlKey || event.metaKey) return "zoom";
  return inCanvas ? "pan" : "scroll";
}

/** Dragging pans only from the background: nodes and "+" buttons keep their clicks. */
export function isPanTarget(target: { closest(sel: string): unknown }): boolean {
  return !target.closest(".wf-graph-node, .wf-graph-add");
}
