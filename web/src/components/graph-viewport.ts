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

/** Shrinks (never enlarges) the content to fit inside the frame with `pad` on each side, centered. */
export function fitViewport(content: { w: number; h: number }, frame: { w: number; h: number }, pad = 24): Viewport {
  const fit = Math.min((frame.w - pad * 2) / content.w, (frame.h - pad * 2) / content.h);
  const scale = clampScale(Math.min(1, fit));
  return { scale, tx: (frame.w - content.w * scale) / 2, ty: (frame.h - content.h * scale) / 2 };
}

/** Dragging pans only from the background: nodes and "+" buttons keep their clicks. */
export function isPanTarget(target: { closest(sel: string): unknown }): boolean {
  return !target.closest(".wf-graph-node, .wf-graph-add");
}
